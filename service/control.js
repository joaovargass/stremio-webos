var dns = require('dns');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var bindHost = require('./bind-host');
var bindStore = require('./bind-choice-store');

function bodyLimit() {
    return (state.tweaks.servers || {}).bodyMaxBytes || 262144;
}

function bodyTimeoutMs() {
    return (state.tweaks.servers || {}).bodyTimeoutMs || 30000;
}

function proxyTimeoutMs() {
    return (state.tweaks.servers || {}).proxyTimeoutMs || 120000;
}

function forbid(res) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden' }));
    return false;
}

function tweaksAllowed(req, res, getOk) {
    return lanPair.tweaksAllowed(req, res, getOk);
}

function hostKey(hostname, port, protocol) {
    return net.normalizeHost(hostname) + ':' + String(port || (protocol === 'https:' ? 443 : 80));
}

function addKnownEndpoint(set, value) {
    var parsed = typeof value === 'string' ? url.parse(value) : value;
    if (!parsed || !parsed.hostname) return;
    set[hostKey(parsed.hostname, parsed.port, parsed.protocol)] = true;
}

function knownEndpoints() {
    var set = {};
    addKnownEndpoint(set, state.proxyUrl);
    addKnownEndpoint(set, 'http://127.0.0.1:' + state.proxyUrl.port + '/');
    addKnownEndpoint(set, 'http://localhost:' + state.proxyUrl.port + '/');
    addKnownEndpoint(set, 'http://127.0.0.1:11470/');
    addKnownEndpoint(set, 'http://localhost:11470/');
    state.candidates.forEach(function(item) { addKnownEndpoint(set, item); });
    state.transcoders.forEach(function(item) { addKnownEndpoint(set, item); });
    Object.keys(state.discovered).forEach(function(item) { addKnownEndpoint(set, item); });
    Object.keys(state.routes).forEach(function(hash) { addKnownEndpoint(set, state.routes[hash]); });
    Object.keys(state.serverInfo).forEach(function(item) {
        var info = state.serverInfo[item] || {};
        var host = url.parse(item).hostname;
        if (info.subsyncPort) addKnownEndpoint(set, 'http://' + net.urlHost(host) + ':' + info.subsyncPort + '/');
        if (info.aiPort) addKnownEndpoint(set, 'http://' + net.urlHost(host) + ':' + info.aiPort + '/');
    });
    net.tvAddresses().forEach(function(item) {
        addKnownEndpoint(set, 'http://' + net.urlHost(item.address) + ':' + state.proxyUrl.port + '/');
        addKnownEndpoint(set, 'http://' + net.urlHost(item.address) + ':11470/');
    });
    return set;
}

function parseFetchTarget(target) {
    var parsed = url.parse(String(target || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed;
}

function pinLookup(pin) {
    return function(host, opts, callback) {
        if (typeof opts === 'function') {
            callback = opts;
            opts = {};
        }
        if (opts && opts.all) return callback(null, [{ address: pin.address, family: pin.family }]);
        callback(null, pin.address, pin.family);
    };
}

function resolvedIsHome(addresses) {
    return addresses.some(function(item) {
        var addr = net.normalizeHost(item.address);
        return net.isHomeNetwork(addr) || net.isLocal({ hostname: addr });
    });
}

function knownMayPin(parsed, addresses) {
    var host = String(parsed.hostname || '').replace(/^\[|\]$/g, '');
    if (net.isLoopbackHost(host) || net.isLocal(parsed)) return true;
    // A configured name may resolve to a home address; pin it. Refuse a known name that now resolves off the home network.
    return resolvedIsHome(addresses);
}

function withFetchTarget(target, allowPublic, callback) {
    var parsed = parseFetchTarget(target);
    if (!parsed) return callback(false);
    var known = !!knownEndpoints()[hostKey(parsed.hostname, parsed.port, parsed.protocol)];
    dns.lookup(net.normalizeHost(parsed.hostname), { all: true }, function(err, addresses) {
        if (err || !addresses || !addresses.length) return callback(false);
        var pin = { address: net.normalizeHost(addresses[0].address), family: addresses[0].family };
        if (known) return callback(knownMayPin(parsed, addresses), parsed, pin);
        if (!allowPublic || resolvedIsHome(addresses)) return callback(false);
        callback(true, parsed, pin);
    });
}

function attachUpstreamTimeout(proxy, res) {
    proxy.setTimeout(proxyTimeoutMs(), function() {
        proxy.destroy();
        if (res.headersSent) return res.destroy();
        res.writeHead(504);
        res.end();
    });
}

function rejectOversizedBody(req, res) {
    req.pause();
    if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'payload too large' }), function() { req.destroy(); });
    } else {
        req.destroy();
    }
}

