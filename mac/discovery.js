// LAN discovery responder for the webOS app, run on the computer next to the streaming server.
//
// The TV asks "is a streaming server here?" with a small UDP datagram, sent as an IPv4 broadcast and
// to an IPv6 link-local multicast group, so it finds this computer on any network: a home router,
// a phone hotspot without IPv4, after the router hands out new addresses. This service answers with
// the ports of the streaming server, of the subtitle sync service and of the AI recommendation service, and with
// the addresses of this computer the TV can reach. The answer carries no secret. Only Node built-ins are used.
//
// Env: DISCOVERY_PORT (11479), DISCOVERY_GROUP6 (ff02::114), STREMIO_PORT (11480), SUBSYNC_PORT (11481), AI_PORT (11482), GATEWAY_PORT (11483),
//      DISCOVERY_RATE_MS (1000), DISCOVERY_MAX_REPLY_FACTOR (24)
'use strict';

const { execFileSync } = require('child_process');
const dgram = require('dgram');
const { isIP } = require('net');
const os = require('os');

function envInt(name, fallback, min) {
    const v = parseInt(process.env[name] || String(fallback), 10);
    const floor = min == null ? 0 : min;
    return Number.isFinite(v) && v >= floor ? v : fallback;
}
const PORT = envInt('DISCOVERY_PORT', 11479, 1);
const GROUP6 = process.env.DISCOVERY_GROUP6 || 'ff02::114';
const SERVER_PORT = envInt('STREMIO_PORT', 11480, 1);
const SUBSYNC_PORT = envInt('SUBSYNC_PORT', 11481, 1);
const AI_PORT = envInt('AI_PORT', 11482, 1);
const GATEWAY_PORT = envInt('GATEWAY_PORT', 11483, 1);
const RATE_MS = envInt('DISCOVERY_RATE_MS', 1000, 0);
const MAX_REPLY_FACTOR = envInt('DISCOVERY_MAX_REPLY_FACTOR', 24, 1);
const QUERY = 'stremio-lan?';
const NAME = computerName().slice(0, 64);
const lastReply = new Map();
let lastAnswerLog = 0;

function log(...args) {
    // Timestamped lines for the service log
    console.log(new Date().toISOString(), ...args);
}

function computerName() {
    // macOS keeps the name people gave the computer apart from the host name, which DHCP can set to a bare address
    let name = os.hostname();
    if (process.platform === 'darwin') {
        try {
            name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim() || name;
        } catch (err) {
            log('computer name not read', err.message);
        }
    }
    // An address says nothing the TV does not already know, so the answer carries no name then
    return isIP(name) ? '' : name.replace(/\.local$/, '');
}

function isVirtualIface(name) {
    return /^(lo|awdl|llw|utun|bridge|vmenet|ap|anpi|gif|stf|pktap)\d*$/i.test(name);
}

function reachableAddresses(peer) {
    // Addresses a TV on the asking family can use; skip link-local, virtual, and the other family
    const want6 = String(peer || '').includes(':');
    const found = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
        if (isVirtualIface(name)) continue;
        for (const net of list || []) {
            if (net.internal || /^fe80:/i.test(net.address) || /^169\.254\./.test(net.address)) continue;
            const v6 = net.family === 6 || net.family === 'IPv6';
            if (peer && v6 !== want6) continue;
            found.push({ address: net.address, family: v6 ? 'IPv6' : 'IPv4', interface: name });
        }
    }
    return found;
}

function ipv4PrivateUnicast(host) {
    const p = host.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => n < 0 || n > 255 || !Number.isInteger(n))) return false;
    if (p[0] === 0 || p[0] >= 224) return false;
    if (p[0] === 127 || p[0] === 10) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return p[0] === 172 && p[1] >= 16 && p[1] <= 31;
}

function isPrivateUnicast(addr) {
    const host = String(addr || '').replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (!host.includes(':')) return ipv4PrivateUnicast(host);
    const lower = host.toLowerCase();
    if (lower.startsWith('::ffff:')) return ipv4PrivateUnicast(lower.slice(7));
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || /^fe80:/.test(lower)) return true;
    return false;
}

