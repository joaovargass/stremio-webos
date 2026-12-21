// Host, Origin, peer and device-token policy for /__tweaks.
// Loopback trust needs a loopback peer, a loopback Host, no forwarded
// headers, and Origin absent or loopback. A LAN peer needs bindLan, a home
// address, an allowed Host/Origin, and a hashed device token from lan-pair-store.
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var store = require('./lan-pair-store');
var hostNames = require('./lan-pair-host');

var PAIR_LOCK_MS = 300000;
var PAIR_FAILS_MAX = 256;
var pairFails = {};

function reply(res, code, body) {
    if (res.headersSent) return false;
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
    return false;
}

function forbid(res) {
    return reply(res, 403, { error: 'forbidden' });
}

function internalError(res) {
    return reply(res, 500, { error: 'internal error' });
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

function headerCount(req, name) {
    var raw = req.rawHeaders;
    var want = String(name).toLowerCase();
    if (!raw || !raw.length) return req.headers[want] ? 1 : 0;
    var n = 0;
    var i;
    for (i = 0; i < raw.length; i += 2) {
        if (String(raw[i]).toLowerCase() === want) n++;
    }
    return n;
}

function defaultPort(protocol) {
    return protocol === 'https:' ? '443' : '80';
}

function originString(protocol, hostname, port) {
    var host = net.urlHost(net.normalizeHost(hostname));
    var portText = String(port || '');
    if (!portText || portText === defaultPort(protocol)) return protocol + '//' + host;
    return protocol + '//' + host + ':' + portText;
}

function addPublicOrigin(hosts, origins, origin) {
    var parsed = url.parse(String(origin || ''));
    if (!parsed || !parsed.hostname || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return;
    var port = String(parsed.port || defaultPort(parsed.protocol));
    var host = net.urlHost(net.normalizeHost(parsed.hostname)).toLowerCase();
    var withPort = host + ':' + port;
    if (hosts.indexOf(withPort) === -1) hosts.push(withPort);
    if ((port === '80' || port === '443') && hosts.indexOf(host) === -1) hosts.push(host);
    var serialized = originString(parsed.protocol, parsed.hostname, port);
    if (origins.indexOf(serialized) === -1) origins.push(serialized);
    var explicit = parsed.protocol + '//' + host + ':' + port;
    if (origins.indexOf(explicit) === -1) origins.push(explicit);
}

function allowedLists() {
    var port = listenPort();
    var hosts = ['127.0.0.1:' + port, 'localhost:' + port, '[::1]:' + port];
    var origins = ['http://127.0.0.1:' + port, 'http://localhost:' + port, 'http://[::1]:' + port];
    if (!servers().bindLan) return { hosts: hosts, origins: origins };
    // bindLan is the explicit plain-HTTP LAN pairing design until TLS exists.
    net.tvAddresses().forEach(function(item) {
        var host = net.urlHost(net.normalizeHost(item.address)) + ':' + port;
        hosts.push(host);
        origins.push('http://' + host);
    });
    (servers().publicOrigins || []).forEach(function(origin) {
        addPublicOrigin(hosts, origins, origin);
    });
    return { hosts: hosts, origins: origins };
}

function allowedHosts() {
    return allowedLists().hosts;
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
    if (!host || host.indexOf('%') !== -1) return '';
    if (host.charAt(0) === '[') return bracketHost(host);
    var idx = host.lastIndexOf(':');
    if (idx === -1) return host;
    return net.normalizeHost(host.slice(0, idx)) + ':' + host.slice(idx + 1);
}

function hostOk(req) {
    if (headerCount(req, 'host') !== 1) return false;
    var normalized = normalizedHostHeader(req);
    if (!normalized) return false;
    if (allowedHosts().indexOf(normalized) !== -1) return true;
    return hostNames.extraHostOk(req, normalized, servers().bindLan);
}

function hasProxyHeaders(req) {
    if (headerCount(req, 'forwarded') || headerCount(req, 'x-real-ip')) return true;
    var raw = req.rawHeaders;
    var i;
    if (raw && raw.length) {
        for (i = 0; i < raw.length; i += 2) {
            if (String(raw[i]).toLowerCase().indexOf('x-forwarded-') === 0) return true;
        }
        return false;
    }
    return Object.keys(req.headers || {}).some(function(key) {
        return String(key).toLowerCase().indexOf('x-forwarded-') === 0;
    });
}

function loopbackHostOk(req) {
    if (headerCount(req, 'host') !== 1) return false;
    var port = listenPort();
    var host = normalizedHostHeader(req);
    return host === '127.0.0.1:' + port || host === 'localhost:' + port || host === '[::1]:' + port;
}

function loopbackOriginOk(req) {
    var origin = req.headers.origin;
    if (!origin) return true;
    origin = String(origin);
    if (origin.toLowerCase() === 'null') return false;
    var port = listenPort();
    return origin === 'http://127.0.0.1:' + port || origin === 'http://localhost:' + port || origin === 'http://[::1]:' + port;
}

function trustedLocal(req) {
    return net.isLoopbackPeer(req.socket && req.socket.remoteAddress) && loopbackHostOk(req) && !hasProxyHeaders(req) && loopbackOriginOk(req);
}

function pairHeaderOk(req) {
    return headerCount(req, 'x-lan-pair') === 1 && String(req.headers['x-lan-pair']) === '1';
}

function tokenTransportOk(req) {
    if (trustedLocal(req)) return true;
    // A loopback peer may present a device token even when Host, Origin or forwarded headers deny loopback trust.
    if (net.isLoopbackPeer(req.socket && req.socket.remoteAddress)) return true;
    if (!servers().bindLan) return false;
    var origin = String(req.headers.origin || '');
    if (!origin) return true;
    return origin.indexOf('http://') === 0 || origin.indexOf('https://') === 0;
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

function absentOriginAllowed(req) {
    var token = tokenFromReq(req);
    if (token && tokenMatches(token)) return true;
    var method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD') return trustedLocal(req);
    // A mutating request with no Origin must carry the custom header, which a cross-site form cannot set.
    return trustedLocal(req) && pairHeaderOk(req);
}

function originOk(req) {
    var origin = req.headers.origin;
    if (!origin) return absentOriginAllowed(req);
    origin = String(origin);
    if (origin === 'null' || origin.toLowerCase() === 'null') return false;
    return allowedLists().origins.indexOf(origin) !== -1;
}

function peerHome(req) {
    return net.isHomeNetwork(peerAddr(req));
}

function pruneFails(now) {
    var keys = Object.keys(pairFails);
    var i;
    for (i = 0; i < keys.length; i++) {
        if (now > pairFails[keys[i]].until) delete pairFails[keys[i]];
    }
    keys = Object.keys(pairFails);
    if (keys.length <= PAIR_FAILS_MAX) return;
    keys.sort(function(a, b) { return pairFails[a].until - pairFails[b].until; });
    for (i = 0; i < keys.length - PAIR_FAILS_MAX; i++) delete pairFails[keys[i]];
}

function noteFail(req) {
    if (trustedLocal(req)) return;
    var addr = peerAddr(req);
    if (!addr) return;
    var now = Date.now();
    pruneFails(now);
    var rec = pairFails[addr];
    if (!rec || now > rec.until) rec = pairFails[addr] = { n: 0, until: now + PAIR_LOCK_MS };
    rec.n++;
    rec.until = now + PAIR_LOCK_MS;
    pruneFails(now);
}

function peerLocked(req) {
    pruneFails(Date.now());
    var rec = pairFails[peerAddr(req)];
    return !!(rec && rec.n >= failLimit());
}

function peerGate(req) {
    if (trustedLocal(req)) return true;
    var addr = req.socket && req.socket.remoteAddress;
    // A loopback peer that is not trustedLocal still reaches Host, Origin and token checks.
    if (net.isLoopbackPeer(addr)) return true;
    return !!servers().bindLan && net.isHomeNetwork(addr);
}

function tokenGate(req) {
    if (trustedLocal(req)) return true;
    if (!tokenTransportOk(req)) return false;
    var token = tokenFromReq(req);
    if (token && tokenMatches(token)) return true;
    if (peerLocked(req)) return false;
    if (token) noteFail(req);
    return false;
}

function tweaksAllowed(req, res, getOk) {
    if (req.method === 'OPTIONS') return forbid(res);
    if (!peerGate(req)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    if (!tokenGate(req)) return forbid(res);
    if (!getOk && req.method !== 'POST') return forbid(res);
    return true;
}

function loopbackOnly(req, res) {
    if (!trustedLocal(req)) return forbid(res);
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
    if (!tokenTransportOk(req)) return forbid(res);
    if (peerLocked(req)) return forbid(res);
    return true;
}

function readJsonBody(req, res, callback, maxBytes) {
    var chunks = [];
    var size = 0;
    var done = false;
    var limit = maxBytes || servers().bodyMaxBytes || 262144;
    function finish(text) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (text === undefined) return;
        if (!text) return callback({});
        try { callback(JSON.parse(text)); } catch (_) {
            reply(res, 400, { error: 'invalid json' });
        }
    }
    var timer = setTimeout(function() {
        reply(res, 408, { error: 'request timeout' });
        req.destroy();
        finish();
    }, servers().bodyTimeoutMs || 30000);
    req.on('data', function(chunk) {
        size += chunk.length;
        if (done) return;
        if (size > limit) {
            reply(res, 413, { error: 'payload too large' });
            req.destroy();
            finish();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', function() { if (!done) finish(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', function() { finish(); });
}

function finishClaim(req, res, body) {
    var result;
    try {
        result = store.claimDevice(body && body.code, body && body.name);
    } catch (_) {
        return internalError(res);
    }
    if (result && result.token) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(JSON.stringify({ token: result.token }));
    }
    if (result && result.error) return internalError(res);
    noteFail(req);
    return forbid(res);
}

function serveClaim(req, res) {
    if (!claimAccessOk(req, res)) return;
    readJsonBody(req, res, function(body) {
        finishClaim(req, res, body);
    }, servers().claimMaxBytes || 1024);
}

function serveRevoke(req, res) {
    if (req.method !== 'POST') return forbid(res);
    if (!peerGate(req)) return forbid(res);
    if (!hostOk(req)) return forbid(res);
    if (!originOk(req)) return forbid(res);
    if (!fetchSiteOk(req)) return forbid(res);
    if (!tokenTransportOk(req)) return forbid(res);
    if (peerLocked(req)) return forbid(res);
    try {
        var token = tokenFromReq(req);
        if (!store.revokeDevice(token)) {
            if (token) noteFail(req);
            return forbid(res);
        }
    } catch (_) {
        return internalError(res);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ revoked: true }));
}

module.exports = {
    allowedHosts: allowedHosts,
    hostOk: hostOk,
    originOk: originOk,
    trustedLocal: trustedLocal,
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
