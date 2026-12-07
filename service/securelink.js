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

var settings = { gatewayPort: 11483, ports: [11480, 11481, 11482], required: function() { return false; }, timeoutMs: 6000, missMs: 30000 };
var pairings = [];
var routes = {};
var misses = {};
var pairing = null;
var patched = false;

function isLoopback(host) {
    return !host || /^(127\.|localhost$|::1$)/.test(host);
}

function exportKeys() {
    return { pairings: pairings.map(function(p) { return { psk: p.psk.toString('hex'), name: p.name, pairedAt: p.pairedAt }; }) };
}

function restore(saved) {
    // The keys live in memory; the page keeps the copy and hands it back whenever this service has none (it starts empty)
    if (pairings.length || !saved || !Array.isArray(saved.pairings)) return;
    pairings = saved.pairings.filter(function(p) { return p && /^[0-9a-f]{64}$/.test(p.psk); }).map(function(p) {
        var psk = Buffer.from(p.psk, 'hex');
        return { psk: psk, name: String(p.name || '').slice(0, 80), pairedAt: p.pairedAt, keyId: secure.keyIdOf(psk).toString('hex') };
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
        if (misses[host] && Date.now() - misses[host] < settings.missMs) return refuse('computer ' + host + ' has no secure gateway');
        var known = routes[host];
        connectVia(host, port, known ? [known] : pairings, function(err, channel) {
            if (!err) return callback(null, channel);
            // The route learned earlier may be stale, so the next request tries every key again
            delete routes[host];
            if (!known) misses[host] = Date.now();
            callback(err);
        });
    };
}

function init(options) {
    // required(): whether plain requests to a computer are refused
    Object.keys(options).forEach(function(key) { if (options[key] !== undefined) settings[key] = options[key]; });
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

function startPairing(hostsOf, windowMs, pollMs) {
    // Show a new code and, until the window ends, offer it to the gateways found by discovery; the person types it on the computer
    stopPairing();
    var code = String(100000 + crypto.randomInt(900000));
    var busy = false;
    var session = pairing = { code: code, expiresAt: Date.now() + windowMs, timer: null };
    var attempt = function() {
        if (pairing !== session) return;
        if (Date.now() > session.expiresAt) return stopPairing();
        if (busy) return;
        var hosts = hostsOf();
        var index = 0;
        busy = true;
        var step = function() {
            if (pairing !== session || index >= hosts.length) { busy = false; return; }
            secure.connect({ host: hosts[index++], port: settings.gatewayPort, mode: 'pair', pairingCode: code, timeoutMs: settings.timeoutMs }, function(err, channel) {
                if (err || pairing !== session) return step();
                var psk = channel.psk;
                pairings = pairings.filter(function(p) { return p.name !== channel.serverName; }).concat([{ psk: psk, name: channel.serverName, pairedAt: new Date().toISOString(), keyId: secure.keyIdOf(psk).toString('hex') }]);
                routes = {};
                misses = {};
                channel.destroy();
                console.log('[secure] Paired with ' + (channel.serverName || 'a computer'));
                stopPairing();
                busy = false;
            });
        };
        step();
    };
    session.timer = setInterval(attempt, pollMs);
    attempt();
    return { code: code, expiresAt: session.expiresAt };
}

function forget() {
    pairings = [];
    routes = {};
    misses = {};
}

module.exports = { init: init, exportKeys: exportKeys, restore: restore, status: status, startPairing: startPairing, stopPairing: stopPairing, forget: forget, isLoopback: isLoopback };
