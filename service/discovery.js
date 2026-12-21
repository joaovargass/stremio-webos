var dgram = require('dgram');
var nodeNet = require('net');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
function servers() { return require('./servers'); }

var DISCOVERY_ANSWER_CAP = 64;
var DISCOVERY_SOURCE_CAP = 8;
var DISCOVERY_ADDRESS_CAP = 16;
var DISCOVERY_PROBE_CAP = 64;

function discoveryPort(body) {
    var raw = String(body.port);
    if (!/^\d{1,5}$/.test(raw)) return null;
    var port = parseInt(raw, 10);
    if (port < 1 || port > 65535) return null;
    return port;
}

function discoveryName(name) {
    return typeof name === 'string' ? name.slice(0, 64) : null;
}

function discoveryHost(address) {
    var host = net.normalizeHost(String(address || '').trim());
    if (!host || nodeNet.isIP(host) === 0) return null;
    return host;
}

function onNetworkChange() {
    var key = net.networkKey();
    if (key === state.lastNetwork) return;
    if (state.lastNetwork !== null) console.log('[network] The TV joined another network (' + (key || 'no address') + '), looking for streaming servers again');
    state.lastNetwork = key;
    state.lastScan = 0;
    state.lastSubnetScan = 0;
    Object.keys(state.discovered).forEach(function(found) { state.serverStatus[found] = false; });
}

// sourcesOnly: the hosts that sent the answer, without the addresses it claims (used for pairing targets)
function answerUrls(answer, sourcesOnly) {
    var port = discoveryPort(answer.body);
    if (!port) return [];
    var listed = sourcesOnly || !Array.isArray(answer.body.addresses) ? [] : answer.body.addresses.slice(0, DISCOVERY_ADDRESS_CAP);
    var hosts = answer.from.concat(listed.map(function(a) { return a && a.address; }));
    return hosts.filter(function(host, i) {
        return discoveryHost(host) && !/^fe80:/i.test(host) && hosts.indexOf(host) === i;
    }).map(function(host) { return 'http://' + net.urlHost(host) + ':' + port + '/'; });
}

function adoptAnswers(answers, discover) {
    var probes = 0;
    answers.forEach(function(answer) {
        var urls = answerUrls(answer).slice(0, Math.max(0, DISCOVERY_PROBE_CAP - probes));
        probes += urls.length;
        var results = urls.map(function() { return null; });
        var settle = function() {
            if (results.indexOf(null) !== -1) return;
            var best = urls.filter(function(u, i) { return results[i]; })[0];
            if (best) servers().adoptServer(best, { subsyncPort: discoveryPort({ port: answer.body.subsyncPort }), aiPort: discoveryPort({ port: answer.body.aiPort }), name: discoveryName(answer.body.name) });
        };
        urls.forEach(function(candidate, i) {
            servers().probe(candidate, function(ok) {
                results[i] = ok ? 1 : 0;
                settle();
            }, discover.probeTimeoutMs);
        });
    });
}

function askLan(discover, done) {
    var answers = {};
    var sockets = [];
    var onAnswer = function(message, rinfo) {
        var body = null;
        try { body = JSON.parse(message.toString('utf8')); } catch (_) { return; }
        if (!body || body.service !== 'stremio-lan' || !discoveryPort(body)) return;
        if (Object.keys(answers).length >= DISCOVERY_ANSWER_CAP) return;
        var key = body.name + '|' + body.port;
        var answer = answers[key] = answers[key] || { body: body, from: [] };
        if (answer.from.length >= DISCOVERY_SOURCE_CAP) return;
        if (answer.from.indexOf(rinfo.address) === -1) answer.from.push(rinfo.address);
    };
    var open = function(type, send) {
        var socket = dgram.createSocket(type === 'udp6' ? { type: 'udp6', ipv6Only: true } : 'udp4');
        sockets.push(socket);
        socket.on('message', onAnswer);
        socket.on('error', function(err) { console.warn('[network] Looking for streaming servers over ' + (type === 'udp6' ? 'IPv6' : 'IPv4') + ' failed: ' + err.message); });
        socket.bind(0, function() { send(socket); });
    };
    var query = Buffer.from(discover.query);
    if (net.tvAddress('IPv4')) open('udp4', function(socket) {
        socket.setBroadcast(true);
        socket.send(query, discover.queryPort, '255.255.255.255', function() {});
    });
    var v6 = net.tvAddresses().filter(function(a) { return a.family === 'IPv6'; });
    if (v6.length) open('udp6', function(socket) {
        v6.map(function(a) { return a.interface; }).filter(function(name, i, all) { return all.indexOf(name) === i; }).forEach(function(name) {
            socket.send(query, discover.queryPort, discover.group6 + '%' + name, function() {});
        });
    });
    setTimeout(function() {
        sockets.forEach(function(socket) { try { socket.close(); } catch (_) {} });
        done(Object.keys(answers).map(function(key) { return answers[key]; }));
    }, discover.answerWaitMs);
}

function rememberGateways(answers) {
    var found = [];
    answers.forEach(function(answer) {
        if (!answer.body.gatewayPort) return;
        answerUrls(answer).forEach(function(candidate) {
            var host = url.parse(candidate).hostname;
            if (net.isHomeNetwork(host)) found.push(host);
        });
    });
    state.gatewayHosts.length = 0;
    found.filter(function(host, i) { return found.indexOf(host) === i; }).forEach(function(host) { state.gatewayHosts.push(host); });
}

function gatewaysForPairing() {
    var discover = state.tweaks.servers.discover || {};
    if (Date.now() - state.lastGatewayAsk > 5000 && net.lanAllowed()) {
        state.lastGatewayAsk = Date.now();
        askLan(discover, rememberGateways);
    }
    return state.gatewayHosts;
}

function scanSubnet(own, discover, done) {
    var prefix = own.split('.').slice(0, 3).join('.');
    var hosts = [];
    for (var i = 1; i < 255; i++) hosts.push(prefix + '.' + i);
    var found = null;
    var running = 0;
    var next = function() {
        if (found) return;
        if (!hosts.length) {
            if (running === 0) done(null);
            return;
        }
        var candidate = 'http://' + hosts.shift() + ':' + discover.port + '/';
        running++;
        servers().probe(candidate, function(ok) {
            running--;
            if (ok && !found) {
                found = candidate;
                return done(found);
            }
            next();
        }, discover.timeoutMs || 700);
    };
    for (var n = 0; n < (discover.concurrency || 32); n++) next();
}

function maybeDiscover() {
    var discover = state.tweaks.servers.discover || {};
    onNetworkChange();
    var lanUp = state.candidates.some(function(c) { return !net.isLocal(url.parse(c)) && state.serverStatus[c]; });
    if (!discover.enabled || !net.lanAllowed() || lanUp || Date.now() - state.lastScan < discover.everyMs) return;
    state.lastScan = Date.now();
    askLan(discover, function(answers) {
        rememberGateways(answers);
        if (answers.length) return adoptAnswers(answers, discover);
        var own = net.tvAddress('IPv4');
        if (!own || Date.now() - state.lastSubnetScan < discover.scanEveryMs) return;
        state.lastSubnetScan = Date.now();
        scanSubnet(own, discover, function(found) { if (found) servers().adoptServer(found, {}); });
    });
}

module.exports = {
    maybeDiscover: maybeDiscover,
    gatewaysForPairing: gatewaysForPairing,
    askLan: askLan,
    rememberGateways: rememberGateways
};