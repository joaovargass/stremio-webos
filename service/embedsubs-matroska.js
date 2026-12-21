// Matroska head parsing and cue text extraction for embedsubs.js.
var http = require('http');
var url = require('url');
var subtitles = require('./subtitles');

var ID = {
    SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, INFO: 0x1549A966, TIMECODE_SCALE: 0x2AD7B1, TRACKS: 0x1654AE6B,
    ENTRY: 0xAE, NUMBER: 0xD7, TYPE: 0x83, CODEC: 0x86, LANGUAGE: 0x22B59C, NAME: 0x536E, ENCODINGS: 0x6D80,
    ENCODING: 0x6240, COMPRESSION: 0x5034, COMP_ALGO: 0x4254, COMP_SETTINGS: 0x4255, CLUSTER: 0x1F43B675,
    TIMECODE: 0xE7, SIMPLE_BLOCK: 0xA3, GROUP: 0xA0, BLOCK: 0xA1, DURATION: 0x9B
};
var CLUSTER_ID = Buffer.from([0x1F, 0x43, 0xB6, 0x75]);
var TYPE_SUBTITLE = 0x11;
var IMAGE_CODECS = ['S_HDMV/PGS', 'S_VOBSUB'];
var HEAD_BYTES = 1048576;
var MAX_BLOCK_BYTES = 65536;
var INFLATE_MAX = 4194304;
var MAX_CLUSTER_BYTES = 256 * 1048576;

function vint(buf, pos, keepMarker) {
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
    var id = vint(buf, pos, true);
    if (!id || id.len > 4) return null;
    var size = vint(buf, pos + id.len, false);
    if (!size) return null;
    var start = pos + id.len + size.len;
    return { id: id.value, start: start, end: size.unknown ? Infinity : start + size.value };
}

function children(buf, start, end, visit) {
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
    var from = start < 0 ? 0 : start;
    var to = end < from ? from : end;
    if (to > buf.length) to = buf.length;
    if (to > from + 8) to = from + 8;
    for (var i = from; i < to; i++) value = value * 256 + buf[i];
    return value;
}

function readCompression(buf, part, track) {
    track.compression = { algo: 0, settings: null };
    children(buf, part.start, Math.min(part.end, buf.length), function(item) {
        if (item.id === ID.COMP_ALGO) track.compression.algo = uint(buf, item.start, item.end);
        else if (item.id === ID.COMP_SETTINGS) track.compression.settings = Buffer.from(buf.slice(item.start, item.end));
    });
}

function readEncodings(buf, field, track) {
    children(buf, field.start, Math.min(field.end, buf.length), function(encoding) {
        if (encoding.id !== ID.ENCODING) return;
        children(buf, encoding.start, Math.min(encoding.end, buf.length), function(part) {
            if (part.id === ID.COMPRESSION) readCompression(buf, part, track);
        });
    });
}

function readTrackField(buf, field, track) {
    if (field.id === ID.NUMBER) track.number = uint(buf, field.start, field.end);
    else if (field.id === ID.TYPE) track.type = uint(buf, field.start, field.end);
    else if (field.id === ID.CODEC) track.codec = buf.toString('latin1', field.start, field.end);
    else if (field.id === ID.LANGUAGE) track.language = buf.toString('latin1', field.start, field.end);
    else if (field.id === ID.NAME) track.name = buf.toString('utf8', field.start, field.end);
    else if (field.id === ID.ENCODINGS) readEncodings(buf, field, track);
}

function parseTracks(buf, el) {
    var tracks = [];
    children(buf, el.start, Math.min(el.end, buf.length), function(entry) {
        if (entry.id !== ID.ENTRY) return;
        var track = { number: 0, type: 0, codec: '', language: 'eng', name: '', compression: null };
        children(buf, entry.start, Math.min(entry.end, buf.length), function(field) { readTrackField(buf, field, track); });
        tracks.push(track);
    });
    return tracks;
}

