var fs = require('fs');
var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var util = require('./launch-util');
var routing = require('./routing');
var control = require('./control');

var WARM_CAP = 8;
var warming = {};

function readRange(server, filePath, range, done) {
    var finish = util.once(done);
    var req = http.get({ hostname: server.hostname, port: server.port, path: filePath, headers: { Range: 'bytes=' + range[0] + '-' + range[1] } }, function(res) {
        var total = /\/(\d+)$/.exec(res.headers['content-range'] || '');
        res.on('end', function() { finish(total ? parseInt(total[1], 10) : null); });
        res.resume();
    });
    req.setTimeout((state.tweaks.prewarm || {}).timeoutMs || 120000, function() { req.destroy(); finish(null); });
    req.on('error', function() { finish(null); });
}

function seedPeers(hash, server, done) {
    var boost = state.tweaks.peerBoost || {};
    var key = hash + '@' + server.host;
    var waitTimer = null;
    var finish = util.once(function() {
        if (waitTimer) clearTimeout(waitTimer);
        done();
    });
    if (state.ownServer && net.isLocal(server)) require('./app-cache').ensureCacheDir(hash);
    if (state.seeded[key] || !state.tweaks.trackers || boost.enabled === false) return finish();
    state.seeded[key] = true;
    var sources = state.tweaks.trackers.map(function(t) { return 'tracker:' + t; }).concat(['dht:' + hash]);
    var body = JSON.stringify({ torrent: { infoHash: hash }, peerSearch: Object.assign({ sources: sources }, state.tweaks.peerSearch) });
    waitTimer = setTimeout(finish, boost.waitMs || 500);
    var req = http.request({ hostname: server.hostname, port: server.port, path: '/' + hash + '/create', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, function(res) {
        res.resume();
        finish();
    });
    req.setTimeout((state.tweaks.prewarm || {}).timeoutMs || 120000, function() { req.destroy(); });
    req.on('error', function() { finish(); });
    req.end(body);
}

function touchTorrent(hash, server, res) {
    var key = hash + '@' + server.host;
    var entry = state.touched[key] = state.touched[key] || { hash: hash, server: server, open: 0 };
    entry.at = Date.now();
    if (!res) return;
    entry.played = true;
    entry.open++;
    var released = false;
    var release = function() {
        if (released) return;
        released = true;
        entry.open--;
        entry.at = Date.now();
    };
    res.on('finish', release);
    res.on('close', release);
}

function forgetMirrors(entry) {
    Object.keys(state.mirrors).forEach(function(primaryPath) {
        if (primaryPath.indexOf('/' + entry.hash + '/') === 0) return delete state.mirrors[primaryPath];
        state.mirrors[primaryPath] = state.mirrors[primaryPath].filter(function(m) { return m.hash !== entry.hash || m.server.host !== entry.server.host; });
    });
    Object.keys(state.mirrorChecks).forEach(function(key) { if (key.indexOf(entry.hash) !== -1) delete state.mirrorChecks[key]; });
}

function removeTorrent(entry) {
    delete state.touched[entry.hash + '@' + entry.server.host];
    delete state.seeded[entry.hash + '@' + entry.server.host];
    forgetMirrors(entry);
    var req = http.get({ hostname: entry.server.hostname, port: entry.server.port, path: '/' + entry.hash + '/remove', timeout: 10000 }, function(res) { res.resume(); });
    req.on('timeout', function() { req.destroy(); });
    req.on('error', function() {});
}

function warmTorrent(hash, server, query) {
    var bytes = (state.tweaks.prewarm || {}).warmBytes || 4194304;
    var filePath = '/' + hash + '/' + (parseInt(query.idx, 10) || 0);
    touchTorrent(hash, server, null);
    var fraction = Math.min(Math.max(parseFloat(query.at) || 0, 0), 0.99);
    var key = filePath + '@' + server.host + '@' + fraction;
    if (warming[key] || Object.keys(warming).length >= WARM_CAP) return;
    warming[key] = true;
    var log = function(total) {
        delete warming[key];
        var where = state.serviceLog.torrentName(hash, parseInt(query.idx, 10) || 0) + ' at ' + Math.round(fraction * 100) + '% on ' + server.host;
        console.log('[torrents] ' + (total ? 'Prepared ' + where : 'Could not prepare ' + where + ': the server sent no data in time'));
    };
    seedPeers(hash, server, function() {
        if (!fraction) return readRange(server, filePath, [0, bytes - 1], log);
        readRange(server, filePath, [0, 0], function(total) {
            var from = Math.floor((total || 0) * fraction);
            if (!total) return log(null);
            readRange(server, filePath, [from, Math.min(from + bytes, total) - 1], log);
        });
    });
}

function serveWarm(req, res) {
    if (!control.requirePost(req, res)) return;
    var query = url.parse(req.url, true).query;
    var hash = String(query.hash || '').toLowerCase();
    var valid = /^[0-9a-f]{40}$/.test(hash);
    if (valid && query.lan === '1' && routing.remoteFallback() && !state.routes[hash]) routing.setRoute(hash, routing.remoteFallback());
    var server = routing.sourceFor('/' + hash + '/');
    res.writeHead(valid ? 202 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hash: hash, server: url.format(server) }));
    if (valid) warmTorrent(hash, server, query);
}

