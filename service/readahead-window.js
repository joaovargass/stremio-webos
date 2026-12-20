// One in-memory download window for readahead.js: upstream read, mirrors, and player serving.
var http = require('http');
var EventEmitter = require('events');

var MB = 1024 * 1024;

function responseGone(res) {
    return !res || res.destroyed || res.finished || res.writableEnded;
}

function sendUnsatisfiableRange(res, total) {
    if (responseGone(res)) return;
    var size = typeof total === 'number' && isFinite(total) ? String(total) : '*';
    res.writeHead(416, { 'Content-Range': 'bytes */' + size });
    res.end();
}

function Window(owner, req, upstream, start) {
    EventEmitter.call(this);
    this.owner = owner;
    this.path = req.url;
    this.origin = start;
    this.start = start;
    this.end = start;
    this.chunks = [];
    this.readers = [];
    this.headers = null;
    this.total = null;
    this.failed = false;
    this.done = false;
    this.paused = false;
    this.idleTimer = null;
    this.requestHeaders = req.headers;
    this.generation = 0;
    this.segments = [];
    this.helpers = {};
    this.mirrorBytes = 0;
    this.lastReadPos = null;
    this.open(upstream, start);
    var self = this;
    this.mirrorTimer = setInterval(function() { self.fillFromMirrors(); }, 1000);
}

Window.prototype = Object.create(EventEmitter.prototype);

Window.prototype.open = function(upstream, from) {
    var self = this;
    var gen = ++this.generation;
    var current = function() { return gen === self.generation; };
    var headers = Object.assign({}, this.requestHeaders, { range: 'bytes=' + from + '-' });
    this.upstream = upstream;
    this.upstreamReq = http.request({ hostname: upstream.hostname, port: upstream.port, path: this.path, method: 'GET', headers: headers }, function(res) {
        if (!current()) return res.resume();
        var contentRange = /\/(\d+)$/.exec(res.headers['content-range'] || '');
        if (res.statusCode !== 206 || !contentRange) {
            res.resume();
            return self.fail();
        }
        if (self.total === null) {
            self.total = parseInt(contentRange[1], 10);
            self.headers = res.headers;
        }
        self.upstreamRes = res;
        res.on('data', function(chunk) { if (current()) self.push(chunk); });
        res.on('end', function() { if (current()) { self.done = true; self.emit('data'); } });
        res.on('error', function() { if (current()) self.fail(); });
        res.on('aborted', function() { if (current() && !self.done && !self.failed) self.fail(); });
        res.on('close', function() { if (current() && !self.done && !self.failed) self.fail(); });
        self.emit('headers');
    });
    this.upstreamReq.setTimeout(this.owner.config.upstreamTimeoutMs || 120000, function() {
        if (current()) {
            self.upstreamReq.destroy();
            self.fail();
        }
    });
    this.upstreamReq.on('error', function() { if (current()) self.fail(); });
    this.upstreamReq.end();
};

Window.prototype.switchSource = function(upstream) {
    var previous = this.upstreamReq;
    this.paused = false;
    this.open(upstream, this.end);
    if (previous) previous.destroy();
};

Window.prototype.fillFromMirrors = function() {
    if (this.failed || this.done || this.total === null) return;
    var mirrors = this.owner.mirrorsFor(this.path);
    if (!mirrors.length) return;
        var chunk = ((this.owner.config.mirrors || {}).chunkMb || 8) * MB;
        var limit = this.owner.limitFor(this);
        if (!isFinite(limit)) return;
    var self = this;
    var used = this.heldBytes() + this.inflightBytes();
    var mirrorUsed = this.segmentBytes() + this.inflightBytes();
    mirrors.forEach(function(mirror) {
        var helper = self.helpers[mirror.key] = self.helpers[mirror.key] || { busy: false, restUntil: 0 };
        if (helper.busy || Date.now() < helper.restUntil) return;
        var from = Math.max(self.end + chunk, self.frontier());
        if (from >= self.total) return;
        var to = Math.min(from + chunk, self.total) - 1;
        if (used + (to - from + 1) > limit || mirrorUsed + (to - from + 1) > limit / 2) return;
        used += to - from + 1;
        mirrorUsed += to - from + 1;
        self.fetchMirror(mirror, helper, from, to);
    });
};

Window.prototype.frontier = function() {
    var edge = this.end;
    this.segments.forEach(function(s) { edge = Math.max(edge, s.offset + s.data.length); });
    var helpers = this.helpers;
    Object.keys(helpers).forEach(function(key) { if (helpers[key].busy) edge = Math.max(edge, helpers[key].to + 1); });
    return edge;
};

