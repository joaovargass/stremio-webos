// Subtitle conversion for the player: reads SRT, WebVTT, ASS/SSA and MicroDVD files in any common
// encoding and writes clean WebVTT. The player renders cue text with vtt.js, which knows only a few
// HTML entities and treats any "<" as a tag, so every cue is decoded and re-escaped here.
var zlib = require('zlib');

var NAMED = {
    nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", hellip: '…', mdash: '—', ndash: '–',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', iexcl: '¡', iquest: '¿',
    copy: '©', reg: '®', trade: '™', deg: '°', euro: '€', pound: '£', cent: '¢', middot: '·', bull: '•',
    ordf: 'ª', ordm: 'º', sect: '§', para: '¶', times: '×', divide: '÷', shy: '', lrm: '', rlm: '',
    zwnj: '', zwj: '', thinsp: ' ', ensp: ' ', emsp: ' ', szlig: 'ß', aelig: 'æ', oslash: 'ø', aring: 'å'
};
var MARKS = { acute: '́', grave: '̀', circ: '̂', uml: '̈', tilde: '̃', cedil: '̧', ring: '̊' };
// Windows-1252 differs from Latin-1 only in 0x80-0x9F, where subtitle files keep quotes, dashes and the ellipsis
var CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
var ALLOWED_TAG = /<\/?(i|b|u)>/gi;

function utf16Order(buffer) {
    // A UTF-16 file without a byte order mark: subtitle text is mostly digits and Latin letters, so one byte of each pair is zero
    var pairs = Math.min(256, buffer.length >> 1);
    var even = 0;
    var odd = 0;
    for (var i = 0; i < pairs; i++) {
        if (buffer[2 * i] === 0) even++;
        if (buffer[2 * i + 1] === 0) odd++;
    }
    if (pairs < 8) return null;
    if (odd > pairs * 0.4 && even < pairs * 0.05) return 'le';
    return even > pairs * 0.4 && odd < pairs * 0.05 ? 'be' : null;
}

function fromUtf16(bytes, order) {
    // UTF-16 text in either byte order
    if (order === 'le') return bytes.toString('utf16le');
    var swapped = Buffer.from(bytes.slice(0, bytes.length & ~1));
    swapped.swap16();
    return swapped.toString('utf16le');
}

function decodeBytes(buffer) {
    // Text from UTF-16 (with or without a byte order mark), UTF-8 when valid, else Windows-1252
    if (buffer[0] === 0xff && buffer[1] === 0xfe) return fromUtf16(buffer.slice(2), 'le');
    if (buffer[0] === 0xfe && buffer[1] === 0xff) return fromUtf16(buffer.slice(2), 'be');
    var order = utf16Order(buffer);
    if (order) return fromUtf16(buffer, order);
    var text = buffer.toString('utf8');
    if (text.indexOf('�') === -1) return text.replace(/^﻿/, '');
    // Invalid UTF-8: a legacy single-byte file, as most Portuguese and Spanish subtitles are
    return buffer.toString('latin1').replace(/[\u0080-\u009f]/g, function(c) { return CP1252[c.charCodeAt(0) - 0x80]; });
}

function decodeEntity(match, body) {
    // One HTML entity as its character; unknown names stay as written
    if (body[0] === '#') {
        var code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return code > 0 && code < 0x110000 ? (code === 160 ? ' ' : String.fromCodePoint(code)) : match;
    }
    var name = NAMED[body] !== undefined ? body : body.toLowerCase();
    if (NAMED[name] !== undefined) return NAMED[name];
    // Accented letters such as &eacute; or &Atilde; compose from the letter and its mark
    var letter = /^([a-zA-Z])(acute|grave|circ|uml|tilde|cedil|ring)$/.exec(body);
    return letter ? (letter[1] + MARKS[letter[2]]).normalize('NFC') : match;
}

