var http = require('http');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');

var DISCOVERED_CAP = 8;

function probe(candidate, callback, timeoutMs) {
    var opts = url.parse(candidate + state.tweaks.servers.probePath);
    opts.timeout = timeoutMs || state.tweaks.servers.probeTimeoutMs;
    var done = false;
    var finish = function(ok) { if (!done) { done = true; callback(ok); } };
    var req = http.get(opts, function(res) {
        res.on('error', function() { finish(false); });
        res.resume();
        finish(res.statusCode === 200);
    });
    req.on('timeout', function() { req.destroy(); finish(false); });
    req.on('error', function() { finish(false); });
}

function probeTwice(candidate, callback) {
    probe(candidate, function(ok) {
        if (ok) return callback(true);
        probe(candidate, callback);
    });
}

function recordProbe(candidate, ok) {
    state.probeFailures[candidate] = ok ? 0 : (state.probeFailures[candidate] || 0) + 1;
    var downAfter = state.tweaks.servers.downAfterFailures || 3;
    state.serverStatus[candidate] = ok || (!!state.serverStatus[candidate] && state.probeFailures[candidate] < downAfter);
}

function applyBestUpstream() {
    var best = state.candidates.filter(function(candidate) { return state.serverStatus[candidate] && net.allowed(candidate); })[0];
    if (!best) return;
    var next = url.parse(best);
    if (next.host === state.upstream.host) return;
    var current = state.candidates.filter(function(candidate) { return url.parse(candidate).host === state.upstream.host; })[0];
    var currentLost = !current || !state.serverStatus[current] || !net.allowed(current);
    if (state.activeStreams > 0 && !currentLost) return;
    console.log('[network] ' + (state.activeStreams > 0 ? 'The playing video continues from ' : 'New videos now stream from ') + best + (currentLost ? ' (' + url.format(state.upstream) + ' stopped answering)' : ''));
    state.upstream = next;
    var memoryWindow = state.readAhead.buffer;
    var playing = memoryWindow && state.INFO_HASH.exec(memoryWindow.path);
    if (state.activeStreams > 0 && playing && !state.routes[playing[1].toLowerCase()]) state.readAhead.reroute(playing[1].toLowerCase(), next);
}

function selectUpstream() {
    var targets = state.candidates.concat(state.transcoders.filter(function(t) { return state.candidates.indexOf(t) === -1; }));
    var pending = targets.length;
    if (!pending) {
        applyBestUpstream();
        return require('./discovery').maybeDiscover();
    }
    targets.forEach(function(candidate) {
        probeTwice(candidate, function(ok) {
            recordProbe(candidate, ok);
            if (--pending > 0) return;
            applyBestUpstream();
            require('./discovery').maybeDiscover();
        });
    });
}

function dropServer(server) {
    var idx = state.candidates.indexOf(server);
    if (idx !== -1) state.candidates.splice(idx, 1);
    var tidx = state.transcoders.indexOf(server);
    if (tidx !== -1) state.transcoders.splice(tidx, 1);
    Object.keys(state.routes).forEach(function(hash) { if (state.routes[hash] === server) delete state.routes[hash]; });
    delete state.serverStatus[server];
    delete state.probeFailures[server];
    delete state.serverInfo[server];
    delete state.discovered[server];
}

function idleDiscovered(found) {
    return Object.keys(state.discovered).filter(function(old) {
        return old !== found && !state.serverStatus[old];
    });
}

function trimDiscovered(found) {
    var others = Object.keys(state.discovered).filter(function(old) { return old !== found; });
    while (others.length >= DISCOVERED_CAP) {
        var idle = idleDiscovered(found);
        if (!idle.length) return false;
        var oldest = idle[0];
        console.log('[network] Forgot the streaming server at ' + oldest + ': more than ' + DISCOVERED_CAP + ' were found');
        dropServer(oldest);
        others = Object.keys(state.discovered).filter(function(old) { return old !== found; });
    }
    return true;
}

function adoptServer(found, info) {
    if (!net.allowed(found) || !net.isHomeNetwork(url.parse(found).hostname)) return;
    Object.keys(state.discovered).forEach(function(old) { if (old !== found && !state.serverStatus[old]) dropServer(old); });
    if (!state.discovered[found] && !trimDiscovered(found)) {
        console.log('[network] Kept the live streaming servers and did not adopt ' + found);
        return;
    }
    console.log('[network] Found a streaming server at ' + found + (info.name ? ' (' + info.name + ')' : ''));
    state.discovered[found] = true;
    state.serverInfo[found] = info;
    if (state.candidates.indexOf(found) === -1) state.candidates.unshift(found);
    if (state.transcoders.indexOf(found) === -1) state.transcoders.unshift(found);
    state.serverStatus[found] = true;
    applyBestUpstream();
}

module.exports = {
    probe: probe,
    probeTwice: probeTwice,
    recordProbe: recordProbe,
    selectUpstream: selectUpstream,
    dropServer: dropServer,
    adoptServer: adoptServer,
    applyBestUpstream: applyBestUpstream
};