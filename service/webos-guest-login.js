// Guest login on the TV account screen. The Vidaa login chunk only offers Link Account,
// while Home, search and details stay behind isAuthenticated() until a profile key exists.
(function () {
    var shared = window.__twkShared;
    var GUEST_KEY = 'guest-local-session';
    var SAVED = 'twk.guest.saved';
    var SAVED_PROFILE = 'twk.guest.savedProfile';
    var SAVED_LIBRARY = 'twk.guest.savedLibrary';
    var LIBRARY = 'library_recent';
    var EMPTY_LIBRARY = '{"items":{}}';
    var KEYS = { up: 38, down: 40, enter: 13 };
    var button = null;
    var observer = null;
    var writing = false;
    var storageWrapped = false;
    var guestNavFocus = false;

    function t(key, vars) {
        return window.__twkI18n.t(key, vars);
    }

    function onLogin() {
        return (location.hash || '').indexOf('#/login') === 0;
    }

    function parseJson(text, fallback) {
        try {
            var value = JSON.parse(text || 'null');
            return value && typeof value === 'object' ? value : fallback;
        } catch (_e) {
            return fallback;
        }
    }

    function emptyProfile() {
        return { auth: null, settings: {}, searchHistory: [], newVideos: {} };
    }

    function readProfile() {
        var saved = null;
        try { saved = parseJson(localStorage.getItem('profile'), null); } catch (_e) {}
        return saved || emptyProfile();
    }

    function realAuth(auth) {
        return !!(auth && auth.key && auth.key !== GUEST_KEY);
    }

    function isGuestProfile(profile) {
        return !!(profile && profile.auth && profile.auth.key === GUEST_KEY);
    }

    function isGuest() {
        return isGuestProfile(readProfile());
    }

    function guestUser() {
        return {
            _id: 'guest',
            email: 'guest@localhost.invalid',
            fbId: null,
            avatar: null,
            dateRegistered: '2020-01-01T00:00:00.000Z',
            lastModified: '2020-01-01T00:00:00.000Z'
        };
    }

    function guestProfile(settings) {
        var copy = {};
        if (settings && typeof settings === 'object') {
            try { copy = JSON.parse(JSON.stringify(settings)); } catch (_e) { copy = {}; }
        }
        return {
            auth: { key: GUEST_KEY, user: guestUser() },
            settings: copy,
            searchHistory: [],
            newVideos: {},
            guest: true
        };
    }

    function writeItem(key, value) {
        writing = true;
        try {
            localStorage.setItem(key, value);
            return localStorage.getItem(key) === value;
        } catch (_e) {
            if (shared && shared.logStorageWriteFailure) shared.logStorageWriteFailure();
            return false;
        } finally {
            writing = false;
        }
    }

    function removeItem(key) {
        writing = true;
        try { localStorage.removeItem(key); } catch (_e) {}
        writing = false;
    }

    function readStore(key) {
        try { return localStorage.getItem(key); } catch (_e) { return null; }
    }

    function notify(key) {
        if (shared && shared.notify) shared.notify(t(key), 4000);
    }

    function go(hash) {
        location.hash = hash;
        location.reload();
    }

    function isBackupKey(key) {
        return key === SAVED || key === SAVED_PROFILE || key === SAVED_LIBRARY;
    }

    function accountId(profile) {
        var auth = (profile && profile.auth) || {};
        return String((auth.user && auth.user._id) || auth.key || '');
    }

    function sameAccount(left, right) {
        var leftAuth = (left && left.auth) || {};
        var rightAuth = (right && right.auth) || {};
        var leftUser = leftAuth.user || {};
        var rightUser = rightAuth.user || {};
        var leftId = leftUser._id;
        var rightId = rightUser._id;
        var leftKey = leftAuth.key;
        var rightKey = rightAuth.key;
        if (leftId != null && rightId != null && String(leftId) !== String(rightId)) return false;
        if (leftKey && rightKey && String(leftKey) !== String(rightKey)) return false;
        if (leftId != null && rightId != null) return true;
        if (leftKey && rightKey) return true;
        return accountId(left) === accountId(right);
    }

    function libraryText(value) {
        if (value == null || value === '') return EMPTY_LIBRARY;
        return typeof value === 'string' ? value : JSON.stringify(value);
    }

    function liveLibraryEmpty() {
        var library = readStore(LIBRARY);
        var parsed = parseJson(library, null);
        return !library || (parsed && parsed.items && Object.keys(parsed.items).length === 0);
    }

    function packedRecord(profile, library) {
        return { accountId: accountId(profile), profile: profile, library: libraryText(library) };
    }

    function readBackup() {
        var packed = parseJson(readStore(SAVED), null);
        var profile = packed && packed.profile ? packed.profile : parseJson(readStore(SAVED_PROFILE), null);
        if (!profile) return null;
        return packedRecord(profile, packed && packed.profile ? packed.library : readStore(SAVED_LIBRARY));
    }

    function writeBackup(record) {
        if (!record || !record.profile) return false;
        if (!writeItem(SAVED, JSON.stringify(packedRecord(record.profile, record.library)))) return false;
        removeItem(SAVED_PROFILE);
        removeItem(SAVED_LIBRARY);
        return true;
    }

    function restoreAllowed(live, backup) {
        if (!backup) return false;
        if (isGuestProfile(live) || !realAuth(live.auth)) return true;
        return sameAccount(live, backup.profile) && liveLibraryEmpty();
    }

    function adoptLiveAccount(profile) {
        var backup = readBackup();
        if (!backup || !realAuth(profile && profile.auth)) return true;
        if (sameAccount(backup.profile, profile)) return true;
        // The current library may still belong to the account being replaced.
        return writeBackup(packedRecord(profile, EMPTY_LIBRARY));
    }

    function snapshotViewerData(profile) {
        var existing = realAuth(profile.auth) ? readBackup() : null;
        var library = existing && sameAccount(existing.profile, profile) && liveLibraryEmpty()
            ? existing.library : readStore(LIBRARY);
        if (realAuth(profile.auth) && !writeBackup(packedRecord(profile, library))) return false;
        return writeItem(LIBRARY, EMPTY_LIBRARY);
    }

    function restoreViewerData() {
        var backup = readBackup();
        if (!backup) return true;
        if (!restoreAllowed(readProfile(), backup)) return false;
        if (!writeItem('profile', JSON.stringify(backup.profile))) return false;
        if (!writeItem(LIBRARY, libraryText(backup.library))) return false;
        removeItem(SAVED);
        removeItem(SAVED_PROFILE);
        removeItem(SAVED_LIBRARY);
        return true;
    }

    function recoverLeftoverBackup() {
        var backup = readBackup();
        var live = backup ? readProfile() : null;
        if (!backup || isGuestProfile(live)) return;
        if (!realAuth(live.auth)) restoreViewerData();
        else if (sameAccount(live, backup.profile)) {
            if (liveLibraryEmpty()) writeItem(LIBRARY, libraryText(backup.library));
        } else adoptLiveAccount(live);
    }

    function enterGuest() {
        var profile = readProfile();
        if (isGuestProfile(profile)) {
            go('#/home');
            return;
        }
        if (!snapshotViewerData(profile)) {
            notify('login.guestFailed');
            return;
        }
        if (!writeItem('profile', JSON.stringify(guestProfile(profile.settings)))) {
            restoreViewerData();
            notify('login.guestFailed');
            return;
        }
        go('#/home');
    }

    function exitGuest() {
        if (isGuest() && !restoreViewerData()) {
            notify('login.guestFailed');
            return;
        }
        go('#/login');
    }

    function wrapStorage() {
        if (storageWrapped || !window.localStorage) return;
        var originalSet = localStorage.setItem.bind(localStorage);
        var originalRemove = localStorage.removeItem.bind(localStorage);
        var originalKey = localStorage.key.bind(localStorage);
        localStorage.setItem = function (key, value) {
            var oldSaved;
            var nextProfile;
            if (!writing && key === 'profile') {
                nextProfile = parseJson(value, null);
                oldSaved = readStore(SAVED);
                if (!adoptLiveAccount(nextProfile)) {
                    notify('login.guestFailed');
                    return false;
                }
                try {
                    return originalSet(key, value);
                } catch (error) {
                    if (oldSaved == null) removeItem(SAVED);
                    else writeItem(SAVED, oldSaved);
                    throw error;
                }
            }
            return originalSet(key, value);
        };
        localStorage.removeItem = function (key) {
            if (!writing && isBackupKey(key)) return;
            return originalRemove(key);
        };
        localStorage.clear = function () {
            var keys = [];
            var i;
            var name;
            for (i = 0; i < localStorage.length; i++) {
                name = originalKey(i);
                if (name != null && !isBackupKey(name)) keys.push(name);
            }
            for (i = 0; i < keys.length; i++) originalRemove(keys[i]);
        };
        storageWrapped = true;
    }

    function loginRoot() {
        var nodes = document.querySelectorAll('[class*="login-"]');
        var i;
        for (i = 0; i < nodes.length; i++) {
            if (nodes[i].querySelector && nodes[i].querySelector('[class*="button-"]')) return nodes[i];
        }
        if (window.__twkDebug && window.__twkDebug.action) {
            window.__twkDebug.action('guest', 'verbose', 'Guest login control attached to document body');
        }
        return document.body;
    }

    function lastLoginNav() {
        var nodes = loginRoot().querySelectorAll('[nav-id]');
        return nodes.length ? nodes[nodes.length - 1] : null;
    }

    function guestFocused() {
        return !!(button && guestNavFocus);
    }

    function theaterOnLast() {
        var last = lastLoginNav();
        var root = loginRoot();
        var focused = root && root.querySelector
            ? root.querySelector('[nav-id][focused="true"], [nav-id][focused]')
            : null;
        return !last || !focused || focused === last || last.contains(focused);
    }

    function focusGuest() {
        if (!button) return;
        guestNavFocus = true;
        button.classList.add('twk-focus');
        if (typeof button.focus === 'function') button.focus();
    }

    function blurGuest() {
        var last = lastLoginNav();
        guestNavFocus = false;
        if (!button) return;
        button.classList.remove('twk-focus');
        if (typeof button.blur === 'function') button.blur();
        if (last && typeof last.focus === 'function') last.focus();
    }

    function focusLogin() {
        if (!onLogin() || (window.__twkPanels && window.__twkPanels.current())) return;
        if (button) focusGuest();
        else {
            var last = lastLoginNav();
            if (last && typeof last.focus === 'function') last.focus();
        }
    }

    function onLoginKey(event) {
        if (!onLogin() || !button) return;
        if (window.__twkPanels && window.__twkPanels.current()) return;
        var code = event.keyCode;
        var onGuest = guestFocused();
        if (code === KEYS.down && !onGuest && theaterOnLast()) {
            event.preventDefault();
            event.stopImmediatePropagation();
            focusGuest();
            return;
        }
        if (!onGuest) return;
        if (code === KEYS.up) {
            event.preventDefault();
            event.stopImmediatePropagation();
            blurGuest();
            return;
        }
        if (code === KEYS.enter && !event.repeat) {
            event.preventDefault();
            event.stopImmediatePropagation();
            enterGuest();
        }
    }

    function stopObserver() {
        if (!observer) return;
        observer.disconnect();
        observer = null;
    }

    function hide() {
        guestNavFocus = false;
        if (button && button.parentNode) button.parentNode.removeChild(button);
        button = null;
        stopObserver();
    }

    function watchLogin() {
        if (observer || typeof MutationObserver !== 'function') return;
        observer = new MutationObserver(show);
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    function show() {
        var root;
        if (!onLogin()) {
            hide();
            return;
        }
        watchLogin();
        if (!shared || typeof shared.button !== 'function') return;
        root = loginRoot();
        if (button && button.parentNode && button.parentNode !== root && root !== document.body) {
            root.appendChild(button);
        }
        if (button && button.parentNode) return;
        guestNavFocus = false;
        button = shared.button('twk-guest-login', t('login.guest'), enterGuest);
        root.appendChild(button);
    }

    function start() {
        wrapStorage();
        recoverLeftoverBackup();
        show();
        window.addEventListener('hashchange', show);
        window.addEventListener('keydown', onLoginKey, true);
    }

    window.__twkGuest = {
        active: isGuest,
        enter: enterGuest,
        exit: exitGuest,
        focusLogin: focusLogin
    };

    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
