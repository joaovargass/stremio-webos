process.env.NODE_PATH = (process.env.NODE_PATH || '') + ':/usr/lib/node_modules:/usr/lib/nodejs';
require('module').Module._initPaths();
process.env.APP_PATH = process.env.APP_PATH || __dirname;

function missingWebosService(err) {
    return !!(err && err.code === 'MODULE_NOT_FOUND' && /Cannot find module 'webos-service'/.test(String(err.message || '')));
}

var usingNodeHost = false;

function loadServiceModule() {
    try {
        return require('webos-service');
    } catch (err) {
        if (!missingWebosService(err)) throw err;
        usingNodeHost = true;
        return require('./node-host');
    }
}

var http = require('http');
var path = require('path');
var url = require('url');
var Service = loadServiceModule();
var state = require('./state');
try {
    state.phonePair = require('./pairing/bootstrap').start({ state: state });
} catch (err) {
    console.error('[service] Pairing bootstrap failed: ' + (err && err.message ? err.message : err));
    state.phonePair = { constructed: false, reason: err && err.message ? err.message : String(err) };
}
var bindHost = require('./bind-host');
var control = require('./control');
var lanPair = require('./lan-pair');
var staticFiles = require('./static');
var routing = require('./routing');
var torrents = require('./torrents');
var proxy = require('./proxy');
var subtitleRoutes = require('./subtitle-routes');
var subsyncRoutes = require('./subsync-routes');
var aiRoutes = require('./ai-routes');
var diagnostics = require('./diagnostics');
var servers = require('./servers');
var devmode = require('./devmode');
var appCache = require('./app-cache');
var pairingControl = require('./pairing/control-routes').controlRoutes(state.phonePair && state.phonePair.service);

state.readAhead.mirrorsFor = torrents.mirrorsFor;

var service = new Service('com.joaovargass.stremiodbg.server');

service.activityManager.create('keepAlive', function() {});

service.register('start', function(message) {
    if (state.ready) {
        message.respond({ ready: true });
    } else {
        state.pendingMessages.push(message);
    }
});

function requestPath(req) {
    var path = String(req.url || '').split('?')[0];
    if (path.length > 1 && path.charAt(path.length - 1) === '/') return path.slice(0, -1);
    return path;
}

function afterLoopback(req, res, fn) {
    return lanPair.loopbackOnly(req, res) ? fn() : undefined;
}

function dispatchStatus(req, res) {
    if (url.parse(req.url, true).query.health) {
        return afterLoopback(req, res, function() { return diagnostics.serveStatus(req.url, res); });
    }
    return diagnostics.serveStatus(req.url, res, lanPair.trustedLocal(req));
}

function dispatchLanPairWindow(req, res) {
    return afterLoopback(req, res, function() {
        var opened = lanPair.openWindow();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ code: opened.code, expiresAt: opened.expiresAt }));
    });
}

function dispatchLanPairForget(req, res) {
    return afterLoopback(req, res, function() {
        lanPair.forgetAll();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ forgotten: true }));
    });
}

function methodNotAllowed(res, allow) {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: allow });
    res.end(JSON.stringify({ error: 'method not allowed' }));
}

function tweaksMethodOk(urlPath, method) {
    var verb = String(method || 'GET').toUpperCase();
    if (urlPath === '/__tweaks/status' || urlPath === '/__tweaks/logs' ||
        urlPath === '/__tweaks/phone-pair/status') return verb === 'GET' || verb === 'HEAD';
    if (urlPath === '/__tweaks/pair' || urlPath === '/__tweaks/ai') return verb === 'GET' || verb === 'HEAD' || verb === 'POST';
    return verb === 'POST';
}

function tweaksAllowHeader(urlPath) {
    if (urlPath === '/__tweaks/status' || urlPath === '/__tweaks/logs' ||
        urlPath === '/__tweaks/phone-pair/status') return 'GET, HEAD';
    if (urlPath === '/__tweaks/pair' || urlPath === '/__tweaks/ai') return 'GET, HEAD, POST';
    return 'POST';
}

function dispatchTweaks(req, res, urlPath) {
    if (urlPath === '/__tweaks') return control.forbid(res);
    if (urlPath === '/__tweaks/lan-pair/claim') return lanPair.serveClaim(req, res);
    if (urlPath === '/__tweaks/lan-pair/revoke') return lanPair.serveRevoke(req, res);
    if (!control.tweaksAllowed(req, res, true)) return;
    if (!tweaksMethodOk(urlPath, req.method)) return methodNotAllowed(res, tweaksAllowHeader(urlPath));
    if (urlPath.indexOf('/__tweaks/phone-pair/') === 0) {
        return afterLoopback(req, res, function() {
            return pairingControl.serve(req, res, urlPath.slice('/__tweaks/phone-pair/'.length));
        });
    }
    if (urlPath === '/__tweaks/lan-pair/window') return dispatchLanPairWindow(req, res);
    if (urlPath === '/__tweaks/lan-pair/forget') return dispatchLanPairForget(req, res);
    if (urlPath === '/__tweaks/status') return dispatchStatus(req, res);
    if (urlPath === '/__tweaks/route') return routing.serveRoute(req, res);
    if (urlPath === '/__tweaks/warm') return torrents.serveWarm(req, res);
    if (urlPath === '/__tweaks/mirror') return torrents.serveMirror(req, res);
    if (urlPath === '/__tweaks/logs') return afterLoopback(req, res, function() { return control.serveLogs(req.url, res); });
    if (urlPath === '/__tweaks/forget') return torrents.serveForget(req, res);
    if (urlPath === '/__tweaks/subsync') return subsyncRoutes.serveSubsync(req, res);
    if (urlPath === '/__tweaks/embedsubs') return subsyncRoutes.serveEmbeddedSubs(req, res);
    if (urlPath === '/__tweaks/pair') return afterLoopback(req, res, function() { return control.servePair(req, res); });
    if (urlPath === '/__tweaks/pair/keys') return afterLoopback(req, res, function() { return control.servePairKeys(req, res); });
    if (urlPath === '/__tweaks/ai') return aiRoutes.serveAi(req, res);
    if (urlPath === '/__tweaks/overrides') return control.serveOverrides(req, res);
    return control.forbid(res);
}