function decodeEntities(text) {
    // Decode until stable, since converters often escape an entity again (&amp;nbsp;)
    for (var i = 0; i < 4; i++) {
        var next = text.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});?/g, function(match, body) {
            // Without its semicolon only the short legacy names count, so "&nbspx" is not a word lost
            if (match[match.length - 1] !== ';' && !/^(nbsp|amp|lt|gt|quot|copy|reg|#\d+|#x[0-9a-f]+)$/i.test(body)) return match;
            return decodeEntity(match, body);
        });
        if (next === text) return next;
        text = next;
    }
    return text;
}

function escapeText(text) {
    // The characters vtt.js reads as markup
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

var OVERRIDE_MAX = 1024;

function mapBraceBlocks(text, visit) {
    // Walk {..} with indexOf so a block longer than the cap is still found and dropped, never left as cue text
    var out = '';
    var from = 0;
    while (from < text.length) {
        var open = text.indexOf('{', from);
        if (open === -1) return out + text.slice(from);
        out += text.slice(from, open);
        var depth = 1;
        var close = open + 1;
        while (close < text.length && depth) {
            if (text.charAt(close) === '{') depth++;
            else if (text.charAt(close) === '}') depth--;
            close++;
        }
        if (depth) return out + text.slice(open);
        close -= 1;
        var body = text.slice(open + 1, close);
        var match = text.slice(open, close + 1);
        var replaced = visit(body, match);
        // A kept block can still hold a nested control code such as {{y:i}}
        out += replaced === match ? '{' + mapBraceBlocks(body, visit) + '}' : replaced;
        from = close + 1;
    }
    return out;
}

function assToTags(text) {
    // ASS override blocks: italic, bold and underline become tags, line breaks become new lines, the rest goes away
    var plain = text.replace(/\\N|\\n/g, '\n').replace(/\\h/g, ' ');
    return mapBraceBlocks(plain, function(body, match) {
        if (body.length > OVERRIDE_MAX) return '';
        if (body.indexOf('\\') === -1) return match;
        var tags = '';
        body.replace(/\\([ibu])([01])(?![0-9])/g, function(m, tag, on) { tags += on === '1' ? '<' + tag + '>' : '</' + tag + '>'; });
        return tags;
    });
}

function hasItalicBlock(text) {
    // A MicroDVD {y:...} block whose flags include i, including a block longer than the strip cap
    var found = false;
    mapBraceBlocks(text, function(body, match) {
        if ((body[0] === 'y' || body[0] === 'Y') && body[1] === ':' && body.indexOf('i') !== -1) found = true;
        return match;
    });
    return found;
}

function stripControlBlocks(text) {
    return mapBraceBlocks(text, function(body, match) {
        return /^[a-zA-Z]:/.test(body) ? '' : match;
    });
}

function microDvdToTags(text) {
    // MicroDVD control codes: {y:i} italic for the cue, | a new line
    var italic = hasItalicBlock(text);
    var body = stripControlBlocks(text).replace(/\|/g, '\n');
    return italic ? '<i>' + body + '</i>' : body;
}

function isAssDrawing(body) {
    var drawing = false;
    mapBraceBlocks(body, function(inner, match) {
        if (/\\p[1-9]/.test(inner)) drawing = true;
        return match;
    });
    return drawing;
}

function cleanText(raw) {
    // Cue text as safe WebVTT: only i, b and u tags kept, every entity decoded once and every literal character escaped
    var kept = [];
    // MicroDVD control codes also turn up inside SRT files made from them
    var text = stripControlBlocks(assToTags(raw).replace(/<br\s*\/?>/gi, '\n'));
    text = text.replace(ALLOWED_TAG, function(tag) {
        kept.push(tag.toLowerCase());
        return '\u0001' + (kept.length - 1) + '\u0002';
    });
    // Other markup (font, span, ruby from other tools) is dropped, its text kept; a loose "<" is not a tag
    text = text.replace(/<\/?[a-zA-Z][^<>]*>/g, '');
    text = escapeText(decodeEntities(text));
    text = text.replace(/\u0001(\d+)\u0002/g, function(m, i) { return kept[i]; });
    return text.split('\n').map(function(line) { return line.replace(/[ \t ]+/g, ' ').trim(); }).filter(Boolean).join('\n');
}

function parseClock(value) {
    // "H:MM:SS,mmm", "MM:SS.mmm" or the ASS "H:MM:SS.cc" as milliseconds, null when malformed
    var m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,3}))?$/.exec(value.trim());
    if (!m) return null;
    var fraction = m[4] ? parseInt((m[4] + '00').slice(0, 3), 10) : 0;
    return ((parseInt(m[1] || '0', 10) * 60 + parseInt(m[2], 10)) * 60 + parseInt(m[3], 10)) * 1000 + fraction;
}

