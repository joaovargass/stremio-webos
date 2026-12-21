var fs = require('fs');
var path = require('path');
var url = require('url');
var http = require('http');
var ReadAhead = require('./readahead');
var AnswerCache = require('./answercache');
var embedSubs = require('./embedsubs');
var secureLink = require('./securelink');
var serviceLog = require('./servicelog');
var bindHost = require('./bind-host');
var bindStore = require('./bind-choice-store');
var dataDir = require('./data-dir').dataDir;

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
        phonePair: {
            windowMs: 120000,
            sessionTtlMs: 120000,
            approvalMs: 60000,
            holdMs: 60000,
            idleMs: 190000,
            stateFile: 'pairing-state.json'
        },
        publicOrigins: []
    }
};

function mergeDefaults(base, over) {
    if (!over || typeof over !== 'object') return base;
    var out = Object.assign({}, base);
    Object.keys(over).forEach(function(key) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
        if (over[key] && typeof over[key] === 'object' && !Array.isArray(over[key]) && base[key] && typeof base[key] === 'object') out[key] = mergeDefaults(base[key], over[key]);
        else out[key] = over[key];
    });
    return out;
}

// Which bind keys the operator set in the BOMBAFLIX_TWEAKS overlay; those win over the stored viewer choice
var operatorBind = { bindLan: false, bindHost: false };
var WEB_ROOT = path.join(__dirname, 'www');
// Layers behind the next start's listen address: `base` (tweaks.json plus operator) and the stored viewer choice
var bindChoice = { defaults: null, base: null, stored: null, operator: operatorBind, dir: null, webRoot: WEB_ROOT };

function noteOperatorBind(overlay) {
    var servers = overlay.servers;
    ['bindLan', 'bindHost'].forEach(function(key) {
        operatorBind[key] = !!servers && typeof servers === 'object' && Object.prototype.hasOwnProperty.call(servers, key);
    });
}

function mergeOverlay(tweaks, overlay) {
    if (!overlay || typeof overlay !== 'object' || Array.isArray(overlay)) {
        console.error('[service] BOMBAFLIX_TWEAKS overlay is not an object, so the base config is kept');
        return tweaks;
    }
    noteOperatorBind(overlay);
    return mergeDefaults(tweaks, overlay);
}

function overlayFromEnv(tweaks) {
    var overlayPath = process.env.BOMBAFLIX_TWEAKS;
    if (!overlayPath) return tweaks;
    try {
        return mergeOverlay(tweaks, JSON.parse(fs.readFileSync(overlayPath, 'utf8')));
    } catch (err) {
        console.error('[service] Could not read BOMBAFLIX_TWEAKS overlay, so the base config is kept: ' + err.message);
        return tweaks;
    }
}

function baseTweaks() {
    try {
        return mergeDefaults(DEFAULT_TWEAKS, JSON.parse(fs.readFileSync(path.join(__dirname, 'tweaks.json'), 'utf8')));
    } catch (err) {
        console.error('[service] Could not read tweaks.json, so only the TV server is used: ' + err.message);
        return DEFAULT_TWEAKS;
    }
}

function bindValues(servers) {
    return { bindLan: servers.bindLan, bindHost: servers.bindHost };
}

// The stored viewer choice replaces the tweaks.json default for each key the operator did not set
function applyStoredBind(tweaks) {
    bindChoice.base = bindValues(tweaks.servers);
    bindChoice.dir = dataDir();
    bindChoice.stored = bindStore.load(bindChoice.dir, WEB_ROOT);
    tweaks.servers = Object.assign({}, tweaks.servers, bindStore.effective(bindChoice.base, operatorBind, bindChoice.stored));
}

function loadTweaks() {
    var base = baseTweaks();
    bindChoice.defaults = bindValues(base.servers || {});
    var tweaks = overlayFromEnv(base);
    if (!tweaks.servers || typeof tweaks.servers !== 'object' || Array.isArray(tweaks.servers)) tweaks.servers = DEFAULT_TWEAKS.servers;
    if (!Array.isArray(tweaks.servers.candidates) || !tweaks.servers.candidates.length) tweaks.servers.candidates = DEFAULT_TWEAKS.servers.candidates.slice();
    if (!tweaks.servers.secureLink) tweaks.servers.secureLink = {};
    if (!tweaks.servers.coreUrl) tweaks.servers.coreUrl = DEFAULT_TWEAKS.servers.coreUrl;
    if (typeof tweaks.servers.bindLan !== 'boolean') tweaks.servers.bindLan = false;
    if (!tweaks.servers.bindHost) tweaks.servers.bindHost = DEFAULT_TWEAKS.servers.bindHost;
    if (!bindHost.validBindHost(tweaks.servers.bindHost)) {
        console.error('[service] ' + bindHost.REFUSED);
        tweaks.servers.bindHost = '127.0.0.1';
    }
    applyStoredBind(tweaks);
    if (!tweaks.servers.lanPair) tweaks.servers.lanPair = { idleDays: 0 };
    if (!tweaks.servers.phonePair) tweaks.servers.phonePair = DEFAULT_TWEAKS.servers.phonePair;
    if (!Array.isArray(tweaks.servers.publicOrigins)) tweaks.servers.publicOrigins = [];
    return tweaks;
}

function parsedCoreUrl(value) {
    var parsed = url.parse(String(value || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    if (!parsed.port) parsed.port = parsed.protocol === 'https:' ? '443' : '80';
    return parsed;
}

function loadProxyUrl(tweaks) {
    var parsed = parsedCoreUrl(tweaks.servers.coreUrl);
    if (parsed) return parsed;
    console.error('[service] servers.coreUrl is invalid, so the default server is used');
    tweaks.servers.coreUrl = DEFAULT_TWEAKS.servers.coreUrl;
    return parsedCoreUrl(DEFAULT_TWEAKS.servers.coreUrl);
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
// The address the main listener actually bound to, set by launch.js once it listens; null before that
state.boundHost = null;
// The layers that decide the listen address of the next start (see bind-choice-store.js)
state.bindChoice = bindChoice;
state.pendingMessages = [];

state.proxyUrl = loadProxyUrl(tweaks);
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
