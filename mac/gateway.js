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
//      GATEWAY_NAME (name sent to the TV at pairing), GATEWAY_PAIR_ATTEMPTS (3)
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const secure = require('./securechannel');

const PORT = parseInt(process.env.GATEWAY_PORT || '11483', 10);
const ALLOWED = (process.env.GATEWAY_PORTS || '11480,11481,11482').split(',').map((p) => parseInt(p, 10));
const DIR = process.env.GATEWAY_DIR || __dirname;
const MAX_PAIR_ATTEMPTS = parseInt(process.env.GATEWAY_PAIR_ATTEMPTS || '3', 10);
const MAX_CONNECTIONS = parseInt(process.env.GATEWAY_MAX_CONNECTIONS || '32', 10);
const PAIRED_MAX = parseInt(process.env.GATEWAY_PAIRED_MAX || '32', 10);
let liveConnections = 0;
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
    const entry = readJson(PAIRED_FILE, {})[keyId.toString('hex')];
    return entry ? Buffer.from(entry.psk, 'hex') : null;
}

function pairingCode() {
    // The window is open while pairing.json holds an unexpired code; a TV waiting to pair offers its code every few seconds
    const window = readJson(PAIRING_FILE, null);
    if (!window || !secure.pairCodeOk(window.code) || Date.now() > window.expiresAt) return null;
    return window.code;
}

function bumpFailedAttempt(addr) {
    // Wrong codes count per source so one LAN host cannot close the window for the TV
    if (!pairingCode()) return;
    const key = String(addr || 'unknown');
    const n = (pairFails.get(key) || 0) + 1;
    if (!pairFails.has(key) && pairFails.size >= 512) pairFails.delete(pairFails.keys().next().value);
    pairFails.set(key, n);
    if (n >= MAX_PAIR_ATTEMPTS) log('pairing attempts exhausted for one source');
}

function trimPaired(paired) {
    const keys = Object.keys(paired);
    if (keys.length <= PAIRED_MAX) return paired;
    keys.sort((a, b) => String(paired[a].pairedAt || '').localeCompare(String(paired[b].pairedAt || '')));
    const kept = {};
    for (const key of keys.slice(keys.length - PAIRED_MAX)) kept[key] = paired[key];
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
    const end = () => { channel.destroy(); local.destroy(); };
    local.on('error', end);
    local.on('close', end);
    channel.on('error', end);
    channel.on('close', end);
    channel.pipe(local);
    local.pipe(channel);
}

function onRaw(raw) {
    raw.on('error', () => { try { raw.destroy(); } catch (_) {} });
    if (liveConnections >= MAX_CONNECTIONS) {
        raw.destroy();
        return;
    }
    liveConnections++;
    raw.once('close', () => { liveConnections = Math.max(0, liveConnections - 1); });
    const onPairFailed = () => withPairingLock(() => bumpFailedAttempt(raw.remoteAddress));
    secure.accept(raw, { lookupPsk, pairingCode, onPair, onPairFailed, allowedPorts: ALLOWED }, forward);
}

net.createServer(onRaw).listen(PORT, () => log(`secure gateway on :${PORT} for ports ${ALLOWED.join(', ')}`));