// Pairing is absent below its Node floor and after a startup error.
function dispatchPair(req, res) {
    var handler = state.phonePair && state.phonePair.handler;
    // The listener can be reachable from the LAN through coreUrl even with bindLan off.
    var lanAllowed = !!(state.tweaks.servers || {}).bindLan;
    if (handler && (lanAllowed || lanPair.trustedLocal(req))) return handler.onRequest(req, res);
    res.writeHead(404, {'Cache-Control': 'no-store'});
    res.end();
}

function dispatchRequest(req, res) {
    if (!lanPair.hostOk(req)) return control.forbid(res);
    var rawPath = String(req.url || '').split('?')[0];
    var urlPath = requestPath(req);
    if (rawPath === '/__tweaks' || rawPath === '/__tweaks/' || urlPath.indexOf('/__tweaks/') === 0) {
        return dispatchTweaks(req, res, urlPath === '/__tweaks' ? '/__tweaks' : urlPath);
    }
    if (urlPath === '/pair') return dispatchPair(req, res);
    if (urlPath === '/device-info') return afterLoopback(req, res, function() { return diagnostics.serveDeviceInfo(res); });
    if (urlPath === '/subtitles.vtt' && (state.tweaks.subtitles || {}).convert !== false) return subtitleRoutes.serveSubtitles(req, res);
    staticFiles.serveStatic(urlPath, res, runGuarded('Streaming proxy', function() {
        proxy.proxyToStreaming(req, res);
    }));
}

function logServiceError(label, err) {
    console.error('[service] ' + label + ': ' + (err && err.message ? err.message : err));
}

function failResponse(res, err) {
    logServiceError('Request failed', err);
    if (res.headersSent) return res.destroy();
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal error' }));
}

function settleGuarded(label, result) {
    if (result && typeof result.then === 'function') {
        result.then(undefined, function(err) { logServiceError(label, err); });
    }
}

function runGuarded(label, fn) {
    return function() {
        try {
            settleGuarded(label, fn.apply(null, arguments));
        } catch (err) {
            logServiceError(label, err);
        }
    };
}

function handleRequest(req, res) {
    req.on('error', function(err) { failResponse(res, err); });
    res.on('error', function(err) { logServiceError('Response', err); });
    try {
        dispatchRequest(req, res);
    } catch (err) {
        failResponse(res, err);
    }
}

var server = http.createServer(handleRequest);
var serverTweaks = state.tweaks.servers || {};
server.maxConnections = serverTweaks.maxConnections || 128;
server.headersTimeout = serverTweaks.headersTimeoutMs || 30000;
server.requestTimeout = serverTweaks.requestTimeoutMs || 60000;
server.on('error', function(err) {
    console.error('[service] HTTP server error: ' + err.message);
    if (usingNodeHost && !state.ready) process.exit(1);
});
server.listen(state.proxyUrl.port, bindHost.listenHost(serverTweaks, state.proxyUrl.hostname), function() {
    state.ready = true;
    state.boundHost = (server.address() || {}).address || null;
    state.pendingMessages.forEach(function(msg) { msg.respond({ ready: true }); });
    state.pendingMessages = [];
    console.log('[service] ready');
});

process.env.FFMPEG_BIN = path.join(__dirname, 'bin', 'ffmpeg');
process.env.FFPROBE_BIN = path.join(__dirname, 'bin', 'ffprobe');

function afterProbe(running) {
    if (!running) {
        appCache.seedServerSettings();
        appCache.pruneCache((state.tweaks.servers || {}).keepTorrentFolders || 30);
        state.ownServer = true;
        require('./server.js');
    }
    servers.selectUpstream();
    setTimeout(runGuarded('Torrent profile', appCache.applyTorrentProfile), running ? 0 : 5000);
    if (state.tweaks.servers.recheckIntervalMs) {
        setInterval(runGuarded('Upstream probe', servers.selectUpstream), state.tweaks.servers.recheckIntervalMs);
    }
    setInterval(runGuarded('Idle torrents', torrents.removeIdleTorrents), 60000);
    var devMode = state.tweaks.devMode || {};
    if (devMode.everyHours) {
        setTimeout(runGuarded('Developer Mode renewal', devmode.renewDevMode), devMode.startDelayMs);
        setInterval(runGuarded('Developer Mode renewal', devmode.renewDevMode), devMode.everyHours * 3600000);
    }
}

servers.probe('http://127.0.0.1:11470/', runGuarded('Startup continuation', afterProbe));
