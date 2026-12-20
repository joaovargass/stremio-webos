var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');

function bodyLimit() {
    return (state.tweaks.servers || {}).bodyMaxBytes || 262144;
}

function proxyTimeoutMs() {
    return (state.tweaks.servers || {}).proxyTimeoutMs || 120000;
}

function isLoopbackPeer(addr) {
    var peer = String(addr || '').replace(/^::ffff:/i, '');
    return peer === '127.0.0.1' || peer === '::1' || peer === 'localhost';
}

function controlHostOk(req) {
    var host = String(req.headers.host || '').toLowerCase();
    var port = String(state.proxyUrl.port);
    return host === '127.0.0.1:' + port || host === 'localhost:' + port;
}

function controlOriginOk(req) {
    var origin = req.headers.origin;
    if (!origin) return true;
    var port = String(state.proxyUrl.port);
    return origin === 'http://127.0.0.1:' + port || origin === 'http://localhost:' + port;
}

function forbid(res) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden' }));
    return false;
}

function tweaksAllowed(req, res, postOnly) {
    if (!isLoopbackPeer(req.socket && req.socket.remoteAddress)) return forbid(res);
    if (!controlHostOk(req)) return forbid(res);
    if (!controlOriginOk(req)) return forbid(res);
    if (postOnly && req.method !== 'POST') return forbid(res);
    return true;
}

function hostKey(hostname, port, protocol) {
    return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '') + ':' + String(port || (protocol === 'https:' ? 443 : 80));
}

function addKnownEndpoint(set, value) {
    var parsed = typeof value === 'string' ? url.parse(value) : value;
    if (!parsed || !parsed.hostname) return;
    set[hostKey(parsed.hostname, parsed.port, parsed.protocol)] = true;
}

function knownEndpoints() {
    var set = {};
    addKnownEndpoint(set, state.proxyUrl);
    addKnownEndpoint(set, 'http://127.0.0.1:' + state.proxyUrl.port + '/');
    addKnownEndpoint(set, 'http://localhost:' + state.proxyUrl.port + '/');
    addKnownEndpoint(set, 'http://127.0.0.1:11470/');
    addKnownEndpoint(set, 'http://localhost:11470/');
    state.candidates.forEach(function(item) { addKnownEndpoint(set, item); });
    state.transcoders.forEach(function(item) { addKnownEndpoint(set, item); });
    Object.keys(state.discovered).forEach(function(item) { addKnownEndpoint(set, item); });
    Object.keys(state.routes).forEach(function(hash) { addKnownEndpoint(set, state.routes[hash]); });
    Object.keys(state.serverInfo).forEach(function(item) {
        var info = state.serverInfo[item] || {};
        var host = url.parse(item).hostname;
        if (info.subsyncPort) addKnownEndpoint(set, 'http://' + net.urlHost(host) + ':' + info.subsyncPort + '/');
        if (info.aiPort) addKnownEndpoint(set, 'http://' + net.urlHost(host) + ':' + info.aiPort + '/');
    });
    net.tvAddresses().forEach(function(item) {
        addKnownEndpoint(set, 'http://' + net.urlHost(item.address) + ':' + state.proxyUrl.port + '/');
        addKnownEndpoint(set, 'http://' + net.urlHost(item.address) + ':11470/');
    });
    return set;
}

