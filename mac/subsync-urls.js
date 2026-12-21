// Network guard of the subtitle sync service: only loopback, LAN-private, unique-local and announced hosts are fetched.
// Playlists are resolved here. Leaf segments and keys are fetched by this process, so ffmpeg never follows a remote child url.
// Env: SUBSYNC_ALLOWED_HOSTS, SUBSYNC_MAX_PLAYLIST_BYTES, SUBSYNC_MAX_PLAYLIST_FETCHES, SUBSYNC_MAX_PLAYLIST_MS,
// SUBSYNC_MAX_PLAYLIST_DEPTH
'use strict';

const os = require('os');
const net = require('net');
const dns = require('dns');

const EXTRA_HOSTS = (process.env.SUBSYNC_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

function intEnv(name, fallback, min) {
    const v = parseInt(process.env[name] || String(fallback), 10);
    return Number.isFinite(v) && v >= min ? v : fallback;
}

const PLAYLIST_MAX_BYTES = intEnv('SUBSYNC_MAX_PLAYLIST_BYTES', 8388608, 1024);
const PLAYLIST_MAX_FETCHES = intEnv('SUBSYNC_MAX_PLAYLIST_FETCHES', 100, 1);
const PLAYLIST_MAX_MS = intEnv('SUBSYNC_MAX_PLAYLIST_MS', 60000, 1);
const PLAYLIST_MAX_DEPTH = intEnv('SUBSYNC_MAX_PLAYLIST_DEPTH', 6, 1);
const SNIFF_BYTES = 4096;

function hostOf(hostname) {
    return String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
}

function ipv4Private(host) {
    // Loopback and RFC1918 only: link-local 169.254/16 is excluded (cloud metadata)
    const p = host.split('.').map(Number);
    if (p.length !== 4 || p.some((n) => n < 0 || n > 255 || !Number.isInteger(n))) return false;
    if (p[0] === 127) return true;
    if (p[0] === 10) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    return p[0] === 172 && p[1] >= 16 && p[1] <= 31;
}

function mappedIpv4(host) {
    // A URL normalizes [::ffff:127.0.0.1] to [::ffff:7f00:1], and dns may return the dotted form
    const tail = host.slice('::ffff:'.length);
    if (net.isIPv4(tail)) return tail;
    const parts = tail.split(':');
    if (parts.length !== 2 || !/^[0-9a-f]{1,4}$/.test(parts[0]) || !/^[0-9a-f]{1,4}$/.test(parts[1])) return null;
    const hi = parseInt(parts[0], 16);
    const lo = parseInt(parts[1], 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

function ipv6Allowed(host) {
    if (host === '::1') return true;
    if (/^fe80:/i.test(host) || /^fd00:ec2:/i.test(host)) return false;
    if (host.indexOf('::ffff:') === 0) {
        const v4 = mappedIpv4(host);
        return v4 ? ipv4Private(v4) : false;
    }
    return host.indexOf('fc') === 0 || host.indexOf('fd') === 0;
}

function announcedHosts() {
    // This computer's addresses, plus extras the TV or installer announced
    const hosts = new Set(EXTRA_HOSTS);
    hosts.add('localhost');
    const hostname = os.hostname().toLowerCase();
    if (hostname && !net.isIP(hostname)) {
        hosts.add(hostname);
        hosts.add(`${hostname.replace(/\.local$/, '')}.local`);
    }
    for (const list of Object.values(os.networkInterfaces())) {
        for (const n of list || []) {
            if (!n.address) continue;
            const addr = n.address.toLowerCase();
            if (/^169\.254\./.test(addr) || /^fe80:/i.test(addr)) continue;
            hosts.add(addr);
        }
    }
    return hosts;
}

function allowedUrl(raw) {
    // http(s) to loopback, LAN-private, unique-local, or an address this service announced
    let parsed;
    try { parsed = new URL(raw); } catch (_) { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = hostOf(parsed.hostname);
    if (!host) return false;
    if (announcedHosts().has(host) || host === 'localhost') return true;
    const kind = net.isIP(host);
    if (kind === 4) return ipv4Private(host);
    if (kind === 6) return ipv6Allowed(host);
    return false;
}

async function pinnedTarget(raw) {
    // The same url with its host replaced by the address that was checked, so the fetch cannot resolve elsewhere
    if (!allowedUrl(raw)) return null;
    const parsed = new URL(raw);
    const host = hostOf(parsed.hostname);
    if (net.isIP(host)) return { href: parsed.href, host };
    const { address } = await dns.promises.lookup(host);
    const probe = address.includes(':') ? `http://[${address}]/` : `http://${address}/`;
    if (!allowedUrl(probe)) return null;
    parsed.hostname = address.includes(':') ? `[${address}]` : address;
    return { href: parsed.href, host };
}

async function fetchPinned(raw, extra, signal, timeoutMs) {
    const pin = typeof raw === 'string' ? await pinnedTarget(raw) : raw;
    if (!pin || !pin.href) throw new Error('url not allowed');
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(pin.href, Object.assign({
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error'
    }, extra || {}));
}

async function readCapped(resp, max, onCut) {
    // With onCut the read stops at max and keeps what fits; without it a longer body is an error
    const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    if (!reader) throw new Error('body not streamable');
    const chunks = [];
    let size = 0;
    for (;;) {
        const step = await reader.read();
        if (step.done) break;
        size += step.value.byteLength;
        if (size > max) {
            await reader.cancel();
            if (!onCut) throw new Error('body too large');
            chunks.push(Buffer.from(step.value).subarray(0, max - (size - step.value.byteLength)));
            onCut();
            break;
        }
        chunks.push(Buffer.from(step.value));
    }
    return Buffer.concat(chunks).toString('utf8');
}

function classify(text, type) {
    // Playlist or plain media, decided by body first and content type second, never by extension
    const body = String(text || '');
    const mime = String(type || '');
    if (/^\s*#EXTM3U/.test(body)) return 'hls';
    if (/<MPD[\s>]/i.test(body) || /dash\+xml/i.test(mime)) return 'dash';
    if (/mpegurl/i.test(mime)) return 'hls';
    return 'media';
}

function isoBmff(b) {
    let off = 0;
    while (off + 8 <= b.length) {
        const size = b.readUInt32BE(off);
        const typ = b.toString('latin1', off + 4, off + 8);
        if (typ === 'ftyp' || typ === 'moov' || typ === 'mdat' || typ === 'moof') return true;
        if (size < 8 || (typ !== 'free' && typ !== 'skip' && typ !== 'wide' && typ !== 'uuid' && typ !== 'pnot')) return false;
        off += size;
    }
    return false;
}

function sniffFormat(buf) {
    // The container of a plain media body, so ffmpeg is forced to that demuxer and cannot re-probe a playlist
    const b = buf || Buffer.alloc(0);
    const at = (off, str) => b.length >= off + str.length && b.slice(off, off + str.length).toString('latin1') === str;
    if (at(0, 'ID3') || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0)) return 'mp3';
    if (b.length > 188 && b[0] === 0x47 && b[188] === 0x47) return 'mpegts';
    if (at(4, 'ftyp') || isoBmff(b)) return 'mov';
    if (b.length > 3 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'matroska';
    if (at(0, 'OggS')) return 'ogg';
    if (at(0, 'fLaC')) return 'flac';
    if (at(0, 'RIFF') && at(8, 'WAVE')) return 'wav';
    if (at(0, 'RIFF') && at(8, 'AVI ')) return 'avi';
    if (b.length > 1 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';
    if (b.length > 5 && b[0] === 0x0b && b[1] === 0x77) return ((b[5] >> 3) & 31) <= 8 ? 'ac3' : 'eac3';
    if (b.length > 3 && b[0] === 0x7f && b[1] === 0xfe && b[2] === 0x80 && b[3] === 0x01) return 'dts';
    if (b.length > 3 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0xba) return 'mpeg';
    return null;
}

async function readMedia(resp) {
    // One read of the media url: a playlist is read to its end, plain media stops after the sniff window
    const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    if (!reader) throw new Error('media body not streamable');
    const chunks = [];
    let size = 0;
    let kind = null;
    for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const buf = Buffer.from(step.value);
        chunks.push(buf);
        size += buf.length;
        if (!kind && size >= SNIFF_BYTES) kind = classify(Buffer.concat(chunks).subarray(0, SNIFF_BYTES).toString('utf8'), resp.headers.get('content-type'));
        if (kind === 'media') { await reader.cancel(); break; }
        if (kind && size > PLAYLIST_MAX_BYTES) { await reader.cancel(); throw new Error('playlist too large to check'); }
    }
    const bytes = Buffer.concat(chunks);
    if (!kind) kind = classify(bytes.subarray(0, SNIFF_BYTES).toString('utf8'), resp.headers.get('content-type'));
    return { kind, bytes, text: bytes.toString('utf8') };
}

function spend(budget) {
    budget.fetches += 1;
    if (budget.fetches > PLAYLIST_MAX_FETCHES) throw new Error('playlist fetch budget spent');
    if (Date.now() - budget.started > PLAYLIST_MAX_MS) throw new Error('playlist time budget spent');
}

async function checkRef(ref, base) {
    // Resolve one reference and return it rewritten to the checked address; anything else is refused
    let href;
    try { href = new URL(String(ref).trim(), base).href; } catch (_) { throw new Error('nested media url not allowed'); }
    if (!allowedUrl(href)) throw new Error('nested media url not allowed');
    const pin = await pinnedTarget(href);
    if (!pin) throw new Error('nested media url not allowed');
    return pin.href;
}

function addProxy(files, href) {
    // Leaf media stays on this server; ffmpeg never sees a remote child url
    const n = files._n || 0;
    files._n = n + 1;
    const name = 'prx' + ('0000' + n).slice(-4) + '.ts';
    files[name] = { proxy: href };
    return name;
}

function bindProxyUrls(files, base) {
    // Playlist entries become absolute loopback urls so the media tool fetches this server, not the origin
    const names = Object.keys(files).filter(function (name) { return files[name] && files[name].proxy; });
    names.sort(function (a, b) { return b.length - a.length; });
    Object.keys(files).forEach(function (name) {
        const file = files[name];
        if (!file || file.body == null) return;
        let body = String(file.body);
        for (let i = 0; i < names.length; i++) body = body.split(names[i]).join(base + names[i]);
        file.body = body;
    });
}

async function localRef(ref, base, files) {
    return addProxy(files, await checkRef(ref, base));
}

function quotedValue(doubleQuoted, singleQuoted) {
    return doubleQuoted != null ? doubleQuoted : singleQuoted;
}

async function pinAttrs(line, base, files) {
    // Rewrite every URI="..." or URI='...' of one HLS tag to a local proxy name
    const re = /\bURI=(?:"([^"]*)"|'([^']*)')/g;
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(line))) {
        const quote = m[1] != null ? '"' : "'";
        out += line.slice(last, m.index) + 'URI=' + quote + await localRef(quotedValue(m[1], m[2]), base, files) + quote;
        last = m.index + m[0].length;
    }
    return out + line.slice(last);
}

function dashScope(stack, raw) {
    if (raw.slice(-2) === '/>') return;
    if (raw.charAt(1) === '/') {
        if (stack.length > 1) stack.pop();
        return;
    }
    stack.push(stack[stack.length - 1]);
}

async function rewriteDash(text, base) {
    // MPD urls in either quote style; relative media resolves against the enclosing BaseURL
    const re = /<(BaseURL|Location)(\s[^>]*)?>([^<]+)<|<\/?(MPD|Period|AdaptationSet|Representation)(?:\s[^>]*)?>|\b(media|initialization|index|sourceURL|href)=(?:"([^"]*)"|'([^']*)')/gi;
    const body = String(text);
    const stack = [base];
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(body))) {
        out += body.slice(last, m.index);
        if (m[1]) {
            const href = await checkRef(m[3], stack[stack.length - 1]);
            if (String(m[1]).toLowerCase() === 'baseurl') stack[stack.length - 1] = href;
            out += '<' + m[1] + (m[2] || '') + '>' + href + '<';
        } else if (m[4]) {
            dashScope(stack, m[0]);
            out += m[0];
        } else {
            const quote = m[6] != null ? '"' : "'";
            out += m[5] + '=' + quote + await checkRef(quotedValue(m[6], m[7]), stack[stack.length - 1]) + quote;
        }
        last = m.index + m[0].length;
    }
    return out + body.slice(last);
}

