// Embedded text subtitles of a Matroska file, read from the bytes the proxy already holds for the player.
// The TV's own player lists these tracks but gives no sign of drawing them, so the page draws them from the
// cues this module returns. Nothing is downloaded for it: the read-ahead window feeds every chunk it receives
// (the ones it holds when the page first asks, then each new one) to a scanner that walks the Matroska
// clusters, skipping the video and audio blocks by their size and keeping the blocks of the text tracks.
// A read that starts anywhere in the file (a seek) is joined at the next cluster header.
var http = require('http');
var url = require('url');
var zlib = require('zlib');
var subtitles = require('./subtitles');

var ID = {
    SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, INFO: 0x1549A966, TIMECODE_SCALE: 0x2AD7B1, TRACKS: 0x1654AE6B,
    ENTRY: 0xAE, NUMBER: 0xD7, TYPE: 0x83, CODEC: 0x86, LANGUAGE: 0x22B59C, NAME: 0x536E, ENCODINGS: 0x6D80,
    ENCODING: 0x6240, COMPRESSION: 0x5034, COMP_ALGO: 0x4254, COMP_SETTINGS: 0x4255, CLUSTER: 0x1F43B675,
    TIMECODE: 0xE7, SIMPLE_BLOCK: 0xA3, GROUP: 0xA0, BLOCK: 0xA1, DURATION: 0x9B
};
var CLUSTER_ID = Buffer.from([0x1F, 0x43, 0xB6, 0x75]);
var TYPE_SUBTITLE = 0x11;
// The player drops these image formats from the track list it shows, so the track numbers it uses skip them too
var IMAGE_CODECS = ['S_HDMV/PGS', 'S_VOBSUB'];
var HEAD_BYTES = 1048576;
// A block of a text track is a few lines; anything larger is picture or sound and is skipped unread
var MAX_BLOCK_BYTES = 65536;
// A cluster holds a few seconds of media; a larger size is not a real cluster header
var MAX_CLUSTER_BYTES = 256 * 1048576;
var MAX_CUES_PER_TRACK = 4000;
var MAX_TAPS = 2;
var taps = {};

function vint(buf, pos, keepMarker) {
    // EBML variable-length integer at pos: its value (marker kept for element ids), its length, and whether every value bit is set
    if (pos >= buf.length) return null;
    var first = buf[pos];
    var len = 1;
    var mask = 0x80;
    while (len <= 8 && !(first & mask)) {
        len++;
        mask >>= 1;
    }
    if (len > 8 || pos + len > buf.length) return null;
    var value = keepMarker ? first : first & (mask - 1);
    var unknown = (first & (mask - 1)) === mask - 1;
    for (var i = 1; i < len; i++) {
        value = value * 256 + buf[pos + i];
        if (buf[pos + i] !== 0xFF) unknown = false;
    }
    return { value: value, len: len, unknown: unknown };
}

function element(buf, pos) {
    // Element header at pos: id, where its data starts and ends (end is Infinity while the size is unknown)
    var id = vint(buf, pos, true);
    if (!id || id.len > 4) return null;
    var size = vint(buf, pos + id.len, false);
    if (!size) return null;
    var start = pos + id.len + size.len;
    return { id: id.value, start: start, end: size.unknown ? Infinity : start + size.value };
}

function children(buf, start, end, visit) {
    // Visit the elements between start and end; stops at a header cut off by the end of the buffer
    var pos = start;
    while (pos < end) {
        var el = element(buf, pos);
        if (!el || el.start > buf.length) return;
        if (visit(el) === false || el.end === Infinity) return;
        pos = el.end;
    }
}

function uint(buf, start, end) {
    var value = 0;
    for (var i = start; i < end; i++) value = value * 256 + buf[i];
    return value;
}

