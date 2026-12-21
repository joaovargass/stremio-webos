var dgram = require('dgram');
var fs = require('fs');
var net = require('net');
var url = require('url');
var state = require('./state');
var routing = require('./routing');
var subsyncRoutes = require('./subsync-routes');
var bindHost = require('./bind-host');
var bindStore = require('./bind-choice-store');

function serveDeviceInfo(res) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ availableHardwareAccelerations: false }));
}

function processHealth() {
    var fds = { total: 0 };
    try {
        fs.readdirSync('/proc/self/fd').forEach(function(fd) {
            var target = '';
            try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch (_) {}
            var kind = (/^(socket|pipe|anon_inode)/.exec(target) || ['file'])[0];
            fds[kind] = (fds[kind] || 0) + 1;
            fds.total++;
        });
    } catch (err) {
        fds = { error: err.code };
    }
    var handles = {};
    (process._getActiveHandles ? process._getActiveHandles() : []).forEach(function(h) {
        var type = h instanceof dgram.Socket ? 'udp' : h instanceof net.Socket ? 'tcp' : h && h.constructor ? h.constructor.name : 'unknown';
        handles[type] = (handles[type] || 0) + 1;
    });
    return { uptimeS: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), fds: fds, handles: handles };
}

function withoutCredentials(parsed) {
    // The status is served to paired devices: a user:password inside an upstream address never leaves the TV
    return parsed ? Object.assign({}, parsed, { auth: null }) : parsed;
}

// Where the next start would listen, from the stored viewer choice; shown to a trusted loopback caller only
function bindChoiceStatus() {
    var choice = state.bindChoice;
    var next = bindStore.effective(choice.base, choice.operator, choice.stored);
    var wanted = bindHost.listenHost(next, state.proxyUrl.hostname);
    return { next: wanted, restartNeeded: state.boundHost !== null && !bindHost.sameBinding(state.boundHost, wanted) };
}

function serveStatus(reqUrl, res, trustedLocal) {
    // Everything is built before the 200 is written, so a failure cannot leave a half-written answer
    var transcoder = routing.pickTranscoder(state.upstream);
    var subsync = subsyncRoutes.subsyncServer(state.upstream);
    var status = {
        upstream: url.format(withoutCredentials(state.upstream)),
        candidates: state.serverStatus,
        transcoder: transcoder ? url.format(withoutCredentials(transcoder)) : null,
        subsync: subsync ? url.format(withoutCredentials(subsync)) : null,
        fallback: routing.remoteFallback(),
        bound: state.boundHost,
        routes: state.routes,
        activeStreams: state.activeStreams,
        readAhead: state.readAhead.status(),
        answerCache: { enabled: state.answerSettings.enabled !== false, meta: state.metaAnswers.status(), hlsStart: state.hlsStartAnswers.status() },
        mirrors: Object.keys(state.mirrors).reduce(function(all, p) {
            all[p] = state.mirrors[p].map(function(m) { return m.path + '@' + m.server.host; });
            return all;
        }, {})
    };
    if (trustedLocal) status.bindChoice = bindChoiceStatus();
    if (url.parse(reqUrl, true).query.health) status.health = processHealth();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status));
}

module.exports = { serveDeviceInfo: serveDeviceInfo, serveStatus: serveStatus };