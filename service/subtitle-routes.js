var https = require('https');
var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');
var util = require('./launch-util');
var subtitles = require('./subtitles');

function subtitleTargets(from) {
    var parsed = url.parse(from);
    if (parsed.protocol !== 'http:' || net.isHomeNetwork(parsed.hostname)) return [from];
    var secure = 'https:' + from.slice(5);
    return (state.tweaks.subtitles || {}).allowHttp ? [secure, from] : [secure];
}

function fetchFile(target, redirects, done) {
    var settings = state.tweaks.subtitles || {};
    var finish = util.once(done);
    if (!control.fetchTargetAllowed(target, true)) return finish(null);
    var parsed = url.parse(target);
    var client = parsed.protocol === 'https:' ? https : http;
    var req = client.get(Object.assign(parsed, { headers: { 'User-Agent': 'Stremio', 'Accept-Encoding': 'gzip' } }), function(res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
            res.resume();
            var next = url.resolve(target, res.headers.location);
            var downgrade = parsed.protocol === 'https:' && url.parse(next).protocol !== 'https:';
            if (downgrade && !settings.allowHttp) return finish(null);
            if (!control.fetchTargetAllowed(next, true)) return finish(null);
            return fetchFile(next, redirects - 1, finish);
        }
        if (res.statusCode !== 200) {
            res.resume();
            return finish(null);
        }
        var parts = [];
        var size = 0;
        res.on('data', function(part) {
            size += part.length;
            if (size > (settings.convertMaxBytes || 4194304)) {
                req.destroy();
                return finish(null);
            }
            parts.push(part);
        });
        res.on('end', function() { finish(Buffer.concat(parts)); });
        res.on('error', function() { finish(null); });
    });
    var deadline = setTimeout(function() {
        req.destroy();
        finish(null);
    }, settings.convertTimeoutMs || 20000);
    req.on('close', function() { clearTimeout(deadline); });
    req.on('error', function() { finish(null); });
}

function convertSubtitles(targets, done) {
    if (!targets.length) return done(null);
    fetchFile(targets[0], 5, function(body) {
        var vtt = null;
        try { vtt = body ? subtitles.toVtt(body) : null; } catch (err) { console.warn('[subtitles] Could not read the subtitle file ' + targets[0].slice(0, 80) + ': ' + err.message); }
        if (vtt) return done(vtt);
        convertSubtitles(targets.slice(1), done);
    });
}

function isOwnConverter(address) {
    var parsed = url.parse(address);
    return parsed.protocol === 'http:' && net.isLocal(parsed) && parsed.port === state.proxyUrl.port && parsed.pathname === '/subtitles.vtt';
}

function originalSubtitle(address) {
    var from = String(address || '');
    while (isOwnConverter(from)) from = String(url.parse(from, true).query.from || '');
    return from;
}

function subtitleVtt(from, done) {
    var cached = state.subtitleCache.filter(function(entry) { return entry.from === from; })[0];
    if (cached) return done(cached.vtt);
    var started = Date.now();
    convertSubtitles(subtitleTargets(from), function(vtt) {
        var took = ' in ' + (Date.now() - started) + ' ms (' + from.slice(0, 80) + ')';
        console.log('[subtitles] ' + (vtt ? 'Converted a subtitle file with ' + (vtt.split('-->').length - 1) + ' lines' + took : 'No readable subtitle file found' + took));
        if (vtt) state.subtitleCache = [{ from: from, vtt: vtt }].concat(state.subtitleCache).slice(0, 6);
        done(vtt);
    });
}

function serveSubtitles(req, res) {
    var from = originalSubtitle(url.parse(req.url, true).query.from);
    if (!/^https?:\/\//i.test(from)) {
        res.writeHead(400);
        return res.end();
    }
    subtitleVtt(from, function(vtt) {
        if (!vtt) {
            res.writeHead(502, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'subtitle unavailable or unreadable' }));
        }
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(vtt);
    });
}

module.exports = {
    originalSubtitle: originalSubtitle,
    subtitleVtt: subtitleVtt,
    serveSubtitles: serveSubtitles
};