Window.prototype.segmentBytes = function() {
    return this.segments.reduce(function(sum, s) { return sum + s.data.length; }, 0);
};

Window.prototype.inflightBytes = function() {
    var helpers = this.helpers;
    return Object.keys(helpers).reduce(function(sum, key) { return sum + (helpers[key].busy ? helpers[key].to - helpers[key].from + 1 : 0); }, 0);
};

Window.prototype.fetchMirror = function(mirror, helper, from, to) {
    var self = this;
    var parts = [];
    helper.busy = true;
    helper.from = from;
    helper.to = to;
    var done = function(ok) {
        if (!helper.busy) return;
        helper.busy = false;
        helper.req = null;
        var data = ok ? Buffer.concat(parts) : null;
        if (!data || data.length !== to - from + 1) {
            helper.restUntil = Date.now() + 30000;
            return;
        }
        if (self.failed) return;
        self.mirrorBytes += data.length;
        self.segments.push({ offset: from, data: data });
        self.segments.sort(function(a, b) { return a.offset - b.offset; });
        self.mergeSegments();
    };
    helper.req = http.get({ hostname: mirror.hostname, port: mirror.port, path: mirror.path, headers: { Range: 'bytes=' + from + '-' + to } }, function(res) {
        var total = /\/(\d+)$/.exec(res.headers['content-range'] || '');
        if (res.statusCode !== 206 || !total || parseInt(total[1], 10) !== self.total) {
            res.resume();
            return done(false);
        }
        res.on('data', function(part) { parts.push(part); });
        res.on('end', function() { done(true); });
        res.on('error', function() { done(false); });
    });
    helper.req.setTimeout(120000, function() { helper.req.destroy(); });
    helper.req.on('error', function() { done(false); });
};

Window.prototype.mergeSegments = function() {
    var jumped = false;
    while (this.segments.length && this.segments[0].offset <= this.end) {
        var seg = this.segments.shift();
        var skip = this.end - seg.offset;
        if (skip >= seg.data.length) continue;
        var data = skip ? seg.data.slice(skip) : seg.data;
        this.chunks.push({ offset: this.end, data: data });
        if (this.owner.onChunk) this.owner.onChunk(this.path, this.end, data);
        this.end += data.length;
        jumped = true;
    }
    if (!jumped) return;
    if (this.end >= this.total) {
        this.done = true;
        if (this.upstreamReq) this.upstreamReq.destroy();
    } else {
        var previous = this.upstreamReq;
        this.paused = false;
        this.open(this.upstream, this.end);
        if (previous) previous.destroy();
    }
    this.trim();
    this.emit('data');
};

Window.prototype.fail = function() {
    this.failed = true;
    if (this.mirrorTimer) {
        clearInterval(this.mirrorTimer);
        this.mirrorTimer = null;
    }
    if (this.upstreamReq) this.upstreamReq.destroy();
    this.emit('headers');
    this.emit('data');
    if (!this.readers.length) this.scheduleIdle();
};

Window.prototype.push = function(chunk) {
    this.chunks.push({ offset: this.end, data: chunk });
    if (this.owner.onChunk) this.owner.onChunk(this.path, this.end, chunk);
    this.end += chunk.length;
    this.trim();
    if (this.segments.length && this.segments[0].offset <= this.end) return this.mergeSegments();
    if (this.heldBytes() >= this.owner.limitFor(this) && !this.paused) {
        this.paused = true;
        this.upstreamRes.pause();
    }
    this.emit('data');
};

Window.prototype.minReaderPos = function() {
    if (!this.readers.length) return null;
    return Math.min.apply(null, this.readers.map(function(r) { return r.pos; }));
};

Window.prototype.aheadBytes = function() {
    var pos = this.minReaderPos();
    return this.end - (pos === null ? this.start : pos);
};

Window.prototype.aheadOfPlayer = function() {
    var pos = this.minReaderPos();
    if (pos === null) pos = this.lastReadPos === null ? this.start : this.lastReadPos;
    return Math.max(0, this.end - pos);
};

Window.prototype.heldBytes = function() {
    return this.aheadBytes() + this.segmentBytes();
};

Window.prototype.trim = function() {
    var pos = this.minReaderPos();
    if (pos === null) return;
    var keepFrom = pos - this.owner.config.backMb * MB;
    while (this.chunks.length && this.chunks[0].offset + this.chunks[0].data.length <= keepFrom) {
        var dropped = this.chunks.shift();
        this.start = dropped.offset + dropped.data.length;
    }
};

