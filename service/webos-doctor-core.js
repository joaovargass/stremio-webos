// Playback doctor session: shared state, learned server rates and router-safe
// navigation. Loaded before webos-doctor-switch.js and webos-doctor.js.
(function () {
    var shared = window.__twkShared;
    var rates = { tv: { key: 'twk.tvRate', savedAt: 0 }, lan: { key: 'twk.lanRate', savedAt: 0 } };
    rates.tv.value = shared.savedRate(rates.tv.key);
    rates.lan.value = shared.savedRate(rates.lan.key);

    var core = {
        config: (window.STREMIO_TWEAKS || {}).doctor || {},
        hints: (window.STREMIO_TWEAKS || {}).hints || {},
        shared: shared,
        fetchJson: shared.fetchJson,
        onPlayer: shared.onPlayer,
        t: window.__twkI18n.t,
        HINT_KEY: 'twk.hint.v3',
        state: { status: 'ok', reason: '', totalBufferS: 0, playerBufferS: 0, ramBufferS: 0, speed: 0, needed: 0, switches: {}, exhausted: {}, blocked: {}, tried: {}, started: {} },
        UNPLAYABLE: ['tvCannotPlay'],
        manual: { busy: false, generation: 0 },
        lastCurrent: null,
        playerActive: shared.onPlayer(),
        playerVideoId: null,
        stalledSince: null,
        calmUntil: 0,
        hintShown: false,
        lastTime: null,
        loadingSince: null,
        busy: false,
        rerouted: {},
        lanLost: {},
        prepared: {},
        prerouted: {},
        announced: {},
        converted: {},
        lanCheck: null,
        lastProxy: null,
        lastHash: null,
        struggleSince: null,
        progress: [],
        race: { videoId: null, list: [] },
        subtitleLangs: {},
        probeQueue: [],
        probing: false,
        pendingResume: null,
        aheadProbe: null,
        rates: rates,
        learned: rates.tv.value,
        hintTimer: null,
        tickTimer: null,
        MAP_KEEP: 40
    };

    function pruneOldest(map, max) {
        var keys = Object.keys(map);
        var extra = keys.length - (max || core.MAP_KEEP);
        var i;
        if (extra <= 0) return;
        for (i = 0; i < extra; i++) delete map[keys[i]];
    }

    function learnRate(slot, speed) {
        // Moving average of what one server delivers while the player is hungry, saved every 30 s
        var learnedRate = slot.value;
        learnedRate.rate = learnedRate.n ? learnedRate.rate * 0.95 + speed * 0.05 : speed;
        learnedRate.n++;
        if (Date.now() - slot.savedAt < 30000) return;
        slot.savedAt = Date.now();
        try { localStorage.setItem(slot.key, JSON.stringify(learnedRate)); } catch (_e) {
            shared.logStorageWriteFailure();
        }
    }

    function toast(text, hideAfterMs) {
        // Every doctor notice goes to the shared toast for a set time
        shared.notify(text, hideAfterMs);
    }

    function currentVideoId() {
        // Episodes and movies share one switch budget per video id
        var parts = (location.hash || '').split('/');
        return parts[parts.length - 1] || location.hash;
    }

    function currentStream() {
        // The stream the player is using, as reported by the core
        if (!window.core) return Promise.resolve(null);
        return window.core.getState('player').then(function (p) {
            return p && p.selected ? p.selected.stream : null;
        }).catch(function () { return null; });
    }

    function sameStream(a, b) {
        // Torrents compare by hash and file, direct links by URL
        if (!a || !b) return false;
        // The player address carries the hash in lower case, addons send either case
        if (a.infoHash || b.infoHash) return String(a.infoHash).toLowerCase() === String(b.infoHash).toLowerCase() && (a.fileIdx || 0) === (b.fileIdx || 0);
        return a.url === b.url;
    }

    function rankedStreams() {
        // The ranked list, loaded from the addons when the player was opened straight from the library
        if (window.__stremioSources && window.__stremioSources.ensure) return window.__stremioSources.ensure();
        return Promise.resolve(window.__stremioRankedStreams || []);
    }

    function resolutionOf(stream) {
        // Vertical resolution named by the source, 0 when unknown
        return shared.resolution(String(stream.name || '') + ' ' + String(stream.description || stream.title || ''));
    }

    function heavyForTv(hash) {
        // A source whose bitrate the TV server measurably cannot sustain
        var bitrate = hash ? (window.__stremioStreamBitrate || {})[String(hash).toLowerCase()] : null;
        var learned = core.learned;
        return !!bitrate && learned.n >= 60 && bitrate > learned.rate * 1.1;
    }

    function learnIfHungry(hash, proxy, playing, speed) {
        var onTv = !!proxy && /^https?:\/\/(127\.|localhost)/.test(proxy.upstream) && !(proxy.routes || {})[hash];
        var hungry = hash && playing && speed > 0 && core.state.playerBufferS < 20;
        if (core.config.learnTvSpeed !== false && onTv && hungry) learnRate(core.rates.tv, speed);
        if (core.config.learnLanSpeed !== false && !onTv && proxy && hungry) learnRate(core.rates.lan, speed);
        return onTv;
    }

    function navigate(hash, replace) {
        // Go through the app router so its own history, and with it the Back key, stays correct
        if (window.__stremioHistory) return window.__stremioHistory.navigate(hash, replace);
        location.hash = hash;
    }

    function detailsPath(playerPath) {
        // The title page with the stream list, built from the type, meta id and video id ending the player path
        var parts = playerPath.replace(/^#/, '').split('/');
        return '/detail/' + parts.slice(-3).join('/');
    }

    function openPlayer(playerHash) {
        // Open a player with the title page under it, so Back returns to the stream list
        var target = playerHash.replace(/^#/, '');
        var detailHash = '#' + detailsPath(target);
        var started = Date.now();
        navigate(detailsPath(target));
        // The title page rewrites its own entry once mounted; push the player only after that, or it would be replaced
        var wait = setInterval(function () {
            var hash = location.hash || '';
            if (hash.indexOf(detailHash) !== 0) {
                clearInterval(wait);
                return;
            }
            var settled = hash.indexOf('stream=') !== -1;
            if (!settled && Date.now() - started < 5000) return;
            clearInterval(wait);
            if (hash.indexOf(detailHash) !== 0) return;
            navigate(target);
        }, 100);
    }

    function reasonText(reason) {
        // Reasons travel as stable English codes and read in the viewer's language only on screen
        return core.t('doctor.reason.' + reason);
    }

    function calmFor() {
        // Before the first picture nobody watches, so the calm period is short; during playback it stays patient
        return core.state.started[currentVideoId()] ? (core.config.graceMs || 60000) : (core.config.startGraceMs || 20000);
    }

    function pruneSessionMaps() {
        pruneOldest(core.rerouted, core.MAP_KEEP);
        pruneOldest(core.lanLost, core.MAP_KEEP);
        pruneOldest(core.prerouted, core.MAP_KEEP);
        pruneOldest(core.announced, core.MAP_KEEP);
        pruneOldest(core.converted, core.MAP_KEEP);
        pruneOldest(core.subtitleLangs, core.MAP_KEEP);
        pruneOldest(core.prepared, core.MAP_KEEP);
        pruneOldest(core.state.switches, core.MAP_KEEP);
        pruneOldest(core.state.tried, core.MAP_KEEP);
        pruneOldest(core.state.exhausted, core.MAP_KEEP);
        pruneOldest(core.state.blocked, core.MAP_KEEP);
        pruneOldest(core.state.started, core.MAP_KEEP);
    }

    function showFirstRunHint() {
        // Tell the viewer once about the new player buttons
        if (!core.hints.firstRunToast || !core.onPlayer()) return;
        try {
            if (localStorage.getItem(core.HINT_KEY)) return;
            localStorage.setItem(core.HINT_KEY, '1');
        } catch (_e) {
            shared.logStorageWriteFailure();
            return;
        }
        toast(core.t('doctor.firstRun'), 9000);
    }

    core.pruneOldest = pruneOldest;
    core.learnRate = learnRate;
    core.toast = toast;
    core.currentVideoId = currentVideoId;
    core.currentStream = currentStream;
    core.sameStream = sameStream;
    core.rankedStreams = rankedStreams;
    core.resolutionOf = resolutionOf;
    core.heavyForTv = heavyForTv;
    core.learnIfHungry = learnIfHungry;
    core.navigate = navigate;
    core.detailsPath = detailsPath;
    core.openPlayer = openPlayer;
    core.reasonText = reasonText;
    core.calmFor = calmFor;
    core.pruneSessionMaps = pruneSessionMaps;
    core.showFirstRunHint = showFirstRunHint;
    window.__stremioDoctorCore = core;
})();
