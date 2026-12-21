// Guest login control on the TV account screen: focus handling for the D-pad and the
// button attached to the login column. Session and backup logic live in webos-guest-login.js.
(function () {
    var shared = window.__twkShared;
    var KEYS = { up: 38, down: 40, enter: 13 };
    var button = null;
    var observer = null;
    var guestNavFocus = false;

    function t(key, vars) {
        return window.__twkI18n.t(key, vars);
    }

    function onLogin() {
        return (location.hash || '').indexOf('#/login') === 0;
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
        // Down leaves the guest button to the app, so Enter must not enter guest afterwards.
        if (code === KEYS.down) {
            blurGuest();
            return;
        }
        if (code === KEYS.up) {
            event.preventDefault();
            event.stopImmediatePropagation();
            blurGuest();
            return;
        }
        if (code === KEYS.enter && !event.repeat) {
            event.preventDefault();
            event.stopImmediatePropagation();
            window.__twkGuest.enter();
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
        button = shared.button('twk-guest-login', t('login.guest'), function () { window.__twkGuest.enter(); });
        root.appendChild(button);
    }

    function start() {
        show();
        window.addEventListener('hashchange', show);
        window.addEventListener('keydown', onLoginKey, true);
    }

    window.__twkGuest.focusLogin = focusLogin;

    if (document.body) start(); else document.addEventListener('DOMContentLoaded', start);
})();
