// Settings panel with an on/off switch for every tweak added on top of the original
// app, plus choice rows (OK cycles the values). Choices are saved on the TV
// (localStorage "twk.overrides"), applied over tweaks.json by index.html at start
// and shared with the service. Opens with a remote colour key; every change applies
// at once, without reloading the app, so a playing video keeps playing.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).settings || {};
    var shared = window.__twkShared;
    // A failed network module leaves the bind rows out and every other row working
    var no = function () { return false; };
    var net = window.__twkSettingsNet || { exposes: no, holdUnconfirmed: no, disarm: no, hostOptions: function () { return []; },
        visible: function (key) { return key.indexOf('servers.bind') !== 0; }, refresh: function () { return Promise.resolve(); },
        good: function (entry) { return !!entry.on; },
        shown: function (entry, text) { return entry.choices ? text('choice.' + entry.choices + '.' + entry.on) : text(entry.on ? 'choice.on' : 'choice.off'); } };
    var element = shared.element;
    var t = window.__twkI18n.t;
    var STORAGE_KEY = 'twk.overrides';
    var PAIRING_KEY = 'twk.pairings';
    var KEYS = { up: 38, down: 40, left: 37, right: 39, enter: 13, back: 461, escape: 27 };
    var DEFAULT_QUALITY = ['best', '2160p', '1080p', '720p'];
    function qualityOptions() {
        var list = ((window.STREMIO_TWEAKS || {}).simple || {}).qualities;
        return Array.isArray(list) && list.length ? list.slice() : DEFAULT_QUALITY;
    }
    var DETAIL = ['essential', 'detailed', 'everything'];
    var WIDTHS = ['narrow', 'wide', 'full'];
    var POSITIONS = ['bottomLeft', 'topLeft', 'topRight', 'bottomRight'];
    var GROUPS = [
        { title: 'settings.netflix', column: 0, items: [
            ['profiles.open', null, null, 'action'],
            ['login.exitGuest', null, null, 'action'],
            ['netflix.enabled'],
            ['netflix.trailers'],
            ['netflix.trailerSound'],
            ['recommendations.ai']
        ] },
        { title: 'settings.simple', column: 0, items: [
            ['simple.enabled'],
            ['simple.quality', null, 'quality'],
            ['restart.enabled'],
            ['simple.directOpen'],
            ['simple.autoPlayEpisodes']
        ] },
        { title: 'settings.sources', column: 0, items: [
            ['ranking.enabled'],
            ['prewarm.enabled'],
            ['liveTest.enabled'],
            ['peerBoost.enabled'],
            ['readAhead.mergeSources'],
            ['sources.enabled']
        ] },
        { title: 'settings.doctor', column: 1, items: [
            ['doctor.enabled'],
            ['doctor.autoSwitch'],
            ['stallRetry.enabled'],
            ['hlsFallback.enabled'],
            ['hlsFallback.onMissingAudio'],
            ['doctor.learnTvSpeed'], ['doctor.learnLanSpeed'],
            ['doctor.prewarmNext'],
            ['doctor.prewarmOnLan'],
            ['doctor.convertFrozen']
        ] },
        { title: 'settings.subtitles', column: 1, items: [
            ['subtitles.enabled'],
            ['subtitles.autoPick'],
            ['subtitles.openSubtitles'],
            ['subtitles.avoidSdh'],
            ['subtitles.netflixStyle'],
            ['subtitles.autoSync'],
            ['subtitles.syncOnTv'],
            ['subtitles.embedded.enabled'],
            ['subtitles.convert'],
            ['subtitles.allowHttp']
        ] },
        { title: 'settings.network', column: 0, items: [
            ['readAhead.enabled'],
            ['answerCache.enabled'],
            ['answerCache.hlsStart.singleGroup'],
            ['servers.useLan'],
            ['servers.discover.enabled'],
            ['servers.secure'],
            ['servers.bindLan'],
            ['servers.bindHost', null, 'bindHost'],
            ['servers.pair', null, null, 'action'],
            ['settings.bindConfirmMs', [4000, 8000, 15000, 30000], 'confirmMs'],
            ['addons.syncTimeoutMs', [15000, 30000, 60000, 120000], 'addonsTimeout'],
            ['doctor.startOnLanWhenHeavy'],
            ['devMode.keepAlive']
        ] },
        { title: 'settings.hints', column: 0, items: [
            ['sources.loadingHint'], ['restart.resumeHint'], ['hints.firstRunToast']
        ] },
        { title: 'settings.debug', column: 1, items: [
            ['debug.overlay'],
            ['debug.detail', DETAIL, 'detail'],
            ['debug.width', WIDTHS, 'width'],
            ['debug.position', POSITIONS, 'position'],
            ['debug.openLog', null, null, 'action']
        ] }
    ];
    var view = null;
    var rows = [];
    var groupTitles = [];
    var focus = 0;
    var open = false;
    var holdTimer = null;
    var pairState = null;
    var pairTimer = null;

    function readOverrides() {
        // Saved choices, empty when storage is unavailable
        try {
            var value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
            if (value && typeof value === 'object' && !Array.isArray(value)) return value;
            return {};
        } catch (_e) { return {}; }
    }

    function tweakValue(key) {
        var parts = key.split('.');
        var node = window.STREMIO_TWEAKS || {};
        for (var i = 0; i < parts.length; i++) {
            if (!node || typeof node !== 'object') return undefined;
            node = node[parts[i]];
        }
        return node;
    }

    function current(key, options) {
        // Effective value: tweaks.json with the saved choices already applied by index.html
        if (options) {
            var val = tweakValue(key);
            return options.indexOf(val) !== -1 ? val : options[0];
        }
        return net.exposes(key) ? tweakValue(key) === true : tweakValue(key) !== false;
    }

    function createPanel() {
        // Build the shared frame and the rows once from GROUPS, in two real columns so Up and Down follow what the viewer sees
        view = shared.frame('settings', 'twk-panel-grid twk-settings', hide);
        [0, 1].forEach(function (column) {
            var holder = view.root.appendChild(element('div'));
            GROUPS.filter(function (group) { return group.column === column; }).forEach(function (group) {
                var box = holder.appendChild(element('div', 'twk-section'));
                groupTitles.push({ node: box.appendChild(element('div', 'twk-section-title')), key: group.title });
                group.items.forEach(function (item) {
                    if (item[0] === 'login.exitGuest' && !(window.__twkGuest && window.__twkGuest.active && window.__twkGuest.active())) return;
                    if (!net.visible(item[0])) return;
                    addRow(box, item, column);
                });
            });
        });
        view.root.addEventListener('scroll', markMore);
    }

    function markMore() {
        // A fade with an arrow at the bottom tells the viewer more rows wait below the screen edge
        var root = view.root;
        root.classList.toggle('twk-more-below', root.scrollTop + root.clientHeight < root.scrollHeight - 2);
    }

    function addRow(box, item, column) {
        // One row per setting: a switch, a choice cycled by OK, or an action
        var row = box.appendChild(element('div', 'twk-item twk-item-row twk-setting'));
        var entry = {
            key: item[0],
            row: row,
            label: row.appendChild(element('span', 'twk-item-label')),
            value: row.appendChild(element('span', 'twk-item-value')),
            options: item[0] === 'simple.quality' ? qualityOptions() : item[0] === 'servers.bindHost' ? net.hostOptions() : (item[1] || null),
            choices: item[2] || null,
            action: item[3] === 'action',
            column: column
        };
        entry.on = entry.action ? false : current(entry.key, entry.options);
        rows.push(entry);
        // The pointer focuses a row by hovering and switches it with a click
        var index = rows.length - 1;
        row.addEventListener('mouseenter', function () { focus = index; paint(); });
        row.addEventListener('click', function (e) { e.stopPropagation(); focus = index; toggleFocused(); });
    }

    function paint() {
        // Show each switch state in the current language and mark the focused row
        view.label(t('settings.title'), t('settings.keys'));
        groupTitles.forEach(function (entry) { entry.node.textContent = t(entry.key); });
        rows.forEach(function (entry, i) {
            entry.label.textContent = t(entry.key === 'login.exitGuest' ? entry.key : 'settings.' + entry.key);
            if (entry.action || entry.options) {
                entry.value.textContent = entry.key === 'servers.pair' ? pairLabel() : entry.action ? t('settings.open') : net.shown(entry, t);
                entry.value.className = 'twk-item-value twk-good';
            } else {
                entry.value.textContent = net.shown(entry, t);
                entry.value.className = 'twk-item-value ' + (net.good(entry) ? 'twk-good' : 'twk-bad');
            }
            entry.row.classList.toggle('twk-focus', i === focus);
        });
    }

    function pairLabel() {
        // The state of the secure link: waiting for the code to be typed on the computer, paired, or not paired
        if (!pairState) return t('settings.open');
        if (pairState.pairing) return t('settings.pair.code', { code: pairState.pairing.code });
        return pairState.paired.length ? t('settings.pair.paired', { name: pairState.paired[0].name || '-' }) : t('settings.pair.none');
    }

    function jsonPost(body) {
        // A JSON body needs its Content-Type: the service parses it only when the header says so
        return { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lan-Pair': '1' }, body: body };
    }

    function syncPairKeys() {
        // The service keeps the pairing keys in memory, so the page holds the copy and hands it back when the service has none
        var saved = null;
        try { saved = JSON.parse(localStorage.getItem(PAIRING_KEY) || 'null'); } catch (_e) {}
        var options = { method: 'POST', body: JSON.stringify(saved && saved.pairings ? saved : { pairings: [] }) };
        return fetch('/__tweaks/pair/keys', jsonPost(options.body)).then(function (r) { return r.json(); }).then(function (keys) {
            if (keys && keys.pairings && keys.pairings.length) { try { localStorage.setItem(PAIRING_KEY, JSON.stringify(keys)); } catch (_e) {} }
        }, function () {});
    }

    function pairRequest(action) {
        // Read the pairing state from the service, or send it a change, then repaint the row
        var wasPairing = !!(pairState && pairState.pairing);
        return fetch('/__tweaks/pair', action ? jsonPost(JSON.stringify({ action: action })) : {}).then(function (r) { return r.json(); }).then(function (state) {
            // A restarting service or an error page answers with something else: the row keeps its state and the poll goes on
            var valid = !!state && Array.isArray(state.paired);
            if (valid) {
                pairState = state;
                if (wasPairing && !state.pairing && state.paired.length) {
                    syncPairKeys();
                    shared.notify(t('settings.pair.done', { name: state.paired[0].name || '-' }), 4000);
                }
                if (view) paint();
            }
            // While a code is shown the state is read again until the computer has taken it
            clearTimeout(pairTimer);
            if (open && (valid ? state.pairing : wasPairing)) pairTimer = setTimeout(function () { pairRequest(); }, 2000);
        }, function () {});
    }

    function otherColumn(column) {
        // Keep the same position inside the target column, clamped to its length
        var current = rows[focus];
        if (current.column === column) return focus;
        var from = rows.filter(function (r) { return r.column === current.column; }).indexOf(current);
        var target = rows.filter(function (r) { return r.column === column; });
        return rows.indexOf(target[Math.min(from, target.length - 1)]);
    }

    function sameColumn(step) {
        // Up and Down stay inside the focused column and stop at its ends, as the two columns look on screen
        var current = rows[focus];
        var column = rows.filter(function (r) { return r.column === current.column; });
        var next = column[Math.max(0, Math.min(column.length - 1, column.indexOf(current) + step))];
        return rows.indexOf(next);
    }

    function toggleFocused() {
        // Flip the focused switch, or move a choice row to its next value, and save it on the TV
        var entry = rows[focus];
        if (entry.key === 'profiles.open') return window.__twkProfiles.show();
        if (entry.key === 'login.exitGuest') {
            if (window.__twkGuest && window.__twkGuest.exit) window.__twkGuest.exit();
            return;
        }
        if (entry.key === 'servers.pair') return pairRequest(pairState && pairState.pairing ? 'stop' : 'start');
        if (entry.action) {
            if (!window.__twkLogView) return;
            if (window.__twkDebug && window.__twkDebug.action) window.__twkDebug.action('settings', 'action', 'Opened debug log viewer');
            window.__twkLogView.open();
            return;
        }
        if (net.holdUnconfirmed(entry)) return;
        set(entry.key, entry.options ? entry.options[(entry.options.indexOf(entry.on) + 1) % entry.options.length] : !entry.on);
    }

    function set(key, value) {
        // Save one choice on the TV, apply it at once and show it on its row
        var overrides = readOverrides();
        overrides[key] = value;
        var saved = true;
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides)); } catch (_e) { saved = false; }
        rows.forEach(function (entry) { if (entry.key === key) entry.on = value; });
        apply(key, value);
        if (view) paint();
        if (window.__twkDebug) {
            var shown = typeof value === 'boolean' ? (value ? 'enabled' : 'disabled') : value;
            var message = (saved ? 'Saved setting ' : 'Could not save setting ') + key;
            window.__twkDebug.action('settings', saved ? 'action' : 'warn', saved ? message + ' as ' + shown : message);
        }
    }

    function moveLog() {
        // Holding the settings key moves the on-screen log to the next corner, clockwise
        var debug = (window.STREMIO_TWEAKS || {}).debug || {};
        var next = POSITIONS[(Math.max(0, POSITIONS.indexOf(debug.position)) + 1) % POSITIONS.length];
        set('debug.position', next);
        shared.notify(t('settings.logMoved', { position: t('choice.position.' + next) }), 2000);
    }

    function apply(key, value) {
        // Every module reads its section of the live settings when it acts, so writing there applies the choice at once
        var parts = key.split('.');
        var tweaks = window.STREMIO_TWEAKS = window.STREMIO_TWEAKS || {};
        var node = tweaks;
        for (var i = 0; i < parts.length - 1; i++) {
            node[parts[i]] = node[parts[i]] || {};
            node = node[parts[i]];
        }
        node[parts[parts.length - 1]] = value;
        // The service keeps its own copy of the switches it uses
        if (window.__twkSendServiceOverrides) window.__twkSendServiceOverrides();
        // Modules with something already on screen redraw it for the new value
        window.dispatchEvent(new CustomEvent('twk-setting-changed', { detail: { key: key, value: value } }));
    }

    function show() {
        // Open the panel on top of any screen
        function reveal() {
            if (!view) createPanel();
            open = true;
            pairRequest();
            net.refresh(paint);
            paint();
            view.show();
            // The panel has its size only once it is on screen
            requestAnimationFrame(markMore);
        }
        return window.__twkI18n.refresh().then(reveal, reveal);
    }

    function hide() {
        // Close the panel; the choices already apply
        if (!open) return;
        open = false;
        net.disarm();
        clearTimeout(pairTimer);
        view.hide();
    }

    function fireHoldOrShow() {
        holdTimer = null;
        if (((window.STREMIO_TWEAKS || {}).debug || {}).overlay) moveLog();
        else show();
    }

    function onHotkeyWhileClosed(e) {
        // A short press opens the panel when the key comes up; a hold moves the on-screen log instead
        if (e.type === 'keyup') {
            if (holdTimer) show();
            clearTimeout(holdTimer);
            holdTimer = null;
            return;
        }
        if (e.repeat || holdTimer) return;
        holdTimer = setTimeout(fireHoldOrShow, config.holdMs || 600);
    }

    function onOpenSettingsKey(e, code) {
        if (e.type === 'keyup') return;
        if (window.__twkPanels.current() !== 'settings') return;
        if ([KEYS.up, KEYS.down, KEYS.left, KEYS.right, KEYS.enter, KEYS.back, KEYS.escape, config.hotkey].indexOf(code) === -1) return;
        e.preventDefault();
        e.stopPropagation();
        if (code === KEYS.up || code === KEYS.down) focus = sameColumn(code === KEYS.down ? 1 : -1);
        else if (code === KEYS.left || code === KEYS.right) focus = otherColumn(code === KEYS.right ? 1 : 0);
        else if (code === KEYS.enter) {
            if (!e.repeat) toggleFocused();
            return;
        }
        else return hide();
        paint();
        rows[focus].row.scrollIntoView({ block: 'nearest' });
    }

    function onKey(e) {
        // The colour key opens the panel; while open it owns the arrows, OK and Back
        var code = e.keyCode;
        if (!open) {
            if (code !== config.hotkey) return;
            e.preventDefault();
            e.stopPropagation();
            onHotkeyWhileClosed(e);
            return;
        }
        onOpenSettingsKey(e, code);
    }

    // The service starts empty and may restart while the app stays open, so the copy is offered again every half minute
    setTimeout(syncPairKeys, 2000);
    setInterval(syncPairKeys, 30000);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);

    window.__stremioSettings = {
        toggle: function () { return open ? hide() : show(); }
    };
})();
