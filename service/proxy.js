var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');
var routing = require('./routing');
var torrents = require('./torrents');

function trackStream(res) {
    state.activeStreams++;
    var released = false;
    var release = function() { if (!released) { released = true; state.activeStreams--; } };
    res.on('finish', release);
    res.on('close', release);
}

function sendBody(req, proxy) {
    if (req.readableEnded) return proxy.end();
    req.pipe(proxy);
}

var HOP_BY_HOP = { connection: 1, 'keep-alive': 1, 'proxy-authenticate': 1, 'proxy-authorization': 1, te: 1, trailer: 1, trailers: 1, 'transfer-encoding': 1, upgrade: 1, host: 1, 'proxy-connection': 1 };

function connectionTokens(value) {
    return String(value || '').toLowerCase().split(',').map(function(token) { return token.trim(); }).filter(Boolean);
}

// Drops the fixed hop-by-hop headers and every header the Connection header names (RFC 7230 6.1)
function forwardable(headers) {
    var named = connectionTokens(headers && headers.connection);
    var out = {};
    Object.keys(headers || {}).forEach(function(name) {
        var key = String(name).toLowerCase();
        if (!HOP_BY_HOP[key] && named.indexOf(key) === -1) out[name] = headers[name];
    });
    return out;
}

function upstreamHeaders(reqHeaders, target) {
    var out = forwardable(reqHeaders);
    out.host = target.host || target.hostname;
    return out;
}

function pipeUpstream(proxyRes, res) {
    proxyRes.on('error', function() {
        if (res.headersSent) res.destroy();
    });
    proxyRes.pipe(res);
}

function traceRequest(req, res) {
    var started = Date.now();
    var headersAt = null;
    var writeHead = res.writeHead;
    res.writeHead = function() {
        headersAt = Date.now() - started;
        return writeHead.apply(res, arguments);
    };
    res.on('close', function() {
        var answered = headersAt === null ? 'got no answer' : 'answered ' + res.statusCode + ' after ' + headersAt + ' ms';
        state.serviceLog.detail('conversion', req.url.split('?')[0].slice(0, 70) + ' ' + answered + ', finished after ' + (Date.now() - started) + ' ms');
    });
}

function proxyRequest(req, res, target, source, path, onResponse) {
    var opts = { hostname: target.hostname, port: target.port, path: routing.rewriteLoopback(path || req.url, target, source), method: req.method, headers: upstreamHeaders(req.headers, target) };
    var proxy = http.request(opts, function(proxyRes) {
        if (onResponse) return onResponse(proxyRes);
        res.writeHead(proxyRes.statusCode, forwardable(proxyRes.headers));
        pipeUpstream(proxyRes, res);
    });
    control.attachUpstreamTimeout(proxy, res);
    proxy.on('error', function() {
        if (res.headersSent) return res.destroy();
        res.writeHead(502);
        res.end();
    });
    res.on('close', function() { if (!onResponse && !res.writableEnded) proxy.destroy(); });
    sendBody(req, proxy);
}

function hlsStartSession(req) {
    var match = state.HLS_START_PATH.exec(req.url);
    if (!state.answerSettings.enabled || req.method !== 'GET' || !match) return null;
    return !match[2] || parseInt(match[2], 10) <= (state.answerSettings.hlsStart || {}).segments ? match[1] : null;
}

function shareAnswer(req, res, cache, group, send) {
    var key = req.url + '|' + (req.headers.range || '') + '|' + (req.headers['accept-encoding'] || '');
    if (cache.serve(key, res)) return;
    var refetch = function(waiter) { send(req, waiter); };
    cache.begin(key, group, refetch);
    res.on('close', function() { if (!res.headersSent) cache.abandon(key, refetch); });
    send(req, res, function(proxyRes) { cache.capture(key, proxyRes, res, refetch); });
}

function alternateTranscoder(current, source) {
    var other = net.isLocal(current) ? routing.lanTranscoder(source) : routing.localTranscoder();
    return other && other.host !== current.host ? other : null;
}

