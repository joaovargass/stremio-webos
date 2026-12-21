// Embedded text subtitles of a Matroska file, read from the bytes the proxy already holds for the player.
// The TV's own player lists these tracks but gives no sign of drawing them, so the page draws them from the
// cues this module returns. Nothing is downloaded for it: the read-ahead window feeds every chunk it receives
// (the ones it holds when the page first asks, then each new one) to a scanner that walks the Matroska
// clusters, skipping the video and audio blocks by their size and keeping the blocks of the text tracks.
// A read that starts anywhere in the file (a seek) is joined at the next cluster header.
var url = require('url');
var matroska = require('./embedsubs-matroska');

var MAX_CUES_PER_TRACK = 4000;
// Cue text kept per track: a count cap alone still allows 4000 blocks of 64 KB
var MAX_CUE_BYTES = 1048576;
var MAX_TAPS = 2;
var taps = {};

function Scanner(layout) {
    this.layout = layout;
    this.byNumber = {};
    layout.subtitles.forEach(function(track, index) { this.byNumber[track.number] = { track: track, index: index }; }, this);
    this.cues = layout.subtitles.map(function() { return []; });
    this.bytes = layout.subtitles.map(function() { return 0; });
    this.seen = layout.subtitles.map(function() { return Object.create(null); });
    this.expected = null;
    this.synced = false;
    this.carry = Buffer.alloc(0);
    this.skip = 0;
    this.clusterMs = 0;
    this.fromMs = null;
    this.toMs = null;
}

Scanner.prototype.restart = function() {
    this.synced = false;
    this.carry = Buffer.alloc(0);
    this.skip = 0;
    this.fromMs = null;
    this.toMs = null;
    this.cues = this.cues.map(function() { return []; });
    this.bytes = this.bytes.map(function() { return 0; });
    this.seen = this.seen.map(function() { return Object.create(null); });
};

Scanner.prototype.block = function(payload, durationMs) {
    var number = matroska.vint(payload, 0, false);
    var entry = number && this.byNumber[number.value];
    if (!entry || payload.length < number.len + 3 || ((payload[number.len + 2] >> 1) & 3)) return;
    var at = this.clusterMs + payload.readInt16BE(number.len) * this.layout.scaleMs;
    var text = '';
    try { text = matroska.cueText(entry.track, payload.slice(number.len + 3)); } catch (_) { return; }
    if (!text) return;
    var list = this.cues[entry.index];
    var cue = { s: Math.round(at), e: Math.round(at + (durationMs === null ? 4000 : durationMs)), t: text };
    var seen = this.seen[entry.index];
    var mark = cue.s + '|' + cue.t;
    if (seen[mark]) return;
    seen[mark] = true;
    list.push(cue);
    this.bytes[entry.index] += cue.t.length;
    // Oldest cues go first until both the count and the byte limits hold
    while (list.length > 1 && (list.length > MAX_CUES_PER_TRACK || this.bytes[entry.index] > MAX_CUE_BYTES)) {
        var gone = list.shift();
        this.bytes[entry.index] -= gone.t.length;
        delete seen[gone.s + '|' + gone.t];
    }
};

Scanner.prototype.group = function(payload) {
    var inner = null;
    var duration = null;
    var scale = this.layout.scaleMs;
    matroska.children(payload, 0, payload.length, function(el) {
        if (el.id === matroska.ID.BLOCK) inner = payload.slice(el.start, Math.min(el.end, payload.length));
        else if (el.id === matroska.ID.DURATION) duration = matroska.uint(payload, el.start, el.end) * scale;
    });
    if (inner) this.block(inner, duration);
};

Scanner.prototype.findCluster = function(buf) {
    var from = 0;
    var attempts = 0;
    var maxAttempts = Math.max(64, buf.length);
    while (attempts++ < maxAttempts) {
        var at = buf.indexOf(matroska.CLUSTER_ID, from);
        if (at === -1) return -1;
        var found = matroska.clusterHeaderAt(buf, at);
        if (found !== null) return found;
        var size = matroska.vint(buf, at + 4, false);
        from = size ? at + 4 + size.len : at + 1;
        if (from <= at) from = at + 1;
    }
    return -1;
};

Scanner.prototype.syncToCluster = function(buf, pos) {
    var found = this.findCluster(buf.slice(pos));
    if (found <= -2) return { pos: pos + (-2 - found), stop: true };
    if (found === -1) return { pos: Math.max(pos, buf.length - 16), stop: true };
    this.synced = true;
    return { pos: pos + found, stop: false };
};

Scanner.prototype.skipBytes = function(buf, pos) {
    var take = Math.min(this.skip, buf.length - pos);
    this.skip -= take;
    return { pos: pos + take, stop: this.skip > 0 };
};

Scanner.prototype.applyElement = function(buf, el) {
    if (el.id === matroska.ID.TIMECODE) {
        this.clusterMs = matroska.uint(buf, el.start, el.end) * this.layout.scaleMs;
        if (this.fromMs === null) this.fromMs = this.clusterMs;
        this.toMs = Math.max(this.toMs === null ? 0 : this.toMs, this.clusterMs);
    } else if (el.id === matroska.ID.SIMPLE_BLOCK) {
        this.block(buf.slice(el.start, el.end), null);
    } else {
        this.group(buf.slice(el.start, el.end));
    }
};

