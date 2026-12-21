// TV side of the quantum-safe link to a computer on the home network (securechannel.js).
//
// Every request this service makes to a streaming service of a computer (ports 11480, 11481, 11482) is carried
// through the secure gateway of that computer instead: http.Agent opens a secure channel to the gateway port and asks
// for the wanted port, so no URL changes anywhere. With `required` on, a computer that is not paired gets no request
// at all, never a plain one. The pairing keys live in this service's memory; the page keeps the copy that survives
// an app update and gives it back (see webos-settings.js).
var crypto = require('crypto');
var http = require('http');
var secure = require('./securechannel');

var settings = { gatewayPort: 11483, ports: [11480, 11481, 11482], required: function() { return false; }, timeoutMs: 6000, missMs: 30000, pairCodeDigits: 10, pairFailLimit: 5, pairWindowFailLimit: 10 };
var MAX_PAIRINGS = 16;
var pairings = [];
var routes = {};
var misses = {};
var pairing = null;
var patched = false;

function isLoopback(host) {
    // Loaded on first use: network-addresses reads state, and state loads this module.
    return require('./network-addresses').isLoopbackHost(host);
}

function exportKeys() {
    return { pairings: pairings.map(function(p) { return { psk: p.psk.toString('hex'), name: p.name, pairedAt: p.pairedAt }; }) };
}

function restore(saved) {
    // The keys live in memory; the page keeps the copy and hands it back whenever this service has none (it starts empty)
    if (pairings.length || !saved || !Array.isArray(saved.pairings)) return;
    pairings = saved.pairings.filter(function(p) { return p && /^[0-9a-f]{64}$/.test(p.psk); }).slice(0, MAX_PAIRINGS).map(function(p) {
        var psk = Buffer.from(p.psk, 'hex');
        return { psk: psk, name: String(p.name || '').slice(0, 80), pairedAt: typeof p.pairedAt === 'string' ? p.pairedAt.slice(0, 40) : '', keyId: secure.keyIdOf(psk).toString('hex') };
    });
    routes = {};
    misses = {};
}

function connectVia(host, port, candidates, callback) {
    // The paired key this computer accepts: the one that worked before, else each key in turn (an unknown key makes the gateway close at once)
    var tried = 0;
    var next = function(lastError) {
        if (tried >= candidates.length) return callback(lastError || new Error('no paired key'));
        var entry = candidates[tried++];
        secure.connect({ host: host, port: settings.gatewayPort, psk: entry.psk, target: port, timeoutMs: settings.timeoutMs }, function(err, channel) {
            if (err) return next(err);
            routes[host] = entry;
            callback(null, channel);
        });
    };
    next(null);
}

function patchAgent() {
    // One patch for every request of this process: loopback and other ports go the normal way
    if (patched) return;
    patched = true;
    var plain = http.Agent.prototype.createConnection;
    http.Agent.prototype.createConnection = function(options, callback) {
        var host = options.hostname || options.host;
        var port = Number(options.port);
        if (isLoopback(host) || settings.ports.indexOf(port) === -1) return plain.apply(this, arguments);
        var refuse = function(message) { process.nextTick(callback, new Error(message)); };
        if (!pairings.length) return settings.required() ? refuse('computer ' + host + ' is not paired') : plain.apply(this, arguments);
        if (misses[host] && Date.now() - misses[host] < settings.missMs) {
            return settings.required() ? refuse('computer ' + host + ' has no secure gateway') : plain.apply(this, arguments);
        }
        var known = routes[host];
        var agent = this;
        var args = arguments;
        connectVia(host, port, known ? [known] : pairings, function(err, channel) {
            if (!err) return callback(null, channel);
            // The route learned earlier may be stale, so the next request tries every key again
            delete routes[host];
            if (!known) misses[host] = Date.now();
            if (!settings.required()) return plain.apply(agent, args);
            callback(err);
        });
    };
}

function init(options) {
    // required(): whether plain requests to a computer are refused
    Object.keys(options).forEach(function(key) { if (options[key] !== undefined) settings[key] = options[key]; });
    settings.pairCodeDigits = secure.PAIR_CODE_DIGITS;
    patchAgent();
}

