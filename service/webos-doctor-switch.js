// Playback doctor remedies: next ranked source, automatic switching and
// background race/prewarm of the following sources. Loaded after webos-doctor-core.js.
(function () {
    var core = window.__stremioDoctorCore;
    var config = core.config;
    var state = core.state;
    var t = core.t;
    var fetchJson = core.fetchJson;

    function candidates(ranked, current, count) {
        // The next ranked streams after the current one, skipping the ones this video already tried
        var videoId = core.currentVideoId();
        var tried = state.tried[videoId] || [];
        var index = -1;
        ranked.forEach(function (s, i) { if (index === -1 && core.sameStream(s, current)) index = i; });
        var open = ranked.slice(index + 1).filter(function (s) {
            return !core.sameStream(s, current) && !tried.some(function (other) { return core.sameStream(s, other); });
        });
        var list = open.slice(0, count);
        // A thin swarm often hits a whole resolution, so one candidate is always the best source of a lower one
        // The ranked entry carries the release text even when the player reports only the hash
        var top = index !== -1 ? core.resolutionOf(ranked[index]) || core.resolutionOf(current) : current ? core.resolutionOf(current) : 0;
        var lower = open.filter(function (s) { var r = core.resolutionOf(s); return r && top && r < top; })[0];
        if (count > 1 && lower && list.indexOf(lower) === -1) list[list.length - 1] = lower;
        return list;
    }

    function evidenceValue(result) {
        // Order candidates by what they delivered: sustained speed against their bitrate, then peers found, then nothing
        if (result.verdict === 'direct') return 1;
        if (result.ratio !== null) return result.ratio;
        return result.verdict === 'starting' ? 0.01 : 0;
    }

    function startPick(best, now) {
        // Before the first picture a switch interrupts nothing: a measured candidate far ahead of the current source wins
        var evidence = window.__twkEvidence;
        if (!evidence.measured(best.result.verdict) || best.result.ratio < (config.startSwitchRatio || 0.25)) return null;
        if (evidence.measured(now.verdict) && best.result.ratio < now.ratio * (config.startSwitchMargin || 2)) return null;
        return best.stream;
    }

    function probeSubtitles(streams) {
        // Read the subtitle languages inside each torrent file, one request at a time so the player keeps its connections
        streams.forEach(function (s) {
            var key = s && s.infoHash ? window.__twkEvidence.key(s) : null;
            if (key && core.subtitleLangs[key] === undefined && core.probeQueue.indexOf(s) === -1) core.probeQueue.push(s);
        });
        if (core.probing || !core.probeQueue.length || !window.__stremioSubs) return;
        var stream = core.probeQueue.shift();
        var key = window.__twkEvidence.key(stream);
        var server = core.shared.pageServerUrl(window.__STREMIO_SERVER_URL__ || 'http://127.0.0.1:11470').replace(/\/$/, '');
        var media = server + '/' + stream.infoHash.toLowerCase() + '/' + (stream.fileIdx || 0);
        core.probing = true;
        // The track list needs the file header, which a slow torrent may take a while to deliver
        fetchJson(server + '/tracks/' + encodeURIComponent(media), config.tracksTimeoutMs != null ? config.tracksTimeoutMs : 45000).then(function (tracks) {
            core.probing = false;
            if (Array.isArray(tracks)) {
                core.subtitleLangs[key] = window.__stremioSubs.textLanguages(tracks);
                console.info('[doctor] subtitles inside', key + ':', core.subtitleLangs[key].join(', ') || 'none');
            }
            probeSubtitles([]);
        }).catch(function (err) {
            core.probing = false;
            console.warn('[doctor] subtitle probe failed', err && err.message || err);
            probeSubtitles([]);
        });
    }

    function keepsSubtitles(stream, current) {
        // When only files carry the viewer's subtitle language, a switch goes only to a file known to carry it, unless the current one is known not to
        var wanted = window.__stremioSubs ? window.__stremioSubs.onlyInFile(core.shared.safeDecode(core.currentVideoId())) : null;
        if (!wanted || !current) return true;
        var has = function (s) {
            var langs = core.subtitleLangs[window.__twkEvidence.key(s)];
            return langs ? wanted.some(function (lang) { return langs.indexOf(lang) !== -1; }) : null;
        };
        return has(current) === false || has(stream) === true;
    }

    function atTopResolution(pool, evidence) {
        // A lower resolution is a fallback only: when a source at the best resolution already keeps up, the lower ones are dropped
        var top = 0;
        pool.forEach(function (s) { top = Math.max(top, core.resolutionOf(s)); });
        var keepsUp = pool.some(function (s) {
            var result = evidence.assess(s);
            return top && core.resolutionOf(s) === top && evidence.measured(result.verdict) && result.ratio >= (config.raceMinRatio || 0.8);
        });
        return keepsUp ? pool.filter(function (s) { return core.resolutionOf(s) === top; }) : pool;
    }

    function choose(list, current, unplayable, beforePicture) {
        // The candidate worth switching to, or null: one measured clearly better than the current source, any live one when the current cannot play or is proven dead
        var evidence = window.__twkEvidence;
        var now = current ? evidence.assess(current) : { verdict: 'unknown', ratio: null };
        // A source the TV cannot play leaves whatever subtitles the next one carries
        var pool = atTopResolution(unplayable ? list : list.filter(function (s) { return keepsSubtitles(s, current); }), evidence);
        var best = pool.map(function (s) { return { stream: s, result: evidence.assess(s) }; })
            .filter(function (c) { return c.result.verdict !== 'dead'; })
            .sort(function (a, b) { return evidenceValue(b.result) - evidenceValue(a.result); })[0];
        if (!best) return null;
        if (unplayable) return best.stream;
        if (now.verdict === 'dead') return evidenceValue(best.result) > 0 ? best.stream : null;
        var nowGood = evidence.measured(now.verdict) && now.ratio >= (config.raceMinRatio || 0.8);
        if (best.result.verdict === 'direct') return nowGood ? null : best.stream;
        if (beforePicture && !nowGood && startPick(best, now)) return best.stream;
        if (!evidence.measured(best.result.verdict) || best.result.ratio < (config.raceMinRatio || 0.8)) return null;
        // A switch costs a reload, so the new source must be clearly faster than a current one that already downloads
        if (evidence.measured(now.verdict) && best.result.ratio < now.ratio * (config.switchMargin != null ? config.switchMargin : 1.2)) return null;
        return best.stream;
    }

    function evidenceLine(stream) {
        // What the doctor based a decision on, for the log
        var result = window.__twkEvidence.assess(stream);
        var entry = result.entry || {};
        return result.verdict + (result.ratio !== null && isFinite(result.ratio) ? ' ' + result.ratio.toFixed(2) + 'x bitrate' : '') + ', ' + (entry.peers || 0) + ' peers, ' + (entry.found || 0) + ' found';
    }

    function nextSource(reason, automatic) {
        // A manual press plays the next ranked source; an automatic one switches only on evidence
        return automatic ? autoSwitch(reason) : manualSwitch(reason);
    }

    function autoSwitch(reason) {
        // Switch to a source the evidence shows is better, within the budget of this video; returns whether it switched
        var videoId = core.currentVideoId();
        if (config.autoSwitch === false) {
            state.blocked[videoId] = 'autoSwitchDisabled';
            return false;
        }
        var used = state.switches[videoId] || 0;
        // Before the first picture a switch disturbs nothing, so more attempts are allowed than during playback
        var budget = state.started[videoId] ? (config.maxAutoSwitches != null ? config.maxAutoSwitches : 1) : (config.maxStartSwitches || config.maxAutoSwitches || 0);
        if (used >= budget) {
            state.blocked[videoId] = 'noSwitch';
            // Out of automatic attempts: tell the viewer once what can still help
            if (!state.exhausted[videoId]) {
                state.exhausted[videoId] = true;
                explainExhausted(videoId);
            }
            return false;
        }
        var unplayable = core.UNPLAYABLE.indexOf(reason) !== -1;
        var list = core.race.videoId === videoId ? core.race.list : [];
        // A source the TV cannot play leaves even when nothing was prepared yet: the next ranked one is the best guess
        if (unplayable && !list.length) return guessNext(reason, videoId);
        var next = choose(list, core.lastCurrent, unplayable, !state.started[videoId]);
        if (!next && noPeersAnywhere(list)) return playDirect(videoId, list.length + 1);
        if (!next) {
            state.blocked[videoId] = 'noBetterSource';
            var noSubtitles = list.filter(function (s) { return !keepsSubtitles(s, core.lastCurrent); }).length;
            console.info('[doctor] keeping the current source:', core.reasonText(reason) + ';', 'current', core.lastCurrent ? evidenceLine(core.lastCurrent) : 'not a torrent', '| candidates', list.map(evidenceLine).join(' ; ') || 'none prepared', noSubtitles ? '| ' + noSubtitles + ' skipped: not known to carry the subtitle language' : '');
            return false;
        }
        state.switches[videoId] = used + 1;
        state.tried[videoId] = (state.tried[videoId] || []).concat(core.lastCurrent ? [core.lastCurrent] : []);
        console.warn('[doctor] switching source automatically:', core.reasonText(reason) + ';', 'new', next.infoHash || next.url, evidenceLine(next), '| current', core.lastCurrent ? evidenceLine(core.lastCurrent) : 'not a torrent');
        playStream(next, t('doctor.switchUnstable', { reason: core.reasonText(reason) }) + ' ' + t('doctor.switch'));
        return true;
    }

    function noPeersAnywhere(list) {
        // The playing torrent and every prepared one found no peer at all: the network, not a swarm, is the likely cause
        if (!core.lastCurrent || !list.length) return false;
        return [core.lastCurrent].concat(list).every(function (s) {
            var verdict = window.__twkEvidence.assess(s).verdict;
            return verdict === 'searching' || verdict === 'dead';
        });
    }

    function playDirect(videoId, tried) {
        // A direct link plays without any swarm; without one, tell the viewer once that torrents do not connect here
        var direct = (window.__stremioRankedStreams || []).filter(function (s) { return !s.infoHash && typeof s.url === 'string'; })[0];
        if (!direct) {
            state.blocked[videoId] = 'noBetterSource';
            if (!state.exhausted[videoId]) core.toast(t('doctor.noPeersNetwork', { count: tried }), 12000);
            state.exhausted[videoId] = true;
            return false;
        }
        state.switches[videoId] = (state.switches[videoId] || 0) + 1;
        console.warn('[doctor] no torrent of this title found a peer (' + tried + ' measured); playing a direct link', direct.url);
        playStream(direct, t('doctor.noPeersDirect', { count: tried }));
        return true;
    }

    function guessNext(reason, videoId) {
        // No prepared source to compare: play the next ranked one, counted against the budget
        Promise.all([core.rankedStreams(), core.currentStream()]).then(function (results) {
            if (videoId !== core.currentVideoId()) return;
            var next = candidates(results[0] || [], results[1], 1)[0];
            if (!next) return core.toast(t('doctor.noOtherSource'), 5000);
            state.switches[videoId] = (state.switches[videoId] || 0) + 1;
            state.tried[videoId] = (state.tried[videoId] || []).concat(results[1] ? [results[1]] : []);
            console.warn('[doctor] switching source automatically:', core.reasonText(reason) + ';', 'nothing was prepared, next ranked', next.infoHash || next.url);
            playStream(next, t('doctor.switchUnstable', { reason: core.reasonText(reason) }) + ' ' + t('doctor.switch'));
        }).catch(function (err) {
            state.switches[videoId] = Math.max(0, (state.switches[videoId] || 1) - 1);
            console.warn('[doctor] guessNext failed', err && err.message || err);
        });
        return true;
    }

    function manualSwitch(reason) {
        // The next ranked source after the playing one, one change at a time; a slow source list keeps the current source
        if (core.manual.busy) return false;
        core.manual.busy = true;
        var videoId = core.currentVideoId();
        var generation = ++core.manual.generation;
        var release = function () { if (generation === core.manual.generation) core.manual.busy = false; };
        var lookup = setTimeout(function () {
            if (generation !== core.manual.generation) return;
            core.manual.generation++;
            core.manual.busy = false;
            if (videoId !== core.currentVideoId() || !core.onPlayer()) return;
            console.warn('[doctor] the source list did not load in time; the current source stays');
            core.toast(t('doctor.sourceListUnavailable'), 5000);
        }, (window.STREMIO_TWEAKS.sources || {}).loadWaitMs || 8000);
        Promise.all([core.rankedStreams(), core.currentStream()]).then(function (results) {
            // A reply for a video the viewer already left changes nothing
            if (generation !== core.manual.generation || videoId !== core.currentVideoId()) return;
            var next = candidates(results[0] || [], results[1], 1)[0];
            if (!next) return core.toast(t('doctor.noOtherSource'), 5000);
            state.tried[videoId] = (state.tried[videoId] || []).concat(results[1] ? [results[1]] : []);
            console.warn('[doctor] switching source by request:', reason, next.infoHash || next.url);
            playStream(next, t('doctor.switch'));
        }).catch(function (error) {
            if (generation !== core.manual.generation || videoId !== core.currentVideoId()) return;
            console.warn('[doctor] the source list could not be read:', error && error.message || 'unknown error');
            core.toast(t('doctor.sourceListUnavailable'), 5000);
        }).then(function () {
            clearTimeout(lookup);
            release();
        });
        return true;
    }

    function streamingOrigin() {
        // The server that streams the playing file; the page may be served from another origin
        var video = document.querySelector('video');
        var torrent = video ? core.shared.sourceTorrent(video.currentSrc || video.src || '') : null;
        return torrent ? torrent[1] : core.shared.pageServerUrl(window.__STREMIO_SERVER_URL__ || 'http://127.0.0.1:11470').replace(/\/$/, '');
    }

    function stillOnVideo(videoId) {
        // A reply that arrives after the viewer left this title changes nothing
        return videoId === core.currentVideoId() && core.onPlayer();
    }

    function explainExhausted(videoId) {
        // Out of automatic attempts: when no tried torrent reached a single peer the network is the cause, and a direct link still plays
        Promise.all([core.rankedStreams(), core.currentStream()]).then(function (results) {
            if (!stillOnVideo(videoId)) return;
            var tried = (state.tried[videoId] || []).concat(results[1] ? [results[1]] : []).filter(function (s) { return s && s.infoHash; });
            var origin = streamingOrigin();
            return Promise.all(tried.map(function (s) {
                return fetchJson(origin + '/' + s.infoHash.toLowerCase() + '/' + (s.fileIdx || 0) + '/stats.json');
            })).then(function (stats) {
                if (!stillOnVideo(videoId)) return;
                var noPeers = tried.length >= 2 && stats.every(function (st) { return !st || !(st.peers > 0); });
                if (!noPeers) {
                    var lanOff = window.STREMIO_TWEAKS && window.STREMIO_TWEAKS.servers && window.STREMIO_TWEAKS.servers.useLan === false;
                    // Name the missing computer when the switch is on but no LAN server answers
                    var help = lanOff ? t('doctor.enableLanOrChoose') : state.lanFallback ? t('doctor.choose') : t('doctor.turnOnComputerOrChoose');
                    return core.toast(t('doctor.noFastSource') + ' ' + help + ' ' + t('doctor.anotherSource'), 9000);
                }
                var direct = (results[0] || []).filter(function (s) { return !s.infoHash && typeof s.url === 'string'; })[0];
                console.warn('[doctor] no tried torrent reached a peer', tried.length, direct ? 'playing a direct link' : 'no direct link');
                if (direct) return playStream(direct, t('doctor.noPeersDirect', { count: tried.length }));
                core.toast(t('doctor.noPeersNetwork', { count: tried.length }), 12000);
            });
        }).catch(function (err) {
            console.warn('[doctor] explainExhausted failed', err && err.message || err);
        });
    }

    function prepareOn(next, fraction) {
        // Warm a candidate on the server that would play it: the computer when the current video already uses it or the TV cannot keep up
        var hash = next.infoHash ? next.infoHash.toLowerCase() : null;
        var proxy = core.lastProxy;
        var currentOnLan = !!(proxy && core.lastHash && (proxy.routes || {})[core.lastHash]);
        var lan = !!(config.prewarmOnLan !== false && hash && proxy && proxy.fallback && !(proxy.routes || {})[hash] && (currentOnLan || core.heavyForTv(hash)));
        // The race then measures and later plays this source on the computer, where it was warmed
        if (lan) {
            core.prerouted[hash] = true;
            core.rerouted[hash] = true;
        }
        console.info('[doctor] preparing a source in the background', next.infoHash || next.url, Math.round(fraction * 100) + '%', lan ? 'on the LAN server' : '');
        window.__stremioTweaks.prewarm(next, fraction, lan);
    }

    function prepareNext(video) {
        // Start the next ranked sources in the background at the playback position (the start while loading), once per video
        var videoId = core.currentVideoId();
        if (core.prepared[videoId] || !window.__stremioTweaks || !window.__stremioTweaks.prewarm) return;
        core.prepared[videoId] = true;
        var fraction = video.duration ? video.currentTime / video.duration : 0;
        Promise.all([core.rankedStreams(), core.currentStream()]).then(function (results) {
            var list = candidates(results[0] || [], results[1], config.raceCandidates || 2);
            core.race = { videoId: videoId, list: list };
            list.forEach(function (next) { prepareOn(next, fraction); });
            // Candidates first: the current file may not have delivered its header yet
            probeSubtitles(list.concat(results[1] ? [results[1]] : []));
            offerMirrors(results[0] || [], results[1], list);
        }).catch(function (err) {
            core.prepared[videoId] = false;
            console.warn('[doctor] prepareNext failed', err && err.message || err);
        });
    }

    function offerMirrors(ranked, current, list) {
        // Torrents of the same release file download later parts in parallel; the service checks size and bytes before merging any
        var readAhead = (window.STREMIO_TWEAKS || {}).readAhead || {};
        var settings = readAhead.mirrors || {};
        if (readAhead.enabled === false || readAhead.mergeSources === false || !current || !current.infoHash) return;
        var entry = ranked.filter(function (s) { return core.sameStream(s, current); })[0] || current;
        var name = (entry.behaviorHints || {}).filename;
        var height = core.resolutionOf(entry);
        // Same file name first, then the race candidates of the same resolution, which are already starting anyway
        var twins = ranked.filter(function (s) { return s.infoHash && !core.sameStream(s, entry) && name && (s.behaviorHints || {}).filename === name; });
        var alike = list.filter(function (s) { return s.infoHash && height && core.resolutionOf(s) === height && twins.indexOf(s) === -1; });
        twins.concat(alike).slice(0, settings.max || 2).forEach(function (s) {
            console.info('[doctor] offering a mirror', s.infoHash);
            fetch('/__tweaks/mirror?hash=' + entry.infoHash.toLowerCase() + '&idx=' + (entry.fileIdx || 0) + '&with=' + s.infoHash.toLowerCase() + '&widx=' + (s.fileIdx || 0), { method: 'POST', headers: { 'X-Lan-Pair': '1' } }).then(function (r) { return r.json(); }).catch(function (err) {
                console.warn('[doctor] mirror offer failed', err && err.message || err);
                return null;
            });
        });
    }

    function playStream(stream, prefix) {
        // Replace the current player entry with the chosen stream
        var path = core.shared.playerPath(stream);
        if (!path) return core.toast(t('doctor.noOtherSource'), 5000);
        // A short quality summary reads better than the release file name
        var short = window.__stremioTweaks && window.__stremioTweaks.summary ? window.__stremioTweaks.summary(stream) : '';
        var title = short || String(stream.description || stream.title || '').split('\n').filter(function (l) { return l && l.indexOf('⭐') !== 0 && l.indexOf('⚠') !== 0; })[0] || t('doctor.nextSource');
        // Say when the new source comes from the computer, as every other use of it is announced
        var viaComputer = stream.infoHash && core.prerouted[stream.infoHash.toLowerCase()] ? ' · ' + t('doctor.viaComputer') : '';
        if (viaComputer) core.announced[stream.infoHash.toLowerCase()] = true;
        core.toast(prefix + title.slice(0, 70) + viaComputer, 5000);
        core.stalledSince = null;
        core.loadingSince = null;
        delete state.blocked[core.currentVideoId()];
        // Retry timers and late replies of the old source must not touch the new one
        if (window.__stremioInvalidateRetryAttempt) window.__stremioInvalidateRetryAttempt();
        // The new source gets its own race once it is loading
        core.race = { videoId: null, list: [] };
        core.prepared[core.currentVideoId()] = false;
        // The new player opens at the saved library position; keep the one the viewer is at instead
        var video = document.querySelector('video');
        var at = video ? video.__lastTime || video.currentTime || 0 : 0;
        core.pendingResume = { ms: Math.round(at * 1000), videoId: core.currentVideoId(), until: Date.now() + 120000 };
        // Replacing the player entry reloads the player and keeps the title page under it for Back
        core.navigate(path, true);
    }

    function remedy(video, hash, proxy, reason) {
        // Try the LAN server for this video first, then the next ranked source, then wait before judging again
        state.status = 'switching';
        state.reason = reason;
        core.calmUntil = Date.now() + core.calmFor();
        if (core.hintShown && window.__stremioSources && window.__stremioSources.hint) window.__stremioSources.hint(false);
        core.hintShown = false;
        if (proxy && core.useRemoteServer(video, hash, proxy, reason)) return;
        if (nextSource(reason, true)) return;
        // Nothing better to switch to: keep this source, say why, and look again after the calm period
        state.status = state.started[core.currentVideoId()] ? 'critical' : 'loading';
        state.reason = reason + '|' + (state.blocked[core.currentVideoId()] || 'noSwitch');
    }

    function sampleRace() {
        // Measure the sources prepared for this video every tick, so a switch is decided on what they really deliver
        if (!core.race.list.length || core.race.videoId !== core.currentVideoId()) return null;
        return Promise.all(core.race.list.map(window.__twkEvidence.sample));
    }

    core.candidates = candidates;
    core.choose = choose;
    core.nextSource = nextSource;
    core.playStream = playStream;
    core.prepareNext = prepareNext;
    core.sampleRace = sampleRace;
    core.remedy = remedy;
})();