async function guardedPlaylistFetch(raw, signal, budget, fail) {
    // One Range GET; a Content-Range total above the cap is refused before the body is classified
    spend(budget);
    const resp = await fetchPinned(raw, { headers: { Range: `bytes=0-${PLAYLIST_MAX_BYTES - 1}` } }, signal, PLAYLIST_MAX_MS);
    const total = Number(String(resp.headers.get('content-range') || '').split('/')[1]);
    const badStatus = !resp.ok && resp.status !== 206;
    if (!badStatus && !(Number.isFinite(total) && total > PLAYLIST_MAX_BYTES)) return resp;
    if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel().catch(() => {});
    throw new Error(badStatus ? `${fail}: ${resp.status}` : 'playlist too large to check');
}

async function fetchPlaylistText(raw, signal, budget) {
    const resp = await guardedPlaylistFetch(raw, signal, budget, 'playlist fetch failed');
    const text = await readCapped(resp, PLAYLIST_MAX_BYTES);
    return { kind: classify(text, resp.headers.get('content-type')), text };
}

async function resolveHls(text, base, name, files, signal, budget, depth) {
    // Master entries are fetched as playlists; leaf segments and keys become local proxy names
    const master = /^#EXT-X-(?:STREAM-INF|MEDIA|I-FRAME-STREAM-INF)(?::|$)/m.test(text);
    const out = [];
    files._v = files._v || 0;
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (!t) { out.push(line); continue; }
        if (t.charAt(0) !== '#') {
            if (!master) { out.push(await localRef(t, base, files)); continue; }
            out.push(await resolveChild(await checkRef(t, base), 'v' + files._v++, files, signal, budget, depth));
            continue;
        }
        const mediaUri = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF):/i.test(t) && /\bURI=(?:"([^"]*)"|'([^']*)')/.exec(t);
        if (mediaUri) {
            const href = await checkRef(quotedValue(mediaUri[1], mediaUri[2]), base);
            const file = await resolveChild(href, 'v' + files._v++, files, signal, budget, depth);
            const quote = mediaUri[1] != null ? '"' : "'";
            out.push(t.replace(/\bURI=(?:"[^"]*"|'[^']*')/, 'URI=' + quote + file + quote));
            continue;
        }
        out.push(await pinAttrs(t, base, files));
    }
    files[name + '.m3u8'] = { body: out.join('\n') + '\n', type: 'application/vnd.apple.mpegurl' };
    return name + '.m3u8';
}

