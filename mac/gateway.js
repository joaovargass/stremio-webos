// Quantum-safe gateway between the TV and the streaming services on this computer.
//
// The TV opens an encrypted channel (securechannel.js: X25519 + ML-KEM-768, keyed with a pre-shared key made at
// pairing) to this port and names the local service it wants; the gateway forwards the decrypted bytes to
// 127.0.0.1 on that port only if it is on the allow list. A stranger, or a TV that was never paired, gets no
// reply at all. Only Node built-ins and securechannel.js are used.
//
// Pairing: the TV shows a 6-digit code; `pair.sh <code>` writes pairing.json, which opens a short window. A TV that
// connects in pairing mode with that code receives a new 256-bit key, kept in paired.json (mode 600).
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
const PAIRED_FILE = path.join(DIR, 'paired.json');
const PAIRING_FILE = path.join(DIR, 'pairing.json');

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
    // Keys are written next to the target and renamed in, readable by this user only
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
}

function lookupPsk(keyId) {
    const entry = readJson(PAIRED_FILE, {})[keyId.toString('hex')];
    return entry ? Buffer.from(entry.psk, 'hex') : null;
}

function pairingCode() {
    // The window is open while pairing.json holds an unexpired code; a TV waiting to pair offers its code every few seconds
    const window = readJson(PAIRING_FILE, null);
    if (!window || !/^\d{6}$/.test(String(window.code)) || Date.now() > window.expiresAt) return null;
    return window.code;
}

function onPairFailed() {
    // Only a wrong code counts as an attempt, so the window closes after a few mistyped codes instead of staying open to guesses
    const window = readJson(PAIRING_FILE, null);
    if (!window) return;
    window.attempts = (window.attempts || 0) + 1;
    if (window.attempts >= MAX_PAIR_ATTEMPTS) {
        fs.rmSync(PAIRING_FILE, { force: true });
        log('pairing window closed after too many wrong codes');
        return;
    }
    writePrivate(PAIRING_FILE, window);
}

function onPair() {
    // A correct code makes a new key for this TV and closes the window, so one code pairs one TV
    const psk = crypto.randomBytes(32);
    const paired = readJson(PAIRED_FILE, {});
    paired[secure.keyIdOf(psk).toString('hex')] = { psk: psk.toString('hex'), pairedAt: new Date().toISOString() };
    writePrivate(PAIRED_FILE, paired);
    fs.rmSync(PAIRING_FILE, { force: true });
    log('a TV was paired');
    return { psk: psk, name: NAME };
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

net.createServer((raw) => {
    secure.accept(raw, { lookupPsk, pairingCode, onPair, onPairFailed, allowedPorts: ALLOWED }, forward);
}).listen(PORT, () => log(`secure gateway on :${PORT} for ports ${ALLOWED.join(', ')}`));
