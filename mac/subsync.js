// Subtitle sync: GET /sync?media=&sub=&at= cuts a range window with ffmpeg, aligns cues with ffsubsync.
// Env: SUBSYNC_PORT (11481), BIND_HOST, FFMPEG_BIN, FFS_BIN, SUBSYNC_WINDOW_S, SUBSYNC_LEAD_S, SUBSYNC_MAX_OFFSET_S, SUBSYNC_FETCH_TIMEOUT_MS, SUBSYNC_QUEUE_MAX, SUBSYNC_MAX_SUB_BYTES, SUBSYNC_ALLOWED_HOSTS, SUBSYNC_MAX_AT_S
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { allowedUrl, pinnedTarget, fetchPinned: fetchGuarded } = require('./subsync-urls');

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
const PREFLIGHT_BYTES = 262144;
const MAX_PREFLIGHT_FETCHES = envInt('SUBSYNC_MAX_PREFLIGHT_FETCHES', 100, 1);
const MAX_PREFLIGHT_MS = envInt('SUBSYNC_MAX_PREFLIGHT_MS', 60000, 1);
const PROTOCOLS_NET = 'http,https,tcp,tls,crypto';
const PROTOCOLS_LOCAL = 'file,http,https,tcp,tls,crypto';
const AGREE_S = 0.3;
const CACHE_MAX = 500;
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const cache = new Map();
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

async function readCapped(resp, max, onCut) {
    // With onCut the read stops at max and keeps what fits; without it a longer body is an error
    const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    if (!reader) throw new Error('subtitle body not streamable');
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

function playlistRefs(text) {
    const refs = [];
    for (const m of String(text).matchAll(/URI="([^"]+)"|<(?:BaseURL|Location)>([^<]+)/gi)) refs.push(m[1] || m[2]);
    for (const line of String(text).split(/\r?\n/)) {
        const t = line.trim();
        if (t && t.charAt(0) !== '#' && t.charAt(0) !== '<') refs.push(t);
    }
    return refs;
}

async function preflightMedia(media, signal, depth, budget) {
    const spend = budget || { fetches: 0, started: Date.now() };
    if ((depth || 0) > 3) throw new Error('playlist too nested');
    spend.fetches += 1;
    if (spend.fetches > MAX_PREFLIGHT_FETCHES) throw new Error('playlist preflight fetch budget spent');
    if (Date.now() - spend.started > MAX_PREFLIGHT_MS) throw new Error('playlist preflight time budget spent');
    const resp = await fetchPinned(media, { headers: { Range: `bytes=0-${PREFLIGHT_BYTES - 1}` } }, signal);
    if (!resp.ok && resp.status !== 206) {
        if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel().catch(() => {});
        throw new Error(`media preflight failed: ${resp.status}`);
    }
    const type = String(resp.headers.get('content-type') || '');
    let cut = Number(String(resp.headers.get('content-range') || '').split('/')[1]) > PREFLIGHT_BYTES;
    const text = await readCapped(resp, PREFLIGHT_BYTES, () => { cut = true; });
    const pathName = (() => { try { return new URL(media).pathname; } catch (_) { return ''; } })();
    const isPl = /\.(m3u8?|mpd)$/i.test(pathName) || /mpegurl|dash\+xml/i.test(type) || /^#EXTM3U/m.test(text) || /<MPD[\s>]/i.test(text);
    if (!isPl) return;
    // ffmpeg would follow the entries past the bytes read here without any check
    if (cut) throw new Error('playlist too large to check');
    const pin = await pinnedTarget(media);
    if (!pin) throw new Error('url not allowed');
    for (const ref of playlistRefs(text)) {
        let href;
        try { href = new URL(ref, pin.href).href; } catch (_) { throw new Error('nested media url not allowed'); }
        if (!allowedUrl(href)) throw new Error('nested media url not allowed');
        let nested = '';
        try { nested = new URL(href).pathname; } catch (_) {}
        if (/\.(m3u8?|mpd)$/i.test(nested) && href !== pin.href) await preflightMedia(href, signal, (depth || 0) + 1, spend);
    }
}

function ffmpegCut(media, winStart) {
    return ['-nostdin', '-loglevel', 'error', '-max_redirect', '0', '-protocol_whitelist', PROTOCOLS_NET, '-ss', String(winStart), '-t', String(WINDOW_S), '-i', media, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav'];
}

async function sync(media, sub, at, signal) {
    // Align the subtitle cues of a window ending shortly after the playback position to the speech in it
    const pin = await pinnedTarget(media);
    if (!pin) throw new Error('media url not allowed');
    await preflightMedia(media, signal);
    const started = Date.now();
    // Mostly behind the playhead: those bytes are cached on the server, so the cut is fast and downloads nothing new
    const winStart = Math.max(0, at + LEAD_S - WINDOW_S);
    const all = parseCues(await subtitleText(sub, signal));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subsync-'));
    try {
        const wav = path.join(dir, 'audio.wav');
        await run(FFMPEG, ffmpegCut(pin.href, winStart).concat(wav), 240000, signal);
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

function onSync(req, res, url) {
    const media = url.searchParams.get('media');
    const sub = url.searchParams.get('sub');
    const at = Number(url.searchParams.get('at') || '0');
    if (!media || !sub) return answer(res, 400, { error: 'media and sub are required' });
    if (!Number.isFinite(at) || at < 0 || at > MAX_AT_S) return answer(res, 400, { error: 'at is invalid' });
    const key = `${media}|${sub}|${at}`;
    if (cache.has(key)) return answer(res, 200, Object.assign({ cached: true }, cache.get(key)));
    if (pending >= QUEUE_MAX) return answer(res, 429, { error: 'busy' });
    const ac = new AbortController();
    req.on('close', () => { if (!res.writableEnded) ac.abort(); });
    enqueue(() => {
        if (ac.signal.aborted) throw new Error('aborted');
        return sync(media, sub, at, ac.signal);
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
    if (url.pathname !== '/sync') return answer(res, 404, { error: 'not found' });
    onSync(req, res, url);
});
server.on('error', (err) => {
    log('listen failed:', err.code || err.message);
    process.exit(err.code === 'EADDRINUSE' ? 2 : 1);
});
if (require.main === module) server.listen(PORT, BIND, () => log(`subsync listening on ${BIND}:${PORT}, ffs=${FFS}`));
module.exports = { allowedUrl, playlistRefs, preflightMedia, pinnedTarget };
