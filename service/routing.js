var fs = require('fs');
var url = require('url');
var state = require('./state');
var net = require('./network-addresses');
var control = require('./control');

var HLS_SESSION_CAP = 50;

function sourceFor(reqUrl) {
    var hash = state.INFO_HASH.exec(reqUrl);
    var routed = hash && state.routes[hash[1].toLowerCase()];
    return routed && state.serverStatus[routed] ? url.parse(routed) : state.upstream;
}

function mediaHost(target, source) {
    if (target.host === source.host) return '127.0.0.1';
    var host = net.isLocal(source) ? net.tvAddressFor(target.hostname) : source.hostname;
    return host ? net.urlHost(host) : null;
}

function rewriteLoopback(path, target, source) {
    var host = mediaHost(target, source);
    if (!host) return path;
    return path.replace(state.PROXY_LOOPBACK, function(match, colon, slash1, slash2, portColon) {
        return 'http' + colon + slash1 + slash2 + host + portColon + (source.port || 80);
    });
}

function localTranscoder() {
    return state.ownServer && fs.existsSync(process.env.FFMPEG_BIN) ? url.parse(state.candidates.filter(function(c) { return net.isLocal(url.parse(c)); })[0] || 'http://127.0.0.1:11470/') : null;
}

function lanTranscoder(source) {
    if (state.transcoders.indexOf(url.format(source)) !== -1) return source;
    var best = state.transcoders.filter(function(candidate) { return state.serverStatus[candidate] && net.allowed(candidate); })[0];
    if (!best) return null;
    return mediaHost(url.parse(best), source) ? url.parse(best) : null;
}

function pickTranscoder(source) {
    return lanTranscoder(source) || localTranscoder();
}

function validHlsSessionId(id) {
    if (id === 'probe') return true;
    return typeof id === 'string' && id.length >= 8 && id.length <= 64 && /^[0-9a-f]+$/i.test(id);
}

// Pins a conversion session to a transcoder; the map keeps the 50 most recently used sessions
function rememberSession(id, target) {
    if (!validHlsSessionId(id) || id === 'probe') return;
    delete state.hlsSessions[id];
    state.hlsSessions[id] = target;
    var ids = Object.keys(state.hlsSessions);
    while (ids.length > HLS_SESSION_CAP) delete state.hlsSessions[ids.shift()];
}

function transcoderFor(req, source) {
    var id = (/^\/hlsv2\/([^/?]+)/.exec(req.url) || [])[1];
    if (id && !validHlsSessionId(id)) id = null;
    var pinned = id && id !== 'probe' ? state.hlsSessions[id] : null;
    if (pinned && (net.isLocal(pinned) || (state.serverStatus[url.format(pinned)] && net.allowed(url.format(pinned))))) {
        rememberSession(id, pinned);
        return pinned;
    }
    var target = pickTranscoder(source);
    if (target) rememberSession(id, target);
    return target;
}

function remoteFallback() {
    if (!net.lanAllowed()) return null;
    return state.candidates.filter(function(candidate) { return state.serverStatus[candidate] && !net.isLocal(url.parse(candidate)); })[0] || null;
}

function setRoute(hash, target) {
    if (target) state.routes[hash] = target;
    else delete state.routes[hash];
    var seamless = state.readAhead.reroute(hash, target ? url.parse(target) : state.upstream);
    if (!seamless) state.readAhead.resetFor(hash);
    console.log('[torrents] Streaming ' + state.serviceLog.torrentName(hash) + (target ? ' from ' + target : ' from the default server again') + (seamless ? ', without reloading the player' : ''));
    return seamless;
}

function serveRoute(req, res) {
    if (!control.requirePost(req, res)) return;
    var query = url.parse(req.url, true).query;
    var hash = String(query.hash || '').toLowerCase();
    var target = query.to === 'remote' ? remoteFallback() : null;
    var seamless = /^[0-9a-f]{40}$/.test(hash) ? setRoute(hash, target) : false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hash: hash, server: target, seamless: seamless }));
}

module.exports = {
    rememberSession: rememberSession,
    sourceFor: sourceFor,
    mediaHost: mediaHost,
    rewriteLoopback: rewriteLoopback,
    localTranscoder: localTranscoder,
    lanTranscoder: lanTranscoder,
    pickTranscoder: pickTranscoder,
    transcoderFor: transcoderFor,
    remoteFallback: remoteFallback,
    setRoute: setRoute,
    serveRoute: serveRoute
};