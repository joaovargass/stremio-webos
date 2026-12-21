// Embedded subtitles drawn by the page. The TV's own player lists the tracks inside a file but gives no sign
// of drawing them, so the service reads the cues of the chosen track around the playback position (embedsubs.js)
// and this module shows them over the video, turning the native subtitles off once cues arrive. A file or track
// the service cannot read (not Matroska, an image format) keeps the native subtitles. Parameters come from
// STREMIO_TWEAKS.subtitles.embedded.
(function () {
    var shared = window.__twkShared;
    var TICK_MS = 400;
    var session = null;
    var overlay = null;
    var shown = '';

    function config() {
        return ((window.STREMIO_TWEAKS || {}).subtitles || {}).embedded || {};
    }

    function playerState() {
        var video = window.__stremioPlayerVideo;
        if (!video || !video.state) return null;
        return typeof video.state === 'function' ? video.state() : video.state;
    }

    function ensureOverlay(video) {
        // One subtitle layer inside the player container, recreated if a screen change removed it
        var container = video.parentElement;
        if (!container) return null;
        if (overlay && overlay.parentElement === container) return overlay;
        overlay = document.createElement('div');
        overlay.className = 'twk-subs twk-embedded-subs';
        container.appendChild(overlay);
        shown = '';
        return overlay;
    }

    function draw(text) {
        if (text === shown) return;
        shown = text;
        if (!overlay) return;
        // Cue text comes from the subtitle file: build nodes, never parse it as HTML.
        while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
        if (!text) return;
        var cue = document.createElement('div');
        cue.className = 'twk-embedded-cue';
        text.split('\n').forEach(function (line, i) {
            if (i) cue.appendChild(document.createElement('br'));
            cue.appendChild(document.createTextNode(line));
        });
        overlay.appendChild(cue);
    }

    function clear(restoreNative) {
        // Hand the track back to the TV only when page drawing is switched off, never when the viewer changed subtitles
        var video = document.querySelector('video');
        if (restoreNative && session && session.ready && video) enableNative(video);
        draw('');
        session = null;
    }

    function setNativeSubs(video, enable) {
        // Luna exists only where the PalmServiceBridge does; webOSTV.js defines the webOS object on every engine
        if (!video.mediaId || !window.webOS || !window.webOS.service || !window.PalmServiceBridge) return;
        window.webOS.service.request('luna://com.webos.media', { method: 'setSubtitleEnable', parameters: { mediaId: video.mediaId, enable: enable }, onSuccess: function () {}, onFailure: function () {} });
    }

    function disableNative(video) {
        // The native layer was switched on by the track choice; the page draws instead
        setNativeSubs(video, false);
    }

    function enableNative(video) {
        setNativeSubs(video, true);
    }

    function mergeCues(existing, incoming) {
        var seen = {};
        return existing.concat(incoming).filter(function (c) {
            var key = c.s + '|' + c.t;
            return seen[key] ? false : (seen[key] = true);
        });
    }

    function applyEmbedsubsBody(s, video, cfg, body, replace) {
        var now = video.currentTime * 1000;
        s.cues = mergeCues(replace ? [] : s.cues, body.cues).filter(function (c) { return c.e > now - 60000; });
        s.from = body.coveredFromMs;
        s.to = body.coveredToMs;
        s.loading = false;
        s.retryAt = Date.now() + (cfg.pollMs || 4000);
        s.failures = 0;
        if (!s.ready) {
            s.ready = true;
            console.info('[subs] Drawing embedded track ' + (s.track + 1) + ' from the page (' + body.language + ', ' + body.codec + '): ' + body.cues.length + ' lines in the first window');
        }
        disableNative(video);
        setTimeout(function () { if (session === s) disableNative(video); }, 1500);
    }

    function applyEmbedsubsError(s, cfg, err) {
        s.loading = false;
        s.failures++;
        if (s.failures >= (cfg.failures != null ? cfg.failures : 3)) {
            s.gaveUp = true;
            var video = document.querySelector('video');
            if (video) enableNative(video);
            console.warn('[subs] Embedded track ' + (s.track + 1) + ' cannot be drawn by the page, the TV player keeps it: ' + err.message);
        } else {
            s.retryAt = Date.now() + (cfg.retryMs != null ? cfg.retryMs : 5000);
            console.info('[subs] Reading embedded track ' + (s.track + 1) + ' failed, trying again: ' + err.message);
        }
    }

    function request(video, replace) {
        // Ask the service for the cues it has found around the playback position; a seek replaces what is held, a poll extends it
        var s = session;
        var cfg = config();
        var at = video.currentTime * 1000;
        var from = Math.max(0, at - (cfg.behindMs || 15000));
        var to = at + (cfg.aheadMs || 600000);
        s.loading = true;
        var query = 'media=' + encodeURIComponent(video.src) + '&track=' + s.track + '&from=' + Math.round(from) + '&to=' + Math.round(to);
        shared.fetchWithTimeout('/__tweaks/embedsubs?' + query, { method: 'POST' }, (cfg.timeoutMs || 40000) + 5000).then(function (r) {
            return r.json().then(function (body) {
                if (!r.ok) throw new Error(body.error || 'status ' + r.status);
                return body;
            });
        }).then(function (body) {
            if (session !== s) return;
            if (!body || !Array.isArray(body.cues)) throw new Error('the reply has no cue list');
            applyEmbedsubsBody(s, video, cfg, body, replace);
        }).catch(function (err) {
            // A reply that fails while it is applied must also release the request, or the track never asks again
            if (session !== s) return;
            applyEmbedsubsError(s, cfg, err);
        });
    }

    function tick() {
        var cfg = config();
        var video = document.querySelector('video');
        var state = playerState();
        if (cfg.enabled === false || !shared.onPlayer() || !video || !state) return clear(cfg.enabled === false);
        // Only a file read straight from a torrent: a conversion has its own tracks
        var selected = state.selectedSubtitlesTrackId;
        var match = /^EMBEDDED_(\d+)$/.exec(selected || '');
        if (!match || state.selectedExtraSubtitlesTrackId || !shared.torrentOf(video.src)) return clear();
        var key = video.src + '|' + selected;
        if (!session || session.key !== key) session = { key: key, track: parseInt(match[1], 10), cues: [], from: 0, to: 0, loading: false, ready: false, failures: 0, retryAt: 0, gaveUp: false };
        if (session.gaveUp) return draw('');
        var now = video.currentTime * 1000;
        var el = ensureOverlay(video);
        if (!el) return;
        // The size and the lift follow the player settings; the Netflix-like style overrides the look by class
        el.style.fontSize = (4 * (state.subtitlesSize || 100) / 100) + 'vmin';
        el.style.bottom = document.documentElement.classList.contains('twk-netflix-subs') ? '0' : (state.subtitlesOffset || 0) + '%';
        if (!session.loading && Date.now() >= session.retryAt) request(video, !(session.ready && now >= session.from && now <= session.to + 1000));
        if (!session.ready) return draw('');
        draw(session.cues.filter(function (c) { return c.s <= now && c.e > now; }).map(function (c) { return c.t; }).join('\n'));
    }

    var tickTimer = null;

    function stopTick() {
        if (!tickTimer) return;
        clearInterval(tickTimer);
        tickTimer = null;
    }

    function ensureTick() {
        if (tickTimer) return;
        tickTimer = setInterval(tick, TICK_MS);
    }

    function onRouteChange() {
        if (shared.onPlayer()) ensureTick();
        else { stopTick(); clear(); }
    }

    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('historyChange', onRouteChange);
    if (shared.onPlayer()) ensureTick();
    window.addEventListener('twk-setting-changed', function (e) {
        if (/^subtitles\.embedded/.test(e.detail.key)) clear(true);
    });
    window.__stremioEmbeddedSubs = { state: function () { return session && { track: session.track, ready: session.ready, from: session.from, to: session.to, cues: session.cues.length, gaveUp: session.gaveUp }; } };
})();
