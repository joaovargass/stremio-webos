var fs = require('fs');
var http = require('http');
var os = require('os');
var path = require('path');
var state = require('./state');
var util = require('./launch-util');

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
    // lstat: a symbolic link is removed itself, never followed into the folder it points to
    try { stat = fs.lstatSync(target); } catch (err) { if (err.code === 'ENOENT') return; throw err; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return fs.unlinkSync(target);
    fs.readdirSync(target).forEach(function(name) { rmTree(path.join(target, name)); });
    fs.rmdirSync(target);
}

function appRoot() {
    // The plain Node host has no APP_PATH: its disposable cache then lives in the system temp folder
    return process.env.APP_PATH || path.join(os.tmpdir(), 'stremio-webos');
}

function cacheRoot() {
    return path.join(appRoot(), 'stremio-cache');
}

function ensureCacheDir(hash) {
    if (!/^[0-9a-f]{40}$/i.test(String(hash))) return console.error('[torrents] Refused a cache folder name that is not a torrent hash');
    try { mkdirAll(path.join(cacheRoot(), hash)); } catch (err) { console.error('[torrents] Could not create the cache folder of ' + state.serviceLog.torrentName(hash) + ': ' + err.message); }
}

function folderTime(target) {
    // Null for an entry removed since the listing (another prune, the torrent server)
    try { return fs.statSync(target).mtimeMs; } catch (_) { return null; }
}

function pruneCache(keep) {
    // An omitted or invalid count removes nothing: slice(undefined) would remove every folder
    if (!Number.isInteger(keep) || keep < 1) return console.warn('[torrents] Cache pruning skipped: the number of folders to keep is not a positive whole number');
    var root = cacheRoot();
    var dirs = [];
    try {
        dirs = fs.readdirSync(root).map(function(name) { return { name: name, at: folderTime(path.join(root, name)) }; }).filter(function(dir) { return dir.at !== null; });
    } catch (_) {
        return;
    }
    dirs.sort(function(a, b) { return b.at - a.at; }).slice(keep).forEach(function(dir) {
        try { rmTree(path.join(root, dir.name)); } catch (err) { console.error('[torrents] Could not remove the old cache folder of ' + state.serviceLog.torrentName(dir.name) + ': ' + err.message); }
    });
}

function readSettingsObject(file) {
    // Anything that is not a JSON object (null, a number, an array) counts as no settings
    var parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function writeFileAtomic(file, text) {
    // Written beside the target and renamed over it: a crash mid-write cannot leave a truncated file
    var temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
}

function seedServerSettings() {
    if (!process.env.APP_PATH) return console.log('[service] No APP_PATH: the streaming server settings file is not seeded');
    var file = path.join(process.env.APP_PATH, 'server-settings.json');
    var settings = readSettingsObject(file);
    if (settings.transcodeHardwareAccel === false) return;
    settings.transcodeHardwareAccel = false;
    try { writeFileAtomic(file, JSON.stringify(settings, null, 4)); } catch (err) { console.error('[service] Could not write the streaming server settings: ' + err.message); }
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
    // Compared as text: the server answers "1" where the profile holds 1, which is no change
    Object.keys(profile).forEach(function(key) { if (String(values[key]) !== String(profile[key])) changes[key] = profile[key]; });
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
        if (size > cap) {
            res.destroy();
            return retry('settings answer too large');
        }
        body += part;
    });
    res.on('error', function() { retry('connection error'); });
    res.on('end', function() { patchFromSettingsBody(body, profile, retry); });
}

function applyTorrentProfile(attempt) {
    var profile = state.tweaks.torrentProfile;
    if (!profile) return;
    attempt = attempt || 1;
    // util.once: a request that fails and also times out schedules one follow-up, not two
    var retry = util.once(function(reason) { torrentProfileRetry(attempt, reason); });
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