function status() {
    return {
        paired: pairings.map(function(p) { return { name: p.name, keyId: p.keyId, pairedAt: p.pairedAt }; }),
        pairing: pairing ? { code: pairing.code, expiresAt: pairing.expiresAt } : null,
        required: settings.required()
    };
}

function stopPairing() {
    if (pairing) clearInterval(pairing.timer);
    pairing = null;
}

function uniformDigit(limit, modulus, offset) {
    // Bytes at or above `limit` are redrawn, so every value below `modulus` is equally likely (limit is a multiple of modulus)
    var byte = crypto.randomBytes(1)[0];
    while (byte >= limit) byte = crypto.randomBytes(1)[0];
    return (byte % modulus) + offset;
}

function randomPairCode() {
    // Length is PAIR_CODE_DIGITS in securechannel.js, the same constant the gateway and pair.sh use.
    // The first digit is 1 to 9 (243 = 9 x 27) and the rest 0 to 9 (250 = 10 x 25), so no digit is favoured
    var n = secure.PAIR_CODE_DIGITS;
    var out = String(uniformDigit(243, 9, 1));
    while (out.length < n) out += String(uniformDigit(250, 10, 0));
    return out;
}

function notePairingFail(session, host) {
    if (pairing !== session) return;
    session.fails[host] = (session.fails[host] || 0) + 1;
    session.totalFails++;
    if (session.totalFails >= session.windowFailLimit) stopPairing();
}

function logText(value) {
    // The name comes from the computer: control characters would forge log lines
    return String(value || '').replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 80);
}

function rememberPairing(channel) {
    var psk = channel.psk;
    var name = String(channel.serverName || '').slice(0, 80);
    pairings = pairings.filter(function(p) { return p.name !== name; }).concat([{ psk: psk, name: name, pairedAt: new Date().toISOString(), keyId: secure.keyIdOf(psk).toString('hex') }]).slice(-MAX_PAIRINGS);
    routes = {};
    misses = {};
    channel.destroy();
    console.log('[secure] Paired with ' + (logText(name) || 'a computer'));
    stopPairing();
}

function onPairChannel(session, host, err, channel, step) {
    if (err) {
        notePairingFail(session, host);
        return step();
    }
    if (pairing !== session) {
        // The window ended or restarted while this handshake was in flight: its channel and key are dropped, not kept
        channel.destroy();
        return step();
    }
    if (Date.now() > session.expiresAt) {
        channel.destroy();
        session.busy = false;
        return stopPairing();
    }
    rememberPairing(channel);
    session.busy = false;
}

function pairingStep(session, hosts, index) {
    if (pairing !== session || index >= hosts.length) { session.busy = false; return; }
    var host = hosts[index];
    secure.connect({ host: host, port: settings.gatewayPort, mode: 'pair', pairingCode: session.code, timeoutMs: settings.timeoutMs }, function(err, channel) {
        onPairChannel(session, host, err, channel, function() { pairingStep(session, hosts, index + 1); });
    });
}

function pairingAttempt(session, hostsOf) {
    if (pairing !== session) return;
    if (Date.now() > session.expiresAt) return stopPairing();
    if (session.busy) return;
    var hosts = hostsOf().filter(function(host) { return (session.fails[host] || 0) < session.failLimit; });
    session.busy = true;
    pairingStep(session, hosts, 0);
}

function startPairing(hostsOf, windowMs, pollMs) {
    // Show a new code and, until the window ends, offer it to the gateways found by discovery; the person types it on the computer
    stopPairing();
    var code = randomPairCode();
    var session = pairing = {
        code: code,
        expiresAt: Date.now() + windowMs,
        timer: null,
        fails: {},
        totalFails: 0,
        busy: false,
        failLimit: settings.pairFailLimit || 5,
        windowFailLimit: settings.pairWindowFailLimit || 10
    };
    session.timer = setInterval(function() { pairingAttempt(session, hostsOf); }, pollMs);
    pairingAttempt(session, hostsOf);
    return { code: code, expiresAt: session.expiresAt };
}

function forget() {
    pairings = [];
    routes = {};
    misses = {};
}

module.exports = { init: init, exportKeys: exportKeys, restore: restore, status: status, startPairing: startPairing, stopPairing: stopPairing, forget: forget, isLoopback: isLoopback };
