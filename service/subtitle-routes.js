var fs = require('fs');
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

function onSubtitleBody(req, res, settings, finish) {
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
}

function onSubtitleResponse(req, res, target, parsed, settings, redirects, finish) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.destroy();
        var next = url.resolve(target, res.headers.location);
        var downgrade = parsed.protocol === 'https:' && url.parse(next).protocol !== 'https:';
        if (downgrade && !settings.allowHttp) return finish(null);
        return fetchFile(next, redirects - 1, finish);
    }
    if (res.statusCode !== 200) {
        req.destroy();
        res.destroy();
        return finish(null);
    }
    onSubtitleBody(req, res, settings, finish);
}

function startSubtitleGet(target, parsed, pin, settings, redirects, finish) {
    var client = parsed.protocol === 'https:' ? https : http;
    var options = Object.assign({}, parsed, {
        headers: { 'User-Agent': 'Stremio', 'Accept-Encoding': 'gzip' },
        lookup: control.pinLookup(pin)
    });
    var req = client.get(options, function(res) {
        onSubtitleResponse(req, res, target, parsed, settings, redirects, finish);
    });
    var deadline = setTimeout(function() {
        req.destroy();
        finish(null);
    }, settings.convertTimeoutMs || 20000);
    req.on('close', function() { clearTimeout(deadline); });
    req.on('error', function() { finish(null); });
}

function fetchFile(target, redirects, done) {
    var settings = state.tweaks.subtitles || {};
    var finish = util.once(done);
    control.withFetchTarget(target, true, function(ok, parsed, pin) {
        if (!ok) return finish(null);
        startSubtitleGet(target, parsed, pin, settings, redirects, finish);
    });
}

function convertSubtitles(targets, done) {
    if (!targets.length) return done(null);
    fetchFile(targets[0], 5, function(body) {
        var vtt = null;
        try { vtt = body ? subtitles.toVtt(body, (state.tweaks.subtitles || {}).convertMaxBytes || 4194304) : null; } catch (err) { console.warn('[subtitles] Could not read the subtitle file ' + targets[0].slice(0, 80) + ': ' + err.message); }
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

var SUBTITLE_CACHE_TTL_MS = 300000;
var SUBTITLE_CACHE_MAX = 6;
var MEMORY_CHECK_MS = 1000;
var CONVERT_CONCURRENCY = 4;
var NEGATIVE_TTL_MS = 5000;
var NEGATIVE_CACHE_MAX = 64;
var memoryCheckedAt = 0;
var memoryLow = false;
var inflight = Object.create(null);
var negative = Object.create(null);
var outbound = 0;

function subtitleCacheBytes(entry) {
    return Buffer.byteLength(entry.vtt || '');
}

function memoryIsLow() {
    var settings = state.tweaks.subtitles || {};
    var every = settings.memoryCheckMs || MEMORY_CHECK_MS;
    if (Date.now() - memoryCheckedAt < every) return memoryLow;
    memoryCheckedAt = Date.now();
    try {
        var match = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
        memoryLow = match ? parseInt(match[1], 10) < (settings.memoryLowKb || 80 * 1024) : false;
    } catch (_) {
        memoryLow = false;
    }
    return memoryLow;
}

function pruneNegative() {
    var settings = state.tweaks.subtitles || {};
    var ttl = settings.negativeTtlMs || NEGATIVE_TTL_MS;
    var max = settings.negativeCacheMax || NEGATIVE_CACHE_MAX;
    var now = Date.now();
    Object.keys(negative).forEach(function(key) {
        if (now - negative[key] >= ttl) delete negative[key];
    });
    var keys = Object.keys(negative);
    if (keys.length <= max) return;
    keys.sort(function(a, b) { return negative[a] - negative[b]; });
    keys.slice(0, keys.length - max).forEach(function(key) { delete negative[key]; });
}

function pruneSubtitleCache() {
    var settings = state.tweaks.subtitles || {};
    var ttl = settings.cacheTtlMs || SUBTITLE_CACHE_TTL_MS;
    var maxBytes = settings.cacheMaxBytes || settings.convertMaxBytes || 4194304;
    var maxEntries = settings.cacheMaxEntries || SUBTITLE_CACHE_MAX;
    var now = Date.now();
    if (memoryIsLow()) {
        state.subtitleCache = [];
        return;
    }
    var bytes = 0;
    var kept = [];
    state.subtitleCache.forEach(function(entry) {
        if (now - (entry.at || 0) >= ttl) return;
        var n = subtitleCacheBytes(entry);
        if (kept.length >= maxEntries || bytes + n > maxBytes) return;
        bytes += n;
        kept.push(entry);
    });
    state.subtitleCache = kept;
}

function finishWaiters(from, vtt, reason) {
    var waiters = inflight[from] || [];
    delete inflight[from];
    waiters.forEach(function(waiter) { waiter(vtt, reason); });
}

function subtitleVtt(from, done) {
    pruneSubtitleCache();
    pruneNegative();
    var cached = state.subtitleCache.filter(function(entry) { return entry.from === from; })[0];
    if (cached) return done(cached.vtt);
    var settings = state.tweaks.subtitles || {};
    var missTtl = settings.negativeTtlMs || NEGATIVE_TTL_MS;
    if (negative[from] && Date.now() - negative[from] < missTtl) return done(null);
    if (inflight[from]) {
        inflight[from].push(done);
        return;
    }
    var maxOut = settings.convertConcurrency || CONVERT_CONCURRENCY;
    if (outbound >= maxOut) return done(null, 'busy');
    inflight[from] = [done];
    outbound++;
    var started = Date.now();
    var settled = false;
    var jobMs = settings.convertJobTimeoutMs || ((settings.convertTimeoutMs || 20000) + 5000);
    var timer = setTimeout(function() {
        if (settled) return;
        settled = true;
        outbound--;
        negative[from] = Date.now();
        pruneNegative();
        finishWaiters(from, null);
    }, jobMs);
    convertSubtitles(subtitleTargets(from), function(vtt) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        outbound--;
        var took = ' in ' + (Date.now() - started) + ' ms (' + from.slice(0, 80) + ')';
        console.log('[subtitles] ' + (vtt ? 'Converted a subtitle file with ' + (vtt.split('-->').length - 1) + ' lines' + took : 'No readable subtitle file found' + took));
        if (vtt) {
            delete negative[from];
            state.subtitleCache = [{ from: from, vtt: vtt, at: Date.now() }].concat(state.subtitleCache);
            pruneSubtitleCache();
        } else {
            negative[from] = Date.now();
            pruneNegative();
        }
        finishWaiters(from, vtt);
    });
}

function serveSubtitles(req, res) {
    if (req.method && req.method !== 'GET') {
        res.writeHead(405);
        return res.end();
    }
    var raw = url.parse(req.url, true).query.from;
    if (typeof raw !== 'string') {
        res.writeHead(400);
        return res.end();
    }
    var from = originalSubtitle(raw);
    if (!/^https?:\/\//i.test(from)) {
        res.writeHead(400);
        return res.end();
    }
    subtitleVtt(from, function(vtt, reason) {
        if (reason === 'busy') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'subtitle fetch busy' }));
        }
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