// Subtitle sync: GET /sync?media=&sub=&at= cuts a range window with ffmpeg, aligns cues with ffsubsync.
// Env: SUBSYNC_PORT (11481), BIND_HOST, FFMPEG_BIN, FFS_BIN, SUBSYNC_WINDOW_S, SUBSYNC_LEAD_S, SUBSYNC_MAX_OFFSET_S, SUBSYNC_FETCH_TIMEOUT_MS, SUBSYNC_QUEUE_MAX, SUBSYNC_CLIENT_MAX, SUBSYNC_TOKEN, SUBSYNC_MAX_SUB_BYTES, SUBSYNC_ALLOWED_HOSTS, SUBSYNC_MAX_AT_S
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { allowedUrl, readCapped, resolveMedia, fetchPinned: fetchGuarded, proxyPinned, bindProxyUrls } = require('./subsync-urls');

function envInt(name, fallback, min) {
    const v = parseInt(process.env[name] || String(fallback), 10);
    return Number.isFinite(v) && v >= (min == null ? 0 : min) ? v : fallback;
}
const PORT = envInt('SUBSYNC_PORT', 11481, 1);
const BIND = process.env.BIND_HOST || '127.0.0.1';
const FFMPEG = process.env.FFMPEG_BIN || '/opt/homebrew/bin/ffmpeg';
const FFS = process.env.FFS_BIN || path.join(os.homedir(), '.local/share/stremio-subsync/venv/bin/ffs');
const WINDOW_S = envInt('SUBSYNC_WINDOW_S', 240, 1);
const LEAD_S = envInt('SUBSYNC_LEAD_S', 60, 0);
const MAX_OFFSET_S = envInt('SUBSYNC_MAX_OFFSET_S', 60, 1);
const FETCH_TIMEOUT_MS = envInt('SUBSYNC_FETCH_TIMEOUT_MS', 30000, 1);
const QUEUE_MAX = envInt('SUBSYNC_QUEUE_MAX', 4, 1);
const MAX_SUB_BYTES = envInt('SUBSYNC_MAX_SUB_BYTES', 4194304, 1);
const MAX_AT_S = envInt('SUBSYNC_MAX_AT_S', 604800, 1);
const CLIENT_MAX = envInt('SUBSYNC_CLIENT_MAX', 2, 1);
const TOKEN = process.env.SUBSYNC_TOKEN || '';
// tcp, tls and crypto stay: http(s) and encrypted HLS are built on them, and no unchecked playlist url reaches ffmpeg
const PROTOCOLS_NET = 'http,https,tcp,tls,crypto';
const PROTOCOLS_LOCAL = 'file,http,https,tcp,tls,crypto';
const AGREE_S = 0.3;
const CACHE_MAX = 500;
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const cache = new Map();
const mediaFiles = new Map();
const clientPending = new Map();
let queue = Promise.resolve();
let pending = 0;
function log(...args) {
    console.log(new Date().toISOString(), ...args);
}

function seconds(text) {
    const m = TIME.exec(text);
    if (!m) return null;
    return (parseInt(m[1] || '0', 10) * 3600) + parseInt(m[2], 10) * 60 + parseInt(m[3], 10) + parseInt(m[4].padEnd(3, '0'), 10) / 1000;
}

function parseCues(text) {
    const cues = [];
    const blocks = text.replace(/\r/g, '').split(/\n{2,}/);
    for (const block of blocks) {
        const lines = block.split('\n');
        const timing = lines.findIndex((l) => l.includes('-->'));
        if (timing === -1) continue;
        const [from, to] = lines[timing].split('-->');
        const start = seconds(from);
        const end = seconds(to);
        if (start === null || end === null) continue;
        cues.push({ start, end, text: lines.slice(timing + 1).join('\n').trim() });
    }
    return cues;
}