function takeTimedCue(lines, cues) {
    var at = -1;
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf('-->') !== -1) { at = i; break; }
    }
    if (at === -1) return;
    var times = lines[at].split('-->');
    var start = parseClock(times[0]);
    var end = parseClock((times[1] || '').trim().split(/\s+/)[0]);
    if (start !== null && end !== null) cues.push({ start: start, end: end, text: lines.slice(at + 1).join('\n') });
}

function parseTimed(text) {
    // SRT and WebVTT: walk lines so a file of blank separators cannot allocate one block per newline
    var cues = [];
    var lines = [];
    var from = 0;
    while (from <= text.length) {
        var nl = text.indexOf('\n', from);
        var line = nl === -1 ? text.slice(from) : text.slice(from, nl);
        if (!line.replace(/[ \t]/g, '')) takeTimedCue(lines, cues);
        else lines.push(line);
        if (!line.replace(/[ \t]/g, '')) lines = [];
        if (nl === -1) break;
        from = nl + 1;
    }
    takeTimedCue(lines, cues);
    return cues;
}

function splitAssFields(line, count) {
    // Only the named fields are cut; the last field keeps every remaining comma, so a comma bomb cannot allocate millions of slots
    var fields = [];
    var from = 0;
    for (var i = 0; i < count - 1; i++) {
        var cut = line.indexOf(',', from);
        if (cut === -1) break;
        fields.push(line.slice(from, cut));
        from = cut + 1;
    }
    fields.push(line.slice(from));
    return fields;
}

function parseAss(text) {
    // ASS/SSA: Dialogue lines in the order the [Events] Format line names; the text is everything after the last comma field
    var format = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    var cues = [];
    text.split('\n').forEach(function(line) {
        var f = /^Format:\s*(.*)$/i.exec(line);
        if (f && /text/i.test(f[1])) format = f[1].split(',').map(function(x) { return x.trim().toLowerCase(); });
        var d = /^Dialogue:\s*(.*)$/i.exec(line);
        if (!d) return;
        var fields = splitAssFields(d[1], format.length);
        var body = fields[format.length - 1] || '';
        // Vector drawings ({\p1}) are shapes, not words
        if (isAssDrawing(body)) return;
        var start = parseClock(fields[format.indexOf('start')] || '');
        var end = parseClock(fields[format.indexOf('end')] || '');
        if (start !== null && end !== null) cues.push({ start: start, end: end, text: body });
    });
    return cues;
}

function parseMicroDvd(text) {
    // MicroDVD counts frames; a first cue {1}{1}<rate> names the frame rate, else 23.976
    var fps = 23.976;
    var cues = [];
    text.split('\n').forEach(function(line) {
        var m = /^\{(\d+)\}\{(\d*)\}(.*)$/.exec(line.trim());
        if (!m) return;
        if (m[1] === '1' && m[2] === '1' && /^\d+(\.\d+)?$/.test(m[3].trim())) {
            var parsedFps = parseFloat(m[3]);
            if (parsedFps > 0) fps = parsedFps;
            return;
        }
        var start = Math.round(parseInt(m[1], 10) / fps * 1000);
        var end = m[2] ? Math.round(parseInt(m[2], 10) / fps * 1000) : start + 3000;
        if (!isFinite(start) || !isFinite(end)) return;
        cues.push({ start: start, end: end, text: microDvdToTags(m[3]) });
    });
    return cues;
}

