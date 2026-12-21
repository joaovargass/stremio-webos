// RAM read-ahead buffer for the streaming proxy.
//
// The webOS media pipeline keeps only ~30 s of video buffered. This module keeps
// one upstream reader per playing file, downloads ahead of the player into memory
// up to a budget that shrinks when the TV runs low on RAM, and serves the player
// from that memory. Requests far away from the buffered window (container index
// reads at the end of a file) are passed through untouched.
var fs = require('fs');
var Window = require('./readahead-window');

var MB = 1024 * 1024;
var PROBE_MAX_BYTES = MB;
var MEMORY_READ_MS = 1000;
var memory = { at: 0, bytes: Infinity };

function availableBytes() {
    // MemAvailable reflects reclaimable cache, unlike os.freemem() on Node 16; read at most once a second, since every downloaded chunk asks
    if (Date.now() - memory.at < MEMORY_READ_MS) return memory.bytes;
    memory.at = Date.now();
    try {
        var match = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
        memory.bytes = match ? parseInt(match[1], 10) * 1024 : Infinity;
    } catch (_) {
        memory.bytes = Infinity;
    }
    return memory.bytes;
}

function parseRange(header) {
    // Only single "bytes=start-end" ranges are handled; anything else passes through
    var match = /^bytes=(\d+)-(\d*)$/.exec(header || 'bytes=0-');
    return match ? { start: parseInt(match[1], 10), end: match[2] ? parseInt(match[2], 10) : null } : null;
}

function numberOr(value, fallback) {
    return typeof value === 'number' && isFinite(value) ? value : fallback;
}

function urlPath(value) {
    var s = String(value || '');
    var q = s.indexOf('?');
    return q === -1 ? s : s.slice(0, q);
}

function applyReadAheadDefaults(config) {
    config.reserveMb = numberOr(config.reserveMb, 80);
    config.minMb = numberOr(config.minMb, 8);
    config.maxMb = numberOr(config.maxMb, 64);
    config.warmupMb = numberOr(config.warmupMb, 4);
    config.backMb = numberOr(config.backMb, 4);
    config.joinGapMb = numberOr(config.joinGapMb, 8);
    config.idleMs = numberOr(config.idleMs, 60000);
    config.upstreamTimeoutMs = numberOr(config.upstreamTimeoutMs, 120000);
    if (!config.mirrors || typeof config.mirrors !== 'object') config.mirrors = {};
    config.mirrors.chunkMb = numberOr(config.mirrors.chunkMb, 8);
}

function ReadAhead(config) {
    this.config = config || {};
    applyReadAheadDefaults(this.config);
    this.buffer = null;
    // Set by the proxy: other torrents verified to hold the same file, as { key, hostname, port, path }
    this.mirrorsFor = function() { return []; };
    // Set by the proxy: called with every chunk the window receives, in file order
    this.onChunk = null;
}

ReadAhead.prototype.budget = function() {
    // Cap the window by config and by the RAM left above the reserve
    var spare = availableBytes() - this.config.reserveMb * MB;
    var cap = Math.max(this.config.minMb * MB, Math.min(this.config.maxMb * MB, spare));
    return isFinite(cap) ? cap : this.config.minMb * MB;
};

ReadAhead.prototype.limitFor = function(window) {
    // Keep a small window while the player only probes headers, the full budget once it reads on
    var warm = this.config.warmupMb * MB;
    var pos = window.minReaderPos();
    var consumed = pos === null ? 0 : pos - window.origin;
    var limit = consumed < warm ? warm : this.budget();
    return isFinite(limit) && limit > 0 ? limit : warm;
};

ReadAhead.prototype.status = function() {
    // Snapshot for the diagnostics panel
    var b = this.buffer;
    if (!b) return { enabled: this.config.enabled, active: false, budgetMb: Math.round(this.budget() / MB) };
    var reader = b.minReaderPos();
    return {
        enabled: this.config.enabled,
        active: true,
        path: b.path,
        total: b.total,
        start: b.start,
        end: b.end,
        readerPos: reader,
        aheadBytes: b.aheadOfPlayer(),
        readers: b.readers.length,
        heldBytes: b.heldBytes(),
        mirrorBytes: b.mirrorBytes,
        segments: b.segments.length,
        paused: b.paused,
        done: b.done,
        limitMb: Math.round(this.limitFor(b) / MB),
        budgetMb: Math.round(this.budget() / MB)
    };
};

ReadAhead.prototype.held = function(path) {
    // The chunks of the open window of a file, as { offset, data }
    var b = this.buffer;
    return b && urlPath(b.path) === path ? b.chunks.slice() : [];
};

ReadAhead.prototype.resetFor = function(hash) {
    // Drop the window of one torrent so its next request opens a fresh one; other files keep theirs
    var b = this.buffer;
    if (!b || b.path.toLowerCase().indexOf(hash) === -1) return false;
    b.destroy();
    this.buffer = null;
    return true;
};

ReadAhead.prototype.reroute = function(hash, upstream) {
    // Move the open window of one torrent to another server without the player noticing; false when there is none
    var b = this.buffer;
    if (!b || b.done || b.failed || b.path.toLowerCase().indexOf(hash) === -1) return false;
    b.switchSource(upstream);
    return true;
};

ReadAhead.prototype.handle = function(req, res, upstream, passthrough) {
    // Serve a stream request from the window, or decide to pass it through
    var range = parseRange(req.headers.range);
    if (!this.config.enabled || req.method !== 'GET' || !range) return passthrough();
    var b = this.buffer;
    var sameFile = !!b && urlPath(b.path) === urlPath(req.url);
    if (range.end !== null && range.end < range.start) {
        Window.sendUnsatisfiableRange(res, sameFile ? b.total : null);
        return;
    }
    var near = sameFile && range.start >= b.start && range.start <= b.end + this.config.joinGapMb * MB;
    // A window someone is reading stays put: far reads of the same file and reads of other files go straight through
    if (b && !near && b.readers.length > 0) return passthrough();
    // An idle window of another file is dropped so a small probe of the new file cannot keep the old download alive
    if (b && !sameFile && b.readers.length === 0) {
        b.destroy();
        this.buffer = null;
        b = null;
        near = false;
    }
    // Small header or index reads never replace a window that is open between two segment requests
    if (b && sameFile && !near && range.end !== null && range.end - range.start < PROBE_MAX_BYTES) return passthrough();
    if (!near) {
        if (b) b.destroy();
        b = this.buffer = new Window(this, req, upstream, range.start);
    }
    b.attach(req, res, range, passthrough);
};

module.exports = ReadAhead;