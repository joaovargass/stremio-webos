var fs = require('fs');
var http = require('http');
var path = require('path');
var state = require('./state');

var HAS_RM_SYNC = typeof fs.rmSync === 'function';

function mkdirAll(dir) {
    try {
        fs.mkdirSync(dir, { recursive: true });
        return;
    } catch (err) {
        if (err.code === 'EEXIST') return;
    }
    var parts = dir.split(path.sep);
    var built = parts[0] === '' ? path.sep : parts[0];
    for (var i = 1; i < parts.length; i++) {
        built = path.join(built, parts[i]);
        try { fs.mkdirSync(built); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
}

function rmTree(target) {
    if (HAS_RM_SYNC) {
        fs.rmSync(target, { recursive: true, force: true });
        return;
    }
    var stat;
    try { stat = fs.statSync(target); } catch (err) { if (err.code === 'ENOENT') return; throw err; }
    if (stat.isFile() || !stat.isDirectory()) return fs.unlinkSync(target);
    fs.readdirSync(target).forEach(function(name) { rmTree(path.join(target, name)); });
    fs.rmdirSync(target);
}

function cacheRoot() {
    return path.join(process.env.APP_PATH, 'stremio-cache');
}

function ensureCacheDir(hash) {
    try { mkdirAll(path.join(cacheRoot(), hash)); } catch (err) { console.error('[torrents] Could not create the cache folder of ' + state.serviceLog.torrentName(hash) + ': ' + err.message); }
}

function pruneCache(keep) {
    var root = cacheRoot();
    var dirs = [];
    try {
        dirs = fs.readdirSync(root).map(function(name) { return { name: name, at: fs.statSync(path.join(root, name)).mtimeMs }; });
    } catch (_) {
        return;
    }
    dirs.sort(function(a, b) { return b.at - a.at; }).slice(keep).forEach(function(dir) {
        try { rmTree(path.join(root, dir.name)); } catch (err) { console.error('[torrents] Could not remove the old cache folder of ' + state.serviceLog.torrentName(dir.name) + ': ' + err.message); }
    });
}

function seedServerSettings() {
    var file = path.join(process.env.APP_PATH, 'server-settings.json');
    var settings = {};
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    if (settings.transcodeHardwareAccel === false) return;
    settings.transcodeHardwareAccel = false;
    try { fs.writeFileSync(file, JSON.stringify(settings, null, 4)); } catch (err) { console.error('[service] Could not write the streaming server settings: ' + err.message); }
}

function postServerSettings(changes, retry) {
    var body = JSON.stringify(changes);
    var req = http.request({ hostname: '127.0.0.1', port: 11470, path: '/settings', method: 'POST', timeout: 10000, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, function(res) {
        res.resume();
        if (res.statusCode !== 200) return retry('HTTP ' + res.statusCode);
        console.log('[service] Set the torrent profile of the TV server: ' + Object.keys(changes).map(function(key) { return key + ' ' + changes[key]; }).join(', '));
    });
    req.on('timeout', function() { req.destroy(new Error('no answer')); });
    req.on('error', function(err) { retry(err.message); });
    req.end(body);
}

function torrentProfileRetry(attempt, reason) {
    if (attempt >= 10) return console.warn('[service] Could not set the torrent profile of the TV server: ' + reason);
    setTimeout(function() { applyTorrentProfile(attempt + 1); }, 5000);
}

function settingsDiff(profile, values) {
    var changes = {};
    Object.keys(profile).forEach(function(key) { if (values[key] !== profile[key]) changes[key] = profile[key]; });
    return changes;
}

function patchFromSettingsBody(body, profile, retry) {
    var values;
    try {
        var parsed = JSON.parse(body);
        values = (parsed && parsed.values) || {};
    } catch (_) { return retry('unreadable settings'); }
    var changes = settingsDiff(profile, values);
    if (!Object.keys(changes).length) return;
    postServerSettings(changes, retry);
}

function readServerSettings(res, profile, retry) {
    var body = '';
    var size = 0;
    var cap = 262144;
    res.setEncoding('utf8');
    res.on('data', function(part) {
        size += part.length;
        if (size <= cap) body += part;
    });
    res.on('error', function() { retry('connection error'); });
    res.on('end', function() { if (size > cap) return retry('settings answer too large'); patchFromSettingsBody(body, profile, retry); });
}

function applyTorrentProfile(attempt) {
    var profile = state.tweaks.torrentProfile;
    if (!profile) return;
    attempt = attempt || 1;
    var retry = function(reason) { torrentProfileRetry(attempt, reason); };
    var req = http.get({ hostname: '127.0.0.1', port: 11470, path: '/settings', timeout: 10000 }, function(res) {
        readServerSettings(res, profile, retry);
    });
    req.on('timeout', function() { req.destroy(new Error('no answer')); });
    req.on('error', function(err) { retry(err.message); });
}

module.exports = {
    cacheRoot: cacheRoot,
    ensureCacheDir: ensureCacheDir,
    pruneCache: pruneCache,
    seedServerSettings: seedServerSettings,
    applyTorrentProfile: applyTorrentProfile
};