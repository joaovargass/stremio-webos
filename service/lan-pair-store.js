// Device-token file and pairing window for /__tweaks LAN claim.
// Tokens are SHA-256 hashed at rest; the window file is lan-pairing.json.
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var secure = require('./securechannel');
var state = require('./state');

var liveWindow = null;
var devicesCache = null;
var devicesCorrupt = false;
var lastFlushMs = {};
var LAST_USED_FLUSH_MS = 60000;

function servers() {
    return state.tweaks.servers || {};
}

function pairSettings() {
    return servers().secureLink || {};
}

function windowMs() {
    return pairSettings().pairWindowMs || 300000;
}

function windowFailLimit() {
    return pairSettings().pairWindowFailLimit || 10;
}

function dataDir() {
    if (process.env.GATEWAY_DIR) return process.env.GATEWAY_DIR;
    if (process.env.BOMBAFLIX_TWEAKS) return path.dirname(process.env.BOMBAFLIX_TWEAKS);
    return process.env.APP_PATH || __dirname;
}

function devicesPath() {
    return path.join(dataDir(), 'lan-devices.json');
}

function windowPath() {
    return path.join(dataDir(), 'lan-pairing.json');
}

function writePrivate(file, value) {
    var dir = path.dirname(file);
    var temp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    try {
        fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
        fs.renameSync(temp, file);
        fs.chmodSync(file, 0o600);
    } catch (err) {
        try { fs.unlinkSync(temp); } catch (_) {}
        throw err;
    }
}

function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function markCorrupt(reason) {
    devicesCorrupt = true;
    devicesCache = null;
    console.error('[lan-pair] device store unreadable (' + String(reason) + '); claims refused');
}