function rateLimited(addr) {
    const now = Date.now();
    const prev = lastReply.get(addr) || 0;
    if (now - prev < RATE_MS) return true;
    lastReply.set(addr, now);
    if (lastReply.size <= 512) return false;
    const ordered = [...lastReply.entries()].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < lastReply.size - 512; i++) lastReply.delete(ordered[i][0]);
    return false;
}

function replyBody(peer) {
    // Same keys the TV parses; extra addresses drop when the datagram would amplify the query
    const payload = { service: 'stremio-lan', version: 1, name: NAME, port: SERVER_PORT, subsyncPort: SUBSYNC_PORT, aiPort: AI_PORT, gatewayPort: GATEWAY_PORT, addresses: [] };
    const budget = Buffer.byteLength(QUERY) * MAX_REPLY_FACTOR;
    const baseLen = Buffer.byteLength(JSON.stringify(payload));
    let list = reachableAddresses(peer);
    if (!list.length) list = reachableAddresses('');
    for (const addr of list) {
        payload.addresses.push(addr);
        const extra = Buffer.byteLength(JSON.stringify(payload)) - baseLen;
        if (baseLen + extra > budget) {
            payload.addresses.pop();
            break;
        }
    }
    return JSON.stringify(payload);
}

function answer(socket, message, rinfo) {
    // Reply to a query only, straight to the asking TV, once per source per interval
    if (message.toString('utf8') !== QUERY) return;
    if (rateLimited(rinfo.address)) return;
    const body = replyBody(rinfo.address);
    if (Buffer.byteLength(body) > Buffer.byteLength(QUERY) && !isPrivateUnicast(rinfo.address)) return;
    socket.send(body, rinfo.port, rinfo.address, (err) => {
        if (err) log('answer failed', rinfo.address, err.message);
    });
    if (Date.now() - lastAnswerLog < 60000) return;
    lastAnswerLog = Date.now();
    log('answered', rinfo.address);
}

function ifaceIpv6(list) {
    for (const net of list || []) {
        if (net.internal) continue;
        if (net.family === 6 || net.family === 'IPv6') return net.address;
    }
    return null;
}

function joinOnAddress(socket, name, list, prev) {
    const addr = ifaceIpv6(list);
    if (!addr) {
        log('group not joined on', name, prev.message);
        return;
    }
    try {
        socket.addMembership(GROUP6, addr);
    } catch (err) {
        log('group not joined on', name, err.message);
    }
}

function joinOnInterface(socket, name, list) {
    // Zone-id join first; fall back to the interface address when the kernel rejects it
    try {
        socket.addMembership(GROUP6, '::%' + name);
    } catch (err) {
        if (err.code === 'EADDRINUSE') return;
        joinOnAddress(socket, name, list, err);
    }
}

function joinGroup6(socket) {
    // The IPv6 group is joined on every interface with IPv6, since a computer can sit on several networks at once
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
        if (!(list || []).some((net) => !net.internal && (net.family === 6 || net.family === 'IPv6'))) continue;
        joinOnInterface(socket, name, list);
    }
}

function start() {
    // One socket per address family; each keeps working when the other is missing on this network
    const onSockError = (label) => (err) => {
        log(label, err.message);
        if (err.code === 'EADDRINUSE') process.exit(1);
    };
    const udp4 = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp4.on('message', (message, rinfo) => answer(udp4, message, rinfo));
    udp4.on('error', onSockError('IPv4 socket error'));
    udp4.bind(PORT, () => log(`discovery listening on udp4 :${PORT}`));
    const udp6 = dgram.createSocket({ type: 'udp6', reuseAddr: true, ipv6Only: true });
    udp6.on('message', (message, rinfo) => answer(udp6, message, rinfo));
    udp6.on('error', onSockError('IPv6 socket error'));
    udp6.bind(PORT, () => {
        joinGroup6(udp6);
        // Networks come and go (a hotspot, the home router), so new interfaces join the group too
        setInterval(() => joinGroup6(udp6), 60000);
        log(`discovery listening on udp6 :${PORT}, group ${GROUP6}`);
    });
}

start();
