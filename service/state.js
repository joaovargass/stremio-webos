var fs = require('fs');
var path = require('path');
var url = require('url');
var http = require('http');
var ReadAhead = require('./readahead');
var AnswerCache = require('./answercache');
var embedSubs = require('./embedsubs');
var secureLink = require('./securelink');
var serviceLog = require('./servicelog');

var DEFAULT_TWEAKS = {
    servers: {
        coreUrl: 'http://127.0.0.1:8080/',
        candidates: ['http://127.0.0.1:11470/'],
        transcoders: [],
        probePath: 'stats.json',
        probeTimeoutMs: 10000,
        recheckIntervalMs: 30000,
        secureLink: {},
        bindLan: false,
        bindHost: '0.0.0.0',
        lanPair: { idleDays: 0 },
        publicOrigins: []
    }
};

function mergeDefaults(base, over) {
    if (!over || typeof over !== 'object') return base;
    var out = Object.assign({}, base);
    Object.keys(over).forEach(function(key) {
        if (over[key] && typeof over[key] === 'object' && !Array.isArray(over[key]) && base[key] && typeof base[key] === 'object') out[key] = mergeDefaults(base[key], over[key]);
        else out[key] = over[key];
    });
    return out;
}

function overlayFromEnv(tweaks) {
    var overlayPath = process.env.CINDER_TWEAKS;
    if (!overlayPath) return tweaks;
    return mergeDefaults(tweaks, JSON.parse(fs.readFileSync(overlayPath, 'utf8')));
}

function loadTweaks() {
    var parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'tweaks.json'), 'utf8'));
    } catch (err) {
        console.error('[service] Could not read tweaks.json, so only the TV server is used: ' + err.message);
        return overlayFromEnv(DEFAULT_TWEAKS);
    }
    var tweaks = overlayFromEnv(mergeDefaults(DEFAULT_TWEAKS, parsed));
    if (!tweaks.servers) tweaks.servers = DEFAULT_TWEAKS.servers;
    if (!Array.isArray(tweaks.servers.candidates) || !tweaks.servers.candidates.length) tweaks.servers.candidates = DEFAULT_TWEAKS.servers.candidates.slice();
    if (!tweaks.servers.secureLink) tweaks.servers.secureLink = {};
    if (!tweaks.servers.coreUrl) tweaks.servers.coreUrl = DEFAULT_TWEAKS.servers.coreUrl;
    if (typeof tweaks.servers.bindLan !== 'boolean') tweaks.servers.bindLan = false;
    if (!tweaks.servers.bindHost) tweaks.servers.bindHost = '0.0.0.0';
    if (!tweaks.servers.lanPair) tweaks.servers.lanPair = { idleDays: 0 };
    if (!Array.isArray(tweaks.servers.publicOrigins)) tweaks.servers.publicOrigins = [];
    return tweaks;
}

serviceLog.capture();
var tweaks = loadTweaks();
serviceLog.setLimits((tweaks.debug || {}).ring);

var secureSettings = tweaks.servers.secureLink || {};
secureLink.init({
    gatewayPort: secureSettings.gatewayPort,
    ports: secureSettings.ports,
    pairCodeDigits: secureSettings.pairCodeDigits,
    pairFailLimit: secureSettings.pairFailLimit,
    pairWindowFailLimit: secureSettings.pairWindowFailLimit,
    timeoutMs: secureSettings.timeoutMs,
    missMs: secureSettings.missMs,
    required: function() { return tweaks.servers.secure !== false; }
});

var state = module.exports;
state.tweaks = tweaks;
state.secureSettings = secureSettings;
state.secureLink = secureLink;
state.serviceLog = serviceLog;
state.gatewayHosts = [];
state.lastGatewayAsk = 0;
state.candidates = tweaks.servers.candidates;
state.transcoders = tweaks.servers.transcoders || [];
state.upstream = url.parse(tweaks.servers.candidates[0]);
state.serverStatus = {};
state.probeFailures = {};
state.activeStreams = 0;
state.STREAM_PATH = /^\/([0-9a-f]{40}\/\d+|hlsv2\/)/i;
state.TORRENT_FILE_PATH = /^\/[0-9a-f]{40}\/\d+(\?|$)/i;
state.HLS_PATH = /^\/hlsv2\//i;
state.INFO_HASH = /(?:^|\/|%2F)([0-9a-f]{40})(?=\/|%2F|$)/i;
state.routes = {};
state.seeded = {};
state.touched = {};
state.mirrors = {};
state.mirrorChecks = {};
state.subtitleCache = [];
state.syncQueue = Promise.resolve();
state.syncResults = {};
state.aiJobs = {};
state.ownServer = false;
state.hlsSessions = Object.create(null);
state.lastScan = 0;
state.lastSubnetScan = 0;
state.lastNetwork = null;
state.discovered = {};
state.serverInfo = {};
state.META_PATH = /^\/(opensubHash\?|tracks\/)/;
state.HLS_START_PATH = /^\/hlsv2\/([^/?]+)\/[^/?]+\/(?:init\.mp4|segment(\d+)\.m4s)(\?|$)/;
state.ready = false;
state.pendingMessages = [];

state.proxyUrl = url.parse(state.tweaks.servers.coreUrl);
state.PROXY_LOOPBACK = new RegExp(
    'http(%3A|:)(%2F|\\/)(%2F|\\/)' + state.proxyUrl.hostname.replace(/\./g, '\\.') + '(%3A|:)' + state.proxyUrl.port,
    'gi'
);
http.globalAgent.maxSockets = (state.tweaks.servers || {}).proxyMaxSockets || 16;

state.readAhead = new ReadAhead(state.tweaks.readAhead || { enabled: false });
state.readAhead.onChunk = function(chunkPath, offset, data) { embedSubs.tap(chunkPath, offset, data); };

state.answerSettings = state.tweaks.answerCache || {};
state.metaAnswers = new AnswerCache(state.answerSettings.meta || {});
state.hlsStartAnswers = new AnswerCache(state.answerSettings.hlsStart || {});