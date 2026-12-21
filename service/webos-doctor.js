// Playback doctor loop: samples the player, torrent and proxy, reports health
// and applies LAN reroute. Public API is window.__stremioDoctor. Loaded last of
// the doctor scripts.
(function () {
    var core = window.__stremioDoctorCore;
    var config = core.config;
    var state = core.state;
    var shared = core.shared;
    var fetchJson = core.fetchJson;
    var onPlayer = core.onPlayer;
    var t = core.t;

    function reloadInPlace(video) {
        // Ask for the same URL again, served now by another server; before its metadata the position it opened with still applies
        if (video.readyState >= 1) video.__twkResumeMs = Math.round((video.__lastTime || video.currentTime || 0) * 1000);
        var wasPlaying = !video.paused && !video.ended;
        if (window.__stremioInvalidateRetryAttempt) window.__stremioInvalidateRetryAttempt();
        var src = video.getAttribute('src') || video.currentSrc;
        if (!src) return;
        video.src = src;
        try { video.load(); } catch (_e) {}
        if (!wasPlaying) return;
        // The reload itself interrupts any earlier play request; only another refusal is worth a line
        var playing = video.play();
        if (playing && playing.catch) playing.catch(function (error) { if (error.name !== 'AbortError') console.warn('[doctor] play after the reload was refused:', error.name); });
    }

    function useRemoteServer(video, hash, proxy, reason) {
        // First remedy for a slow torrent on the TV: fetch this one video through the LAN server
        var local = !proxy.routes || !proxy.routes[hash];
        if (!hash || !proxy.fallback || !local || core.rerouted[hash] || /^https?:\/\/(?!127\.|localhost)/.test(proxy.upstream)) return false;
        core.rerouted[hash] = true;
        core.announced[hash] = true;
        console.warn('[doctor] rerouting', hash, 'to', proxy.fallback, reason);
        core.toast(t('doctor.computerFallback', { reason: core.reasonText(reason) }), 6000);
        fetch('/__tweaks/route?hash=' + hash + '&to=remote', { method: 'POST', headers: { 'X-Lan-Pair': '1' } }).then(function (r) { return r.json(); }).catch(function () { return null; }).then(function (route) {
            core.stalledSince = null;
            core.loadingSince = null;
            if (!route) {
                delete core.rerouted[hash];
                return;
            }
            // The computer must prove it delivers this torrent; one that has not even found it yet would starve the player
            core.lanCheck = { hash: hash, at: Date.now(), played: video.__twkPlayedS || 0 };
            // The proxy moved the running download to the computer at the next byte; reload only when it could not
            if (!route.seamless) reloadInPlace(video);
        });
        return true;
    }

    function notePlaybackProgress(video) {
        var time = video.currentTime;
        var last = video.__twkLastPlayhead;
        // One sampling period of media time, plus a margin for a tick that runs late
        var maxStepS = (config.checkEveryMs || 2000) / 1000 + 3;
        if (typeof last === 'number' && time > last && time - last < maxStepS) {
            video.__twkPlayedS = (video.__twkPlayedS || 0) + (time - last);
        }
        video.__twkLastPlayhead = time;
    }

    function lanDelivers(video, hash, stats) {
        // After the verify period, a routed video must have moved or its torrent must download on the computer
        if (core.lanCheck && core.lanCheck.hash !== hash) core.lanCheck = null;
        if (!core.lanCheck) return true;
        // A paused viewer is not a failed route: the verify window restarts at every paused tick
        if (video.paused) {
            core.lanCheck.at = Date.now();
            core.lanCheck.played = video.__twkPlayedS || 0;
            return true;
        }
        if (Date.now() - core.lanCheck.at < (config.lanVerifyMs || 15000)) return true;
        var check = core.lanCheck;
        core.lanCheck = null;
        var played = (video.__twkPlayedS || 0) - (check.played || 0);
        return played > 1 || !!(stats && stats.name && stats.downloadSpeed > 0);
    }

    function stillOnVideo(videoId, video) {
        // A reply that arrives after the viewer left this title, or after a source switch replaced the element, describes the old source
        return videoId === core.currentVideoId() && onPlayer() && document.querySelector('video') === video;
    }

    function leaveLan(video, hash) {
        // Bring a video the computer could not deliver back to the TV; a video already watched goes on to the next source
        console.warn('[doctor] the LAN server delivered nothing, back to the TV', hash);
        core.toast(t('doctor.computerFailed'), 6000);
        var videoId = core.currentVideoId();
        var watched = !!state.started[videoId];
        fetch('/__tweaks/route?hash=' + hash + '&to=default', { method: 'POST', headers: { 'X-Lan-Pair': '1' } }).then(function (r) { return r.json(); }).catch(function () { return null; }).then(function (route) {
            // The route is back on the TV either way; the reload and the remedy act only while the viewer still watches this video
            if (!stillOnVideo(videoId, video)) return;
            if (!route || !route.seamless) reloadInPlace(video);
            if (watched) core.remedy(video, hash, null, 'computerNoData');
        });
    }

    function rememberProxy(proxy, hash) {
        if (proxy) {
            state.transcoder = proxy.transcoder;
            core.lastProxy = proxy;
            state.lanFallback = proxy.fallback;
        }
        core.lastHash = hash;
    }

    function applyRoutingNotices(hash, proxy) {
        var routedTo = hash && proxy && (proxy.routes || {})[hash];
        if (routedTo && (proxy.candidates || {})[routedTo] === false && !core.lanLost[hash]) {
            core.lanLost[hash] = true;
            core.toast(t('doctor.noComputer'), 6000);
        }
        if (routedTo && (proxy.candidates || {})[routedTo] !== false && !core.announced[hash]) {
            core.announced[hash] = true;
            core.toast(t('doctor.computerSource'), 5000);
        }
    }

    function collectBuffers(video, stats, proxy) {
        var needed = stats && stats.streamLen && video.duration ? stats.streamLen / video.duration : 0;
        var speed = stats ? stats.downloadSpeed || 0 : 0;
        var ra = proxy && proxy.readAhead;
        var ramBytes = ra && ra.active ? ra.aheadBytes : 0;
        state.playerBufferS = shared.bufferAhead(video);
        state.ramBufferS = needed ? ramBytes / needed : 0;
        state.totalBufferS = state.playerBufferS + state.ramBufferS;
        state.speed = speed;
        state.needed = needed;
        return { needed: needed, speed: speed };
    }

    function detectPlaybackState(video, now) {
        var playing = !video.paused && !video.ended;
        if (video.currentTime > 1 && video.readyState >= 3) state.started[core.currentVideoId()] = true;
        var advancing = core.lastTime === null || video.currentTime > core.lastTime + 0.2;
        core.lastTime = video.currentTime;
        var loading = !state.started[core.currentVideoId()] && video.currentTime < 0.5;
        core.loadingSince = loading ? core.loadingSince || now : null;
        core.stalledSince = playing && !loading && !video.seeking && !advancing && video.readyState < 3 ? core.stalledSince || now : null;
        return { playing: playing, choppy: isChoppy(video, now, playing && !loading && !video.seeking) };
    }

    function serverAhead(video, stats, needed, map) {
        // Seconds of data that follow the playhead without a gap on the server; the file progress counts parts anywhere in the file
        if (map && typeof map.ahead === 'number') return map.ahead / needed;
        // A server without the piece map (a computer running the desktop build) only gives the whole-file share
        return (stats.streamProgress || 0) * video.duration - video.currentTime;
    }

    function noteServerAhead(video, stats, hash, map, metrics) {
        var serverAheadS = stats && metrics.needed > 0 ? serverAhead(video, stats, metrics.needed, map) : 0;
        var ahead = isFinite(serverAheadS) ? Math.max(0, serverAheadS) : 0;
        state.serverAheadS = ahead;
        metrics.serverAheadS = isFinite(serverAheadS) ? serverAheadS : 0;
        core.aheadProbe = hash && metrics.needed > 0 && (metrics.speed < metrics.needed * 0.9 || core.stalledSince) ? { hash: hash, len: stats.streamLen } : null;
    }

    function armRaceAndHint(video, now) {
        var waitedMs = core.loadingSince ? now - core.loadingSince : 0;
        var raceNow = waitedMs > (config.raceAfterMs != null ? config.raceAfterMs : 3000) || (core.struggleSince && now - core.struggleSince > (config.prewarmAfterMs || 15000));
        if (config.prewarmNext !== false && raceNow) core.prepareNext(video);
        var stalledMs = core.stalledSince ? now - core.stalledSince : 0;
        var wantHint = stalledMs > 10000;
        if (wantHint !== core.hintShown && window.__stremioSources && window.__stremioSources.hint) window.__stremioSources.hint(wantHint);
        core.hintShown = wantHint;
        return { waitedMs: waitedMs, stalledMs: stalledMs };
    }

    function recover(video, hash, proxy, now, onTv, waitedMs, stalledMs, choppy) {
        if (now < core.calmUntil) return;
        var heavy = core.heavyForTv(hash);
        if (config.startOnLanWhenHeavy !== false && core.loadingSince && onTv && heavy && proxy.fallback && !core.rerouted[hash]) {
            core.calmUntil = now + core.calmFor();
            useRemoteServer(video, hash, proxy, 'heavyTv');
        } else if (core.loadingSince && (waitedMs > (config.startTimeoutMs || 60000) || (waitedMs > (config.quickStartMs != null ? config.quickStartMs : 12000) && core.race.videoId === core.currentVideoId() && core.choose(core.race.list, core.lastCurrent, false)))) {
            core.remedy(video, hash, proxy, 'waiting');
        } else if (frozenWithData(video, hash, proxy, stalledMs)) {
            core.converted[hash] = true;
            core.calmUntil = now + core.calmFor();
            state.status = 'switching';
            state.reason = 'frozenData';
            console.warn('[doctor] frozen with data on the server, converting', hash);
            window.__stremioConvert(video, t('retry.convertFrozen'));
        } else if (stalledMs > (config.stalledForMs || 45000) || choppy) {
            core.progress = [];
            core.remedy(video, hash, proxy, choppy ? 'choppy' : 'stalledLong');
        }
    }

    function evaluate(video, stats, proxy, hash, map) {
        // Turn the raw numbers into a status, a reason and possibly an automatic fix
        var now = Date.now();
        rememberProxy(proxy, hash);
        applyRoutingNotices(hash, proxy);
        notePlaybackProgress(video);
        if (!lanDelivers(video, hash, stats)) return leaveLan(video, hash);
        var metrics = collectBuffers(video, stats, proxy);
        var playback = detectPlaybackState(video, now);
        var onTv = core.learnIfHungry(hash, proxy, playback.playing, metrics.speed);
        noteServerAhead(video, stats, hash, map, metrics);
        var slow = !!stats && metrics.needed > 0 && metrics.speed < metrics.needed * 0.9 && metrics.serverAheadS < (config.targetBufferS || 120);
        var low = state.totalBufferS < (config.minBufferS != null ? config.minBufferS : 12);
        describe(slow, low, metrics.needed, !!hash);
        core.struggleSince = (slow && low) || core.stalledSince || core.loadingSince || playback.choppy ? core.struggleSince || now : null;
        var timing = armRaceAndHint(video, now);
        recover(video, hash, proxy, now, onTv, timing.waitedMs, timing.stalledMs, playback.choppy);
    }

    function frozenWithData(video, hash, proxy, stalledMs) {
        // A freeze is a decoding problem when the server already holds plenty past the playhead and a converter exists
        return config.convertFrozen !== false && typeof window.__stremioConvert === 'function' && !!hash && !core.converted[hash] && !!proxy && !!proxy.transcoder &&
            stalledMs > (config.convertFrozenMs || 10000) && state.serverAheadS >= (config.convertMinServerAheadS || 30) &&
            !/\/hlsv2\//.test(video.currentSrc || video.src || '');
    }

    function isChoppy(video, now, watching) {
        // A picture that keeps stopping and starting: over the last stalledForMs it played less than minPlayRatio of real time
        var last = core.progress[core.progress.length - 1];
        // Not watching, or a jump back by the viewer, restarts the measurement
        if (!watching || (last && video.currentTime < last.t - 1)) {
            core.progress = [];
            return false;
        }
        var span = config.stalledForMs || 45000;
        core.progress.push({ at: now, t: video.currentTime });
        while (core.progress.length > 1 && now - core.progress[1].at >= span) core.progress.shift();
        var first = core.progress[0];
        if (now - first.at < span) return false;
        return video.currentTime - first.t < (now - first.at) / 1000 * (config.minPlayRatio || 0.5);
    }

    function describe(slow, low, needed, torrent) {
        // Status shown in the diagnostics panel; slowness alone is reported, not acted on
        if (core.loadingSince) {
            state.status = 'loading';
            state.reason = 'waiting';
        } else if (core.stalledSince) {
            state.status = 'critical';
            state.reason = 'stalled';
        } else if (slow && low) {
            state.status = 'attention';
            state.reason = 'slowLow';
        } else if (slow) {
            state.status = 'attention';
            state.reason = 'slowBuffer';
        } else {
            state.status = 'ok';
            state.reason = needed ? 'keepingUp' : torrent ? 'waitingTorrent' : 'waitingDirect';
        }
        // Keep telling why no automatic switch happens while the problem lasts
        var blocked = state.blocked[core.currentVideoId()];
        if (state.status !== 'ok' && blocked) state.reason += '|' + blocked;
    }

    function tick() {
        // Sample the player, the torrent and the proxy, then evaluate
        if (core.busy || !config.enabled || !onPlayer()) return;
        var video = document.querySelector('video');
        if (!video) return;
        var videoId = core.currentVideoId();
        var src = video.currentSrc || video.src || '';
        // An HLS conversion of a torrent keeps reporting that torrent: its swarm still feeds the picture
        var torrent = shared.sourceTorrent(src);
        // The playing torrent file is measured with the same evidence as the candidates it is compared with
        core.lastCurrent = torrent ? { infoHash: torrent[2].toLowerCase(), fileIdx: parseInt(torrent[3], 10) } : null;
        // The byte under the playhead, at the file's average bitrate, for the data-ahead check the last evaluation asked for
        var probe = torrent && core.aheadProbe && core.aheadProbe.hash === core.lastCurrent.infoHash && video.duration ? Math.floor(video.currentTime / video.duration * core.aheadProbe.len) : -1;
        core.busy = true;
        try {
            Promise.all([
                torrent ? fetchJson(torrent[1] + '/' + torrent[2] + '/' + torrent[3] + '/stats.json') : null,
                fetchJson('/__tweaks/status'),
                core.sampleRace(),
                probe >= 0 ? fetchJson(torrent[1] + '/' + torrent[2] + '/' + torrent[3] + '/pieces.json?buckets=0&at=' + probe) : null
            ]).then(function (results) {
                try {
                    if (core.lastCurrent) window.__twkEvidence.note(core.lastCurrent, results[0]);
                    // A late reply for a title or element the viewer already left must not act on the new one
                    if (stillOnVideo(videoId, video)) evaluate(video, results[0], results[1], torrent ? torrent[2].toLowerCase() : null, results[3]);
                } catch (err) {
                    console.warn('[doctor] tick failed', err);
                }
                core.busy = false;
            }).catch(function (err) {
                core.busy = false;
                console.warn('[doctor] tick failed', err);
            });
        } catch (err) {
            core.busy = false;
            console.warn('[doctor] tick failed', err);
        }
    }

    function onRouteChange() {
        // Reset per-video state and show the hint the first time the player opens
        var active = onPlayer();
        var videoId = core.currentVideoId();
        // Opening the player anew starts a fresh budget for that video; a source switch replaces the entry without leaving it
        if (active && !core.playerActive) {
            state.tried[videoId] = [];
            state.switches[videoId] = 0;
            state.started[videoId] = false;
            delete state.exhausted[videoId];
            delete state.blocked[videoId];
        }
        // A pending manual switch belongs to the video it was asked on
        if (!active || videoId !== core.playerVideoId) {
            core.manual.generation++;
            core.manual.busy = false;
        }
        core.playerActive = active;
        core.playerVideoId = videoId;
        // A resume position belongs to the player it was set for; leaving the player drops it
        if (!active) core.pendingResume = null;
        core.lastTime = null;
        core.stalledSince = null;
        core.loadingSince = null;
        core.struggleSince = null;
        core.progress = [];
        core.calmUntil = 0;
        core.pruneSessionMaps();
        if (active && !core.tickTimer) core.tickTimer = setInterval(tick, config.checkEveryMs || 2000);
        if (!active && core.tickTimer) {
            clearInterval(core.tickTimer);
            core.tickTimer = null;
        }
        if (core.hintTimer) clearTimeout(core.hintTimer);
        core.hintTimer = active ? setTimeout(core.showFirstRunHint, 4000) : null;
    }

    core.reloadInPlace = reloadInPlace;
    core.useRemoteServer = useRemoteServer;
    core.lanDelivers = lanDelivers;

    // A switched source starts where the viewer was: the resume position is handed to the reload hook of the player
    document.addEventListener('loadstart', function (e) {
        if (!core.pendingResume || !(e.target instanceof HTMLMediaElement) || !onPlayer()) return;
        // Only the player element of the video the switch was made for takes the position; other media elements leave it
        if (e.target !== document.querySelector('video') || core.pendingResume.videoId !== core.currentVideoId()) return;
        if (Date.now() < core.pendingResume.until) e.target.__twkResumeMs = core.pendingResume.ms;
        core.pendingResume = null;
    }, true);

    // The app router navigates with pushState and announces it as historyChange
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('historyChange', onRouteChange);

    onRouteChange();

    window.__stremioDoctor = {
        nextSource: core.nextSource,
        playStream: core.playStream,
        openPlayer: core.openPlayer,
        navigate: core.navigate,
        currentStream: core.currentStream,
        sameStream: core.sameStream,
        heavyForTv: core.heavyForTv,
        reloadInPlace: reloadInPlace,
        useRemoteServer: useRemoteServer,
        lanDelivers: lanDelivers,
        state: state
    };
})();
