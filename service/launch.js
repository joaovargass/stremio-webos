process.env.NODE_PATH = (process.env.NODE_PATH || '') + ':/usr/lib/node_modules:/usr/lib/nodejs';
require('module').Module._initPaths();
process.env.APP_PATH = process.env.APP_PATH || __dirname;

function missingWebosService(err) {
    return !!(err && err.code === 'MODULE_NOT_FOUND' && /Cannot find module 'webos-service'/.test(String(err.message || '')));
}

function loadServiceModule() {
    try {
        return require('webos-service');
    } catch (err) {
        if (!missingWebosService(err)) throw err;
        return require('./node-host');
    }
}

var http = require('http');
var path = require('path');
var url = require('url');
var Service = loadServiceModule();
var state = require('./state');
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

function afterLoopback(req, res, fn) {
    return lanPair.loopbackOnly(req, res) ? fn() : undefined;
}

function dispatchStatus(req, res) {
    if (url.parse(req.url, true).query.health) {
        return afterLoopback(req, res, function() { return diagnostics.serveStatus(req.url, res); });
    }
    return diagnostics.serveStatus(req.url, res);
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

function dispatchRequest(req, res) {
    var urlPath = req.url.split('?')[0];
    if (urlPath.indexOf('/__tweaks/') === 0) {
        if (urlPath === '/__tweaks/lan-pair/claim') return lanPair.serveClaim(req, res);
        if (urlPath === '/__tweaks/lan-pair/revoke') return lanPair.serveRevoke(req, res);
        var postOnly = urlPath === '/__tweaks/route' || urlPath === '/__tweaks/warm' || urlPath === '/__tweaks/mirror' || urlPath === '/__tweaks/forget' || urlPath === '/__tweaks/subsync' || urlPath === '/__tweaks/pair/keys' || urlPath === '/__tweaks/overrides' || urlPath === '/__tweaks/lan-pair/window' || urlPath === '/__tweaks/lan-pair/forget' || (urlPath === '/__tweaks/ai' && req.method !== 'GET');
        if (!control.tweaksAllowed(req, res, postOnly)) return;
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
        if (urlPath === '/__tweaks/overrides' && req.method === 'POST') return control.serveOverrides(req, res);
        return control.forbid(res);
    }
    if (urlPath === '/device-info') return afterLoopback(req, res, function() { return diagnostics.serveDeviceInfo(res); });
    if (urlPath === '/subtitles.vtt' && (state.tweaks.subtitles || {}).convert !== false) return subtitleRoutes.serveSubtitles(req, res);
    staticFiles.serveStatic(urlPath, res, function() { proxy.proxyToStreaming(req, res); });
}

var server = http.createServer(function(req, res) {
    try {
        dispatchRequest(req, res);
    } catch (err) {
        console.error('[service] Request failed: ' + err.message);
        if (res.headersSent) return res.destroy();
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error' }));
    }
});
var serverTweaks = state.tweaks.servers || {};
server.headersTimeout = serverTweaks.headersTimeoutMs || 30000;
server.requestTimeout = serverTweaks.requestTimeoutMs || 60000;
server.on('error', function(err) {
    console.error('[service] HTTP server error: ' + err.message);
});
server.listen(state.proxyUrl.port, state.proxyUrl.hostname, function() {
    state.ready = true;
    state.pendingMessages.forEach(function(msg) { msg.respond({ ready: true }); });
    state.pendingMessages = [];
    console.log('[service] ready');
});

process.env.FFMPEG_BIN = path.join(__dirname, 'bin', 'ffmpeg');
process.env.FFPROBE_BIN = path.join(__dirname, 'bin', 'ffprobe');

servers.probe('http://127.0.0.1:11470/', function(running) {
    if (!running) {
        appCache.seedServerSettings();
        appCache.pruneCache((state.tweaks.servers || {}).keepTorrentFolders || 30);
        state.ownServer = true;
        require('./server.js');
    }
    servers.selectUpstream();
    setTimeout(appCache.applyTorrentProfile, running ? 0 : 5000);
    if (state.tweaks.servers.recheckIntervalMs) {
        setInterval(servers.selectUpstream, state.tweaks.servers.recheckIntervalMs);
    }
    setInterval(torrents.removeIdleTorrents, 60000);
    var devMode = state.tweaks.devMode || {};
    if (devMode.everyHours) {
        setTimeout(devmode.renewDevMode, devMode.startDelayMs);
        setInterval(devmode.renewDevMode, devMode.everyHours * 3600000);
    }
});