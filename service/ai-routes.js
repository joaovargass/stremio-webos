var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');
var proxy = require('./proxy');
var routing = require('./routing');

function aiServer() {
    var computer = routing.remoteFallback();
    var info = computer ? state.serverInfo[computer] || {} : {};
    return computer && info.aiPort ? url.parse('http://' + net.urlHost(url.parse(computer).hostname) + ':' + info.aiPort + '/recommend') : null;
}

function clearTransport(period) {
    var prior = transport[period];
    if (!prior) return;
    clearTimeout(prior.deadlineTimer);
    delete transport[period];
}

function failAiJob(job, req, period, reason) {
    if (job.status !== 'working') return;
    job.status = 'failed';
    job.answer = null;
    try { req.destroy(); } catch (_) {}
    clearTransport(period);
    console.warn('[recommendations] The computer could not pick ' + period + ' rows: ' + reason);
}

var AI_BODY_MAX = 262144;
var AI_ANSWER_MAX = 524288;
// Request field the computer reads -> recommendations key in tweaks.json
var AI_LIMIT_KEYS = {
    providerTimeoutMs: 'aiProviderTimeoutMs',
    retryMax: 'aiRetryMax',
    retryBackoffMs: 'aiRetryBackoffMs',
    inputMaxBytes: 'aiInputMaxBytes',
    outputMaxBytes: 'aiOutputMaxBytes',
    fallbackBudgetMs: 'aiFallbackBudgetMs',
    answerMaxTokens: 'aiAnswerMaxTokens',
    temperature: 'aiTemperature'
};
// Limits that keep their fraction; every other limit is a whole number
var AI_DECIMAL_LIMITS = ['temperature'];

function withLimits(text, recs) {
    // The page's request plus the limits from tweaks.json; the computer clamps them, and limits sent by the page are dropped
    var request;
    try { request = JSON.parse(text); } catch (_) { return text; }
    if (!request || typeof request !== 'object' || Array.isArray(request)) return text;
    var limits = {};
    Object.keys(AI_LIMIT_KEYS).forEach(function(name) {
        var value = recs[AI_LIMIT_KEYS[name]];
        if (typeof value === 'number' && isFinite(value)) limits[name] = AI_DECIMAL_LIMITS.indexOf(name) >= 0 ? value : Math.floor(value);
    });
    request.limits = limits;
    return JSON.stringify(request);
}
// Live request and timer per period: kept out of the job object, which is answered as JSON
var transport = {};

function jobView(period) {
    var job = state.aiJobs[period];
    return job ? { status: job.status, at: job.at, answer: job.answer || null } : null;
}

function startAiJob(period, text) {
    var target = aiServer();
    if (!target) return false;
    var recs = state.tweaks.recommendations || {};
    var body = withLimits(text, recs);
    if (Buffer.byteLength(body) > AI_BODY_MAX) return false;
    var prior = transport[period];
    if (prior) {
        try { prior.req.destroy(); } catch (_) {}
        clearTimeout(prior.deadlineTimer);
    }
    var job = state.aiJobs[period] = { status: 'working', at: Date.now() };
    var req = http.request({ hostname: target.hostname, port: target.port, path: target.path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, function(res) {
        var parts = [];
        var bytes = 0;
        res.on('data', function(part) {
            bytes += part.length;
            if (bytes <= AI_ANSWER_MAX) parts.push(part);
        });
        res.on('error', function(err) {
            clearTimeout(deadline);
            failAiJob(job, req, period, err.message);
        });
        res.on('end', function() {
            clearTimeout(deadline);
            var answer = null;
            try { answer = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (_) {}
            if (job.status !== 'working') return;
            job.status = res.statusCode === 200 && answer && answer.rows ? 'ready' : 'failed';
            job.answer = job.status === 'ready' ? answer : null;
            clearTransport(period);
            console.log('[recommendations] ' + (job.status === 'ready' ? 'The computer picked ' + answer.rows.length + ' ' + period + ' rows with ' + answer.model + ' in ' + Math.round((Date.now() - job.at) / 1000) + ' s' : 'The computer could not pick ' + period + ' rows (HTTP ' + res.statusCode + ')'));
        });
    });
    var deadline = setTimeout(function() { failAiJob(job, req, period, 'deadline'); }, recs.aiDeadlineMs || 360000);
    transport[period] = { req: req, deadlineTimer: deadline };
    req.setTimeout(recs.aiTimeoutMs || 300000, function() { req.destroy(new Error('no answer in time')); });
    req.on('error', function(err) {
        clearTimeout(deadline);
        failAiJob(job, req, period, err.message);
    });
    req.end(body);
    return true;
}

function serveAi(req, res) {
    var period = url.parse(req.url, true).query.period === 'weekly' ? 'weekly' : 'daily';
    if (req.method === 'GET' || req.method === 'HEAD') return proxy.answerJson(res, 200, jobView(period) || { status: aiServer() ? 'none' : 'noComputer' });
    if (req.method !== 'POST') return proxy.answerJson(res, 405, { error: 'GET or POST required' });
    control.collectBody(req, res, function(text) {
        if ((state.aiJobs[period] || {}).status === 'working') return proxy.answerJson(res, 202, jobView(period));
        proxy.answerJson(res, startAiJob(period, text) ? 202 : 503, jobView(period) || { status: 'noComputer' });
    });
}

module.exports = { serveAi: serveAi, aiServer: aiServer, withLimits: withLimits };