function parseTracks(buf, el) {
    var tracks = [];
    children(buf, el.start, Math.min(el.end, buf.length), function(entry) {
        if (entry.id !== ID.ENTRY) return;
        var track = { number: 0, type: 0, codec: '', language: 'eng', name: '', compression: null };
        children(buf, entry.start, Math.min(entry.end, buf.length), function(field) {
            if (field.id === ID.NUMBER) track.number = uint(buf, field.start, field.end);
            else if (field.id === ID.TYPE) track.type = uint(buf, field.start, field.end);
            else if (field.id === ID.CODEC) track.codec = buf.toString('latin1', field.start, field.end);
            else if (field.id === ID.LANGUAGE) track.language = buf.toString('latin1', field.start, field.end);
            else if (field.id === ID.NAME) track.name = buf.toString('utf8', field.start, field.end);
            else if (field.id === ID.ENCODINGS) {
                // Subtitle tracks are often stored zlib-compressed or with a stripped common header
                children(buf, field.start, Math.min(field.end, buf.length), function(encoding) {
                    if (encoding.id !== ID.ENCODING) return;
                    children(buf, encoding.start, Math.min(encoding.end, buf.length), function(part) {
                        if (part.id !== ID.COMPRESSION) return;
                        track.compression = { algo: 0, settings: null };
                        children(buf, part.start, Math.min(part.end, buf.length), function(item) {
                            if (item.id === ID.COMP_ALGO) track.compression.algo = uint(buf, item.start, item.end);
                            else if (item.id === ID.COMP_SETTINGS) track.compression.settings = Buffer.from(buf.slice(item.start, item.end));
                        });
                    });
                });
            }
        });
        tracks.push(track);
    });
    return tracks;
}

function getHead(media, timeoutMs) {
    // The first part of the file, which holds the track list
    return new Promise(function(resolve, reject) {
        var target = url.parse(media);
        var chunks = [];
        var req = http.get({ host: target.hostname, port: target.port || 80, path: target.path, headers: { Range: 'bytes=0-' + (HEAD_BYTES - 1), 'Accept-Encoding': 'identity' } }, function(res) {
            if (res.statusCode !== 206) {
                res.resume();
                return reject(new Error('the server answered ' + res.statusCode + ' to a range request'));
            }
            res.on('data', function(chunk) { chunks.push(chunk); });
            res.on('end', function() { resolve(Buffer.concat(chunks)); });
            res.on('error', reject);
        });
        req.setTimeout(timeoutMs, function() { req.destroy(new Error('the server did not answer in time')); });
        req.on('error', reject);
    });
}

function parseLayout(head) {
    // Time scale and subtitle tracks of the file, from its first bytes
    var ebml = element(head, 0);
    var segment = ebml && element(head, ebml.end);
    if (!segment || segment.id !== ID.SEGMENT) throw Object.assign(new Error('not a Matroska file'), { permanent: true });
    var layout = { scaleMs: 1, tracks: [] };
    children(head, segment.start, head.length, function(el) {
        if (el.id === ID.CLUSTER) return false;
        if (el.id === ID.INFO) {
            children(head, el.start, Math.min(el.end, head.length), function(item) {
                if (item.id === ID.TIMECODE_SCALE) layout.scaleMs = uint(head, item.start, item.end) / 1e6;
            });
        } else if (el.id === ID.TRACKS) {
            if (el.end > head.length) throw new Error('the track list is larger than the part read');
            layout.tracks = parseTracks(head, el);
        }
    });
    if (!layout.tracks.length) throw new Error('no track list found');
    layout.subtitles = layout.tracks.filter(function(t) { return t.type === TYPE_SUBTITLE && IMAGE_CODECS.indexOf(t.codec) === -1; });
    return layout;
}

function isTextCodec(codec) {
    return /^S_(TEXT\/(UTF8|ASCII|ASS|SSA|WEBVTT)|ASS|SSA)$/.test(codec) || /^D_WEBVTT\//.test(codec);
}

function cueText(track, data) {
    // Plain cue text from a block of the track, in the form the page draws (i, b and u tags only, escaped)
    var raw = data;
    if (track.compression && track.compression.algo === 3 && track.compression.settings) raw = Buffer.concat([track.compression.settings, data]);
    else if (track.compression && track.compression.algo === 0) raw = zlib.inflateSync(data);
    var text = raw.toString('utf8');
    if (/^S_(TEXT\/)?(ASS|SSA)$/.test(track.codec)) {
        // ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text: the text is everything after the eighth comma
        var at = -1;
        for (var i = 0; i < 8; i++) {
            at = text.indexOf(',', at + 1);
            if (at === -1) return '';
        }
        text = text.slice(at + 1);
    }
    return subtitles.cleanText(text);
}

