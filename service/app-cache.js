var fs = require('fs');
var http = require('http');
var path = require('path');
var state = require('./state');

function cacheRoot() {
    return path.join(process.env.APP_PATH, 'stremio-cache');
}

function ensureCacheDir(hash) {
    try { fs.mkdirSync(path.join(cacheRoot(), hash), { recursive: true }); } catch (err) { console.error('[torrents] Could not create the cache folder of ' + state.serviceLog.torrentName(hash) + ': ' + err.message); }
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
        try { fs.rmSync(path.join(root, dir.name), { recursive: true, force: true }); } catch (err) { console.error('[torrents] Could not remove the old cache folder of ' + state.serviceLog.torrentName(dir.name) + ': ' + err.message); }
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
    try { values = JSON.parse(body).values || {}; } catch (_) { return retry('unreadable settings'); }
    var changes = settingsDiff(profile, values);
    if (!Object.keys(changes).length) return;
    postServerSettings(changes, retry);
}

function readServerSettings(res, profile, retry) {
    var body = '';
    res.setEncoding('utf8');
    res.on('data', function(part) { body += part; });
    res.on('end', function() { patchFromSettingsBody(body, profile, retry); });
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