// Short-lived RAM copies of streaming server answers that the TV asks for more than once.
//
// The core and the tweaks each ask for the subtitle hash and the track list of the same
// video, and the TV media pipeline reads the start of an HLS conversion twice (once to
// probe it, once to play it). Every repeat costs the TV server real work: track parsing,
// file reads on a cold torrent, or a whole segment encoded again after the converter was
// told to cancel its running job. One answer is streamed to the first caller while it is
// copied; identical requests that arrive meanwhile wait for it, later ones get the copy.

function AnswerCache(config) {
    this.config = config || {};
    // No prototype: a key such as "constructor" or "__proto__" is an entry name, never a built-in member
    this.entries = Object.create(null);
    this.bytes = 0;
}

AnswerCache.prototype.drop = function(key) {
    // Forget one stored answer and release its bytes
    var entry = this.entries[key];
    if (!entry) return;
    if (entry.body) this.bytes -= entry.body.length;
    delete this.entries[key];
};

AnswerCache.prototype.evict = function(group) {
    // Keep one group only when configured, then remove expired and oldest answers until the limits hold
    var self = this;
    var now = Date.now();
    Object.keys(this.entries).forEach(function(key) {
        var entry = self.entries[key];
        if (!entry.body) return;
        if (now - entry.at > self.config.ttlMs || (self.config.singleGroup && entry.group !== group)) self.drop(key);
    });
    // Oldest first, so the newest answers survive the size and count limits
    var keys = Object.keys(this.entries).filter(function(key) { return self.entries[key].body; }).sort(function(a, b) { return self.entries[a].at - self.entries[b].at; });
    while (keys.length && (this.bytes > this.config.maxBytes || keys.length > this.config.maxEntries)) this.drop(keys.shift());
};

AnswerCache.prototype.reply = function(res, entry) {
    // Write a stored answer to a caller that is still listening
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(entry.status, entry.headers);
    res.end(entry.body);
};

AnswerCache.prototype.clearDeadline = function(entry) {
    if (!entry || !entry.deadline) return;
    clearTimeout(entry.deadline);
    entry.deadline = null;
};

AnswerCache.prototype.armDeadline = function(key, entry, refetch) {
    // An in-flight answer that never finishes must not leave waiters hanging
    var self = this;
    if (!entry || entry.deadline) return;
    entry.deadline = setTimeout(function() {
        if (self.entries[key] !== entry || !entry.waiters) return;
        self.clearDeadline(entry);
        delete self.entries[key];
        entry.waiters.forEach(function(waiter) { if (!waiter.destroyed && !waiter.headersSent) refetch(waiter); });
        entry.waiters = [];
    }, this.config.waitMs || 30000);
};

AnswerCache.prototype.serve = function(key, res) {
    // Answer from memory or join the identical request in flight; false when the caller must fetch it
    var entry = this.entries[key];
    if (!entry) return false;
    if (entry.waiters) {
        if (entry.waiters.length >= (this.config.maxWaiters || 8)) return false;
        entry.waiters.push(res);
        return true;
    }
    if (Date.now() - entry.at > this.config.ttlMs) {
        this.drop(key);
        return false;
    }
    this.reply(res, entry);
    return true;
};

AnswerCache.prototype.begin = function(key, group, refetch) {
    // Mark the request as in flight before its answer arrives, so identical ones wait for it
    var existing = this.entries[key];
    if (existing && existing.waiters) return existing;
    var entry = { waiters: [], group: group, started: false };
    this.entries[key] = entry;
    if (typeof refetch === 'function') this.armDeadline(key, entry, refetch);
    return entry;
};

AnswerCache.prototype.abandon = function(key, refetch) {
    // A request that failed before any answer sends its waiters to fetch their own
    var entry = this.entries[key];
    if (!entry || !entry.waiters || entry.started) return;
    this.clearDeadline(entry);
    delete this.entries[key];
    entry.waiters.forEach(function(waiter) { if (!waiter.destroyed && !waiter.headersSent) refetch(waiter); });
};

AnswerCache.prototype.finishCapture = function(key, entry, stored, refetch) {
    // Keep the copy only when this capture still owns the slot; a newer in-flight entry keeps its waiters
    this.clearDeadline(entry);
    var owns = this.entries[key] === entry;
    if (owns) delete this.entries[key];
    if (!stored) {
        if (owns) entry.waiters.forEach(function(waiter) { if (!waiter.destroyed && !waiter.headersSent) refetch(waiter); });
        return;
    }
    if (this.entries[key] === undefined) {
        this.entries[key] = stored;
        this.bytes += stored.body.length;
        this.evict(entry.group);
    }
    if (owns) entry.waiters.forEach(function(waiter) { this.reply(waiter, stored); }, this);
};

AnswerCache.prototype.capture = function(key, proxyRes, res, refetch) {
    // Stream the upstream answer to the first caller, copy it, then keep it and hand it to the callers that waited
    var self = this;
    var current = this.entries[key];
    var entry = current && current.waiters ? current : { waiters: [], group: current ? current.group : null };
    if (this.entries[key] === undefined || this.entries[key] === entry) this.entries[key] = entry;
    var chunks = [];
    var size = 0;
    var complete = false;
    entry.started = true;
    this.armDeadline(key, entry, refetch);
    if (!res.destroyed) res.writeHead(proxyRes.statusCode, proxyRes.headers);
    // A first caller that hangs up stops receiving, while the copy keeps filling for the others
    proxyRes.on('data', function(chunk) {
        size += chunk.length;
        if (!res.destroyed) {
            var more = res.write(chunk);
            if (!more) {
                proxyRes.pause();
                res.once('drain', function() { proxyRes.resume(); });
            }
        }
        // An answer larger than one entry may hold is only streamed, never copied
        if (size <= self.config.maxEntryBytes) chunks.push(chunk);
    });
    proxyRes.on('end', function() {
        complete = true;
        if (!res.destroyed) res.end();
    });
    proxyRes.on('close', function() {
        // An answer cut short upstream can only drop the first caller's connection
        if (!complete && !res.destroyed) res.destroy();
        // Range belongs in the caller key; Content-Encoding does not, so an encoded body is never stored
        var encoding = String((proxyRes.headers && proxyRes.headers['content-encoding']) || '').toLowerCase();
        var encoded = encoding && encoding !== 'identity';
        var keep = complete && !encoded && (proxyRes.statusCode === 200 || proxyRes.statusCode === 206) && size <= self.config.maxEntryBytes;
        var stored = keep ? { at: Date.now(), group: entry.group, status: proxyRes.statusCode, headers: proxyRes.headers, body: Buffer.concat(chunks) } : null;
        self.finishCapture(key, entry, stored, refetch);
    });
};

AnswerCache.prototype.status = function() {
    // Stored answers and their bytes, for the diagnostics status
    var self = this;
    return { entries: Object.keys(this.entries).filter(function(key) { return self.entries[key].body; }).length, bytes: this.bytes };
};

module.exports = AnswerCache;