function rejectTimedOutBody(req, res) {
    req.pause();
    if (!res.headersSent) {
        res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'request timeout' }), function() { req.destroy(); });
    } else {
        req.destroy();
    }
}

function collectBody(req, res, callback) {
    var chunks = [];
    var size = 0;
    var stopped = false;
    var finish = function(text) {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        req.setTimeout(0);
        if (text !== undefined) callback(text);
    };
    var timer = setTimeout(function() {
        rejectTimedOutBody(req, res);
        finish();
    }, bodyTimeoutMs());
    req.setTimeout(bodyTimeoutMs(), function() {
        rejectTimedOutBody(req, res);
        finish();
    });
    req.on('data', function(chunk) {
        size += chunk.length;
        if (stopped) return;
        if (size > bodyLimit()) {
            rejectOversizedBody(req, res);
            finish();
            return;
        }
        chunks.push(chunk);
    });
    req.on('end', function() {
        if (!stopped) finish(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', function() { finish(); });
}

function rejectInvalidJson(res) {
    if (res.headersSent) return;
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid json' }));
}

function invokeBodyHandler(res, callback, parsed) {
    try {
        callback(parsed);
    } catch (err) {
        console.error('[service] Request failed: ' + err.message);
        if (res.headersSent) return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
    }
}

function readBody(req, res, callback) {
    collectBody(req, res, function(text) {
        var parsed;
        if (!text) {
            parsed = {};
        } else {
            try {
                parsed = JSON.parse(text);
            } catch (_) {
                return rejectInvalidJson(res);
            }
        }
        invokeBodyHandler(res, callback, parsed);
    });
}

function requirePost(req, res) {
    return req.method === 'POST' ? true : forbid(res);
}

function clearRoutes() {
    Object.keys(state.routes).forEach(function(hash) { delete state.routes[hash]; });
}

function applyPlaybackOverrides(overrides) {
    if (typeof overrides['readAhead.enabled'] === 'boolean') state.readAhead.config.enabled = overrides['readAhead.enabled'];
    if (typeof overrides['peerBoost.enabled'] === 'boolean') {
        state.tweaks.peerBoost = Object.assign({}, state.tweaks.peerBoost, { enabled: overrides['peerBoost.enabled'] });
    }
    if (typeof overrides['readAhead.mergeSources'] === 'boolean') state.readAhead.config.mergeSources = overrides['readAhead.mergeSources'];
    state.tweaks.subtitles = state.tweaks.subtitles || {};
    if (typeof overrides['subtitles.convert'] === 'boolean') state.tweaks.subtitles.convert = overrides['subtitles.convert'];
    if (typeof overrides['subtitles.syncOnTv'] === 'boolean') state.tweaks.subtitles.syncOnTv = overrides['subtitles.syncOnTv'];
    if (typeof overrides['answerCache.enabled'] === 'boolean') state.answerSettings.enabled = overrides['answerCache.enabled'];
    if (typeof overrides['answerCache.hlsStart.singleGroup'] === 'boolean') {
        state.answerSettings.hlsStart = state.answerSettings.hlsStart || {};
        state.answerSettings.hlsStart.singleGroup = overrides['answerCache.hlsStart.singleGroup'];
        state.hlsStartAnswers.config.singleGroup = overrides['answerCache.hlsStart.singleGroup'];
    }
}

function applyLoopbackOverrides(overrides) {
    var invalid = [];
    if (typeof overrides['servers.useLan'] === 'boolean') state.tweaks.servers.useLan = overrides['servers.useLan'];
    if (typeof overrides['subtitles.allowHttp'] === 'boolean') {
        state.tweaks.subtitles = state.tweaks.subtitles || {};
        state.tweaks.subtitles.allowHttp = overrides['subtitles.allowHttp'];
    }
    state.tweaks.devMode = state.tweaks.devMode || {};
    if (typeof overrides['devMode.keepAlive'] === 'boolean') state.tweaks.devMode.keepAlive = overrides['devMode.keepAlive'];
    if (typeof overrides['servers.secure'] === 'boolean') state.tweaks.servers.secure = overrides['servers.secure'];
    if (typeof overrides['servers.discover.enabled'] === 'boolean') {
        state.tweaks.servers.discover = state.tweaks.servers.discover || {};
        state.tweaks.servers.discover.enabled = overrides['servers.discover.enabled'];
    }
    if (['essential', 'detailed', 'everything'].indexOf(overrides['debug.detail']) !== -1) {
        state.tweaks.debug = state.tweaks.debug || {};
        state.tweaks.debug.detail = overrides['debug.detail'];
    }
    if (typeof overrides['servers.bindLan'] === 'boolean') state.tweaks.servers.bindLan = overrides['servers.bindLan'];
    if (overrides['servers.bindHost'] !== undefined) {
        if (bindHost.validBindHost(overrides['servers.bindHost'])) state.tweaks.servers.bindHost = overrides['servers.bindHost'];
        else invalid.push('servers.bindHost');
    }
    if (typeof overrides['servers.coreUrl'] === 'string' && overrides['servers.coreUrl']) {
        state.tweaks.servers.coreUrl = overrides['servers.coreUrl'];
    }
    if (Array.isArray(overrides['servers.publicOrigins'])) state.tweaks.servers.publicOrigins = overrides['servers.publicOrigins'];
    if (overrides['servers.lanPair'] && typeof overrides['servers.lanPair'] === 'object' && !Array.isArray(overrides['servers.lanPair'])) {
        state.tweaks.servers.lanPair = Object.assign({}, state.tweaks.servers.lanPair || {}, overrides['servers.lanPair']);
    }
    return invalid;
}

function storedOrDefault() {
    var choice = state.bindChoice;
    if (choice.stored) return choice.stored;
    var defaults = choice.defaults || {};
    return {
        bindLan: false,
        bindHost: bindHost.validBindHost(defaults.bindHost) ? defaults.bindHost : '127.0.0.1',
        lanConfirmed: false
    };
}

// What the viewer's posted bind keys would store: a LAN choice counts only with the Settings confirmation marker
function bindChoiceFrom(overrides) {
    var lan = overrides['servers.bindLan'];
    var host = overrides['servers.bindHost'];
    var hasLan = typeof lan === 'boolean';
    var hasHost = bindHost.validBindHost(host);
    if (!hasLan && !hasHost) return undefined;
    var current = storedOrDefault();
    var confirmed = overrides['servers.bindLanConfirmed'] === true;
    var next = {
        bindLan: hasLan ? lan : current.bindLan,
        bindHost: hasHost ? host : current.bindHost,
        lanConfirmed: hasLan ? lan && confirmed : current.lanConfirmed
    };
    return next.bindLan && !next.lanConfirmed ? null : next;
}

function sameChoice(a, b) {
    return !!a && !!b && a.bindLan === b.bindLan && a.bindHost === b.bindHost && a.lanConfirmed === b.lanConfirmed;
}

// Keeps the viewer's network access choice for the next start. The running listener is never rebound.
// Returns undefined when the request carried no bind key, else whether the choice is stored now.
function persistBindChoice(overrides) {
    var next = bindChoiceFrom(overrides);
    if (next === undefined) return undefined;
    if (next === null) return false;
    if (sameChoice(next, state.bindChoice.stored)) return true;
    try {
        bindStore.write(state.bindChoice.dir, state.bindChoice.webRoot, next);
    } catch (err) {
        console.error('[service] The network access choice could not be saved (' + (err && err.reason ? err.reason : 'write') + '), so it applies until the service restarts');
        return false;
    }
    state.bindChoice.stored = next;
    return true;
}

function loopbackOverrideKeys() {
    return ['servers.useLan', 'subtitles.allowHttp', 'devMode.keepAlive', 'servers.secure', 'servers.discover.enabled', 'debug.detail', 'servers.bindLan', 'servers.bindHost', 'servers.bindLanConfirmed', 'servers.coreUrl', 'servers.publicOrigins', 'servers.lanPair'];
}

function refusedLoopbackKeys(overrides) {
    return loopbackOverrideKeys().filter(function(key) { return overrides[key] !== undefined; });
}

function serveOverrides(req, res) {
    if (!requirePost(req, res)) return;
    readBody(req, res, function(overrides) {
        var refused = [];
        applyPlaybackOverrides(overrides);
        var saved;
        if (lanPair.trustedLocal(req)) {
            refused = applyLoopbackOverrides(overrides);
            saved = persistBindChoice(overrides);
        } else {
            refused = refusedLoopbackKeys(overrides);
        }
        if (!net.lanAllowed()) {
            clearRoutes();
            require('./servers').selectUpstream();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ useLan: net.lanAllowed(), readAhead: state.readAhead.config.enabled, peerBoost: (state.tweaks.peerBoost || {}).enabled !== false, refused: refused, bindSaved: saved }));
    });
}

function serveLogs(reqUrl, res) {
    var query = url.parse(reqUrl, true).query;
    var since = query.since === undefined ? 0 : Number(query.since);
    var detail = query.detail === undefined ? (state.tweaks.debug || {}).detail || 'detailed' : query.detail;
    var answer = query.since === '' || !isFinite(since) || since < 0 || Math.floor(since) !== since ? null : state.serviceLog.read(since, detail);
    if (!answer) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid log cursor or detail level' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
}

function servePair(req, res) {
    var reply = function() { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state.secureLink.status())); };
    if (req.method !== 'POST') return reply();
    readBody(req, res, function(body) {
        var discovery = require('./discovery');
        if (body.action === 'start') state.secureLink.startPairing(discovery.gatewaysForPairing, state.secureSettings.pairWindowMs || 300000, state.secureSettings.pairPollMs || 4000);
        else if (body.action === 'stop') state.secureLink.stopPairing();
        else if (body.action === 'forget') state.secureLink.forget();
        reply();
    });
}

function servePairKeys(req, res) {
    if (!requirePost(req, res)) return;
    var reply = function() { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(state.secureLink.exportKeys())); };
    readBody(req, res, function(body) { state.secureLink.restore(body); reply(); });
}

module.exports = {
    tweaksAllowed: tweaksAllowed,
    forbid: forbid,
    requirePost: requirePost,
    withFetchTarget: withFetchTarget,
    pinLookup: pinLookup,
    attachUpstreamTimeout: attachUpstreamTimeout,
    collectBody: collectBody,
    readBody: readBody,
    serveOverrides: serveOverrides,
    serveLogs: serveLogs,
    servePair: servePair,
    servePairKeys: servePairKeys
};

// After exports so lan-pair.js can use forbid and readBody at load.
var lanPair = require('./lan-pair');