function Scanner(layout) {
    // Walks the clusters of the bytes fed in order; a gap in the offsets starts again at the next cluster header
    this.layout = layout;
    this.byNumber = {};
    layout.subtitles.forEach(function(track, index) { this.byNumber[track.number] = { track: track, index: index }; }, this);
    this.cues = layout.subtitles.map(function() { return []; });
    this.expected = null;
    this.synced = false;
    this.carry = Buffer.alloc(0);
    this.skip = 0;
    this.clusterMs = 0;
    this.fromMs = null;
    this.toMs = null;
}

Scanner.prototype.restart = function() {
    // Bytes of another place in the file: what was kept belongs to a part the player has left
    this.synced = false;
    this.carry = Buffer.alloc(0);
    this.skip = 0;
    this.fromMs = null;
    this.toMs = null;
    this.cues = this.cues.map(function() { return []; });
};

Scanner.prototype.block = function(payload, durationMs) {
    var number = vint(payload, 0, false);
    var entry = number && this.byNumber[number.value];
    // Laced blocks are not used for subtitles
    if (!entry || payload.length < number.len + 3 || ((payload[number.len + 2] >> 1) & 3)) return;
    var at = this.clusterMs + payload.readInt16BE(number.len) * this.layout.scaleMs;
    var text = '';
    try { text = cueText(entry.track, payload.slice(number.len + 3)); } catch (_) { return; }
    if (!text) return;
    var list = this.cues[entry.index];
    var cue = { s: Math.round(at), e: Math.round(at + (durationMs === null ? 4000 : durationMs)), t: text };
    if (list.some(function(c) { return c.s === cue.s && c.t === cue.t; })) return;
    list.push(cue);
    if (list.length > MAX_CUES_PER_TRACK) list.shift();
};

Scanner.prototype.group = function(payload) {
    var inner = null;
    var duration = null;
    var scale = this.layout.scaleMs;
    children(payload, 0, payload.length, function(el) {
        if (el.id === ID.BLOCK) inner = payload.slice(el.start, Math.min(el.end, payload.length));
        else if (el.id === ID.DURATION) duration = uint(payload, el.start, el.end) * scale;
    });
    if (inner) this.block(inner, duration);
};

Scanner.prototype.findCluster = function(buf) {
    // Position of the first real cluster header in buf, or -1: the id, a plausible size, then the cluster timecode
    var from = 0;
    for (;;) {
        var at = buf.indexOf(CLUSTER_ID, from);
        if (at === -1) return -1;
        var size = vint(buf, at + 4, false);
        if (!size) {
            // The size is cut off by the end of the bytes, or it is no size at all
            if (at + 4 >= buf.length || buf.length - at - 4 < 8) return -2 - at;
            from = at + 1;
            continue;
        }
        var first = at + 4 + size.len;
        // A cluster may open with a CRC-32 element (id BF, four bytes) before its timecode
        if (first + 6 <= buf.length && buf[first] === 0xBF && buf[first + 1] === 0x84) first += 6;
        if (!size.unknown && size.value <= MAX_CLUSTER_BYTES && first + 2 <= buf.length && buf[first] === ID.TIMECODE) return at;
        if (first + 2 > buf.length) return -2 - at;
        from = at + 1;
    }
};