Window.prototype.maybeResume = function() {
    this.trim();
    if (this.paused && this.heldBytes() < this.owner.limitFor(this) * 0.75) {
        this.paused = false;
        this.upstreamRes.resume();
    }
};

Window.prototype.slice = function(pos, limit) {
    for (var i = 0; i < this.chunks.length; i++) {
        var c = this.chunks[i];
        if (pos >= c.offset && pos < c.offset + c.data.length) {
            var from = pos - c.offset;
            return c.data.slice(from, Math.min(c.data.length, from + limit));
        }
    }
    return null;
};

Window.prototype.attach = function(req, res, range, passthrough) {
    var self = this;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (range.end !== null && range.end < range.start) {
        sendUnsatisfiableRange(res, this.total);
        return;
    }
    if (responseGone(res)) return;
    var start = function() {
        if (responseGone(res)) return;
        if (self.failed || self.total === null) return passthrough();
        var last = range.end === null ? self.total - 1 : Math.min(range.end, self.total - 1);
        if (range.start > last) {
            sendUnsatisfiableRange(res, self.total);
            return;
        }
        var headers = {
            'Content-Type': self.headers['content-type'] || 'application/octet-stream',
            'Accept-Ranges': 'bytes',
            'Content-Range': 'bytes ' + range.start + '-' + last + '/' + self.total,
            'Content-Length': last - range.start + 1
        };
        res.writeHead(206, headers);
        self.serve(res, { pos: range.start, last: last, res: res });
    };
    var onAbort = function() { self.removeListener('headers', start); };
    res.on('close', onAbort);
    if (this.headers || this.failed) start();
    else this.once('headers', start);
};

function finishWindowServe(windowObj, reader, state, pump) {
    if (state.finished) return;
    state.finished = true;
    windowObj.lastReadPos = reader.pos;
    windowObj.removeListener('data', pump);
    windowObj.readers = windowObj.readers.filter(function(r) { return r !== reader; });
    windowObj.maybeResume();
    if (!windowObj.readers.length) windowObj.scheduleIdle();
}

function resumeWindowDrain(reader, pump) {
    reader.waitingDrain = false;
    pump();
}

function pumpWindowServe(windowObj, res, reader, state, finish, pump) {
    if (reader.waitingDrain) return;
    while (!state.finished && reader.pos <= reader.last) {
        var bytes = windowObj.slice(reader.pos, Math.min(256 * 1024, reader.last - reader.pos + 1));
        if (!bytes) break;
        reader.pos += bytes.length;
        var more = res.write(bytes);
        windowObj.maybeResume();
        if (!more) {
            reader.waitingDrain = true;
            return res.once('drain', resumeWindowDrain.bind(null, reader, pump));
        }
    }
    if (reader.pos > reader.last) {
        res.end();
        finish();
        return;
    }
    if (windowObj.failed || (windowObj.done && reader.pos >= windowObj.end)) {
        res.destroy();
        finish();
    }
}

Window.prototype.serve = function(res, reader) {
    var self = this;
    var state = { finished: false };
    var pump;
    reader.res = res;
    this.readers.push(reader);
    var finish = function() { finishWindowServe(self, reader, state, pump); };
    pump = function() { pumpWindowServe(self, res, reader, state, finish, pump); };
    res.on('close', finish);
    this.on('data', pump);
    pump();
};

Window.prototype.scheduleIdle = function() {
    var self = this;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(function() {
        if (!self.readers.length && self.owner.buffer === self) {
            self.destroy();
            self.owner.buffer = null;
        }
    }, this.owner.config.idleMs);
};

function endWindowReader(reader) {
    var res = reader && reader.res;
    if (responseGone(res)) return;
    if (reader.pos > reader.last) return;
    res.destroy();
}

Window.prototype.destroy = function() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.mirrorTimer) clearInterval(this.mirrorTimer);
    if (this.upstreamReq) this.upstreamReq.destroy();
    var helpers = this.helpers;
    Object.keys(helpers).forEach(function(key) { if (helpers[key].req) helpers[key].req.destroy(); });
    this.failed = true;
    this.emit('headers');
    this.emit('data');
    this.readers.slice().forEach(endWindowReader);
    this.chunks = [];
    this.segments = [];
    this.removeAllListeners();
};

Window.sendUnsatisfiableRange = sendUnsatisfiableRange;

module.exports = Window;