function cappedHlsUrl(requestUrl, transcoder) {
    var maxWidth = (state.tweaks.hlsFallback || {}).tvMaxWidth;
    if (!maxWidth || !net.isLocal(transcoder) || !/\/master\.m3u8\?/.test(requestUrl) || !/[?&]forceTranscoding=/.test(requestUrl) || /[?&]maxWidth=/.test(requestUrl)) return requestUrl;
    return requestUrl + '&maxWidth=' + maxWidth;
}

function proxyHls(req, res, transcoder, source, onResponse) {
    var id = (/^\/hlsv2\/([^/?]+)/.exec(req.url) || [])[1];
    var moved = false;
    var moveOn = function(reason) {
        var other = req.method === 'GET' && !moved && !res.headersSent ? alternateTranscoder(transcoder, source) : null;
        if (!other) return false;
        moved = true;
        console.warn('[conversion] Conversion ' + String(id).slice(0, 8) + ' failed on ' + transcoder.host + ' (' + reason + '), continuing on ' + other.host);
        routing.rememberSession(id, other);
        req.url = cappedHlsUrl(req.url, other);
        proxyRequest(req, res, other, source, null, onResponse);
        return true;
    };
    var opts = { hostname: transcoder.hostname, port: transcoder.port, path: routing.rewriteLoopback(cappedHlsUrl(req.url, transcoder), transcoder, source), method: req.method, headers: upstreamHeaders(req.headers, transcoder) };
    var proxy = http.request(opts, function(proxyRes) {
        proxyRes.on('error', function() {
            if (res.headersSent) res.destroy();
        });
        if (proxyRes.statusCode >= 500 && moveOn('HTTP ' + proxyRes.statusCode)) return proxyRes.resume();
        if (onResponse) return onResponse(proxyRes);
        res.writeHead(proxyRes.statusCode, forwardable(proxyRes.headers));
        pipeUpstream(proxyRes, res);
    });
    control.attachUpstreamTimeout(proxy, res);
    proxy.on('error', function(err) {
        if (moveOn(err.code || err.message)) return;
        if (res.headersSent) return res.destroy();
        res.writeHead(502);
        res.end();
    });
    res.on('close', function() { if (!moved && !onResponse && !res.writableEnded) proxy.destroy(); });
    sendBody(req, proxy);
}

function proxyToStreaming(req, res) {
    var source = routing.sourceFor(req.url);
    var hashMatch = state.INFO_HASH.exec(req.url);
    if (hashMatch && state.STREAM_PATH.test(req.url)) torrents.touchTorrent(hashMatch[1].toLowerCase(), source, state.TORRENT_FILE_PATH.test(req.url) ? res : null);
    if (state.TORRENT_FILE_PATH.test(req.url)) {
        trackStream(res);
        var gone = false;
        res.on('close', function() { gone = true; });
        return torrents.seedPeers(state.INFO_HASH.exec(req.url)[1].toLowerCase(), source, function() {
            if (gone) return;
            state.readAhead.handle(req, res, source, function() { proxyRequest(req, res, source, source); });
        });
    }
    if (state.STREAM_PATH.test(req.url)) trackStream(res);
    if (!state.HLS_PATH.test(req.url)) {
        if (state.answerSettings.enabled && req.method === 'GET' && state.META_PATH.test(req.url)) return shareAnswer(req, res, state.metaAnswers, 'meta', function(r, s, onResponse) { proxyRequest(r, s, source, source, null, onResponse); });
        return proxyRequest(req, res, source, source);
    }
    traceRequest(req, res);
    var transcoder = routing.transcoderFor(req, source);
    if (!transcoder) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'no transcoder available' }));
    }
    var session = hlsStartSession(req);
    if (session) return shareAnswer(req, res, state.hlsStartAnswers, session, function(r, s, onResponse) { proxyHls(r, s, transcoder, source, onResponse); });
    proxyHls(req, res, transcoder, source);
}

module.exports = {
    proxyToStreaming: proxyToStreaming,
    proxyRequest: proxyRequest,
    answerJson: function(res, status, body) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    }
};