function filePathOf(reqUrl) {
    return reqUrl.split('?')[0].toLowerCase();
}

function pushHeadBytes(parts, collected, part, bytes, fileSize, finish, req) {
    if (collected.size >= bytes) return;
    var take = part.length > bytes - collected.size ? part.slice(0, bytes - collected.size) : part;
    collected.size += take.length;
    parts.push(take);
    if (collected.size >= bytes) {
        finish(fileSize, Buffer.concat(parts));
        req.destroy();
    }
}

function readHead(server, filePath, bytes, done) {
    // Calls done(null, null) when the server fails, so a failure is never taken for a different file
    var finish = util.once(done);
    var parts = [];
    var collected = { size: 0 };
    var req = http.get({ hostname: server.hostname, port: server.port, path: filePath, headers: { Range: 'bytes=0-' + (bytes - 1) } }, function(res) {
        var total = /\/(\d+)$/.exec(res.headers['content-range'] || '');
        if (res.statusCode !== 206 || !total) {
            res.resume();
            return finish(null, null);
        }
        var fileSize = parseInt(total[1], 10);
        res.on('data', function(part) { pushHeadBytes(parts, collected, part, bytes, fileSize, finish, req); });
        res.on('end', function() { finish(fileSize, Buffer.concat(parts)); });
        res.on('error', function() { finish(null, null); });
    });
    req.setTimeout((state.tweaks.prewarm || {}).timeoutMs || 120000, function() { req.destroy(); });
    req.on('error', function() { finish(null, null); });
}

function mirrorSettings() {
    return (state.tweaks.readAhead || {}).mirrors || {};
}

function mirrorLimit(server) {
    return net.isLocal(server) ? mirrorSettings().maxOnTv || 1 : mirrorSettings().max || 2;
}

function mirrorsFor(windowPath) {
    if (state.readAhead.config.mergeSources === false) return [];
    var list = state.mirrors[filePathOf(windowPath)] || [];
    list.forEach(function(m) { touchTorrent(m.hash, m.server, null); });
    return list.map(function(m) { return { key: m.path + '@' + m.server.host, hostname: m.server.hostname, port: m.server.port, path: m.path }; });
}

function headsEqual(heads) {
    return !!(heads[0].size && heads[0].size === heads[1].size && heads[0].data.equals(heads[1].data));
}

function takeMirrorSlot(primaryPath, mirrorHash, mirrorPath, mirrorServer) {
    var list = state.mirrors[primaryPath] = state.mirrors[primaryPath] || [];
    if (list.length >= mirrorLimit(mirrorServer)) return false;
    list.push({ hash: mirrorHash, path: mirrorPath, server: mirrorServer });
    return true;
}

function logMirrorCheck(same, used, mirrorHash, mirrorIdx, primaryPath) {
    var names = state.serviceLog.torrentName(mirrorHash, mirrorIdx) + ' and the playing ' + state.serviceLog.torrentName(primaryPath.split('/')[1], primaryPath.split('/')[2]);
    var msg = !same ? 'Different files in ' + names + ': not merged'
        : used ? 'Same file in ' + names + ': both now feed the video'
        : 'Same file in ' + names + ', not used: the video already has its second sources';
    console.log('[torrents] ' + msg);
}

function compareHeads(heads, primaryPath, mirrorHash, mirrorIdx, mirrorPath, mirrorServer) {
    var same = headsEqual(heads);
    var used = same && takeMirrorSlot(primaryPath, mirrorHash, mirrorPath, mirrorServer);
    logMirrorCheck(same, used, mirrorHash, mirrorIdx, primaryPath);
}

function readBothHeads(primaryServer, primaryPath, mirrorServer, mirrorPath, bytes, done) {
    var heads = [];
    var pending = 2;
    var onHead = function(i, size, data) {
        heads[i] = { size: size, data: data || Buffer.alloc(0) };
        if (--pending > 0) return;
        done(heads);
    };
    readHead(primaryServer, primaryPath, bytes, function(size, data) { onHead(0, size, data); });
    readHead(mirrorServer, mirrorPath, bytes, function(size, data) { onHead(1, size, data); });
}

