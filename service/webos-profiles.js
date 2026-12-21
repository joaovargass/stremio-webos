// Local viewer profiles ("Who is watching?"). The app has one Stremio login, so profiles live on the TV only: each one
// owns the titles it watched or added to My List, and the rest of the app reads the library through library() so
// Continue Watching, My List and the recommendations follow the active profile. Titles seen before profiles existed
// belong to everyone. Layout and rules: tmp research U11 (Netflix, HBO Max, Disney+ pickers). Parameters come from
// STREMIO_TWEAKS.profiles.
(function () {
    var shared = window.__twkShared;
    var element = shared.element;
    var t = window.__twkI18n.t;
    var config = (window.STREMIO_TWEAKS || {}).profiles || {};
    var KEY = 'twk.profiles';
    var KEYS = { left: 37, up: 38, right: 39, down: 40, enter: 13, back: 461, escape: 27 };
    var COLOURS = config.colours || ['#e50914', '#0071eb', '#2e9e5b', '#e0a100', '#8e44ad'];
    var MAX = config.max || 5;
    var NAME_MAX = config.nameMax || 14;
    var SYNC_MS = config.syncMs || 5000;
    var state = load();
    var gate = null;
    var cells = [];
    var focus = 0;
    var managing = false;
    var editing = null;
    var stacked = false;
    var dismissible = false;
    var restoreLoginFocus = false;

    function load() {
        // Page storage can be full or unavailable; profiles then start fresh
        var saved = null;
        try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (_e) {}
        return saved && saved.list ? saved : { list: [], active: null, owners: {}, seen: null };
    }

    function save() {
        try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (_e) {
            window.__twkShared.logStorageWriteFailure();
        }
    }

    function rawLibrary() {
        try { return JSON.parse(localStorage.getItem('library_recent') || '{}'); } catch (_e) { return {}; }
    }

    function active() {
        return state.list.filter(function (p) { return p.id === state.active; })[0] || null;
    }

    function sync() {
        // A title whose library entry changed since the last look belongs to the active profile; the first look only records the library
        var library = rawLibrary().items || {};
        var current = active();
        var first = !state.seen;
        state.seen = state.seen || {};
        var changed = false;
        Object.keys(library).forEach(function (id) {
            var stamp = library[id] && library[id]._mtime;
            if (state.seen[id] === stamp) return;
            state.seen[id] = stamp;
            changed = true;
            if (first || !current) return;
            var owners = state.owners[id] = state.owners[id] || [];
            if (owners.indexOf(current.id) < 0) owners.push(current.id);
        });
        if (changed) save();
    }

    function library() {
        // The library as the active profile sees it: its own titles and the ones nobody owns
        var raw = rawLibrary();
        var current = active();
        if (!current) return raw;
        var items = {};
        Object.keys(raw.items || {}).forEach(function (id) {
            var owners = state.owners[id];
            if (!owners || !owners.length || owners.indexOf(current.id) >= 0) items[id] = raw.items[id];
        });
        return { uid: raw.uid, items: items };
    }

    function newProfile(name) {
        var used = state.list.map(function (p) { return p.colour; });
        var colour = COLOURS.filter(function (c) { return used.indexOf(c) < 0; })[0] || COLOURS[state.list.length % COLOURS.length];
        var id = 'p' + Date.now().toString(36);
        state.list.push({ id: id, name: (name || t('profiles.default', { number: state.list.length + 1 })).slice(0, NAME_MAX), colour: colour });
        return id;
    }

    function select(id) {
        state.active = id;
        sync();
        save();
        closeGate();
        try { sessionStorage.setItem('twk.profiles.chosen', '1'); } catch (_e) {}
        window.dispatchEvent(new CustomEvent('twk-profile-changed', { detail: { id: id } }));
        // Every screen reads the library again for the new viewer
        window.location.reload();
    }

    function cell(profile, add) {
        var node = element('div', 'twk-profile' + (add ? ' twk-profile-add' : ''));
        var avatar = node.appendChild(element('div', 'twk-profile-avatar'));
        if (add) {
            avatar.appendChild(shared.icon('add', 'twk-profile-icon'));
        } else {
            avatar.style.background = profile.colour;
            avatar.appendChild(element('span', 'twk-profile-letter', profile.name.charAt(0).toUpperCase()));
            if (managing) avatar.appendChild(shared.icon('edit', 'twk-profile-badge'));
        }
        node.appendChild(element('div', 'twk-profile-name', add ? t('profiles.add') : profile.name));
        return node;
    }

    function paint() {
        // The picker is rebuilt on every change: five tiles at most, so it stays cheap
        gate.textContent = '';
        cells = [];
        gate.appendChild(element('div', 'twk-profiles-title', t(managing ? 'profiles.manageTitle' : 'profiles.who')));
        var row = gate.appendChild(element('div', 'twk-profiles-row'));
        state.list.forEach(function (profile) {
            var node = row.appendChild(cell(profile, false));
            cells.push({ node: node, run: function () { managing ? edit(profile) : select(profile.id); } });
        });
        if (state.list.length < MAX) {
            var addNode = row.appendChild(cell(null, true));
            cells.push({ node: addNode, run: function () { var id = newProfile(); save(); managing ? edit(state.list[state.list.length - 1]) : paintAfter(id); } });
        }
        var manage = gate.appendChild(element('div', 'twk-profiles-manage', t(managing ? 'profiles.done' : 'profiles.manage')));
        cells.push({ node: manage, run: function () { managing = !managing; editing = null; paint(); } });
        focus = Math.min(focus, cells.length - 1);
        cells.forEach(function (entry, i) {
            entry.node.addEventListener('click', function (e) {
                e.stopPropagation();
                focus = i;
                entry.run();
            });
        });
        mark();
    }

    function paintAfter(id) {
        // A new profile appears in the row and takes the focus
        paint();
        focus = state.list.map(function (p) { return p.id; }).indexOf(id);
        mark();
    }

    function mark() {
        cells.forEach(function (c, i) { c.node.classList.toggle('twk-focus', i === focus && !editing); });
    }

    function edit(profile) {
        // Rename or delete: the name field opens the TV keyboard, Save and Delete follow it
        if (editing && editing.box && editing.box.parentNode) editing.box.parentNode.removeChild(editing.box);
        editing = { profile: profile, field: 0 };
        var box = gate.appendChild(element('div', 'twk-profiles-edit'));
        var input = box.appendChild(element('input', 'twk-profiles-input'));
        input.value = profile.name;
        input.maxLength = NAME_MAX;
        input.setAttribute('aria-label', t('profiles.name'));
        var save = box.appendChild(element('div', 'twk-profiles-action', t('profiles.save')));
        var remove = box.appendChild(element('div', 'twk-profiles-action', t('profiles.delete')));
        var cancel = box.appendChild(element('div', 'twk-profiles-action', t('profiles.cancel')));
        if (state.list.length < 2) remove.classList.add('twk-disabled');
        editing.box = box;
        editing.nodes = [input, save, remove, cancel];
        editing.run = [
            function () { input.focus(); },
            function () { profile.name = (input.value.trim() || profile.name).slice(0, NAME_MAX); commit(); },
            function () { if (state.list.length > 1) removeProfile(profile); },
            function () { editing = null; paint(); }
        ];
        editMark();
    }

    function commit() {
        save();
        editing = null;
        paint();
    }

    function removeProfile(profile) {
        state.list = state.list.filter(function (p) { return p.id !== profile.id; });
        Object.keys(state.owners).forEach(function (id) { state.owners[id] = state.owners[id].filter(function (p) { return p !== profile.id; }); });
        if (state.active === profile.id) state.active = state.list[0].id;
        commit();
    }

    function editMark() {
        editing.nodes.forEach(function (node, i) { node.classList.toggle('twk-focus', i === editing.field); });
        if (document.activeElement && document.activeElement.tagName === 'INPUT' && editing.field !== 0) document.activeElement.blur();
    }

    function onKey(e) {
        if (!gate) return;
        var code = e.keyCode;
        var typing = document.activeElement && document.activeElement.tagName === 'INPUT';
        // While the name field has the keyboard, OK and Back give it back to the picker; the keys of a name are left alone
        if (typing && code !== KEYS.enter && code !== KEYS.back && code !== KEYS.escape) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (editing) {
            if (code === KEYS.back || code === KEYS.escape) {
                if (typing) { document.activeElement.blur(); return; }
                editing = null; paint(); return;
            }
            if (code === KEYS.enter) {
                if (e.repeat) return;
                typing ? document.activeElement.blur() : editing.run[editing.field]();
                return;
            }
            if (code === KEYS.down || code === KEYS.right) editing.field = Math.min(editing.nodes.length - 1, editing.field + 1);
            if (code === KEYS.up || code === KEYS.left) editing.field = Math.max(0, editing.field - 1);
            editMark();
            return;
        }
        // From Settings or over login, Back closes the picker; at start it stays, so leaving it would close the app
        var last = cells.length - 1;
        var onRow = focus < last;
        if (code === KEYS.back || code === KEYS.escape) {
            if (dismissible) closeGate();
            return;
        }
        if (code === KEYS.left && onRow) focus = Math.max(0, focus - 1);
        else if (code === KEYS.right && onRow) focus = Math.min(last - 1, focus + 1);
        else if (code === KEYS.down) focus = last;
        else if (code === KEYS.up && focus === last) focus = Math.max(0, state.list.map(function (p) { return p.id; }).indexOf(state.active));
        else if (code === KEYS.enter && !e.repeat) return cells[focus].run();
        mark();
    }

    function closeGate() {
        var restore = restoreLoginFocus;
        if (gate && gate.parentNode) gate.parentNode.removeChild(gate);
        gate = null;
        stacked = false;
        dismissible = false;
        restoreLoginFocus = false;
        window.__twkPanels.closed('profiles');
        if (restore && window.__twkGuest && typeof window.__twkGuest.focusLogin === 'function') {
            window.__twkGuest.focusLogin();
        }
    }

    function overLogin() {
        // Login is not an authenticated start screen, so Back may leave the picker
        return (location.hash || '').indexOf('#/login') === 0;
    }

    function show() {
        // The picker over everything; the last viewer has the focus
        if (gate) return;
        managing = false;
        editing = null;
        stacked = window.__twkPanels.current() === 'settings';
        dismissible = stacked || overLogin();
        restoreLoginFocus = overLogin() && !stacked;
        gate = document.body.appendChild(element('div', 'twk-profiles'));
        // Whatever plays behind the picker stops (the billboard trailer)
        window.dispatchEvent(new CustomEvent('twk-profiles-open'));
        gate.setAttribute('role', 'dialog');
        gate.setAttribute('aria-label', t('profiles.who'));
        focus = Math.max(0, state.list.map(function (p) { return p.id; }).indexOf(state.active));
        paint();
        if (dismissible) window.__twkPanels.opened('profiles', stacked);
    }

    function start() {
        // First run: one profile that owns the whole library; the picker opens at every start once there are two or more
        if (!state.list.length) {
            newProfile(t('profiles.firstName'));
            state.active = state.list[0].id;
            save();
        }
        sync();
        setInterval(sync, SYNC_MS);
        var chosen = false;
        try { chosen = !!sessionStorage.getItem('twk.profiles.chosen'); } catch (_e) {}
        if (state.list.length > 1 && !chosen) show();
    }

    window.__twkPanels.add('profiles', closeGate);
    window.addEventListener('keydown', onKey, true);
    window.__twkProfiles = {
        library: library,
        active: active,
        show: show,
        open: function () { return !!gate; },
        signature: function () { return state.active || ''; },
        // The viewer's own copy of a library item, for the screens that read one title
        item: function (id) { return (library().items || {})[id] || null; }
    };
    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
