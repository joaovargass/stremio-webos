// Quantum-safe gateway between the TV and the streaming services on this computer.
//
// The TV opens an encrypted channel (securechannel.js: X25519 + ML-KEM-768, keyed with a pre-shared key made at
// pairing) to this port and names the local service it wants; the gateway forwards the decrypted bytes to
// 127.0.0.1 on that port only if it is on the allow list. A stranger, or a TV that was never paired, gets no
// reply at all. Only Node built-ins and securechannel.js are used.
//
// Pairing: the TV shows a code of PAIR_CODE_DIGITS digits (securechannel.js); `pair.sh <code>` writes pairing.json,
// which opens a short window. A TV that connects in pairing mode with that code receives a new 256-bit key,
// kept in paired.json (mode 600).
//
// Env: GATEWAY_PORT (11483), GATEWAY_PORTS (11480,11481,11482), GATEWAY_DIR (folder of paired.json and pairing.json),
//      GATEWAY_NAME (name sent to the TV at pairing), GATEWAY_PAIR_ATTEMPTS (3), GATEWAY_PAIR_LOCK_MS (300000),
//      GATEWAY_MAX_CONNECTIONS (32), GATEWAY_MAX_PER_SOURCE (4), GATEWAY_PAIRED_MAX (32), GATEWAY_IDLE_MS (120000), GATEWAY_HANDSHAKE_MS (8000)
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const secure = require('./securechannel');

function envInt(name, fallback, min) {
    const v = parseInt(process.env[name] || String(fallback), 10);
    const floor = min == null ? 0 : min;
    return Number.isFinite(v) && v >= floor ? v : fallback;
}
const PORT = envInt('GATEWAY_PORT', 11483, 1);
const ALLOWED = (process.env.GATEWAY_PORTS || '11480,11481,11482').split(',').map((p) => {
    const v = parseInt(p, 10);
    return Number.isFinite(v) && v >= 1 ? v : 0;
}).filter((p) => p > 0);
const DIR = process.env.GATEWAY_DIR || __dirname;
const MAX_PAIR_ATTEMPTS = envInt('GATEWAY_PAIR_ATTEMPTS', 3, 1);
const PAIR_LOCK_MS = envInt('GATEWAY_PAIR_LOCK_MS', 300000, 1);
const MAX_CONNECTIONS = envInt('GATEWAY_MAX_CONNECTIONS', 32, 1);
const MAX_PER_SOURCE = envInt('GATEWAY_MAX_PER_SOURCE', 4, 1);
const PAIRED_MAX = envInt('GATEWAY_PAIRED_MAX', 32, 1);
const IDLE_MS = envInt('GATEWAY_IDLE_MS', 120000, 0);
const HANDSHAKE_MS = envInt('GATEWAY_HANDSHAKE_MS', 8000, 1);
const PAIRED_FLUSH_MS = envInt('GATEWAY_PAIRED_FLUSH_MS', 60000, 1);
const PSK_HEX = /^[0-9a-f]{64}$/i;
let liveConnections = 0;
const liveBySource = new Map();
const liveKeys = new Set();
const PAIRED_FILE = path.join(DIR, 'paired.json');
const PAIRING_FILE = path.join(DIR, 'pairing.json');
const pairFails = new Map();

function computerName() {
    // The name people gave the computer, as the discovery service reports it; a bare address says nothing, so it is dropped
    let name = os.hostname();
    if (process.platform === 'darwin') {
        try {
            name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim() || name;
        } catch (_) {}
    }
    return net.isIP(name) ? '' : name.replace(/\.local$/, '');
}

const NAME = process.env.GATEWAY_NAME || computerName();

function log(...args) {
    // Timestamped lines for the service log
    console.log(new Date().toISOString(), ...args);
}

function readJson(file, fallback) {
    // A missing or damaged file reads as empty, so nothing is accepted by mistake
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function writePrivate(file, value) {
    // Keys are written next to the target under a unique name and renamed in, readable by this user only
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
        fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(temp, file);
    } catch (err) {
        try { fs.rmSync(temp, { force: true }); } catch (_) {}
        throw err;
    }
}

let pairingBusy = false;

function withPairingLock(fn) {
    // One pairing mutation at a time; handlers stay synchronous because the channel reads the return value
    if (pairingBusy) return null;
    pairingBusy = true;
    try { return fn(); } finally { pairingBusy = false; }
}

function lookupPsk(keyId) {
    const hex = keyId.toString('hex');
    const paired = readJson(PAIRED_FILE, {});
    const entry = paired[hex];
    if (!entry || typeof entry.psk !== 'string' || !PSK_HEX.test(entry.psk)) return null;
    const prev = entry.lastUsed;
    const now = Date.now();
    const prevMs = prev ? Date.parse(prev) : 0;
    entry.lastUsed = new Date(now).toISOString();
    if (!prevMs || now - prevMs >= PAIRED_FLUSH_MS) {
        try { writePrivate(PAIRED_FILE, paired); } catch (_) {}
    }
    return Buffer.from(entry.psk, 'hex');
}

function pairingCode() {
    // The window is open while pairing.json holds an unexpired code; a TV waiting to pair offers its code every few seconds
    const window = readJson(PAIRING_FILE, null);
    if (!window || !secure.pairCodeOk(window.code) || Date.now() > window.expiresAt) return null;
    return window.code;
}

