// Samsung shell key bridge: synthetic keydown/keyup from the parent shell only.
// Does nothing when this page is the top window (LG and plain web).
(function () {
    if (window.parent === window) return;

    var BACK = 461;
    var TYPE_IN = 'shell-key';
    var TYPE_ACK = 'shell-key-ack';
    var TYPE_READY = 'shell-ready';

    function isShellKey(data) {
        return !!(data && data.type === TYPE_IN && typeof data.keyCode === 'number' && isFinite(data.keyCode));
    }

    function fireKey(type, keyCode) {
        var event;
        var target = document.activeElement && document.activeElement !== document.documentElement
            ? document.activeElement
            : document.body;
        if (!target) target = document.body;
        try {
            event = new KeyboardEvent(type, { bubbles: true, cancelable: true, view: window });
        } catch (err) {
            event = document.createEvent('Event');
            event.initEvent(type, true, true);
        }
        try {
            Object.defineProperty(event, 'keyCode', { get: function () { return keyCode; } });
            Object.defineProperty(event, 'which', { get: function () { return keyCode; } });
            Object.defineProperty(event, 'charCode', { get: function () { return 0; } });
        } catch (err2) { /* keep the event even if keyCode stays read-only */ }
        if (target && typeof target.dispatchEvent === 'function') target.dispatchEvent(event);
        return event;
    }

    function panelConsumedBack(before, keyCode) {
        var panels = window.__twkPanels;
        if (keyCode !== BACK || !panels || typeof panels.current !== 'function') return false;
        return !!before && panels.current() !== before;
    }

    function mark(keyCode, handled) {
        var prev = window.__twkShellBridge || {};
        window.__twkShellBridge = {
            lastKeyCode: keyCode,
            dispatchCount: (prev.dispatchCount || 0) + 1,
            lastHandled: handled
        };
    }

    function reply(event, handled) {
        if (!event.origin || event.origin === 'null') return;
        try {
            event.source.postMessage({ type: TYPE_ACK, handled: handled }, event.origin);
        } catch (err) {
            return;
        }
    }

    function handleShellKey(event) {
        var data = event.data;
        var keyCode;
        var before;
        var down;
        var up;
        var handled;
        if (event.source !== window.parent) return;
        if (!event.origin || event.origin === 'null') return;
        if (!isShellKey(data)) return;
        keyCode = data.keyCode;
        before = window.__twkPanels && typeof window.__twkPanels.current === 'function'
            ? window.__twkPanels.current()
            : null;
        down = fireKey('keydown', keyCode);
        up = fireKey('keyup', keyCode);
        handled = !!(down && down.defaultPrevented) || !!(up && up.defaultPrevented);
        if (!handled) handled = panelConsumedBack(before, keyCode);
        mark(keyCode, handled);
        reply(event, handled);
    }

    function parentTarget() {
        var ref = document.referrer;
        var parsed;
        if (!ref) return '*';
        try { parsed = new URL(ref); } catch (err) { return '*'; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '*';
        if (!parsed.origin || parsed.origin === 'null') return '*';
        return parsed.origin;
    }

    function postReady() {
        try {
            window.parent.postMessage({ type: TYPE_READY }, parentTarget());
        } catch (err) {
            return;
        }
    }

    function onPageLoaded() {
        postReady();
    }

    if (document.readyState === 'complete') {
        onPageLoaded();
    } else {
        window.addEventListener('load', onPageLoaded);
    }

    window.addEventListener('message', handleShellKey);
})();