// A failed read says nothing about the files: the pair is not marked as checked, so the next /mirror request compares it again
function forgetFailedCheck(checkKey, mirrorHash, mirrorIdx) {
    delete state.mirrorChecks[checkKey];
    console.log('[torrents] Could not compare ' + state.serviceLog.torrentName(mirrorHash, mirrorIdx) + ': a server sent no data, it will be checked again');
}

function verifyMirror(primaryPath, mirrorHash, mirrorIdx) {
    var mirrorPath = '/' + mirrorHash + '/' + mirrorIdx;
    var checkKey = primaryPath + '|' + mirrorPath;
    var mirrorServer = routing.sourceFor(mirrorPath);
    if (state.mirrorChecks[checkKey] || primaryPath.indexOf('/' + mirrorHash + '/') === 0 || (state.mirrors[primaryPath] || []).length >= mirrorLimit(mirrorServer)) return false;
    state.mirrorChecks[checkKey] = true;
    var primaryServer = routing.sourceFor(primaryPath);
    var bytes = mirrorSettings().verifyBytes || 65536;
    seedPeers(mirrorHash, mirrorServer, function() {
        touchTorrent(mirrorHash, mirrorServer, null);
        readBothHeads(primaryServer, primaryPath, mirrorServer, mirrorPath, bytes, function(heads) {
            if (!heads[0].size || !heads[1].size) return forgetFailedCheck(checkKey, mirrorHash, mirrorIdx);
            compareHeads(heads, primaryPath, mirrorHash, mirrorIdx, mirrorPath, mirrorServer);
        });
    });
    return true;
}

function serveMirror(req, res) {
    if (!control.requirePost(req, res)) return;
    var query = url.parse(req.url, true).query;
    var hash = String(query.hash || '').toLowerCase();
    var other = String(query.with || '').toLowerCase();
    var valid = /^[0-9a-f]{40}$/.test(hash) && /^[0-9a-f]{40}$/.test(other) && hash !== other;
    var primaryPath = '/' + hash + '/' + (parseInt(query.idx, 10) || 0);
    var started = valid && verifyMirror(primaryPath, other, parseInt(query.widx, 10) || 0);
    res.writeHead(valid ? 202 : 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ file: primaryPath, checking: !!started, mirrors: (state.mirrors[primaryPath] || []).map(function(m) { return m.path; }) }));
}

function serveForget(req, res) {
    if (!control.requirePost(req, res)) return;
    var hash = String(url.parse(req.url, true).query.hash || '').toLowerCase();
    if (!hash) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ hash: hash, removed: [] }));
    }
    if (!/^[0-9a-f]{40}$/.test(hash)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ hash: hash, removed: [] }));
    }
    var removed = Object.keys(state.touched).filter(function(key) {
        return state.touched[key].hash === hash && state.touched[key].open === 0;
    }).map(function(key) {
        var entry = state.touched[key];
        removeTorrent(entry);
        console.log('[torrents] Removed ' + state.serviceLog.torrentName(hash) + ' from ' + entry.server.host + ': the source test found it dead');
        return entry.server.host;
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hash: hash, removed: removed }));
}

function expireIdleTouched(played, warmed) {
    if (!played) return;
    Object.keys(state.touched).forEach(function(key) {
        var entry = state.touched[key];
        var limit = entry.played || !warmed ? played : warmed;
        if (entry.open > 0 || Date.now() - entry.at < limit) return;
        removeTorrent(entry);
        console.log('[torrents] Removed ' + state.serviceLog.torrentName(entry.hash) + ' from ' + entry.server.host + ': nothing read it for ' + Math.round(limit / 60000) + ' minutes');
    });
}

function capTouchedMaps() {
    var max = (state.tweaks.servers || {}).touchedMax || 256;
    Object.keys(state.touched).sort(function(a, b) {
        return (state.touched[a].at || 0) - (state.touched[b].at || 0);
    }).forEach(function(key) {
        if (Object.keys(state.touched).length <= max) return;
        var entry = state.touched[key];
        if (!entry || entry.open > 0) return;
        removeTorrent(entry);
    });
}

function removeIdleTorrents() {
    var played = (state.tweaks.servers.idleTorrentMinutes || 0) * 60000;
    var warmed = (state.tweaks.servers.warmIdleMinutes || 0) * 60000;
    expireIdleTouched(played, warmed);
    capTouchedMaps();
}

module.exports = {
    seedPeers: seedPeers,
    touchTorrent: touchTorrent,
    mirrorsFor: mirrorsFor,
    serveWarm: serveWarm,
    serveMirror: serveMirror,
    serveForget: serveForget,
    removeIdleTorrents: removeIdleTorrents
};