function srtTime(value) {
    const ms = Math.max(0, Math.round(value * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor(ms % 3600000 / 60000);
    const s = Math.floor(ms % 60000 / 1000);
    const pad = (n, w) => String(n).padStart(w, '0');
    return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms % 1000, 3)}`;
}

function writeSrt(file, cues) {
    const body = cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
    fs.writeFileSync(file, body);
}

function run(bin, args, timeoutMs, signal) {
    // Run a tool in its own process group so ffmpeg grandchildren die with ffsubsync
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            log(path.basename(bin), 'timed out after', timeoutMs, 'ms');
            onAbort();
        }, timeoutMs);
        const stop = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
        function onAbort() {
            try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {
                try { child.kill('SIGKILL'); } catch (e) {}
            }
        }
        child.stdout.on('data', (d) => { out = (out + d).slice(-4096); });
        child.stderr.on('data', (d) => { err = (err + d).slice(-4096); });
        child.on('error', (e) => { stop(); reject(e); });
        child.on('close', (code) => {
            stop();
            if (signal && signal.aborted) return reject(new Error('aborted'));
            if (timedOut || code !== 0) {
                if (!timedOut && code) log(path.basename(bin), 'failed:', String(err).slice(-400));
                return reject(new Error(timedOut ? `${path.basename(bin)} timed out` : `${path.basename(bin)} failed`));
            }
            resolve(`${out}\n${err}`);
        });
        if (!signal) return;
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort);
    });
}

function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function fitLine(xs, ys) {
    // Least squares line of the aligned times against the original times
    const n = xs.length;
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        den += (xs[i] - mx) * (xs[i] - mx);
    }
    let slope = den ? num / den : 1;
    if (!Number.isFinite(slope) || slope < 0.5 || slope > 1.5) slope = 1;
    return { slope, intercept: my - slope * mx };
}

function pairCues(original, aligned) {
    // Pair cues by text in order, since the aligner drops cues pushed before the start of the audio
    const pairs = [];
    let from = 0;
    for (const cue of aligned) {
        for (let i = from; i < original.length && i < from + 20; i++) {
            if (original[i].text === cue.text) {
                pairs.push([original[i].start, cue.start]);
                from = i + 1;
                break;
            }
        }
    }
    return pairs;
}

async function align(dir, name, wav, cues, signal) {
    // Run ffsubsync on one set of cues against the cut audio and fit the result
    const input = path.join(dir, `${name}.in.srt`);
    const output = path.join(dir, `${name}.out.srt`);
    writeSrt(input, cues);
    const log = await run(FFS, [wav, '-i', input, '-o', output, '--max-offset-seconds', String(MAX_OFFSET_S)], 240000, signal);
    const pairs = pairCues(cues, parseCues(fs.readFileSync(output, 'utf8')));
    if (pairs.length < 8) throw new Error('aligner returned too few cues');
    const score = parseFloat((/score:\s*([\d.]+)/.exec(log) || [])[1] || '0');
    const line = fitLine(pairs.map((p) => p[0]), pairs.map((p) => p[1]));
    const spread = median(pairs.map((p) => Math.abs(p[1] - (line.intercept + line.slope * p[0]))));
    return { line, score, spread, cues: pairs.length };
}

function offsetAt(line, at0) {
    // A framerate mismatch makes the shift grow over time: find the subtitle time shown at the playback position
    return at0 - (at0 - line.intercept) / line.slope;
}

function logUrl(raw) {
    try { const parsed = new URL(raw); return parsed.origin + parsed.pathname; } catch (_) { return '(invalid-url)'; }
}

function fetchPinned(raw, extra, signal) {
    return fetchGuarded(raw, extra, signal, FETCH_TIMEOUT_MS);
}

async function subtitleText(sub, signal) {
    const opts = {};
    const resp = await fetchPinned(sub, opts, signal);
    if (resp.ok) return readCapped(resp, MAX_SUB_BYTES);
    let from = null;
    try { from = new URL(sub).searchParams.get('from'); } catch (_) {}
    if (!from || !allowedUrl(from)) {
        if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel().catch(() => {});
        throw new Error(`subtitle download failed: ${resp.status}`);
    }
    if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel().catch(() => {});
    const direct = await fetchPinned(from, opts, signal);
    if (!direct.ok) throw new Error(`subtitle download failed: ${resp.status}, original ${direct.status}`);
    return readCapped(direct, MAX_SUB_BYTES);
}

async function prepareMedia(media, signal) {
    // The guard resolves the playlist; ffmpeg reads our rewritten copy from this server, never the original url
    const prepared = await resolveMedia(media, signal);
    if (!prepared.files) return { format: prepared.format, input: prepared.input, id: null };
    const id = crypto.randomBytes(16).toString('hex');
    const base = localOrigin() + '/media/' + id + '/';
    bindProxyUrls(prepared.files, base);
    mediaFiles.set(id, prepared.files);
    return { format: prepared.format, input: base + prepared.name, id };
}

function ffmpegCut(input, format, winStart) {
    return ['-nostdin', '-loglevel', 'error', '-max_redirects', '0', '-protocol_whitelist', PROTOCOLS_NET, '-f', format, '-ss', String(winStart), '-t', String(WINDOW_S), '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav'];
}

async function sync(media, sub, at, signal) {
    // Align the subtitle cues of a window ending shortly after the playback position to the speech in it
    // Mostly behind the playhead: those bytes are cached on the server, so the cut is fast and downloads nothing new
    const winStart = Math.max(0, at + LEAD_S - WINDOW_S);
    const all = parseCues(await subtitleText(sub, signal));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-'));
    let mediaId = null;
    try {
        const prepared = await prepareMedia(media, signal);
        mediaId = prepared.id;
        const started = Date.now();
        const wav = path.join(dir, 'audio.wav');
        await run(FFMPEG, ffmpegCut(prepared.input, prepared.format, winStart).concat(wav), 240000, signal);
        const audioS = Math.max(0, (fs.statSync(wav).size - 44) / 2 / 16000);
        const cues = all.filter((c) => c.start >= winStart && c.end <= winStart + audioS)
            .map((c) => ({ start: c.start - winStart, end: c.end - winStart, text: c.text || '...' }));
        if (cues.length < 16) throw new Error(`too few cues in the window (${cues.length})`);
        const at0 = at - winStart;
        const full = await align(dir, 'full', wav, cues, signal);
        const halfS = audioS / 2;
        const halfWav = path.join(dir, 'half.wav');
        await run(FFMPEG, ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', PROTOCOLS_LOCAL, '-ss', String(halfS), '-i', wav, '-c', 'copy', halfWav], 60000, signal);
        const halfCues = cues.filter((c) => c.start >= halfS).map((c) => ({ start: c.start - halfS, end: c.end - halfS, text: c.text }));
        let half = null;
        try { half = await align(dir, 'half', halfWav, halfCues, signal); } catch (_) { half = null; }
        const offset = offsetAt(full.line, at0);
        const disagreement = half ? Math.abs(offset - offsetAt(half.line, at0 - halfS)) : 0;
        const confidence = !half || disagreement > AGREE_S ? 0 : full.score / Math.max(1, audioS * 100);
        return {
            offsetMs: Math.round(offset * 1000), scale: Number(full.line.slope.toFixed(5)), confidence: Number(confidence.toFixed(3)),
            disagreementMs: Math.round(disagreement * 1000), cues: full.cues, spreadMs: Math.round(full.spread * 1000), tookMs: Date.now() - started
        };
    } finally {
        if (mediaId) mediaFiles.delete(mediaId);
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function answer(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

function enqueue(work) {
    pending++;
    const job = queue.then(work, work).finally(() => { pending--; });
    queue = job.catch(() => {});
    return job;
}

function isLoopback(addr) {
    const a = String(addr || '');
    return a === '::1' || /^127\./.test(a) || /^::ffff:127\./i.test(a);
}

function hostOk(req) {
    // DNS rebinding: the Host must be a name or address the network guard already allows
    const host = String(req.headers.host || '');
    return Boolean(host) && allowedUrl(`http://${host}/`);
}

