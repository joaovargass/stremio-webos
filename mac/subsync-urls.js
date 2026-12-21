// Network guard of the subtitle sync service: only loopback, LAN-private, unique-local and announced hosts are fetched.
// Env: SUBSYNC_ALLOWED_HOSTS (comma separated extra hosts)
'use strict';

const os = require('os');
const net = require('net');
const dns = require('dns');

const EXTRA_HOSTS = (process.env.SUBSYNC_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

function hostOf(hostname) {
    return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function ipv4Private(host) {
    // Loopback and RFC1918 only: link-local 169.254/16 is excluded (cloud metadata)
    const p = host.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => n < 0 || n > 255 || !Number.isInteger(n))) return false;
    if (p[0] === 127) return true;
    if (p[0] === 10) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return p[0] === 172 && p[1] >= 16 && p[1] <= 31;
}

function ipv6Allowed(host) {
    if (host === '::1') return true;
    if (/^fe80:/i.test(host) || /^fd00:ec2:/i.test(host)) return false;
    if (host.startsWith('::ffff:')) return ipv4Private(host.slice(7));
    return host.startsWith('fc') || host.startsWith('fd');
}

function announcedHosts() {
    // This computer's addresses, plus extras the TV or installer announced
    const hosts = new Set(EXTRA_HOSTS);
    hosts.add('localhost');
    const hostname = os.hostname().toLowerCase();
    if (hostname && !net.isIP(hostname)) {
        hosts.add(hostname);
        hosts.add(`${hostname.replace(/\.local$/, '')}.local`);
    }
    for (const list of Object.values(os.networkInterfaces())) {
        for (const n of list || []) {
            if (!n.address) continue;
            const addr = n.address.toLowerCase();
            if (/^169\.254\./.test(addr) || /^fe80:/i.test(addr)) continue;
            hosts.add(addr);
        }
    }
    return hosts;
}

function allowedUrl(raw) {
    // http(s) to loopback, LAN-private, unique-local, or an address this service announced
    let parsed;
    try { parsed = new URL(raw); } catch (_) { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = hostOf(parsed.hostname);
    if (!host) return false;
    if (announcedHosts().has(host) || host === 'localhost') return true;
    const kind = net.isIP(host);
    if (kind === 4) return ipv4Private(host);
    if (kind === 6) return ipv6Allowed(host);
    return false;
}

async function pinnedTarget(raw) {
    if (!allowedUrl(raw)) return null;
    const parsed = new URL(raw);
    const host = hostOf(parsed.hostname);
    if (net.isIP(host)) return { href: parsed.href, host };
    const { address } = await dns.promises.lookup(host);
    const probe = address.includes(':') ? `http://[${address}]/` : `http://${address}/`;
    if (!allowedUrl(probe)) return null;
    parsed.hostname = address.includes(':') ? `[${address}]` : address;
    return { href: parsed.href, host };
}

async function fetchPinned(raw, extra, signal, timeoutMs) {
    const pin = await pinnedTarget(raw);
    if (!pin) throw new Error('url not allowed');
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(pin.href, Object.assign({
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error'
    }, extra || {}));
}

module.exports = { allowedUrl, pinnedTarget, fetchPinned };
