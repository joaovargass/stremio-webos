// Guest login on the TV account screen. The Vidaa login chunk only offers Link Account,
// while Home, search and details stay behind isAuthenticated() until a profile key exists.
(function () {
    var shared = window.__twkShared;
    var t = window.__twkI18n.t;
    var button = null;
    var observer = null;

    function onLogin() {
        return (location.hash || '').indexOf('#/login') === 0;
    }

    function loginRoot() {
        // The built login chunk marks its column with a hashed class that still starts with login-
        var nodes = document.querySelectorAll('[class*="login-"]');
        var i;
        for (i = 0; i < nodes.length; i++) {
            if (nodes[i].querySelector && nodes[i].querySelector('[class*="button-"]')) return nodes[i];
        }
        return document.body;
    }

    function guestUser() {
        return {
            _id: 'guest',
            email: 'guest@localhost.invalid',
            fbId: null,
            avatar: null,
            gdpr_consent: { tos: true, privacy: true, marketing: false, from: 'tv' },
            dateRegistered: '2020-01-01T00:00:00.000Z',
            lastModified: '2020-01-01T00:00:00.000Z'
        };
    }

    function readProfile() {
        var saved = null;
        try { saved = JSON.parse(localStorage.getItem('profile') || 'null'); } catch (_e) {}
        if (saved && typeof saved === 'object') return saved;
        return { auth: null, settings: {}, searchHistory: [], newVideos: {} };
    }

    function enterGuest() {
        // isAuthenticated() reads profile.auth.key; a local guest key opens the guarded routes
        var profile = readProfile();
        profile.auth = { key: 'guest-local-session', user: guestUser() };
        try { localStorage.setItem('profile', JSON.stringify(profile)); } catch (_e) {
            if (shared && shared.logStorageWriteFailure) shared.logStorageWriteFailure();
            return;
        }
        location.hash = '#/home';
        location.reload();
    }

    function hide() {
        if (button && button.parentNode) button.parentNode.removeChild(button);
        button = null;
    }

    function show() {
        if (!onLogin()) {
            hide();
            return;
        }
        if (button && button.parentNode) return;
        if (!shared || typeof shared.button !== 'function') return;
        button = shared.button('twk-guest-login', t('login.guest'), enterGuest);
        loginRoot().appendChild(button);
    }

    function start() {
        show();
        window.addEventListener('hashchange', show);
        if (typeof MutationObserver === 'function') {
            observer = new MutationObserver(show);
            observer.observe(document.documentElement, { childList: true, subtree: true });
        }
    }

    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