function originOk(req) {
    // A page on another site must not drive the service through the browser
    const site = String(req.headers['sec-fetch-site'] || '');
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = String(req.headers.origin || '');
    if (!origin) return true;
    return origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
}

function tokenOk(req) {
    const got = Buffer.from(String(req.headers.authorization || ''));
    const want = Buffer.from(`Bearer ${TOKEN}`);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function authorized(req) {
    if (!hostOk(req) || !originOk(req)) return false;
    if (TOKEN) return tokenOk(req);
    return isLoopback(req.socket && req.socket.remoteAddress);
}

function mediaAuthorized(req) {
    // Loopback ffmpeg cannot send a bearer; a non-loopback peer needs the token
    if (!hostOk(req)) return false;
    return isLoopback(req.socket && req.socket.remoteAddress) || !!(TOKEN && tokenOk(req));
}

function takeSlot(client) {
    const n = clientPending.get(client) || 0;
    if (n >= CLIENT_MAX) return false;
    clientPending.set(client, n + 1);
    return true;
}

function freeSlot(client) {
    const n = (clientPending.get(client) || 1) - 1;
    if (n > 0) clientPending.set(client, n);
    else clientPending.delete(client);
}

function localOrigin() {
    // The address ffmpeg uses to read the rewritten playlists from this same server
    const addr = server.address();
    let host = addr && typeof addr === 'object' ? addr.address : '';
    if (!host || host === '0.0.0.0' || host === '::') host = '127.0.0.1';
    if (host.indexOf(':') !== -1) host = `[${host}]`;
    return `http://${host}:${addr && typeof addr === 'object' ? addr.port : PORT}`;
}

function serveMedia(res, pathname) {
    // Rewritten playlists from memory, or a guarded proxy of a pinned leaf url; nothing on disk is served
    const parts = pathname.split('/');
    const files = mediaFiles.get(parts[2]);
    const file = files && Object.prototype.hasOwnProperty.call(files, parts[3]) ? files[parts[3]] : null;
    if (!file || typeof file !== 'object') { res.writeHead(404); return res.end(); }
    if (file.proxy) {
        proxyPinned(file.proxy, FETCH_TIMEOUT_MS).then(function (got) {
            res.writeHead(200, { 'Content-Type': got.type, 'Cache-Control': 'no-store' });
            res.end(got.body);
        }, function () {
            if (!res.headersSent) res.writeHead(502);
            res.end();
        });
        return;
    }
    res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'no-store' });
    res.end(file.body);
}

