// Recommendation store: compact title cache, Cinemeta catalog pages and impression counts. Loaded before
// webos-recs.js. Catalog entries expire and the maps stay capped so a long session cannot fill TV RAM.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).recommendations || {};
    var DAY_MS = 86400000;
    var META_KEY = 'twk.recs.meta';
    var SEEN_KEY = 'twk.recs.seen';
    var catalogCache = {};
    var metaCache = keepValidMetas(readJson(META_KEY, {}));
    var seen = readJson(SEEN_KEY, {});
    var seenDirty = false;
    var seenTimer = 0;

    function readJson(key, fallback) {
        // Page storage can be full or unavailable; the engine then starts empty
        try { return JSON.parse(localStorage.getItem(key) || 'null') || fallback; } catch (_e) { return fallback; }
    }

    function writeJson(key, value) {
        // A full page storage only costs the cache, never the screen
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (_e) {}
    }

    function storageText(key) {
        // Raw stored text, empty when storage throws (private mode) or the key is missing
        try { return localStorage.getItem(key) || ''; } catch (_e) { return ''; }
    }

    function validMeta(meta) {
        // A stored compact meta written by an older version may lack the list fields the scoring reads
        return !!meta && !!meta.id && Array.isArray(meta.genres) && Array.isArray(meta.cast) && Array.isArray(meta.people);
    }

    function keepValidMetas(map) {
        var kept = {};
        if (typeof map !== 'object' || Array.isArray(map)) return kept;
        Object.keys(map).forEach(function (id) { if (validMeta(map[id])) kept[id] = map[id]; });
        return kept;
    }

    function compact(meta) {
        // The fields the profile, the scoring and the screens use, so the cache stays small
        if (!meta) return null;
        return {
            id: meta.id, type: meta.type, name: meta.name, genres: [].concat(meta.genres || meta.genre || []),
            cast: [].concat(meta.cast || []).slice(0, 3), people: [].concat(meta.director || [], meta.writer || []).slice(0, 4),
            year: parseInt(String(meta.year || meta.releaseInfo || ''), 10) || null, rating: parseFloat(meta.imdbRating) || null,
            popularity: ((meta.popularities || {}).moviedb || 0) + ((meta.popularities || {}).trakt || 0) / 10,
            runtime: parseInt(String(meta.runtime || ''), 10) || null, country: String(meta.country || '').split(',')[0].trim(),
            poster: meta.poster, background: meta.background, logo: meta.logo, description: meta.description || '',
            trailer: ((meta.trailerStreams || [])[0] || {}).ytId || ((meta.trailers || [])[0] || {}).source || null,
            releaseInfo: meta.releaseInfo || ''
        };
    }

    function fetchJson(target) {
        return window.__twkShared.fetchJson(target, config.requestTimeoutMs || 8000);
    }

    function pruneCatalog() {
        // Drop expired pages, then the oldest ones past the cap (search queries share this map)
        var ttl = config.catalogTtlMs || 21600000;
        var max = config.catalogCacheMax || 40;
        var now = Date.now();
        Object.keys(catalogCache).forEach(function (key) {
            if (now - catalogCache[key].at >= ttl) delete catalogCache[key];
        });
        var keys = Object.keys(catalogCache);
        if (keys.length <= max) return;
        keys.sort(function (a, b) { return catalogCache[a].at - catalogCache[b].at; });
        keys.slice(0, keys.length - max).forEach(function (key) { delete catalogCache[key]; });
    }

    function pruneMeta() {
        // Drop the oldest compact metas past the cap so page storage cannot fill up
        var max = config.metaCacheMax || 300;
        var keys = Object.keys(metaCache);
        if (keys.length <= max) return false;
        keys.slice(0, keys.length - max).forEach(function (id) { delete metaCache[id]; });
        return true;
    }

    function catalog(type, id, extra) {
        // One page of a Cinemeta catalog, kept in memory for a few hours
        pruneCatalog();
        var path = type + '/' + id + (extra ? '/' + extra : '');
        var cached = catalogCache[path];
        if (cached && Date.now() - cached.at < (config.catalogTtlMs || 21600000)) return cached.promise;
        var promise = fetchJson(config.cinemetaUrl.replace(/\/$/, '') + '/catalog/' + path + '.json').then(function (body) {
            return ((body && body.metas) || []).map(compact).filter(Boolean);
        });
        catalogCache[path] = { at: Date.now(), promise: promise };
        promise.then(null, function () {
            if (catalogCache[path] && catalogCache[path].promise === promise) delete catalogCache[path];
        });
        pruneCatalog();
        return promise;
    }

    function metaOf(type, id) {
        // The compact meta of one history title, fetched once and kept in page storage
        if (metaCache[id]) return Promise.resolve(metaCache[id]);
        return fetchJson(config.cinemetaUrl.replace(/\/$/, '') + '/meta/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '.json').then(function (body) {
            if (!body || !body.meta) return null;
            // Removing the key first moves a refreshed title to the newest position, so pruning drops the oldest
            delete metaCache[id];
            metaCache[id] = compact(body.meta);
            pruneMeta();
            writeJson(META_KEY, metaCache);
            return metaCache[id];
        });
    }

    function countOf(id) {
        var entry = seen[id];
        if (!entry) return 0;
        return typeof entry === 'number' ? entry : (entry.n || 0);
    }

    function pruneSeen() {
        // Drop impressions older than the window, then the least-shown titles past the cap
        var now = Date.now();
        var maxAge = (config.seenMaxDays || 90) * DAY_MS;
        var max = config.seenMax || 400;
        Object.keys(seen).forEach(function (id) {
            var entry = seen[id];
            var at = typeof entry === 'number' ? now : (entry.at || 0);
            if (at && now - at > maxAge) delete seen[id];
        });
        var keys = Object.keys(seen);
        if (keys.length <= max) return;
        keys.sort(function (a, b) { return countOf(a) - countOf(b); });
        keys.slice(0, keys.length - max).forEach(function (id) { delete seen[id]; });
    }

    function flushSeen() {
        seenTimer = 0;
        if (!seenDirty) return;
        pruneSeen();
        writeJson(SEEN_KEY, seen);
        seenDirty = false;
    }

    function noteShown(ids) {
        // Count how often titles were shown, so ones never opened slowly give their place to others
        var now = Date.now();
        ids.forEach(function (id) {
            seen[id] = { n: countOf(id) + 1, at: now };
        });
        seenDirty = true;
        if (!seenTimer) seenTimer = setTimeout(flushSeen, config.seenWriteMs || 2000);
    }

    function noteOpened(id) {
        // Opening a title resets its fatigue
        delete seen[id];
        seenDirty = true;
        if (!seenTimer) seenTimer = setTimeout(flushSeen, config.seenWriteMs || 2000);
    }

    if (pruneMeta()) writeJson(META_KEY, metaCache);

    window.__twkRecsStore = {
        readJson: readJson,
        writeJson: writeJson,
        storageText: storageText,
        compact: compact,
        validMeta: validMeta,
        catalog: catalog,
        metaOf: metaOf,
        count: countOf,
        noteShown: noteShown,
        noteOpened: noteOpened
    };
})();
