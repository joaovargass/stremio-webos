var fs = require('fs');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');
var routing = require('./routing');
var proxy = require('./proxy');
var embedSubs = require('./embedsubs');
var subsync = require('./subsync');
var subtitleRoutes = require('./subtitle-routes');

// A repeated query parameter (?media=a&media=b) parses to an array: only a single string value is accepted
function repeatedName(query, names) {
    for (var i = 0; i < names.length; i++) {
        if (Array.isArray(query[names[i]])) return names[i];
    }
    return null;
}

function singleValues(query, names) {
    names.forEach(function(name) {
        if (typeof query[name] !== 'string') query[name] = '';
    });
    return query;
}

function subsyncServer(source) {
    var transcoder = routing.lanTranscoder(source);
    if (!transcoder || net.isLocal(transcoder)) return null;
    var info = state.serverInfo[url.format(transcoder)] || {};
    return url.parse('http://' + net.urlHost(transcoder.hostname) + ':' + (info.subsyncPort || state.tweaks.servers.subsyncPort) + '/');
}

function syncOnTv(query, source, done) {
    var settings = (state.tweaks.subtitles || {}).tvSync || {};
    var windowS = settings.windowS > 0 ? settings.windowS : 240;
    var key = query.media + '|' + query.sub + '|' + Math.floor(query.at / windowS);
    if (state.syncResults[key]) return done(null, Object.assign({ cached: true }, state.syncResults[key]));
    var from = subtitleRoutes.originalSubtitle(query.sub);
    var reader = url.parse(state.candidates.filter(function(c) { return net.isLocal(url.parse(c)); })[0] || 'http://127.0.0.1:11470/');
    var media = routing.rewriteLoopback(String(query.media), reader, source);
    var run = function() {
        return new Promise(function(resolve) { subtitleRoutes.subtitleVtt(from, resolve); }).then(function(vtt) {
            if (!vtt) throw new Error('subtitle unavailable or unreadable');
            return subsync.sync(Object.assign({ ffmpeg: process.env.FFMPEG_BIN, media: media, subtitle: vtt, at: query.at }, settings));
        }).then(function(result) {
            Object.keys(state.syncResults).slice(0, -20).forEach(function(old) { delete state.syncResults[old]; });
            state.syncResults[key] = result;
            console.log('[subtitles] Measured the subtitle delay on the TV: ' + result.offsetMs + ' ms at ' + Math.round(result.confidence * 100) + '% confidence, speed ratio ' + result.scale + ', ' + result.cues + ' lines over ' + result.audioS + ' s of audio, halves ' + result.disagreementMs + ' ms apart, peak prominence ' + result.prominence);
            done(null, result);
        }, function(err) {
            console.warn('[subtitles] Could not measure the subtitle delay on the TV: ' + err.message);
            done(err);
        });
    };
    state.syncQueue = state.syncQueue.then(run, run).catch(function(err) {
        console.warn('[subtitles] Subtitle sync queue recovered: ' + (err && err.message));
    });
}

function serveSubsync(req, res) {
    if (req.method && req.method !== 'POST') return proxy.answerJson(res, 405, { error: 'POST required' });
    var source = routing.sourceFor(req.url);
    var parsed = url.parse(req.url, true).query;
    if (repeatedName(parsed, ['media', 'sub', 'at'])) return proxy.answerJson(res, 400, { error: 'media, sub and at must be single values' });
    var query = singleValues(parsed, ['media', 'sub', 'at']);
    query.at = parseFloat(query.at || '0');
    var lan = subsyncServer(source);
    var askLan = function(status, error) {
        if (!lan) return proxy.answerJson(res, status, { error: error });
        proxy.proxyRequest(req, res, lan, source, req.url.replace('/__tweaks/subsync', '/sync'));
    };
    var subs = state.tweaks.subtitles || {};
    if (!query.media || !query.sub) return proxy.answerJson(res, 400, { error: 'media and sub are required' });
    if (!isFinite(query.at) || query.at < 0) return proxy.answerJson(res, 400, { error: 'at is invalid' });
    control.withFetchTarget(query.media, false, function(ok) {
        if (!ok) return proxy.answerJson(res, 400, { error: 'media host is not allowed' });
        if (subs.syncOnTv === false || !fs.existsSync(process.env.FFMPEG_BIN)) return askLan(503, 'no sync available');
        var depthMax = ((subs.tvSync || {}).queueMax) || 8;
        if ((state.syncQueueDepth || 0) >= depthMax) return proxy.answerJson(res, 503, { error: 'sync busy' });
        state.syncQueueDepth = (state.syncQueueDepth || 0) + 1;
        syncOnTv(query, source, function(err, result) {
            state.syncQueueDepth = Math.max(0, (state.syncQueueDepth || 1) - 1);
            if (res.destroyed || res.finished || res.writableEnded) return;
            if (err) return askLan(500, err.message);
            if (result.confidence >= (subs.syncMinConfidence || 0.5) || !lan) return proxy.answerJson(res, 200, result);
            console.log('[subtitles] The TV is unsure of the subtitle delay (' + Math.round(result.confidence * 100) + '% confidence), asking the computer');
            askLan(200);
        });
    });
}

function serveEmbeddedSubs(req, res) {
    if (req.method && req.method !== 'POST') return proxy.answerJson(res, 405, { error: 'POST required' });
    var parsed = url.parse(req.url, true).query;
    if (repeatedName(parsed, ['media', 'track', 'from', 'to'])) return proxy.answerJson(res, 400, { error: 'media, track, from and to must be single values' });
    var query = singleValues(parsed, ['media', 'track', 'from', 'to']);
    var track = parseInt(query.track, 10);
    var fromMs = parseFloat(query.from);
    var toMs = parseFloat(query.to);
    if (!/^https?:\/\//i.test(query.media) || !(track >= 0) || !isFinite(fromMs) || !isFinite(toMs) || toMs <= fromMs) return proxy.answerJson(res, 400, { error: 'media, track, from and to are required' });
    control.withFetchTarget(query.media, false, function(ok) {
        if (!ok) return proxy.answerJson(res, 400, { error: 'media host is not allowed' });
        readEmbeddedSubs(req, res, query);
    });
}

function readEmbeddedSubs(req, res, query) {
    var track = parseInt(query.track, 10);
    var fromMs = parseFloat(query.from);
    var toMs = parseFloat(query.to);
    var source = routing.sourceFor(req.url);
    var reader = url.parse(state.candidates.filter(function(c) { return net.isLocal(url.parse(c)); })[0] || 'http://127.0.0.1:11470/');
    var media = routing.rewriteLoopback(String(query.media), reader, source);
    var mediaPath = url.parse(String(query.media)).pathname;
    embedSubs.read({ media: media, track: track, fromMs: fromMs, toMs: toMs, timeoutMs: ((state.tweaks.subtitles || {}).embedded || {}).timeoutMs, held: function() { return state.readAhead.held(mediaPath); } }).then(function(result) {
        proxy.answerJson(res, 200, result);
    }, function(err) {
        if (err.permanent) console.warn('[subtitles] Embedded track ' + (track + 1) + ' cannot be read by the TV: ' + err.message);
        proxy.answerJson(res, err.permanent ? 422 : 503, { error: err.message, permanent: !!err.permanent });
    });
}

module.exports = {
    subsyncServer: subsyncServer,
    serveSubsync: serveSubsync,
    serveEmbeddedSubs: serveEmbeddedSubs
};