function onSync(req, res, url) {
    const media = url.searchParams.get('media');
    const sub = url.searchParams.get('sub');
    const at = Number(url.searchParams.get('at') || '0');
    if (!media || !sub) return answer(res, 400, { error: 'media and sub are required' });
    if (!Number.isFinite(at) || at < 0 || at > MAX_AT_S) return answer(res, 400, { error: 'at is invalid' });
    const key = `${media}|${sub}|${at}`;
    if (cache.has(key)) return answer(res, 200, Object.assign({ cached: true }, cache.get(key)));
    const client = (req.socket && req.socket.remoteAddress) || '';
    if (pending >= QUEUE_MAX) return answer(res, 429, { error: 'busy' });
    if (!takeSlot(client)) return answer(res, 429, { error: 'busy' });
    const ac = new AbortController();
    req.on('close', () => { if (!res.writableEnded) ac.abort(); });
    enqueue(async () => {
        try {
            if (ac.signal.aborted) throw new Error('aborted');
            return await sync(media, sub, at, ac.signal);
        } finally {
            freeSlot(client);
        }
    }).then((result) => {
        if (ac.signal.aborted || res.writableEnded) return;
        cache.set(key, result);
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        log('synced', JSON.stringify(result), logUrl(sub));
        answer(res, 200, result);
    }, (err) => {
        if (ac.signal.aborted || res.writableEnded) return;
        log('sync failed', err.message, logUrl(sub));
        answer(res, 500, { error: err.message });
    });
}

const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (_) { return answer(res, 400, { error: 'bad request' }); }
    if (url.pathname === '/health') return answer(res, 200, { ok: true, ffs: fs.existsSync(FFS) });
    if (url.pathname.indexOf('/media/') === 0) return mediaAuthorized(req) ? serveMedia(res, url.pathname) : answer(res, 401, { error: 'unauthorized' });
    if (!authorized(req)) return answer(res, 401, { error: 'unauthorized' });
    if (url.pathname !== '/sync') return answer(res, 404, { error: 'not found' });
    onSync(req, res, url);
});
server.on('error', (err) => {
    log('listen failed:', err.code || err.message);
    process.exit(err.code === 'EADDRINUSE' ? 2 : 1);
});
if (require.main === module) {
    if (!isLoopback(BIND) && !TOKEN) {
        log('refusing to listen on a non-loopback address without SUBSYNC_TOKEN');
        process.exit(1);
    }
    server.listen(PORT, BIND, () => log(`subsync listening on ${BIND}:${PORT}, ffs=${FFS}`));
}
module.exports = { allowedUrl, ffmpegCut, prepareMedia, server, mediaAuthorized };