function sweepPairFails() {
    const now = Date.now();
    for (const [key, rec] of pairFails) {
        if (now > rec.until) pairFails.delete(key);
    }
}

function evictFailSlot() {
    sweepPairFails();
    if (pairFails.size < 512) return;
    const now = Date.now();
    for (const [key, rec] of pairFails) {
        if (now <= rec.until && rec.n >= MAX_PAIR_ATTEMPTS) continue;
        pairFails.delete(key);
        return;
    }
    pairFails.delete(pairFails.keys().next().value);
}

function isPairLocked(addr) {
    const key = String(addr || 'unknown');
    const rec = pairFails.get(key);
    if (!rec) return false;
    if (Date.now() > rec.until) {
        pairFails.delete(key);
        return false;
    }
    return rec.n >= MAX_PAIR_ATTEMPTS;
}

function bumpFailedAttempt(addr) {
    // Wrong codes count per source so one LAN host cannot close the window for the TV; the cap locks that source out
    if (!pairingCode()) return;
    const key = String(addr || 'unknown');
    let rec = pairFails.get(key);
    if (!rec || Date.now() > rec.until) rec = { n: 0, until: Date.now() + PAIR_LOCK_MS };
    rec.n += 1;
    rec.until = Date.now() + PAIR_LOCK_MS;
    if (!pairFails.has(key)) evictFailSlot();
    pairFails.set(key, rec);
    if (rec.n >= MAX_PAIR_ATTEMPTS) log('pairing attempts exhausted for one source; locked out');
}

function usedAt(entry) {
    return String((entry && (entry.lastUsed || entry.pairedAt)) || '');
}

function trimPaired(paired) {
    const keys = Object.keys(paired);
    if (keys.length <= PAIRED_MAX) return paired;
    keys.sort((a, b) => usedAt(paired[a]).localeCompare(usedAt(paired[b])));
    const kept = {};
    let drop = keys.length - PAIRED_MAX;
    for (const key of keys) {
        if (drop > 0 && !liveKeys.has(key)) {
            drop -= 1;
            continue;
        }
        kept[key] = paired[key];
    }
    return kept;
}

function makePairedKey() {
    // Re-check the window inside the lock: a second TV with the same code finds it already closed
    if (!pairingCode()) return null;
    const psk = crypto.randomBytes(32);
    const paired = readJson(PAIRED_FILE, {});
    paired[secure.keyIdOf(psk).toString('hex')] = { psk: psk.toString('hex'), pairedAt: new Date().toISOString() };
    writePrivate(PAIRED_FILE, trimPaired(paired));
    fs.rmSync(PAIRING_FILE, { force: true });
    log('a TV was paired');
    return { psk: psk, name: NAME };
}

function onPair() {
    // A correct code makes a new key for this TV and closes the window, so one code pairs one TV
    try {
        return withPairingLock(makePairedKey);
    } catch (err) {
        log('pairing write failed');
        return null;
    }
}

function forward(channel, port) {
    // The channel and the local service are one pipe; either side closing ends both
    const local = net.connect(port, '127.0.0.1');
    const abort = () => { channel.destroy(); local.destroy(); };
    if (IDLE_MS > 0) {
        channel.setTimeout(IDLE_MS, abort);
        local.setTimeout(IDLE_MS, abort);
    }
    local.on('error', abort);
    local.on('close', abort);
    channel.on('error', abort);
    channel.on('close', abort);
    channel.pipe(local);
    local.pipe(channel);
}

function onReady(raw, channel, port) {
    raw.setTimeout(0);
    const hex = raw._keyHex;
    if (hex) {
        liveKeys.add(hex);
        channel.once('close', () => liveKeys.delete(hex));
    }
    forward(channel, port);
}

function onRaw(raw) {
    raw.on('error', () => { try { raw.destroy(); } catch (_) {} });
    const src = String(raw.remoteAddress || 'unknown');
    if (isPairLocked(src) || liveConnections >= MAX_CONNECTIONS || (liveBySource.get(src) || 0) >= MAX_PER_SOURCE) {
        raw.destroy();
        return;
    }
    liveConnections++;
    liveBySource.set(src, (liveBySource.get(src) || 0) + 1);
    raw.once('close', () => {
        liveConnections = Math.max(0, liveConnections - 1);
        const n = (liveBySource.get(src) || 1) - 1;
        if (n <= 0) liveBySource.delete(src);
        else liveBySource.set(src, n);
    });
    raw.setTimeout(HANDSHAKE_MS, () => { raw.destroy(); });
    const lookup = (keyId) => {
        const psk = lookupPsk(keyId);
        if (psk) raw._keyHex = keyId.toString('hex');
        return psk;
    };
    const onPairFailed = () => withPairingLock(() => bumpFailedAttempt(raw.remoteAddress));
    secure.accept(raw, { lookupPsk: lookup, pairingCode, onPair, onPairFailed, allowedPorts: ALLOWED }, (channel, port) => {
        onReady(raw, channel, port);
    });
}

const server = net.createServer(onRaw);
server.on('error', (err) => {
    log(err.code === 'EADDRINUSE' ? `port ${PORT} already in use` : err.message);
    process.exit(1);
});
server.listen(PORT, () => log(`secure gateway on :${PORT} for ports ${ALLOWED.join(', ')}`));