function clock(ms) {
    // WebVTT timestamp
    var pad = function(n, w) { return String(n).padStart(w, '0'); };
    return pad(Math.floor(ms / 3600000), 2) + ':' + pad(Math.floor(ms / 60000) % 60, 2) + ':' + pad(Math.floor(ms / 1000) % 60, 2) + '.' + pad(ms % 1000, 3);
}

function zlibHasMaxOutput() {
    // maxOutputLength landed in Node 12.19; older Node 12 builds ignore the option
    try {
        zlib.inflateSync(zlib.deflateSync(Buffer.from('xx')), { maxOutputLength: 1 });
        return false;
    } catch (err) {
        return !!(err && err.code === 'ERR_BUFFER_TOO_LARGE');
    }
}

var ZLIB_HAS_MAX_OUTPUT = zlibHasMaxOutput();

function inflateCappedFallback(input, cap, encoding) {
    // Sync inflate that counts output and stops past the cap on Node builds without maxOutputLength
    var buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    var engine = encoding === 'gzip' ? zlib.createGunzip() : zlib.createInflate();
    var handle = engine._handle;
    var out = Buffer.alloc(16384);
    var parts = [];
    var size = 0;
    var inOff = 0;
    try {
        while (true) {
            var inLen = buffer.length - inOff;
            var flush = inLen === 0 ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH;
            var ret = handle.writeSync(flush, buffer, inOff, inLen, out, 0, out.length);
            var produced;
            var availOutAfter;
            if (ret && typeof ret === 'object' && ret.length === 2) {
                inOff += ret[0];
                produced = ret[1];
                availOutAfter = out.length - produced;
            } else {
                var state = engine._writeState;
                produced = out.length - state[0];
                inOff += inLen - state[1];
                availOutAfter = state[0];
            }
            if (produced > 0) {
                size += produced;
                if (size > cap) {
                    var tooBig = new Error('decompressed output exceeds cap');
                    tooBig.code = 'ERR_BUFFER_TOO_LARGE';
                    throw tooBig;
                }
                parts.push(Buffer.from(out.slice(0, produced)));
            }
            if (inOff >= buffer.length && flush === zlib.constants.Z_FINISH && availOutAfter > 0) break;
            if (produced === 0 && inLen === 0) break;
        }
    } finally {
        if (typeof engine.close === 'function') engine.close();
    }
    return Buffer.concat(parts);
}

function inflateCapped(input, cap, encoding) {
    // Documented zlib cap: Node 16 on the TV supports maxOutputLength
    if (!ZLIB_HAS_MAX_OUTPUT) return inflateCappedFallback(input, cap, encoding);
    var opts = { maxOutputLength: cap };
    return encoding === 'gzip' ? zlib.gunzipSync(input, opts) : zlib.inflateSync(input, opts);
}

function toVtt(buffer, maxOutput) {
    // Convert a subtitle file to WebVTT; null when no cue could be read
    var cap = maxOutput || 4194304;
    var raw;
    try {
        raw = buffer[0] === 0x1f && buffer[1] === 0x8b ? inflateCapped(buffer, cap, 'gzip') : buffer;
    } catch (_) {
        return null;
    }
    var text = decodeBytes(raw).replace(/\r\n?/g, '\n');
    var cues = /^[ \t]*\[Script Info\]|^Dialogue:/im.test(text) ? parseAss(text)
        : /^[ \t]*\{\d+\}\{\d*\}/m.test(text) ? parseMicroDvd(text)
        : parseTimed(text);
    var out = cues
        .map(function(c) { return { start: c.start, end: c.end, text: cleanText(c.text) }; })
        .filter(function(c) { return c.text && isFinite(c.start) && isFinite(c.end) && c.end > c.start; })
        .sort(function(a, b) { return a.start - b.start; });
    if (!out.length) return null;
    return 'WEBVTT\n\n' + out.map(function(c) { return clock(c.start) + ' --> ' + clock(c.end) + '\n' + c.text; }).join('\n\n') + '\n';
}

module.exports = { toVtt: toVtt, cleanText: cleanText, decodeBytes: decodeBytes, inflateCapped: inflateCapped };