async function resolveChild(href, name, files, signal, budget, depth) {
    const fetched = await fetchPlaylistText(href, signal, budget);
    if (fetched.kind === 'media') throw new Error('nested media url is not a playlist');
    return resolveTree(fetched.kind, fetched.text, href, name, files, signal, budget, depth + 1);
}

async function resolveTree(kind, text, base, name, files, signal, budget, depth) {
    if (depth > PLAYLIST_MAX_DEPTH) throw new Error('playlist too nested');
    if (kind === 'dash') {
        files[name + '.mpd'] = { body: await rewriteDash(text, base), type: 'application/dash+xml' };
        return name + '.mpd';
    }
    return resolveHls(text, base, name, files, signal, budget, depth);
}

async function resolveMedia(raw, signal) {
    // One guarded fetch decides: plain media is handed on as a pinned url, a playlist is rewritten to checked files
    const budget = { fetches: 0, started: Date.now() };
    const pin = await pinnedTarget(raw);
    if (!pin) throw new Error('media url not allowed');
    const resp = await guardedPlaylistFetch(pin, signal, budget, 'media preflight failed');
    const got = await readMedia(resp);
    if (got.kind === 'media') {
        const format = sniffFormat(got.bytes);
        if (!format) throw new Error('media format not recognized: no matching container magic');
        return { format, input: pin.href };
    }
    const files = {};
    const name = await resolveTree(got.kind, got.text, pin.href, 'index', files, signal, budget, 0);
    return { format: got.kind, files, name };
}

async function proxyPinned(raw, timeoutMs) {
    // One guarded fetch of a leaf segment or key; a redirect is an error and is not followed
    const resp = await fetchPinned(raw, {}, undefined, timeoutMs);
    if (!resp.ok && resp.status !== 206) {
        if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel().catch(function () {});
        throw new Error('media proxy fetch failed: ' + resp.status);
    }
    const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    if (!reader) throw new Error('media body not streamable');
    const chunks = [];
    let size = 0;
    for (;;) {
        const step = await reader.read();
        if (step.done) break;
        size += step.value.byteLength;
        if (size > PLAYLIST_MAX_BYTES) {
            await reader.cancel();
            throw new Error('media segment too large');
        }
        chunks.push(Buffer.from(step.value));
    }
    return { type: String(resp.headers.get('content-type') || 'application/octet-stream'), body: Buffer.concat(chunks) };
}

module.exports = { allowedUrl, pinnedTarget, fetchPinned, readCapped, resolveMedia, sniffFormat, proxyPinned, rewriteDash, bindProxyUrls };
