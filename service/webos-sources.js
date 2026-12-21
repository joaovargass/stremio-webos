// Source picker for the player: lists the ranked streams of the playing title and
// switches to the chosen one. Opens from the player button or a remote colour key,
// also while the video is still loading, and loads the stream list itself when the
// player was opened straight from the library. Parameters come from STREMIO_TWEAKS.sources.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).sources || {};
    var shared = window.__twkShared;
    var element = shared.element;
    var onPlayer = shared.onPlayer;
    var t = window.__twkI18n.t;
    var KEYS = { up: 38, down: 40, enter: 13, back: 461, escape: 27 };
    var NOTICE_MS = 6000;
    var view = null;
    var list = null;
    var hint = null;
    var items = [];
    var playing = null;
    var focus = 0;
    var open = false;
    var loadingTimer = null;
    var liveTimer = null;
    var REFRESH = { refresh: true };
    var CONVERT = { action: 'convert' };
    var SYNC = { action: 'sync' };

    function onTitle() {
        // A title page lists its sources too: a movie, or an episode chosen in a series
        return /^#\/detail\/[^/]+\/[^/]+/.test(location.hash || '');
    }

    function routeIds() {
        // The player hash ends with type, meta id and video id; a title page has type and meta id, and the video id for an episode
        // A query string after the path is not part of the video id
        var parts = (location.hash || '').split('?')[0].split('/');
        if (parts[1] === 'detail' && parts.length >= 4) {
            return { type: shared.safeDecode(parts[2]), metaId: shared.safeDecode(parts[3]), videoId: shared.safeDecode(parts[4] || parts[3]) };
        }
        if (parts.length < 4) return null;
        return {
            type: shared.safeDecode(parts[parts.length - 3]),
            metaId: shared.safeDecode(parts[parts.length - 2]),
            videoId: shared.safeDecode(parts[parts.length - 1])
        };
    }

    function ensureStreams(stillWanted) {
        // Ask the core for the title's streams when the ranked list is missing or belongs to another video
        var ids = routeIds();
        if (!window.core || !ids) return Promise.resolve(window.__stremioRankedStreams || []);
        if (window.__stremioRankedFor === ids.videoId && (window.__stremioRankedStreams || []).length) {
            return Promise.resolve(window.__stremioRankedStreams);
        }
        var args = {
            metaPath: { resource: 'meta', id: ids.metaId, type: ids.type, extra: [] },
            streamPath: { resource: 'stream', type: ids.type, id: ids.videoId, extra: [] },
            guessStream: false
        };
        return Promise.resolve(window.core.dispatch({ action: 'Load', args: { model: 'MetaDetails', args: args } }, 'meta_details')).then(function () {
            return waitForStreams(ids.videoId, Date.now(), stillWanted);
        });
    }

    function waitForStreams(videoId, started, stillWanted) {
        // Poll the ranked state until the addons answered, the wait runs out, or the caller no longer wants the list
        return window.core.getState('meta_details').then(function () {
            var ready = (window.__stremioRankedStreams || []).length && window.__stremioRankedFor === videoId;
            if (ready || Date.now() - started > (config.loadWaitMs || 8000) || (stillWanted && !stillWanted())) {
                if (!ready) window.__stremioRankedStreams = window.__stremioRankedStreams || [];
                return window.__stremioRankedStreams;
            }
            return new Promise(function (resolve) { setTimeout(resolve, 500); }).then(function () { return waitForStreams(videoId, started, stillWanted); });
        });
    }

    function isSource(item) {
        // A row that plays a source, as opposed to the refresh and action rows
        return item !== REFRESH && !item.action;
    }

    function convertNow() {
        // Convert the playing video on the server, when conversion is on and the video is not converted already
        var video = document.querySelector('video');
        if (video && window.__stremioConvert && window.__stremioConvert(video, t('sources.converting'))) return;
        notice(t('sources.convertUnavailable'));
    }

    function streamKey(stream) {
        // Sources compare by torrent file or address: every new ranking builds new objects for the same sources
        return stream.infoHash ? stream.infoHash.toLowerCase() + '/' + (stream.fileIdx || 0) : stream.url;
    }

    function describe(stream) {
        // Two short lines per source: addon and quality, then the release details
        var name = String(stream.name || t('doctor.nextSource')).replace(/\n/g, ' · ');
        var lines = String(stream.description || stream.title || '').split('\n').filter(function (l) { return l; });
        var badge = lines.filter(function (l) { return l.indexOf('⭐') === 0 || l.indexOf('⚠') === 0; })[0] || '';
        var details = lines.filter(function (l) { return l.indexOf('⭐') !== 0 && l.indexOf('⚠') !== 0; }).join(' ');
        // What the background test measured comes first, since it says whether the source works now
        var tested = window.__stremioTweaks && window.__stremioTweaks.liveLabel ? window.__stremioTweaks.liveLabel(stream) : '';
        // Cut by whole characters so a flag emoji is never split in half
        return { title: name + (badge ? '  ' + badge : ''), details: Array.from((tested ? tested + ' · ' : '') + details).slice(0, 140).join('') };
    }

    function createPanel() {
        // Build the picker on the shared frame once; rows are rebuilt on every open
        view = shared.frame('sources', 'twk-sources', hide);
        list = view.root.appendChild(element('div', 'twk-sources-list'));
    }

    function render(current) {
        // Fill the rows, mark the playing source and move the focus to it
        list.textContent = '';
        if (!items.length) {
            list.appendChild(element('div', 'twk-empty', t('sources.none')));
            return;
        }
        items.forEach(function (stream, i) {
            var row = list.appendChild(element('div', 'twk-item'));
            // The pointer focuses a row by hovering and plays it with a click
            row.addEventListener('mouseenter', function () { focus = i; moveFocus(0); });
            row.addEventListener('click', function (e) { e.stopPropagation(); focus = i; choose(); });
            if (!isSource(stream)) {
                var name = stream === REFRESH ? 'refresh' : stream.action;
                row.appendChild(element('div', 'twk-item-title', t('sources.' + name)));
                row.appendChild(element('div', 'twk-item-details', t('sources.' + name + 'Details')));
                return;
            }
            var info = describe(stream);
            row.appendChild(element('div', 'twk-item-title', (stream === current ? '▶ ' : '') + info.title));
            row.appendChild(element('div', 'twk-item-details', info.details));
        });
        focus = Math.max(0, items.indexOf(current));
        moveFocus(0);
    }

    function moveFocus(delta) {
        // Highlight one row and keep it visible
        focus = Math.max(0, Math.min(items.length - 1, focus + delta));
        Array.prototype.forEach.call(list.children, function (row, i) {
            row.classList.toggle('twk-focus', i === focus);
            if (i === focus && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
        });
    }

    function show() {
        // Open the picker with a loading line, then the ranked sources
        open = true;
        return window.__twkI18n.refresh().then(function () {
            if (!open) return;
            if (!view) createPanel();
            view.label(t('sources.title'), t('sources.keys'));
            list.textContent = '';
            list.appendChild(element('div', 'twk-empty', t('sources.loading')));
            // The slow-start hint offers this picker, so it steps aside while the picker is open
            showHint(false);
            view.show();
            return Promise.all([ensureStreams(function () { return open; }), window.__stremioDoctor && onPlayer() ? window.__stremioDoctor.currentStream() : null]).then(function (results) {
                if (!open) return;
                playing = results[1];
                fill(null);
                // The background test keeps measuring: its numbers update in place while the order and the focus stay put
                if (liveTimer) clearInterval(liveTimer);
                liveTimer = setInterval(refreshDetails, 2000);
            });
        }).catch(function (err) {
            console.warn('[sources] picker failed to open', err && err.message || err);
            notice(t('sources.none'));
            hide();
        });
    }

    function fill(keep) {
        // Rows in the current ranked order, the refresh row first; focus stays on the same source when the order changes
        var streams = (window.__stremioRankedStreams || []).slice(0, config.maxItems || 10);
        // On the player two actions come first: convert the playing video, sync its subtitle now
        items = streams.length ? [REFRESH].concat(onPlayer() ? [CONVERT, SYNC] : [], streams) : [];
        var current = items.filter(function (s) { return isSource(s) && window.__stremioDoctor && window.__stremioDoctor.sameStream(s, playing); })[0] || null;
        var keepIndex = keep === REFRESH ? 0 : keep ? items.map(function (s) { return isSource(s) ? streamKey(s) : null; }).indexOf(streamKey(keep)) : -1;
        render(current);
        if (keepIndex !== -1) {
            focus = keepIndex;
            moveFocus(0);
        } else if (!current && items.length > 1) {
            // Without a playing source the focus starts on the best source, after the refresh and action rows
            focus = items.filter(function (s) { return !isSource(s); }).length;
            moveFocus(0);
        }
    }

    function refreshDetails() {
        // Rewrite only the measured line of a row whose text changed, so the rows and the focus stay as they are
        if (!items.filter(isSource).length && (window.__stremioRankedStreams || []).length) {
            fill(null);
            return;
        }
        var latest = {};
        (window.__stremioRankedStreams || []).forEach(function (s) { latest[streamKey(s)] = s; });
        items.forEach(function (stream, i) {
            var row = list.children[i];
            if (!isSource(stream) || !row) return;
            var details = describe(latest[streamKey(stream)] || stream).details;
            if (row.lastChild.textContent !== details) row.lastChild.textContent = details;
        });
    }

    function hide() {
        // Close the picker and give the keys back to the player
        open = false;
        if (liveTimer) clearInterval(liveTimer);
        liveTimer = null;
        if (view) view.hide();
    }

    function choose() {
        // Play the focused source: on the player through the doctor so every switch behaves the same, on a title page as a new entry so Back returns to it
        var stream = items[focus];
        if (stream === REFRESH) {
            if (window.__stremioTweaks && window.__stremioTweaks.retest) window.__stremioTweaks.retest();
            notice(t('sources.retrying'));
            // Refresh is the one moment the order may change; the focus stays on the refresh row
            fill(REFRESH);
            return;
        }
        hide();
        if (stream === CONVERT) return convertNow();
        if (stream === SYNC) return window.__stremioSyncNow && window.__stremioSyncNow();
        if (!stream) return;
        if (onPlayer() && window.__stremioDoctor) return window.__stremioDoctor.playStream(stream, t('doctor.switch'));
        var path = shared.playerPath(stream);
        if (path && window.__stremioHistory) window.__stremioHistory.navigate(path);
    }

    function onKey(e) {
        // While open the picker owns the arrows, OK and Back; the colour key toggles it on the player
        var code = e.keyCode;
        if (!open) {
            if (config.enabled && code === config.hotkey && (onPlayer() || onTitle())) {
                e.preventDefault();
                e.stopPropagation();
                show();
            }
            return;
        }
        if ([KEYS.up, KEYS.down, KEYS.enter, KEYS.back, KEYS.escape, config.hotkey].indexOf(code) === -1) return;
        e.preventDefault();
        e.stopPropagation();
        if (code === KEYS.up) moveFocus(-1);
        else if (code === KEYS.down) moveFocus(1);
        else if (code === KEYS.enter) choose();
        else hide();
    }

    function showHint(visible) {
        // Small reminder shown while a video takes long to start
        if (!hint) {
            hint = element('div', 'twk-hint', t('sources.loadingHint'));
            document.body.appendChild(hint);
        }
        hint.classList.toggle('twk-visible', visible);
    }

    function watchLoading() {
        // Offer the picker when the first frame does not arrive in time
        if (loadingTimer) clearTimeout(loadingTimer);
        showHint(false);
        // Any route change closes the picker; it belongs to the screen it was opened on
        hide();
        if (!onPlayer() || !config.enabled || config.loadingHint === false) return;
        loadingTimer = setTimeout(function () {
            var video = document.querySelector('video');
            if (!open && onPlayer() && (!video || video.readyState < 2)) showHint(true);
        }, config.loadingHintAfterMs || 6000);
    }

    var restart = (window.STREMIO_TWEAKS || {}).restart || {};
    var resumeShown = {};

    function pruneOldest(map, max) {
        var keys = Object.keys(map);
        var extra = keys.length - max;
        var i;
        if (extra <= 0) return;
        for (i = 0; i < extra; i++) delete map[keys[i]];
    }

    function notice(text) {
        // Notices of the picker, restart and title hints stay long enough to read the key they mention
        shared.notify(text, NOTICE_MS);
    }

    function restartFromStart() {
        // On the player jump to the start; on the title page clear the saved progress and play the best source from the start
        var hash = location.hash || '';
        if (hash.indexOf('#/player') === 0) {
            var video = document.querySelector('video');
            if (!video) return;
            video.currentTime = 0;
            // The saved progress must start over too, or the next reload or source switch jumps back to it
            var parts = hash.split('/');
            var playerMeta = shared.safeDecode(parts[parts.length - 2] || '');
            if (playerMeta && window.core) Promise.resolve(window.core.dispatch({ action: 'Ctx', args: { action: 'RewindLibraryItem', args: playerMeta } }, 'ctx')).catch(function () {});
            notice(t('restart.startingOver'));
            return;
        }
        // The ranked list counts only when it belongs to the video of this page, not to a title opened before
        var ids = routeIds();
        var best = ids && window.__stremioRankedFor === ids.videoId ? (window.__stremioRankedStreams || [])[0] : null;
        var metaId = ids ? ids.metaId : '';
        var path = shared.playerPath(best);
        if (hash.indexOf('#/detail') !== 0 || !best || !metaId || !path || !window.core) return;
        notice(t('restart.startingOver'));
        Promise.resolve(window.core.dispatch({ action: 'Ctx', args: { action: 'RewindLibraryItem', args: metaId } }, 'ctx')).catch(function () {}).then(function () {
            if (window.__stremioDoctor) window.__stremioDoctor.navigate(path);
        });
    }

    function onResume(e) {
        // A video that resumes far from its start tells once how to start over
        var video = e.target;
        if (!(video instanceof HTMLMediaElement) || !onPlayer() || restart.enabled === false || restart.resumeHint === false) return;
        var key = video.getAttribute('src');
        if (resumeShown[key]) return;
        resumeShown[key] = true;
        pruneOldest(resumeShown, 40);
        if (video.currentTime > 30) notice(t('restart.resumeHint', { position: shared.duration(video.currentTime) }));
    }

    // The settings switch these features on and off while the app runs, so every listener checks them when it fires
    window.addEventListener('keydown', function (e) {
        if (restart.enabled === false || e.keyCode !== restart.hotkey || open) return;
        e.preventDefault();
        e.stopPropagation();
        restartFromStart();
    }, true);
    document.addEventListener('playing', onResume, true);
    window.addEventListener('keydown', onKey, true);
    // The app router navigates with pushState and announces it as historyChange
    window.addEventListener('hashchange', watchLoading);
    window.addEventListener('historyChange', watchLoading);
    document.addEventListener('playing', function () { showHint(false); }, true);

    window.__stremioSources = {
        // With the picker off, the player button plays the next source directly
        toggle: function () {
            if (!config.enabled) return window.__stremioDoctor && window.__stremioDoctor.nextSource('manual', false);
            return open ? hide() : show();
        },
        ensure: ensureStreams,
        hint: function (visible) { if (config.enabled && config.loadingHint !== false) showHint(visible); }
    };
})();