Scanner.prototype.consumeElement = function(buf, pos) {
    var el = matroska.element(buf, pos);
    if (!el) {
        if (buf.length - pos >= 12) {
            this.synced = false;
            return { pos: pos + 1, stop: false };
        }
        return { pos: pos, stop: true };
    }
    var size = el.end === Infinity ? Infinity : el.end - el.start;
    if (el.id === matroska.ID.CLUSTER || el.end === Infinity) return { pos: el.start, stop: false };
    if ((el.id === matroska.ID.TIMECODE && size <= 8) || ((el.id === matroska.ID.SIMPLE_BLOCK || el.id === matroska.ID.GROUP) && size <= matroska.MAX_BLOCK_BYTES)) {
        if (el.end > buf.length) return { pos: pos, stop: true };
        this.applyElement(buf, el);
        return { pos: el.end, stop: false };
    }
    this.skip = size;
    return { pos: el.start, stop: false };
};

Scanner.prototype.feed = function(offset, data) {
    if (this.expected !== offset) this.restart();
    this.expected = offset + data.length;
    var buf = this.carry.length ? Buffer.concat([this.carry, data]) : data;
    var pos = 0;
    for (;;) {
        var step;
        if (!this.synced) {
            step = this.syncToCluster(buf, pos);
            pos = step.pos;
            if (step.stop) break;
        }
        if (this.skip > 0) {
            step = this.skipBytes(buf, pos);
            pos = step.pos;
            if (step.stop) break;
        }
        step = this.consumeElement(buf, pos);
        pos = step.pos;
        if (step.stop) break;
    }
    this.carry = Buffer.from(buf.slice(Math.min(pos, buf.length)));
};

function tapKey(media) {
    // One key for tap, read, open and forget: the path of the media, never the host or the query
    var raw = String(media || '');
    var parsed = url.parse(raw);
    return parsed.pathname || raw.split('?')[0];
}

function tap(path, offset, data) {
    var entry = taps[tapKey(path)];
    if (!entry || !entry.scanner) return;
    entry.usedAt = Date.now();
    try {
        entry.scanner.feed(offset, data);
    } catch (err) {
        console.warn('[subtitles] Reading the embedded subtitles failed, they are off for this video: ' + err.message);
        entry.scanner = null;
    }
}

function evictOldestTap(store) {
    var map = store || taps;
    var keys = Object.keys(map);
    var oldest = keys[0];
    keys.forEach(function(key) {
        if ((map[key].usedAt || 0) < (map[oldest].usedAt || 0)) oldest = key;
    });
    if (oldest) delete map[oldest];
}

function openTap(path, media, held, timeoutMs) {
    var key = tapKey(path);
    var entry = taps[key];
    if (entry) {
        entry.usedAt = Date.now();
        return entry.ready;
    }
    if (Object.keys(taps).length >= MAX_TAPS) evictOldestTap();
    entry = taps[key] = { scanner: null, layout: null, usedAt: Date.now() };
    entry.ready = matroska.getHead(media, timeoutMs).then(function(head) {
        var layout = matroska.parseLayout(head);
        var scanner = new Scanner(layout);
        held().forEach(function(chunk) { scanner.feed(chunk.offset, chunk.data); });
        entry.layout = layout;
        entry.scanner = scanner;
        return entry;
    }).catch(function(err) {
        if (!err.permanent) delete taps[key];
        entry.error = err;
        throw err;
    });
    return entry.ready;
}

function read(options) {
    var path = tapKey(options.media);
    var entry = taps[path];
    if (entry && entry.error && entry.error.permanent) return Promise.reject(entry.error);
    return openTap(path, options.media, options.held, options.timeoutMs || 40000).then(function(open) {
        var track = open.layout.subtitles[options.track];
        if (!track) throw Object.assign(new Error('the file has no subtitle track number ' + options.track), { permanent: true });
        if (!matroska.isTextCodec(track.codec)) throw Object.assign(new Error('the subtitle format ' + track.codec + ' is not text'), { permanent: true });
        open.usedAt = Date.now();
        var scanner = open.scanner;
        if (scanner.toMs === null) throw new Error('the player has not read the video yet');
        var cues = scanner.cues[options.track].filter(function(c) { return c.e > options.fromMs && c.s < options.toMs; }).sort(function(a, b) { return a.s - b.s; });
        return { cues: cues, coveredFromMs: Math.round(scanner.fromMs), coveredToMs: Math.round(scanner.toMs), codec: track.codec, language: track.language };
    });
}

function forget(path) {
    delete taps[tapKey(path)];
}

module.exports = { read: read, tap: tap, forget: forget, isTextCodec: matroska.isTextCodec, Scanner: Scanner, parseLayout: matroska.parseLayout, evictOldestTap: evictOldestTap };