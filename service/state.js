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
        secureLink: {}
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

function loadTweaks() {
    var parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(path.join(__dirname, 'tweaks.json'), 'utf8'));
    } catch (err) {
        console.error('[service] Could not read tweaks.json, so only the TV server is used: ' + err.message);
        return DEFAULT_TWEAKS;
    }
    var tweaks = mergeDefaults(DEFAULT_TWEAKS, parsed);
    if (!tweaks.servers) tweaks.servers = DEFAULT_TWEAKS.servers;
    if (!Array.isArray(tweaks.servers.candidates) || !tweaks.servers.candidates.length) tweaks.servers.candidates = DEFAULT_TWEAKS.servers.candidates.slice();
    if (!tweaks.servers.secureLink) tweaks.servers.secureLink = {};
    if (!tweaks.servers.coreUrl) tweaks.servers.coreUrl = DEFAULT_TWEAKS.servers.coreUrl;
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

var state = {
    tweaks: tweaks,
    secureSettings: secureSettings,
    secureLink: secureLink,
    serviceLog: serviceLog,
    gatewayHosts: [],
    lastGatewayAsk: 0,
    candidates: tweaks.servers.candidates,
    transcoders: tweaks.servers.transcoders || [],
    upstream: url.parse(tweaks.servers.candidates[0]),
    serverStatus: {},
    probeFailures: {},
    activeStreams: 0,
    STREAM_PATH: /^\/([0-9a-f]{40}\/\d+|hlsv2\/)/i,
    TORRENT_FILE_PATH: /^\/[0-9a-f]{40}\/\d+(\?|$)/i,
    HLS_PATH: /^\/hlsv2\//i,
    INFO_HASH: /(?:^|\/|%2F)([0-9a-f]{40})(?=\/|%2F|$)/i,
    routes: {},
    seeded: {},
    touched: {},
    mirrors: {},
    mirrorChecks: {},
    subtitleCache: [],
    syncQueue: Promise.resolve(),
    syncResults: {},
    aiJobs: {},
    ownServer: false,
    hlsSessions: Object.create(null),
    lastScan: 0,
    lastSubnetScan: 0,
    lastNetwork: null,
    discovered: {},
    serverInfo: {},
    META_PATH: /^\/(opensubHash\?|tracks\/)/,
    HLS_START_PATH: /^\/hlsv2\/([^/?]+)\/[^/?]+\/(?:init\.mp4|segment(\d+)\.m4s)(\?|$)/,
    ready: false,
    pendingMessages: []
};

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

module.exports = state;