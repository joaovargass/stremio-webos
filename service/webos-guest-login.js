// Guest login on the TV account screen. The Vidaa login chunk only offers Link Account,
// while Home, search and details stay behind isAuthenticated() until a profile key exists.
(function () {
    var shared = window.__twkShared;
    var GUEST_KEY = 'guest-local-session';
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
        return key === SAVED_PROFILE || key === SAVED_LIBRARY;
    }

    function accountId(profile) {
        var auth = (profile && profile.auth) || {};
        return String((auth.user && auth.user._id) || auth.key || '');
    }

    function snapshotViewerData(profile) {
        var library = readStore(LIBRARY);
        var prior = parseJson(readStore(SAVED_PROFILE), null);
        // A leftover library of another account must not be restored into this one
        if (prior && realAuth(profile.auth) && accountId(prior) !== accountId(profile)) removeItem(SAVED_LIBRARY);
        if (realAuth(profile.auth) && !writeItem(SAVED_PROFILE, JSON.stringify(profile))) return false;
        if (library && library !== EMPTY_LIBRARY && !writeItem(SAVED_LIBRARY, library)) return false;
        return writeItem(LIBRARY, EMPTY_LIBRARY);
    }

    function restoreViewerData() {
        var saved = readStore(SAVED_PROFILE);
        var library = readStore(SAVED_LIBRARY);
        if (saved == null && library == null) return true;
        var profileOk = saved == null ? true : writeItem('profile', saved);
        var libraryOk = library == null ? true : writeItem(LIBRARY, library);
        if (!profileOk || !libraryOk) return false;
        if (saved != null) removeItem(SAVED_PROFILE);
        if (library != null) removeItem(SAVED_LIBRARY);
        return true;
    }

    function recoverLeftoverBackup() {
        var saved = readStore(SAVED_PROFILE);
        var library = readStore(SAVED_LIBRARY);
        var liveLib;
        if (saved == null && library == null) return;
        if (isGuest()) return;
        if (realAuth(readProfile().auth)) {
            liveLib = readStore(LIBRARY);
            if (library != null && (!liveLib || liveLib === EMPTY_LIBRARY)) writeItem(LIBRARY, library);
            return;
        }
        restoreViewerData();
    }

    function enterGuest() {
        var profile = readProfile();
        if (isGuestProfile(profile)) {
            go('#/home');
            return;
        }
        if (!snapshotViewerData(profile) || !writeItem('profile', JSON.stringify(guestProfile(profile.settings)))) {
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
        var originalGet = localStorage.getItem.bind(localStorage);
        var originalRemove = localStorage.removeItem.bind(localStorage);
        var originalClear = localStorage.clear.bind(localStorage);
        localStorage.removeItem = function (key) {
            if (!writing && isBackupKey(key)) return;
            return originalRemove(key);
        };
        localStorage.clear = function () {
            var saved = originalGet(SAVED_PROFILE);
            var library = originalGet(SAVED_LIBRARY);
            originalClear();
            writing = true;
            try {
                if (saved != null) originalSet(SAVED_PROFILE, saved);
                if (library != null) originalSet(SAVED_LIBRARY, library);
            } finally {
                writing = false;
            }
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
