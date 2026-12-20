// Host, Origin, peer and device-token policy for /__tweaks.
// Loopback peers keep the current surface. A LAN peer needs bindLan, a home
// address, an allowed Host/Origin, and a hashed device token from lan-pair-store.
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');
var store = require('./lan-pair-store');

var PAIR_LOCK_MS = 300000;
var pairFails = {};

function forbid(res) {
    return control.forbid(res);
}

function listenPort() {
    return String(state.proxyUrl.port);
}

function servers() {
    return state.tweaks.servers || {};
}

function failLimit() {
    return (servers().secureLink || {}).pairFailLimit || 5;
}

function peerAddr(req) {
    return net.normalizeHost(req.socket && req.socket.remoteAddress);
}

function fetchSiteOk(req) {
    var site = req.headers['sec-fetch-site'];
    if (!site) return true;
    return site === 'same-origin' || site === 'none';
}

function pushHost(hosts, hostname, port) {
    hosts.push(net.urlHost(net.normalizeHost(hostname)) + ':' + port);
}

function addPublicOrigin(hosts, origin) {
    var parsed = url.parse(String(origin || ''));
    if (!parsed || !parsed.hostname) return;
    var hostPort = parsed.port ? parsed.port : (parsed.protocol === 'https:' ? '443' : '80');
    pushHost(hosts, parsed.hostname, hostPort);
}

function allowedHosts() {
    var port = listenPort();
    var hosts = ['127.0.0.1:' + port, 'localhost:' + port];
    if (!servers().bindLan) return hosts;
    hosts.push('[::1]:' + port);
    net.tvAddresses().forEach(function(item) {
        pushHost(hosts, item.address, port);
    });
    (servers().publicOrigins || []).forEach(function(origin) {
        addPublicOrigin(hosts, origin);
    });
    return hosts;
}

function bracketHost(host) {
    var end = host.indexOf(']');
    if (end === -1) return '';
    var rest = host.slice(end + 1);
    if (rest.charAt(0) !== ':') return '';
    return net.urlHost(net.normalizeHost(host.slice(1, end))) + ':' + rest.slice(1);
}

function normalizedHostHeader(req) {
    var host = String(req.headers.host || '').toLowerCase();
    if (!host) return '';
    if (host.charAt(0) === '[') return bracketHost(host);
    var idx = host.lastIndexOf(':');
    if (idx === -1) return '';
    return net.normalizeHost(host.slice(0, idx)) + ':' + host.slice(idx + 1);
}

function hostOk(req) {
    return allowedHosts().indexOf(normalizedHostHeader(req)) !== -1;
}

function originOk(req) {
    var origin = req.headers.origin;
    if (!origin) return true;
    origin = String(origin);
    if (origin === 'null' || origin.toLowerCase() === 'null') return false;
    var hosts = allowedHosts();
    var i;
    for (i = 0; i < hosts.length; i++) {
        if (origin === 'http://' + hosts[i]) return true;
    }
    return false;
}

function peerHome(req) {
    return net.isHomeNetwork(peerAddr(req));
}

function tokenFromReq(req) {
    var header = String(req.headers.authorization || '');
    if (!/^Bearer /i.test(header)) return '';
    var token = header.slice(7).trim().toLowerCase();
    return store.rawToken(token) ? token : '';
}

function tokenMatches(token) {
    return store.matchToken(token);
}

function noteFail(req) {
    var addr = peerAddr(req);
    if (!addr) return;
    var rec = pairFails[addr];
    if (!rec || Date.now() > rec.until) rec = pairFails[addr] = { n: 0, until: Date.now() + PAIR_LOCK_MS };
    rec.n++;
    rec.until = Date.now() + PAIR_LOCK_MS;
}

function peerLocked(req) {
    var addr = peerAddr(req);
    var rec = pairFails[addr];
    if (!rec) return false;
    if (Date.now() > rec.until) {
        delete pairFails[addr];
        return false;
    }
    return rec.n >= failLimit();
}

function peerGate(req) {
    var addr = req.socket && req.socket.remoteAddress;
    if (net.isLoopbackPeer(addr)) return true;
    return !!servers().bindLan && net.isHomeNetwork(addr);
}

function tokenGate(req) {
    var addr = req.socket && req.socket.remoteAddress;
    if (net.isLoopbackPeer(addr)) return true;
    if (peerLocked(req)) return false;
    var token = tokenFromReq(req);
    if (tokenMatches(token)) return true;
    if (token) noteFail(req);
    return false;
}

function tweaksAllowed(req, res, postOnly) {
    if (req.method === 'OPTIONS') return forbid(res);
    if (!peerGate(req)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    if (!tokenGate(req)) return forbid(res);
    if (postOnly && req.method !== 'POST') return forbid(res);
    return true;
}

function loopbackOnly(req, res) {
    var addr = req.socket && req.socket.remoteAddress;
    if (!net.isLoopbackPeer(addr)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    return true;
}

function claimAccessOk(req, res) {
    if (req.method !== 'POST') return forbid(res);
    if (!peerGate(req)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    if (peerLocked(req)) return forbid(res);
    return true;
}

function finishClaim(req, res, body) {
    var token = store.claimDevice(body && body.code, body && body.name);
    if (!token) {
        noteFail(req);
        return forbid(res);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: token }));
}

function serveClaim(req, res) {
    if (!claimAccessOk(req, res)) return;
    control.readBody(req, res, function(body) {
        finishClaim(req, res, body);
    });
}

function serveRevoke(req, res) {
    if (req.method !== 'POST') return forbid(res);
    if (!peerGate(req)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    if (!store.revokeDevice(tokenFromReq(req))) return forbid(res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ revoked: true }));
}

module.exports = {
    allowedHosts: allowedHosts,
    hostOk: hostOk,
    originOk: originOk,
    peerHome: peerHome,
    tokenFromReq: tokenFromReq,
    tokenMatches: tokenMatches,
    noteFail: noteFail,
    peerLocked: peerLocked,
    tweaksAllowed: tweaksAllowed,
    loopbackOnly: loopbackOnly,
    openWindow: store.openWindow,
    claimDevice: store.claimDevice,
    revokeDevice: store.revokeDevice,
    forgetAll: store.forgetAll,
    serveClaim: serveClaim,
    serveRevoke: serveRevoke
};