function loadDevices() {
    if (devicesCorrupt) return null;
    if (devicesCache) return devicesCache;
    try {
        var parsed = JSON.parse(fs.readFileSync(devicesPath(), 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !parsed.devices || typeof parsed.devices !== 'object') {
            markCorrupt('shape');
            return null;
        }
        devicesCache = parsed;
        return devicesCache;
    } catch (err) {
        if (err.code === 'ENOENT') {
            devicesCache = { devices: {} };
            return devicesCache;
        }
        markCorrupt(err.code || (err instanceof SyntaxError ? 'parse' : 'io'));
        return null;
    }
}

function saveDevices(store) {
    if (devicesCorrupt) {
        var err = new Error('unreadable store');
        err.code = 'STORE_UNREADABLE';
        throw err;
    }
    writePrivate(devicesPath(), store);
    devicesCache = store;
}

function rawToken(token) {
    if (!/^[0-9a-f]{64}$/.test(String(token || ''))) return null;
    var raw = Buffer.from(String(token), 'hex');
    return raw.length === 32 ? raw : null;
}

function tokenIdOf(raw) {
    return crypto.createHash('sha256').update(raw).digest().slice(0, 8).toString('hex');
}

function tokenHashOf(raw) {
    return crypto.createHash('sha256').update(raw).digest();
}

function hashesEqual(storedHex, raw) {
    if (!storedHex || typeof storedHex !== 'string') return false;
    var got;
    try { got = Buffer.from(storedHex, 'hex'); } catch (_) { return false; }
    var want = tokenHashOf(raw);
    if (got.length !== want.length) return false;
    return crypto.timingSafeEqual(got, want);
}

function idleExpired(row) {
    var days = (servers().lanPair || {}).idleDays || 0;
    if (!days) return false;
    var last = Date.parse(row.lastUsed || row.pairedAt || '');
    return !isFinite(last) || Date.now() - last > days * 86400000;
}

function randomPairCode() {
    var n = secure.PAIR_CODE_DIGITS;
    for (;;) {
        var out = '';
        while (out.length < n) {
            var byte = crypto.randomBytes(1)[0];
            if (byte >= 250) continue;
            out += String(byte % 10);
        }
        if (out.charAt(0) !== '0') return out;
    }
}

function codesEqual(left, right) {
    var a = Buffer.from(String(left || ''));
    var b = Buffer.from(String(right || ''));
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function windowStat() {
    try { return fs.statSync(windowPath()); } catch (_) { return null; }
}

function persistWindow(window) {
    liveWindow = window;
    writePrivate(windowPath(), {
        code: window.code,
        expiresAt: window.expiresAt,
        attempts: window.attempts,
        lockedUntil: window.lockedUntil || 0,
        consumed: !!window.consumed
    });
    var stat = windowStat();
    if (stat) window.mtimeMs = stat.mtimeMs;
}

function closeWindow() {
    liveWindow = null;
    try { fs.unlinkSync(windowPath()); return; } catch (_) {}
    try {
        writePrivate(windowPath(), { consumed: true, expiresAt: 0, attempts: windowFailLimit() });
    } catch (_) {}
}

function readWindow() {
    var now = Date.now();
    var stat = windowStat();
    if (liveWindow && stat && liveWindow.mtimeMs === stat.mtimeMs && !liveWindow.consumed && isFinite(liveWindow.expiresAt) && now <= liveWindow.expiresAt) {
        return liveWindow;
    }
    if (!stat) {
        liveWindow = null;
        return null;
    }
    var file = readJson(windowPath(), null);
    var expiresAt = Number(file && file.expiresAt);
    if (!file || file.consumed || !secure.pairCodeOk(file.code) || !isFinite(expiresAt) || now > expiresAt) {
        liveWindow = null;
        return null;
    }
    liveWindow = {
        code: String(file.code),
        expiresAt: expiresAt,
        attempts: Number(file.attempts) || 0,
        lockedUntil: Number(file.lockedUntil) || 0,
        consumed: false,
        mtimeMs: stat.mtimeMs
    };
    return liveWindow;
}

function openWindow() {
    var window = {
        code: randomPairCode(),
        expiresAt: Date.now() + windowMs(),
        attempts: 0,
        lockedUntil: 0,
        consumed: false
    };
    persistWindow(window);
    return { code: window.code, expiresAt: window.expiresAt };
}

function noteWindowFail(window) {
    window.attempts++;
    if (window.attempts >= windowFailLimit()) {
        window.lockedUntil = Date.now() + windowMs();
        window.attempts = 0;
    }
    persistWindow(window);
}

function takeWindowFile() {
    var claiming = windowPath() + '.claiming';
    try {
        fs.renameSync(windowPath(), claiming);
    } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
    }
    liveWindow = null;
    try { fs.unlinkSync(claiming); } catch (_) {}
    return true;
}

function cleanDeviceName(name) {
    var text = String(name || '');
    if (typeof text.normalize === 'function') text = text.normalize('NFC');
    // Drop C0, DEL, and format marks that can spoof the paired-device list, then keep 80 code points.
    // U+200C ZWNJ and U+200D ZWJ stay: they join emoji sequences and several scripts need them.
    text = text.replace(/[\u0000-\u001f\u007f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u08e2\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g, '');
    text = Array.from(text).slice(0, 80).join('');
    // Joiners only glue visible characters. Strip them at the edges so a cap
    // cut cannot leave a dangling ZWJ and a joiner-only name cannot look blank.
    text = text.replace(/^[\u200c\u200d]+|[\u200c\u200d]+$/g, '');
    return text || 'Device';
}

function claimDevice(code, name) {
    var window = readWindow();
    if (!window) return { denied: true };
    if (window.lockedUntil && Date.now() < window.lockedUntil) return { denied: true };
    if (window.attempts >= windowFailLimit()) {
        noteWindowFail(window);
        return { denied: true };
    }
    if (!secure.pairCodeOk(code) || !codesEqual(code, window.code)) {
        noteWindowFail(window);
        return { denied: true };
    }
    var loaded = loadDevices();
    if (!loaded) return { error: 'internal' };
    try {
        if (!takeWindowFile()) return { denied: true };
    } catch (_) {
        return { error: 'internal' };
    }
    var raw = crypto.randomBytes(32);
    loaded.devices[tokenIdOf(raw)] = {
        tokenHash: tokenHashOf(raw).toString('hex'),
        name: cleanDeviceName(name),
        pairedAt: new Date().toISOString(),
        lastUsed: new Date().toISOString()
    };
    try {
        saveDevices(loaded);
    } catch (_) {
        return { error: 'internal' };
    }
    return { token: raw.toString('hex') };
}

function matchToken(token) {
    var raw = rawToken(token);
    if (!raw) return false;
    var store = loadDevices();
    if (!store) return false;
    var row = store.devices[tokenIdOf(raw)];
    if (!row || idleExpired(row) || !hashesEqual(row.tokenHash, raw)) return false;
    var id = tokenIdOf(raw);
    var now = Date.now();
    row.lastUsed = new Date().toISOString();
    if (!lastFlushMs[id] || now - lastFlushMs[id] >= LAST_USED_FLUSH_MS) {
        lastFlushMs[id] = now;
        try { saveDevices(store); } catch (_) {}
    }
    return true;
}

function revokeDevice(token) {
    var raw = rawToken(token);
    if (!raw) return false;
    var store = loadDevices();
    if (!store) return false;
    var id = tokenIdOf(raw);
    var row = store.devices[id];
    if (!row || !hashesEqual(row.tokenHash, raw)) return false;
    delete store.devices[id];
    saveDevices(store);
    return true;
}

function forgetAll() {
    devicesCorrupt = false;
    devicesCache = { devices: {} };
    saveDevices(devicesCache);
    closeWindow();
}

module.exports = {
    openWindow: openWindow,
    claimDevice: claimDevice,
    revokeDevice: revokeDevice,
    forgetAll: forgetAll,
    matchToken: matchToken,
    rawToken: rawToken
};
