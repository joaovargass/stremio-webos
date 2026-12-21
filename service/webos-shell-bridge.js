// Samsung shell key bridge: synthetic keydown/keyup from the parent shell only.
// Does nothing when this page is the top window (LG and plain web).
(function () {
    if (window.parent === window) return;

    var BACK = 461;
    var TYPE_IN = 'shell-key';
    var TYPE_ACK = 'shell-key-ack';
    var TYPE_READY = 'shell-ready';
    var TYPE_ALIVE = 'shell-alive';
    var HEARTBEAT_MS = 2000;
    var PHASES = { down: true, up: true, tap: true };

    function isShellKey(data) {
        return !!(data && data.type === TYPE_IN && typeof data.keyCode === 'number' && isFinite(data.keyCode)
            && PHASES[data.phase] === true);
    }

    // Each property has its own try: a failed keyCode definition must not drop which or charCode.
    function defineReadOnly(event, name, value) {
        try {
            Object.defineProperty(event, name, { get: function () { return value; } });
        } catch (err) { /* the property keeps its prototype value */ }
    }

    function fireKey(type, keyCode, repeat) {
        var event;
        var target = document.activeElement && document.activeElement !== document.documentElement
            ? document.activeElement
            : document.body;
        if (!target) target = document.body;
        try {
            event = new KeyboardEvent(type, { bubbles: true, cancelable: true, view: window, repeat: !!repeat });
        } catch (err) {
            event = document.createEvent('Event');
            event.initEvent(type, true, true);
        }
        defineReadOnly(event, 'keyCode', keyCode);
        defineReadOnly(event, 'which', keyCode);
        defineReadOnly(event, 'charCode', 0);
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
        var data = event.data;
        // A shell served from file:// has the opaque origin "null"; only window.parent reaches here.
        var target = event.origin === 'null' ? '*' : event.origin;
        if (!event.origin) return;
        try {
            event.source.postMessage({
                type: TYPE_ACK, handled: handled, keyCode: data.keyCode,
                seq: typeof data.seq === 'number' ? data.seq : 0
            }, target);
        } catch (err) {
            return;
        }
    }

    // The parent origin from the frame's ancestor chain; the referrer is only a fallback.
    // Returns '' when it is unknown, and "null" for a parent not served over http(s):
    // Chrome lists a file:// parent as "file://" while its messages carry the "null" origin.
    function parentOrigin() {
        var ancestors = window.location.ancestorOrigins;
        var listed = ancestors && ancestors.length ? ancestors[0] : '';
        var parsed;
        if (listed) return /^https?:/.test(listed) ? listed : 'null';
        if (!document.referrer) return '';
        try { parsed = new URL(document.referrer); } catch (err) { return ''; }
        return parsed.origin;
    }

    // Keys are accepted only from the parent window at its own origin. The packaged
    // shell is the opaque "null" origin, which is still a fixed origin, not a wildcard.
    function isTrustedParent(event) {
        var expected = parentOrigin();
        return event.source === window.parent && !!expected && event.origin === expected;
    }

    function handleShellKey(event) {
        var data = event.data;
        var keyCode;
        var phase;
        var before;
        var down = null;
        var up = null;
        var handled;
        if (!isTrustedParent(event)) return;
        if (!isShellKey(data)) return;
        keyCode = data.keyCode;
        phase = data.phase;
        before = window.__twkPanels && typeof window.__twkPanels.current === 'function'
            ? window.__twkPanels.current()
            : null;
        if (phase !== 'up') down = fireKey('keydown', keyCode, data.repeat);
        if (phase !== 'down') up = fireKey('keyup', keyCode, false);
        handled = !!(down && down.defaultPrevented) || !!(up && up.defaultPrevented);
        if (!handled) handled = panelConsumedBack(before, keyCode);
        mark(keyCode, handled);
        reply(event, handled);
    }

    // Shell-ready and heartbeat carry no data; with no known parent origin they use '*'
    // (the packaged opaque origin), and key messages above never do.
    function parentTarget() {
        var origin = parentOrigin();
        if (!origin || origin === 'null') return '*';
        return origin;
    }

    function postToParent(type) {
        try {
            window.parent.postMessage({ type: type }, parentTarget());
        } catch (err) {
            return;
        }
    }

    // Ready means interactive: slow subresources must not delay the handshake.
    // The heartbeat lets the shell notice a hung app or a frame that left the bridge.
    function startBridge() {
        postToParent(TYPE_READY);
        setInterval(function () { postToParent(TYPE_ALIVE); }, HEARTBEAT_MS);
    }

    if (document.readyState !== 'loading') {
        startBridge();
    } else {
        document.addEventListener('DOMContentLoaded', startBridge);
    }

    window.addEventListener('message', handleShellKey);
})();
