// Guest login on the TV account screen. The Vidaa login chunk only offers Link Account,
// while Home, search and details stay behind isAuthenticated() until a profile key exists.
(function () {
    var shared = window.__twkShared;
    var GUEST_KEY = 'guest-local-session';
    var SAVED_PROFILE = 'twk.guest.savedProfile';
    var SAVED_LIBRARY = 'twk.guest.savedLibrary';
    var LIBRARY = 'library_recent';
    var API_HOST = 'api.strem.io';
    var KEYS = { up: 38, down: 40, enter: 13 };
    var button = null;
    var observer = null;
    var writing = false;
    var storageWrapped = false;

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
            return true;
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

    function notify(key) {
        if (shared && shared.notify) shared.notify(t(key), 4000);
    }

    function go(hash) {
        location.hash = hash;
        location.reload();
    }

    function snapshotViewerData(profile) {
        var library = '';
        try { library = localStorage.getItem(LIBRARY); } catch (_e) {}
        if (realAuth(profile.auth)) {
            if (!writeItem(SAVED_PROFILE, JSON.stringify(profile))) return false;
        } else {
            removeItem(SAVED_PROFILE);
        }
        if (library) {
            if (!writeItem(SAVED_LIBRARY, library)) return false;
        } else {
            removeItem(SAVED_LIBRARY);
        }
        return writeItem(LIBRARY, JSON.stringify({ items: {} }));
    }

    function restoreViewerData() {
        var saved = null;
        var library = null;
        try { saved = localStorage.getItem(SAVED_PROFILE); } catch (_e) {}
        try { library = localStorage.getItem(SAVED_LIBRARY); } catch (_e) {}
        var profileOk = writeItem('profile', saved || JSON.stringify(emptyProfile()));
        var libraryOk = library == null ? true : writeItem(LIBRARY, library);
        removeItem(SAVED_PROFILE);
        removeItem(SAVED_LIBRARY);
        return profileOk && libraryOk;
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
        if (isGuest() && !restoreViewerData()) notify('login.guestFailed');
        go('#/login');
    }

    function isStremioApi(url) {
        return String(url || '').indexOf(API_HOST) !== -1;
    }

    function apiStub(url) {
        var path = String(url || '');
        var body = /getUser|loginWithToken/i.test(path) ? { result: guestUser() } : { result: {} };
        var payload = JSON.stringify(body);
        return Promise.resolve({
            ok: true,
            status: 200,
            json: function () { return Promise.resolve(body); },
            text: function () { return Promise.resolve(payload); },
            clone: function () { return this; }
        });
    }

    function wrapFetch() {
        if (typeof window.fetch !== 'function') return;
        var original = window.fetch;
        window.fetch = function (input, init) {
            var url = typeof input === 'string' ? input : (input && input.url);
            if (isGuest() && isStremioApi(url)) return apiStub(url);
            return original.apply(this, arguments);
        };
    }

    function wrapStorage() {
        if (storageWrapped || !window.localStorage) return;
        var original = localStorage.setItem.bind(localStorage);
        localStorage.setItem = function (key, value) {
            if (!writing && key === 'profile' && isGuest() && !isGuestProfile(parseJson(value, null))) {
                exitGuest();
                return;
            }
            return original(key, value);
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
        return !!(button && (document.activeElement === button || button.classList.contains('twk-focus')));
    }

    function theaterOnLast() {
        var last = lastLoginNav();
        var focused = document.querySelector('[focused="true"], [focused]');
        return !last || !focused || focused === last || last.contains(focused);
    }

    function focusGuest() {
        if (!button) return;
        button.classList.add('twk-focus');
        if (typeof button.focus === 'function') button.focus();
    }

    function blurGuest() {
        var last = lastLoginNav();
        if (!button) return;
        button.classList.remove('twk-focus');
        if (typeof button.blur === 'function') button.blur();
        if (last && typeof last.focus === 'function') last.focus();
    }

    function focusLogin() {
        if (!onLogin()) return;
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
        button = shared.button('twk-guest-login', t('login.guest'), enterGuest);
        root.appendChild(button);
    }

    function start() {
        wrapFetch();
        wrapStorage();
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