function fetchTargetAllowed(target, allowPublic) {
    var parsed = url.parse(String(target || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (knownEndpoints()[hostKey(parsed.hostname, parsed.port, parsed.protocol)]) return true;
    return !!(allowPublic && !net.isHomeNetwork(parsed.hostname));
}

function attachUpstreamTimeout(proxy, res) {
    proxy.setTimeout(proxyTimeoutMs(), function() {
        proxy.destroy();
        if (res.headersSent) return res.destroy();
        res.writeHead(504);
        res.end();
    });
}

function rejectOversizedBody(req, res) {
    req.pause();
    if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload too large' }), function() { req.destroy(); });
    } else {
        req.destroy();
    }
}

function collectBody(req, res, callback) {
    var chunks = [];
    var size = 0;
    var tooBig = false;
    req.on('data', function(chunk) {
        size += chunk.length;
        if (tooBig) return;
        if (size > bodyLimit()) {
            tooBig = true;
            rejectOversizedBody(req, res);
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', function() {
        if (!tooBig) callback(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', function() {});
}

function readBody(req, res, callback) {
    collectBody(req, res, function(text) {
        try { callback(JSON.parse(text || '{}')); } catch (_) { callback({}); }
    });
}

function clearRoutes() {
    Object.keys(state.routes).forEach(function(hash) { delete state.routes[hash]; });
}

function serveOverrides(req, res) {
    readBody(req, res, function(overrides) {
        if (typeof overrides['servers.useLan'] === 'boolean') state.tweaks.servers.useLan = overrides['servers.useLan'];
        if (typeof overrides['readAhead.enabled'] === 'boolean') state.readAhead.config.enabled = overrides['readAhead.enabled'];
        if (typeof overrides['peerBoost.enabled'] === 'boolean') state.tweaks.peerBoost = Object.assign({}, state.tweaks.peerBoost, { enabled: overrides['peerBoost.enabled'] });
        if (typeof overrides['readAhead.mergeSources'] === 'boolean') state.readAhead.config.mergeSources = overrides['readAhead.mergeSources'];
        state.tweaks.subtitles = state.tweaks.subtitles || {};
        if (typeof overrides['subtitles.convert'] === 'boolean') state.tweaks.subtitles.convert = overrides['subtitles.convert'];
        if (typeof overrides['subtitles.allowHttp'] === 'boolean') state.tweaks.subtitles.allowHttp = overrides['subtitles.allowHttp'];
        if (typeof overrides['subtitles.syncOnTv'] === 'boolean') state.tweaks.subtitles.syncOnTv = overrides['subtitles.syncOnTv'];
        state.tweaks.devMode = state.tweaks.devMode || {};
        if (typeof overrides['devMode.keepAlive'] === 'boolean') state.tweaks.devMode.keepAlive = overrides['devMode.keepAlive'];
        if (typeof overrides['answerCache.enabled'] === 'boolean') state.answerSettings.enabled = overrides['answerCache.enabled'];
        if (typeof overrides['answerCache.hlsStart.singleGroup'] === 'boolean') {
            state.answerSettings.hlsStart = state.answerSettings.hlsStart || {};
            state.answerSettings.hlsStart.singleGroup = overrides['answerCache.hlsStart.singleGroup'];
            state.hlsStartAnswers.config.singleGroup = overrides['answerCache.hlsStart.singleGroup'];
        }
        if (typeof overrides['servers.secure'] === 'boolean') state.tweaks.servers.secure = overrides['servers.secure'];
        if (typeof overrides['servers.discover.enabled'] === 'boolean') {
            state.tweaks.servers.discover = state.tweaks.servers.discover || {};
            state.tweaks.servers.discover.enabled = overrides['servers.discover.enabled'];
        }
        if (['essential', 'detailed', 'everything'].indexOf(overrides['debug.detail']) !== -1) {
            state.tweaks.debug = state.tweaks.debug || {};
            state.tweaks.debug.detail = overrides['debug.detail'];
        }
        if (!net.lanAllowed()) {
            clearRoutes();
            require('./servers').selectUpstream();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ useLan: net.lanAllowed(), readAhead: state.readAhead.config.enabled, peerBoost: (state.tweaks.peerBoost || {}).enabled !== false }));
    });
}

function serveLogs(reqUrl, res) {
    var query = url.parse(reqUrl, true).query;
    var since = query.since === undefined ? 0 : Number(query.since);
    var detail = query.detail === undefined ? (state.tweaks.debug || {}).detail || 'detailed' : query.detail;
    var answer = query.since === '' || !isFinite(since) || since < 0 || Math.floor(since) !== since ? null : state.serviceLog.read(since, detail);
    if (!answer) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid log cursor or detail level' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
}

function servePair(req, res) {
    var reply = function() { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state.secureLink.status())); };
    if (req.method !== 'POST') return reply();
    readBody(req, res, function(body) {
        var discovery = require('./discovery');
        if (body.action === 'start') state.secureLink.startPairing(discovery.gatewaysForPairing, state.secureSettings.pairWindowMs || 300000, state.secureSettings.pairPollMs || 4000);
        else if (body.action === 'stop') state.secureLink.stopPairing();
        else if (body.action === 'forget') state.secureLink.forget();
        reply();
    });
}

function servePairKeys(req, res) {
    var reply = function() { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state.secureLink.exportKeys())); };
    readBody(req, res, function(body) { state.secureLink.restore(body); reply(); });
}

module.exports = {
    tweaksAllowed: tweaksAllowed,
    forbid: forbid,
    fetchTargetAllowed: fetchTargetAllowed,
    attachUpstreamTimeout: attachUpstreamTimeout,
    collectBody: collectBody,
    readBody: readBody,
    serveOverrides: serveOverrides,
    serveLogs: serveLogs,
    servePair: servePair,
    servePairKeys: servePairKeys
};