// Automatic subtitle sync: while an external subtitle is showing and the video plays,
// asks the service (measured on the TV, the LAN sync service only when the TV is unsure) how far the cues are from the voices
// around the playback position and applies that delay through the player, the same way
// the manual delay control does. Release-matched subtitles are skipped, a delay the
// viewer set by hand is never overridden, and every ten-minute slot is checked once to
// catch drift. Parameters come from STREMIO_TWEAKS.subtitles.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).subtitles || {};
    var shared = window.__twkShared;
    var t = window.__twkI18n.t;
    var done = {};
    var retried = {};
    var lastApplied = null;
    var playingSince = null;
    var busy = false;
    var warnedUnavailable = false;
    var checkTimer = null;
    var syncGen = 0;
    var MAP_KEEP = 40;

    function pruneOldest(map, max) {
        var keys = Object.keys(map);
        var extra = keys.length - max;
        var i;
        if (extra <= 0) return;
        for (i = 0; i < extra; i++) delete map[keys[i]];
    }

    function playerState() {
        // Current props of the player video, exposed by the player patch
        var video = window.__stremioPlayerVideo;
        if (!video || !video.state) return null;
        return typeof video.state === 'function' ? video.state() : video.state;
    }

    function selectedTrack(state) {
        // The external subtitle track currently shown, if any
        var id = state && state.selectedExtraSubtitlesTrackId;
        if (!id) return null;
        return (state.extraSubtitlesTracks || []).filter(function (track) { return track.id === id; })[0] || null;
    }

    function formatSeconds(ms) {
        // Signed seconds with one decimal, as shown in the toast
        return (ms > 0 ? '+' : '') + window.__twkI18n.number(ms / 1000, 1) + ' s';
    }

    function apply(result, track, manual) {
        // Set the delay only when the subtitle really matches the speech and the shift is large enough to matter; a requested sync always says how it went
        if (!(result.confidence >= (config.syncMinConfidence || 0.5))) {
            console.warn('[subsync] low confidence result ignored', JSON.stringify(result));
            if (manual) shared.notify(t('subsync.unsure'), 4000);
            return;
        }
        if (Math.abs(result.offsetMs) < (config.syncMinOffsetMs || 300)) {
            console.info('[subsync] already in sync', result.offsetMs, 'ms');
            if (manual) shared.notify(t('subsync.inSync'), 3000);
            return;
        }
        lastApplied = result.offsetMs;
        window.__stremioSetSubtitlesDelay(result.offsetMs);
        window.__stremioSubSync = { offsetMs: result.offsetMs, track: track.id, at: Date.now() };
        console.info('[subsync] applied', result.offsetMs, 'ms to', track.id);
        shared.notify(t(result.on === 'tv' ? 'subsync.appliedTv' : 'subsync.appliedComputer', { offset: formatSeconds(result.offsetMs) }), 4000);
    }

    function slotReady(manual, video, state, track) {
        var playing = video && !video.paused && video.readyState >= 3;
        playingSince = playing ? playingSince || Date.now() : null;
        if (manual && !track) {
            shared.notify(t('subsync.needsExternal'), 4000);
            return null;
        }
        if (!track || !track.url || (!manual && (!playing || Date.now() - playingSince < (config.syncAfterPlayingS || 20) * 1000))) return null;
        if (!manual && (state.extraSubtitlesDelay || 0) !== 0 && (state.extraSubtitlesDelay || 0) !== lastApplied) return null;
        if (!manual && window.__stremioSubs && window.__stremioSubs.scoreOf(track) >= 100) return null;
        var key = track.id + '|' + Math.floor(video.currentTime / (config.syncEverySlotS || 600));
        pruneOldest(done, MAP_KEEP);
        pruneOldest(retried, MAP_KEEP);
        if (done[key] && !manual) return null;
        return key;
    }

    function syncContextMatches(ctx, track) {
        if (!ctx || !track || track.id !== ctx.trackId) return false;
        var video = document.querySelector('video');
        if (!video) return false;
        var torrent = shared.sourceTorrent(video.currentSrc);
        var media = torrent ? torrent[0] : video.currentSrc;
        return media === ctx.media && ctx.gen === syncGen;
    }

    function handleSyncReply(r, key, track, manual, ctx) {
        busy = false;
        if (!syncContextMatches(ctx, track)) return;
        if (r.status === 503) {
            if (!warnedUnavailable || manual) shared.notify(t('subsync.unavailable'), 5000);
            warnedUnavailable = true;
            return;
        }
        if (r.status !== 200) {
            if (!retried[key]) {
                retried[key] = true;
                setTimeout(function () { delete done[key]; }, 60000);
            }
            if (manual) shared.notify(t('subsync.failed'), 4000);
            return console.warn('[subsync] failed', r.status, JSON.stringify(r.body));
        }
        apply(r.body, track, manual);
    }

    function requestSync(video, track, key, manual) {
        var torrent = shared.sourceTorrent(video.currentSrc);
        var media = torrent ? torrent[0] : video.currentSrc;
        var ctx = { gen: syncGen, trackId: track.id, media: media };
        var query = 'media=' + encodeURIComponent(media) + '&sub=' + encodeURIComponent(track.url) + '&at=' + Math.floor(video.currentTime);
        shared.fetchWithTimeout('/__tweaks/subsync?' + query, { method: 'POST' }, config.syncTimeoutMs || 600000).then(function (resp) {
            if (resp.status === 502 || resp.status === 503) return { status: 503, body: null };
            return resp.json().then(function (body) { return { status: resp.status, body: body }; });
        }).then(function (r) {
            handleSyncReply(r, key, track, manual, ctx);
        }).catch(function (err) {
            busy = false;
            delete done[key];
            if (manual) shared.notify(t('subsync.failed'), 4000);
            console.warn('[subsync] request failed', err);
        });
    }

    function check(manual) {
        // Run at most one measurement at a time, only on the player with an external subtitle; a requested sync skips the automatic limits
        if (manual && busy) return shared.notify(t('subsync.busy'), 3000);
        if (busy || !config.enabled || (!manual && config.autoSync === false) || !shared.onPlayer() || !window.__stremioSetSubtitlesDelay) return;
        var video = document.querySelector('video');
        var state = playerState();
        var track = selectedTrack(state);
        var key = slotReady(manual, video, state, track);
        if (!key) return;
        if (manual) shared.notify(t('subsync.measuring'), 4000);
        done[key] = true;
        busy = true;
        requestSync(video, track, key, manual);
    }

    function onRouteChange() {
        // A new video starts with no automatic delay applied
        syncGen++;
        busy = false;
        lastApplied = null;
        playingSince = null;
        window.__stremioSubSync = null;
        done = {};
        retried = {};
        if (shared.onPlayer()) {
            if (!checkTimer) checkTimer = setInterval(function () { check(false); }, 5000);
        } else if (checkTimer) {
            clearInterval(checkTimer);
            checkTimer = null;
        }
    }

    // The app router navigates with pushState and announces it as historyChange
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('historyChange', onRouteChange);
    onRouteChange();
    window.__stremioSyncNow = function () { check(true); };
})();
