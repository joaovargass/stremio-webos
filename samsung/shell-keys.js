(function () {
    var shell = window.__twkShell;
    if (!shell || !shell.state) return;
    var state = shell.state;
    var BACK_DOUBLE_MS = 2000;
    var BACK_DEDUP_MS = 250;
    var BACK_KEY = 10009;
    var WEBOS_BACK = 461;
    var ARROWS = { 37: -1, 39: 1, 38: -3, 40: 3 };
    var KEY_NAMES = [
        'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
        'MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop',
        'MediaRewind', 'MediaFastForward', 'MediaTrackPrevious', 'MediaTrackNext',
        'ChannelUp', 'ChannelDown', 'Info', 'Guide', 'Exit', 'PreviousChannel',
        '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'
    ];
    var KEYPAD = [
        ['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'],
        ['.', '0', ':'], ['/', 'del', 'http'], ['retry', 'clear']
    ];
    var KEY_LABELS = { del: 'Del', http: 'http://', retry: 'Retry', clear: 'Clear' };
    var KEY_MAP = {};
    KEY_MAP[BACK_KEY] = WEBOS_BACK;
    KEY_MAP[10252] = 415;

    function mapKey(code) {
        if (KEY_MAP[code] != null) return KEY_MAP[code];
        return code;
    }

    function isWebOrigin(origin) {
        return typeof origin === 'string' && /^https?:\/\/[^\/]+$/.test(origin);
    }

    function registerRemoteKeys() {
        var input = window.tizen && window.tizen.tvinputdevice;
        if (!input || typeof input.registerKeyBatch !== 'function') {
            console.info('Tizen TVInputDevice API is not present; remote-key registration skipped');
            return;
        }
        try {
            input.registerKeyBatch(KEY_NAMES);
        } catch (err) {
            console.info('Tizen TVInputDevice API is not present; remote-key registration skipped');
        }
    }

    function exitApp() {
        var app;
        state.exitCount = (state.exitCount || 0) + 1;
        try {
            if (!window.tizen || !window.tizen.application) return;
            if (typeof window.tizen.application.getCurrentApplication !== 'function') return;
            app = window.tizen.application.getCurrentApplication();
            if (app && typeof app.exit === 'function') app.exit();
        } catch (err) {
            return;
        }
    }

    function handlePadValue(value) {
        if (value === 'retry') {
            state.probeUrl = state.draft;
            shell.tryConnect();
            return;
        }
        shell.stopRetryClock();
        if (value === 'del') {
            state.draft = state.draft.slice(0, -1);
            shell.paintDraft();
            return;
        }
        if (value === 'clear') {
            state.draft = '';
            shell.paintDraft();
            return;
        }
        if (value === 'http') {
            if (state.draft.indexOf('http://') !== 0 && state.draft.indexOf('https://') !== 0) {
                state.draft = 'http://' + state.draft;
            }
            shell.paintDraft();
            return;
        }
        state.draft += value;
        shell.paintDraft();
    }

    function onPadClick(event) {
        var value = event.currentTarget.getAttribute('data-value');
        if (value) handlePadValue(value);
    }

    function moveFocus(delta) {
        var buttons = state.buttons;
        var i = 0;
        if (!buttons.length) return;
        while (i < buttons.length && buttons[i] !== document.activeElement) i += 1;
        if (i >= buttons.length) i = 0;
        i += delta;
        if (i < 0) i = buttons.length - 1;
        if (i >= buttons.length) i = 0;
        buttons[i].focus();
    }

    function buildKeyRow(values, buttons) {
        var row = document.createElement('div');
        var i;
        var value;
        var btn;
        row.className = 'key-row';
        for (i = 0; i < values.length; i += 1) {
            value = values[i];
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = value === 'retry' ? 'key key-retry' : 'key';
            btn.setAttribute('data-value', value);
            btn.textContent = KEY_LABELS[value] || value;
            btn.addEventListener('click', onPadClick);
            row.appendChild(btn);
            buttons.push(btn);
        }
        return row;
    }

    function buildKeypad() {
        var wrap = document.createElement('div');
        var buttons = [];
        var r;
        wrap.className = 'keypad';
        for (r = 0; r < KEYPAD.length; r += 1) wrap.appendChild(buildKeyRow(KEYPAD[r], buttons));
        state.buttons = buttons;
        return wrap;
    }

    function showRetry(message, manualOnly) {
        var root = shell.shellRoot();
        var box = document.createElement('div');
        var retryBtn;
        state.mode = 'retry';
        shell.removeClient();
        if (!state.draft) state.draft = state.lastGood || state.probeUrl || shell.DEFAULT_URL;
        root.className = 'shell';
        shell.clearNode(root);
        box.className = 'retry';
        shell.addLine(box, 'retry-title', 'Can\'t reach BombaFlix');
        shell.addLine(box, 'retry-text', message);
        if (state.storageFailed) shell.addLine(box, 'retry-text', 'This device could not store the address.');
        shell.addLine(box, 'url-field', state.draft).id = 'url-field';
        box.appendChild(buildKeypad());
        shell.addLine(box, 'countdown', manualOnly ? 'Press Retry to try again.' : '').id = 'countdown';
        root.appendChild(box);
        retryBtn = box.querySelector('.key-retry');
        if (retryBtn) retryBtn.focus();
        if (manualOnly) shell.stopRetryClock();
        else shell.startRetryClock();
        shell.setProbe();
    }

    // Returns the sequence number of the posted key, or 0 when nothing was sent.
    function sendKey(code) {
        var frame = state.iframe;
        var origin = state.clientOrigin;
        var seq = state.keySeq + 1;
        if (!frame || !frame.contentWindow || !state.clientReady || !isWebOrigin(origin)) return 0;
        try {
            frame.contentWindow.postMessage({ type: 'shell-key', keyCode: mapKey(code), seq: seq }, origin);
        } catch (err) {
            return 0;
        }
        state.keySeq = seq;
        return seq;
    }

    function forwardKey(code) {
        return sendKey(code) > 0;
    }

    function onBackAck(handled) {
        var pending = state.pendingBack;
        shell.clearPendingBack();
        if (handled) {
            state.lastBackAt = 0;
            return;
        }
        if (pending && pending.second) {
            state.lastBackAt = 0;
            exitApp();
            return;
        }
        state.lastBackAt = Date.now();
    }

    function onClientBack(event) {
        var now = Date.now();
        var second = false;
        if (event && event.preventDefault) event.preventDefault();
        if (state.pendingBack) {
            second = true;
            shell.clearPendingBack();
        } else if (state.lastBackAt && now - state.lastBackAt < BACK_DOUBLE_MS) {
            second = true;
        }
        state.pendingBack = {
            at: now,
            second: second,
            seq: sendKey(BACK_KEY),
            timer: setTimeout(function () { onBackAck(false); }, BACK_DOUBLE_MS)
        };
    }

    function onBack(event) {
        var now = Date.now();
        if (state.lastBackEventAt && now - state.lastBackEventAt < BACK_DEDUP_MS) {
            if (event && event.preventDefault) event.preventDefault();
            return;
        }
        state.lastBackEventAt = now;
        if (event && event.preventDefault) event.preventDefault();
        if (state.mode === 'retry') {
            exitApp();
        } else if (state.mode === 'probe' || !state.clientReady) {
            shell.cancelAttempt();
        } else {
            onClientBack(event);
        }
    }

    function onRetryKey(code, event) {
        var delta = ARROWS[code];
        if (delta) {
            event.preventDefault();
            moveFocus(delta);
            return;
        }
        if (code >= 48 && code <= 57) {
            event.preventDefault();
            handlePadValue(String(code - 48));
        }
    }

    function onKeyDown(event) {
        var code = event.keyCode;
        if (code === BACK_KEY) {
            if (event.repeat) event.preventDefault();
            else onBack(event);
            return;
        }
        if (state.mode === 'retry') {
            onRetryKey(code, event);
            return;
        }
        if (state.mode === 'client') forwardKey(code);
    }

    function onHwKey(event) {
        if (event && event.keyName === 'back') onBack(event);
    }

    function onMessage(event) {
        var data = event.data;
        var pending = state.pendingBack;
        if (!state.iframe || event.source !== state.iframe.contentWindow) return;
        if (!isWebOrigin(event.origin) || !data) return;
        if (data.type === 'shell-ready') {
            shell.onClientOrigin(event.origin);
            shell.onClientReady();
            return;
        }
        if (data.type !== 'shell-key-ack' || typeof data.handled !== 'boolean') return;
        if (event.origin !== state.clientOrigin) return;
        if (pending && pending.seq && data.seq === pending.seq) onBackAck(data.handled);
    }

    shell.showRetry = showRetry;
    shell.mapKey = mapKey;
    shell.forwardKey = forwardKey;
    shell.exitApp = exitApp;
    registerRemoteKeys();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('message', onMessage);
    document.addEventListener('tizenhwkey', onHwKey);
    shell.boot();
})();