function finishHead(state, err, buf) {
    if (state.done) return;
    state.done = true;
    if (err) state.reject(err);
    else state.resolve(buf);
}

function onHeadResponse(req, res, chunks, state) {
    var size = 0;
    if (res.statusCode !== 206) {
        req.destroy();
        res.destroy();
        return finishHead(state, new Error('the server answered ' + res.statusCode + ' to a range request'));
    }
    res.on('data', function(chunk) {
        size += chunk.length;
        if (size > HEAD_BYTES) {
            req.destroy();
            return finishHead(state, new Error('head too large'));
        }
        chunks.push(chunk);
    });
    res.on('end', function() { finishHead(state, null, Buffer.concat(chunks)); });
    res.on('error', function(err) { finishHead(state, err); });
}

function getHead(media, timeoutMs) {
    return new Promise(function(resolve, reject) {
        var target = url.parse(media);
        var chunks = [];
        var state = { done: false, resolve: resolve, reject: reject };
        var req = http.get({ host: target.hostname, port: target.port || 80, path: target.path, headers: { Range: 'bytes=0-' + (HEAD_BYTES - 1), 'Accept-Encoding': 'identity' } }, function(res) {
            onHeadResponse(req, res, chunks, state);
        });
        req.setTimeout(timeoutMs, function() { req.destroy(new Error('the server did not answer in time')); });
        req.on('error', function(err) { finishHead(state, err); });
    });
}

function readInfo(head, el, layout) {
    children(head, el.start, Math.min(el.end, head.length), function(item) {
        if (item.id === ID.TIMECODE_SCALE) layout.scaleMs = uint(head, item.start, item.end) / 1e6;
    });
}

function parseLayout(head) {
    var ebml = element(head, 0);
    var segment = ebml && element(head, ebml.end);
    if (!segment || segment.id !== ID.SEGMENT) throw Object.assign(new Error('not a Matroska file'), { permanent: true });
    var layout = { scaleMs: 1, tracks: [] };
    children(head, segment.start, head.length, function(el) {
        if (el.id === ID.CLUSTER) return false;
        if (el.id === ID.INFO) readInfo(head, el, layout);
        else if (el.id === ID.TRACKS) {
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
    var raw = data;
    if (track.compression && track.compression.algo === 3 && track.compression.settings) {
        try { raw = subtitles.inflateCapped(Buffer.concat([track.compression.settings, data]), INFLATE_MAX, 'deflate'); } catch (_) { return ''; }
    } else if (track.compression && track.compression.algo === 0) {
        try { raw = subtitles.inflateCapped(data, INFLATE_MAX, 'deflate'); } catch (_) { return ''; }
    }
    var text = raw.toString('utf8');
    if (/^S_(TEXT\/)?(ASS|SSA)$/.test(track.codec)) {
        var at = -1;
        for (var i = 0; i < 8; i++) {
            at = text.indexOf(',', at + 1);
            if (at === -1) return '';
        }
        text = text.slice(at + 1);
    }
    return subtitles.cleanText(text);
}

function clusterHeaderAt(buf, at) {
    var size = vint(buf, at + 4, false);
    if (!size) {
        if (at + 4 >= buf.length || buf.length - at - 4 < 8) return -2 - at;
        return null;
    }
    var first = at + 4 + size.len;
    if (first + 6 <= buf.length && buf[first] === 0xBF && buf[first + 1] === 0x84) first += 6;
    if (!size.unknown && size.value <= MAX_CLUSTER_BYTES && first + 2 <= buf.length && buf[first] === ID.TIMECODE) return at;
    if (first + 2 > buf.length) return -2 - at;
    return null;
}

module.exports = {
    ID: ID,
    CLUSTER_ID: CLUSTER_ID,
    MAX_BLOCK_BYTES: MAX_BLOCK_BYTES,
    vint: vint,
    element: element,
    children: children,
    uint: uint,
    getHead: getHead,
    parseLayout: parseLayout,
    isTextCodec: isTextCodec,
    cueText: cueText,
    clusterHeaderAt: clusterHeaderAt
};