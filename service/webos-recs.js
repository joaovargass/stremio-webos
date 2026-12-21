// Recommendation engine for the Netflix-like screens: a taste profile from the watch history (engagement weighted,
// decaying with time), candidates from the Cinemeta catalogs (popular, new, acclaimed, per genre), one scoring
// function with diversity, impression fatigue and a little daily exploration, and page assembly that picks rows
// greedily so the page stays varied. Caches live in webos-recs-store.js. Parameters come from window.STREMIO_TWEAKS.recommendations.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).recommendations || {};
    var weights = config.weights || {};
    function wgt(key, fallback) { return weights[key] !== undefined ? weights[key] : fallback; }
    var store = window.__twkRecsStore;
    var t = window.__twkI18n.t;
    var DAY_MS = 86400000;
    var MAX_SIMILARITY = 2.2;
    var AI_KEY = 'twk.recs.ai';
    var profileCache = null;

    function historyItems() {
        // Watched titles from the library Stremio keeps on the TV, removed ones included since their history stays
        var library = window.__twkProfiles.library();
        return Object.keys(library.items || {}).map(function (key) { return library.items[key]; }).filter(function (item) {
            return item && /^tt\d+/.test(item._id) && item.state && (item.state.overallTimeWatched > 0 || item.state.flaggedWatched);
        });
    }

    function engagement(item) {
        // How much of a title was watched, 0 to 1; a series counts as fully watched after a few episodes' worth
        var state = item.state;
        if (state.flaggedWatched) return 1;
        if (item.type === 'series') return Math.min(1, state.overallTimeWatched / (config.seriesFullMs || 10800000));
        return state.duration ? Math.min(1, state.timeWatched / state.duration) : 0;
    }

    function evidence(item, now) {
        // Implicit feedback: finished titles count fully, rewatches more, a title left almost at once counts against
        var share = engagement(item);
        var last = window.__twkShared.parseStoredMs(item.state.lastWatched, now);
        var decay = Math.pow(0.5, (now - last) / ((config.halfLifeDays || 60) * DAY_MS));
        var abandoned = share < 0.1 && now - last > 2 * DAY_MS;
        var weight = abandoned ? -wgt('abandoned', 0.3) : share + wgt('rewatch', 0.5) * Math.max(0, (item.state.timesWatched || 0) - 1);
        return { id: item._id, type: item.type, name: item.name, share: share, last: last, weight: weight * decay };
    }

    function addAffinity(map, keys, weight) {
        (keys || []).forEach(function (key) { if (key) map[key] = (map[key] || 0) + weight; });
    }

    function normalize(map, total) {
        var smooth = config.smoothing || 2;
        Object.keys(map).forEach(function (key) { map[key] = map[key] / (total + smooth); });
        return map;
    }

    function byId(a, b) {
        return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
    }

    function buildProfile(events, metas) {
        // Affinities per genre, person, type, decade and country from the weighted history
        var profile = { genres: {}, people: {}, types: {}, decades: {}, countries: {}, franchises: {}, watched: {}, recent: [] };
        var total = 0;
        events.forEach(function (event, i) {
            var meta = metas[i];
            if (!meta || !meta.genres.length) return;
            profile.watched[event.id] = true;
            total += Math.max(0, event.weight);
            addAffinity(profile.genres, meta.genres, event.weight);
            addAffinity(profile.people, meta.cast.concat(meta.people), event.weight);
            addAffinity(profile.types, [meta.type], event.weight);
            addAffinity(profile.decades, meta.year ? [Math.floor(meta.year / 10) * 10] : [], event.weight);
            addAffinity(profile.countries, [meta.country], event.weight);
            addAffinity(profile.franchises, [franchise(meta.name).toLowerCase()], event.weight);
        });
        ['genres', 'people', 'types', 'decades', 'countries', 'franchises'].forEach(function (key) { normalize(profile[key], total); });
        profile.recent = events.map(function (event, i) { return { event: event, meta: metas[i] }; }).filter(function (entry) {
            return entry.meta && entry.meta.genres.length && entry.event.share >= 0.3;
        }).sort(function (a, b) { return b.event.last - a.event.last || byId(a.meta, b.meta); }).slice(0, Math.max(config.becauseRows || 3, config.franchiseSeeds || 5));
        profile.evidence = total;
        return profile;
    }

    function sum(map, keys) { return (keys || []).reduce(function (acc, key) { return acc + (map[key] || 0); }, 0); }

    function dailyNoise(id) {
        var seed = id + ':' + Math.floor(Date.now() / DAY_MS);
        var hash = 0;
        for (var i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
        return ((hash >>> 0) % 1000) / 1000;
    }

    function score(meta, profile) {
        // One weighted sum of taste, quality, popularity, freshness and exploration, minus impression fatigue
        var genres = sum(profile.genres, meta.genres) / Math.max(1, meta.genres.length);
        var people = sum(profile.people, meta.cast.concat(meta.people));
        var type = profile.types[meta.type] || 0;
        var decade = meta.year ? profile.decades[Math.floor(meta.year / 10) * 10] || 0 : 0;
        var rating = meta.rating ? (meta.rating - 6) / 4 : 0;
        var popularity = Math.log(1 + meta.popularity) / 5;
        var fresh = meta.year && meta.year >= new Date().getFullYear() - 1 ? 1 : 0;
        var fatigue = Math.max(0, (store.count(meta.id) || 0) - (config.fatigueAfter || 6));
        var sameFranchise = (profile.franchises[franchise(meta.name).toLowerCase()] || 0) > 0 ? 1 : 0;
        return wgt('franchise', 2) * sameFranchise + wgt('genre', 3) * genres + wgt('people', 1.5) * people + wgt('type', 0.5) * type + wgt('decade', 0.3) * decade +
            wgt('rating', 0.6) * rating + wgt('popularity', 0.4) * popularity + wgt('fresh', 0.3) * fresh +
            wgt('explore', 0.15) * dailyNoise(meta.id) - wgt('fatigue', 0.1) * fatigue;
    }

    function similarity(a, b) {
        var genres = a.genres.filter(function (g) { return b.genres.indexOf(g) !== -1; }).length / Math.max(1, Math.max(a.genres.length, b.genres.length));
        var peopleA = a.cast.concat(a.people);
        var people = b.cast.concat(b.people).filter(function (p) { return peopleA.indexOf(p) !== -1; }).length;
        return genres + 0.5 * Math.min(2, people) + (a.type === b.type ? 0.2 : 0);
    }

    function mmrOverlap(picked, meta) {
        return picked.reduce(function (max, other) {
            return Math.max(max, similarity(meta, other.meta) / MAX_SIMILARITY);
        }, 0);
    }

    function mmrBestIndex(pool, picked, lambda) {
        var best = 0;
        var bestValue = -Infinity;
        pool.forEach(function (entry, i) {
            var mmr = lambda * entry.value - (1 - lambda) * mmrOverlap(picked, entry.meta);
            if (mmr > bestValue) { bestValue = mmr; best = i; }
        });
        return best;
    }

    function rankRow(items, value, excluded) {
        // Order a row by its own value, drop excluded and duplicate titles, then interleave for variety (MMR)
        var unique = {};
        var pool = items.filter(function (meta) {
            if (!meta || !meta.id || excluded[meta.id] || unique[meta.id]) return false;
            unique[meta.id] = true;
            return true;
        }).map(function (meta) { return { meta: meta, value: value(meta) }; });
        var lambda = config.mmrLambda || 0.7;
        var picked = [];
        var perFranchise = {};
        pool = pool.filter(function (entry) {
            var key = franchise(entry.meta.name).toLowerCase();
            perFranchise[key] = (perFranchise[key] || 0) + 1;
            return perFranchise[key] <= (config.maxPerFranchise || 2);
        });
        while (pool.length && picked.length < (config.rowLength || 20)) {
            picked.push(pool.splice(mmrBestIndex(pool, picked, lambda), 1)[0]);
        }
        return picked;
    }

    function inBatches(list, size, work) {
        var results = [];
        var next = 0;
        function step() {
            if (next >= list.length) return Promise.resolve();
            var batch = list.slice(next, next + size);
            next += size;
            return Promise.all(batch.map(work)).then(function (done) { results = results.concat(done); return step(); });
        }
        return step().then(function () { return results; });
    }

    function loadProfile() {
        // The profile is rebuilt only when the history changed or after a while, since every screen asks for it
        var signature = store.storageText('library_recent').length + ':' + window.__twkProfiles.signature();
        if (profileCache && profileCache.signature === signature && Date.now() - profileCache.at < (config.profileTtlMs || 600000)) return profileCache.promise;
        var entry = { signature: signature, at: Date.now(), promise: buildFromHistory() };
        // A failed build is not kept, so the next screen retries instead of receiving the same rejection
        entry.promise.then(null, function () { if (profileCache === entry) profileCache = null; });
        profileCache = entry;
        return entry.promise;
    }

    function buildFromHistory() {
        var now = Date.now();
        var parseMs = window.__twkShared.parseStoredMs;
        var items = historyItems().sort(function (a, b) {
            return parseMs(b.state.lastWatched) - parseMs(a.state.lastWatched)
                || String(a._id || '').localeCompare(String(b._id || ''));
        }).slice(0, config.historyLimit || 120);
        return inBatches(items, 4, function (item) { return store.metaOf(item.type, item._id); }).then(function (metas) {
            var profile = buildProfile(items.map(function (item) { return evidence(item, now); }), metas);
            profile.history = items.map(function (item, i) { return { item: item, meta: metas[i] }; });
            return profile;
        });
    }

    function topGenres(profile) {
        return Object.keys(profile.genres).filter(function (genre) { return profile.genres[genre] > 0; }).sort(function (a, b) {
            return profile.genres[b] - profile.genres[a] || String(a).localeCompare(String(b));
        }).slice(0, config.genreRows || 5);
    }

    function franchise(name) {
        return String(name || '').split(/[:\-(–]/)[0].replace(/\b(season|part|vol(ume)?)\b.*$/i, '').trim();
    }

    function catalogRequestsForPool(profile, types) {
        var year = new Date().getFullYear();
        var requests = [];
        types.forEach(function (type) {
            requests.push([type, 'top', ''], [type, 'year', 'genre=' + year], [type, 'imdbRating', '']);
            topGenres(profile).forEach(function (genre) {
                requests.push([type, 'top', 'genre=' + encodeURIComponent(genre)], [type, 'imdbRating', 'genre=' + encodeURIComponent(genre)]);
            });
            profile.recent.slice(0, config.franchiseSeeds || 5).forEach(function (seed) {
                var name = franchise(seed.meta.name);
                if (name.length >= 3) requests.push([type, 'top', 'search=' + encodeURIComponent(name)]);
            });
        });
        return requests;
    }

    function mergeCatalogLists(lists) {
        var pool = {};
        lists.forEach(function (list) {
            list.forEach(function (meta) {
                if (meta.id && meta.type) pool[meta.id] = meta;
            });
        });
        return Object.keys(pool).map(function (id) { return pool[id]; });
    }

    function candidatePool(profile, types) {
        return inBatches(catalogRequestsForPool(profile, types), 3, function (r) {
            return store.catalog(r[0], r[1], r[2]);
        }).then(mergeCatalogLists);
    }

    function genreName(genre) {
        var key = 'genre.' + genre;
        var name = t(key);
        return name === key ? genre : name;
    }

    function candidateRows(profile, pool, top10) {
        var excluded = profile.watched;
        var value = function (meta) { return score(meta, profile); };
        var rows = [{ key: 'topPicks', title: t('recs.topPicks'), items: rankRow(pool, value, excluded) }];
        profile.recent.slice(0, config.becauseRows || 3).forEach(function (seed) {
            var near = pool.filter(function (meta) { return meta.id !== seed.meta.id && similarity(meta, seed.meta) >= 0.5; });
            rows.push({ key: 'because:' + seed.meta.id, title: t('recs.because', { title: seed.meta.name }), items: rankRow(near, function (meta) { return 2 * similarity(meta, seed.meta) + 0.3 * value(meta); }, excluded) });
        });
        topGenres(profile).forEach(function (genre) {
            rows.push({ key: 'genre:' + genre, title: t('recs.genre', { genre: genreName(genre) }), items: rankRow(pool.filter(function (meta) { return meta.genres.indexOf(genre) !== -1; }), value, excluded) });
        });
        var year = new Date().getFullYear();
        rows.push({ key: 'new', title: t('recs.newReleases'), items: rankRow(pool.filter(function (meta) { return meta.year >= year - 1; }), value, excluded) });
        rows.push({ key: 'acclaimed', title: t('recs.acclaimed'), items: rankRow(pool.filter(function (meta) { return meta.rating >= 8; }), value, excluded) });
        var again = profile.history.filter(function (entry) {
            return entry.meta && entry.meta.genres.length && (entry.item.state.flaggedWatched || (entry.item.type === 'movie' && engagement(entry.item) >= 0.9));
        }).map(function (entry) { return entry.meta; });
        rows.push({ key: 'watchAgain', title: t('recs.watchAgain'), items: rankRow(again, value, {}) });
        Object.keys(top10).forEach(function (type) {
            rows.push({ key: 'top10:' + type, title: t('recs.top10.' + type), rank: true, items: top10[type].slice(0, 10).map(function (meta, i) { return { meta: meta, value: 1 - i / 10 }; }) });
        });
        rows.forEach(function (row) { row.items.forEach(function (entry) { entry.base = value(entry.meta); }); });
        return rows.filter(function (row) { return row.items.length >= (config.minRowItems || 4); });
    }

    function rowValue(row, placed) {
        var head = row.items.slice(0, 10);
        var mean = head.reduce(function (acc, entry) { return acc + entry.base; }, 0) / Math.max(1, head.length);
        var repeated = head.filter(function (entry) { return placed[entry.meta.id]; }).length / Math.max(1, head.length);
        var weight = (config.rowWeights || {})[row.key.split(':')[0]];
        return (weight === undefined ? 1 : weight) * mean - (config.rowOverlapPenalty || 1) * repeated + (row.rank ? config.top10Boost || 0.2 : 0);
    }

    function assemble(rows) {
        var page = [];
        var placed = {};
        var left = rows.slice();
        while (left.length && page.length < (config.maxRows || 10)) {
            var bestIndex = 0;
            left.forEach(function (row, i) { if (rowValue(row, placed) > rowValue(left[bestIndex], placed)) bestIndex = i; });
            var row = left.splice(bestIndex, 1)[0];
            if (!row.rank) row.items = row.items.filter(function (entry) { return !placed[entry.meta.id]; });
            if (row.items.length < (config.minRowItems || 4)) continue;
            row.items.forEach(function (entry) { placed[entry.meta.id] = true; });
            page.push(row);
        }
        return page;
    }

    function pageTypes(screen) {
        return screen === 'movie' || screen === 'series' ? [screen] : ['movie', 'series'];
    }

    function buildPage(screen, types, profile, lists) {
        var top10 = {};
        types.forEach(function (type, i) { top10[type] = lists[i + 1]; });
        var picked = aiRows().map(function (row) {
            row.items = row.items.filter(function (entry) { return types.indexOf(entry.meta.type) !== -1 && !profile.watched[entry.meta.id]; });
            row.items.forEach(function (entry) { entry.base = score(entry.meta, profile); });
            return row;
        }).filter(function (row) { return row.items.length >= (config.minRowItems || 4); });
        var candidates = candidateRows(profile, lists[0], top10).concat(picked);
        refreshAi(profile, lists[0]);
        var picks = (candidates.filter(function (row) { return row.key === 'topPicks'; })[0] || candidates[0] || { items: [] }).items.map(function (entry) { return entry.meta; }).filter(function (meta) { return meta.background; });
        var billboard = picks.filter(function (meta) { return meta.trailer; }).concat(picks.filter(function (meta) { return !meta.trailer; })).slice(0, config.billboardTitles || 6);
        return { screen: screen, billboard: billboard, rows: assemble(candidates), profile: profile };
    }

    function pageFor(screen) {
        var types = pageTypes(screen);
        return loadProfile().then(function (profile) {
            return Promise.all([candidatePool(profile, types)].concat(types.map(function (type) { return store.catalog(type, 'top', ''); }))).then(function (lists) {
                return buildPage(screen, types, profile, lists);
            });
        });
    }

    function aiSlots() {
        return { daily: Math.floor(Date.now() / DAY_MS), weekly: Math.floor(Date.now() / (7 * DAY_MS)) };
    }

    function aiRequest(period, profile, pool) {
        var shortlist = pool.filter(function (meta) { return !profile.watched[meta.id]; }).map(function (meta) { return { meta: meta, value: score(meta, profile) }; })
            .sort(function (a, b) { return b.value - a.value || byId(a.meta, b.meta); }).slice(0, config.aiCandidates != null ? config.aiCandidates : 100).map(function (entry) {
                var m = entry.meta;
                return { id: m.id, name: m.name, type: m.type, year: m.year, genres: m.genres, rating: m.rating };
            });
        var history = profile.history.filter(function (entry) { return entry.meta && entry.meta.genres.length; }).slice(0, 40).map(function (entry) {
            return { name: entry.meta.name, type: entry.meta.type, year: entry.meta.year, genres: entry.meta.genres, engagement: engagement(entry.item) };
        });
        return JSON.stringify({ period: period, language: window.__twkI18n.language(), model: config.aiModel, history: history, candidates: shortlist });
    }

    function refreshAi(profile, pool) {
        if (config.ai === false) return;
        var cache = store.readJson(AI_KEY, {});
        var slots = aiSlots();
        ['daily', 'weekly'].forEach(function (period) {
            var entry = cache[period] || {};
            if (entry.slot === slots[period]) return;
            window.__twkShared.fetchJson('/__tweaks/ai?period=' + period, config.requestTimeoutMs || 8000).then(function (state) {
                if (!state || state.status === 'noComputer' || state.status === 'working') return;
                if (state.status === 'ready' && entry.requested === slots[period]) return keepAi(period, slots[period], state.answer, pool);
                cache[period] = Object.assign({}, entry, { requested: slots[period] });
                store.writeJson(AI_KEY, cache);
                return window.__twkShared.fetchWithTimeout('/__tweaks/ai?period=' + period, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: aiRequest(period, profile, pool) }, config.requestTimeoutMs || 8000);
            }).catch(function () {});
        });
    }

    function keepAi(period, slot, answer, pool) {
        var byIdMap = {};
        pool.forEach(function (meta) { byIdMap[meta.id] = meta; });
        var cache = store.readJson(AI_KEY, {});
        var rows = (answer.rows || []).map(function (row) {
            return { title: row.title, reason: row.reason, items: row.ids.map(function (id) { return byIdMap[id]; }).filter(Boolean) };
        }).filter(function (row) { return row.items.length >= (config.minRowItems || 4); });
        cache[period] = { slot: slot, requested: slot, at: Date.now(), model: answer.model, rows: rows };
        store.writeJson(AI_KEY, cache);
        window.dispatchEvent(new CustomEvent('twk-recs-updated'));
    }

    function aiRows() {
        var cache = store.readJson(AI_KEY, {});
        var rows = [];
        ['daily', 'weekly'].forEach(function (period) {
            var entry = cache[period];
            if (!entry || !entry.rows || !entry.at || Date.now() - entry.at > 7 * DAY_MS) return;
            entry.rows.forEach(function (row, i) {
                rows.push({ key: 'ai:' + period + ':' + i, title: row.title, items: row.items.filter(store.validMeta).map(function (meta, j) { return { meta: meta, value: 1 - j / Math.max(1, row.items.length) }; }) });
            });
        });
        return rows;
    }

    function quickPage(screen) {
        var types = pageTypes(screen);
        return Promise.all(types.map(function (type) { return store.catalog(type, 'top', ''); })).then(function (lists) {
            var entry = function (meta, i) { return { meta: meta, value: 1 - i / 10, base: 0 }; };
            var rows = types.map(function (type, i) { return { key: 'top10:' + type, title: t('recs.top10.' + type), rank: true, items: lists[i].slice(0, 10).map(entry) }; });
            var popular = [].concat.apply([], lists.map(function (list) { return list.slice(10, 30); }));
            if (popular.length) rows.push({ key: 'popular', title: t('recs.popular'), items: popular.slice(0, config.rowLength || 20).map(entry) });
            var billboard = [].concat.apply([], lists.map(function (list) { return list.slice(0, 6); })).filter(function (meta) { return meta.background && meta.trailer; }).slice(0, config.billboardTitles || 6);
            return { billboard: billboard, rows: rows };
        });
    }

    function rankResults(metas) {
        return loadProfile().then(function (profile) {
            return metas.slice().sort(function (a, b) {
                var diff = score(b, profile) - score(a, profile);
                return diff !== 0 ? diff : byId(a, b);
            });
        });
    }

    window.addEventListener('twk-profile-changed', function () { profileCache = null; });

    window.__twkRecs = {
        pageFor: pageFor, quickPage: quickPage, rankResults: rankResults,
        noteShown: store.noteShown, noteOpened: store.noteOpened, metaOf: store.metaOf,
        catalog: store.catalog, genreName: genreName, similarity: similarity, compact: store.compact,
        score: score
    };
})();