Scanner.prototype.feed = function(offset, data) {
    // Take the next bytes of the file
    if (this.expected !== offset) this.restart();
    this.expected = offset + data.length;
    var buf = this.carry.length ? Buffer.concat([this.carry, data]) : data;
    var pos = 0;
    var layout = this.layout;
    for (;;) {
        if (!this.synced) {
            var found = this.findCluster(buf.slice(pos));
            // A header cut off by the end of the bytes is looked for again with the next ones
            if (found <= -2) {
                pos += -2 - found;
                break;
            }
            if (found === -1) {
                pos = Math.max(pos, buf.length - 16);
                break;
            }
            pos += found;
            this.synced = true;
        }
        if (this.skip > 0) {
            var take = Math.min(this.skip, buf.length - pos);
            pos += take;
            this.skip -= take;
            if (this.skip > 0) break;
        }
        var el = element(buf, pos);
        if (!el) {
            // Not enough bytes for a header, or bytes that are no header at all
            if (buf.length - pos >= 12) {
                this.synced = false;
                pos++;
                continue;
            }
            break;
        }
        var size = el.end === Infinity ? Infinity : el.end - el.start;
        if (el.id === ID.CLUSTER || el.end === Infinity) {
            pos = el.start;
        } else if ((el.id === ID.TIMECODE && size <= 8) || ((el.id === ID.SIMPLE_BLOCK || el.id === ID.GROUP) && size <= MAX_BLOCK_BYTES)) {
            if (el.end > buf.length) break;
            if (el.id === ID.TIMECODE) {
                this.clusterMs = uint(buf, el.start, el.end) * layout.scaleMs;
                if (this.fromMs === null) this.fromMs = this.clusterMs;
                this.toMs = Math.max(this.toMs === null ? 0 : this.toMs, this.clusterMs);
            } else if (el.id === ID.SIMPLE_BLOCK) {
                this.block(buf.slice(el.start, el.end), null);
            } else {
                this.group(buf.slice(el.start, el.end));
            }
            pos = el.end;
        } else {
            pos = el.start;
            this.skip = size;
        }
    }
    this.carry = Buffer.from(buf.slice(Math.min(pos, buf.length)));
};

function tap(path, offset, data) {
    // Every chunk the read-ahead window receives: only files someone asked cues of are scanned
    var entry = taps[path.split('?')[0]];
    if (!entry || !entry.scanner) return;
    // The window also feeds the player: a damaged file must never stop the stream, only the subtitles
    try {
        entry.scanner.feed(offset, data);
    } catch (err) {
        console.warn('[subtitles] Reading the embedded subtitles failed, they are off for this video: ' + err.message);
        entry.scanner = null;
    }
}

function openTap(path, media, held, timeoutMs) {
    // Layout and scanner of one file, started on the first request; the chunks held now are scanned at once
    var entry = taps[path];
    if (entry) return entry.ready;
    var keys = Object.keys(taps);
    if (keys.length >= MAX_TAPS) delete taps[keys[0]];
    entry = taps[path] = { scanner: null, layout: null, usedAt: Date.now() };
    entry.ready = getHead(media, timeoutMs).then(function(head) {
        var layout = parseLayout(head);
        var scanner = new Scanner(layout);
        held().forEach(function(chunk) { scanner.feed(chunk.offset, chunk.data); });
        entry.layout = layout;
        entry.scanner = scanner;
        return entry;
    }).catch(function(err) {
        // A failure is not kept: the next request tries again, except for a file that can never work
        if (!err.permanent) delete taps[path];
        entry.error = err;
        throw err;
    });
    return entry.ready;
}

function read(options) {
    // Cues of the numbered text track (as the player counts them) found so far between fromMs and toMs, and the time span the scan covers
    var path = url.parse(options.media).pathname;
    var entry = taps[path];
    if (entry && entry.error && entry.error.permanent) return Promise.reject(entry.error);
    return openTap(path, options.media, options.held, options.timeoutMs || 40000).then(function(open) {
        var track = open.layout.subtitles[options.track];
        if (!track) throw Object.assign(new Error('the file has no subtitle track number ' + options.track), { permanent: true });
        if (!isTextCodec(track.codec)) throw Object.assign(new Error('the subtitle format ' + track.codec + ' is not text'), { permanent: true });
        open.usedAt = Date.now();
        var scanner = open.scanner;
        if (scanner.toMs === null) throw new Error('the player has not read the video yet');
        var cues = scanner.cues[options.track].filter(function(c) { return c.e > options.fromMs && c.s < options.toMs; }).sort(function(a, b) { return a.s - b.s; });
        return { cues: cues, coveredFromMs: Math.round(scanner.fromMs), coveredToMs: Math.round(scanner.toMs), codec: track.codec, language: track.language };
    });
}

function forget(path) {
    // Drop what was kept for a file the player left
    delete taps[path.split('?')[0]];
}

module.exports = { read: read, tap: tap, forget: forget, isTextCodec: isTextCodec, Scanner: Scanner, parseLayout: parseLayout };
