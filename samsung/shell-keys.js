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

    function focusIndex() {
        var buttons = state.buttons;
        var i;
        for (i = 0; i < buttons.length; i += 1) {
            if (buttons[i] === document.activeElement) return i;
        }
        return -1;
    }

    // Vertical moves (three columns) stop at the grid edge; horizontal moves wrap.
    // Focus outside the keypad (lost focus) restarts from Retry.
    function moveFocus(delta) {
        var buttons = state.buttons;
        var i = focusIndex();
        var next;
        if (!buttons.length) return;
        if (i < 0) {
            buttons.forEach(function (btn, idx) {
                if (btn.getAttribute('data-value') === 'retry') i = idx;
            });
            buttons[Math.max(i, 0)].focus();
            return;
        }
        next = i + delta;
        if (Math.abs(delta) === 3) {
            if (next < 0 || next >= buttons.length) return;
        } else {
            next = (next + buttons.length) % buttons.length;
        }
        buttons[next].focus();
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

    // phase: 'down' (keydown), 'up' (keyup) or 'tap' (keydown and keyup, used for Back).
    // Returns the sequence number of the posted key, or 0 when nothing was sent.
    function sendKey(code, phase, repeat) {
        var frame = state.iframe;
        var seq = state.keySeq + 1;
        if (!frame || !frame.contentWindow || !state.clientReady || !state.clientOrigin) return 0;
        try {
            frame.contentWindow.postMessage({
                type: 'shell-key', keyCode: mapKey(code), seq: seq, phase: phase, repeat: !!repeat
            }, state.clientOrigin);
        } catch (err) {
            return 0;
        }
        state.keySeq = seq;
        return seq;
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
        // The double-Back window starts at the user's press, not at the acknowledgement.
        state.lastBackAt = pending ? pending.at : 0;
    }

    // A second press never reaches the app: while the first is pending it only marks the exit,
    // and inside the window after an unhandled first press it exits at once.
    function onClientBack(event) {
        var now = Date.now();
        if (event && event.preventDefault) event.preventDefault();
        if (state.pendingBack) {
            state.pendingBack.second = true;
            return;
        }
        if (state.lastBackAt && now - state.lastBackAt < BACK_DOUBLE_MS) {
            state.lastBackAt = 0;
            exitApp();
            return;
        }
        state.pendingBack = {
            at: now,
            second: false,
            seq: sendKey(BACK_KEY, 'tap'),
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
            // Any remote key shows the viewer is present, so the countdown stops
            if (state.retryTimer) shell.stopRetryClock();
            onRetryKey(code, event);
            return;
        }
        if (state.mode === 'client') sendKey(code, 'down', event.repeat);
    }

    // Back is sent as one tap from onClientBack, so keyup is forwarded only for other keys.
    function onKeyUp(event) {
        var code = event.keyCode;
        if (state.mode !== 'client' || code === BACK_KEY) return;
        sendKey(code, 'up', false);
    }

    function onHwKey(event) {
        if (event && event.keyName === 'back') onBack(event);
    }

    // Only the frame window and the origin pinned from the configured URL are trusted.
    function onMessage(event) {
        var data = event.data;
        var pending = state.pendingBack;
        if (!state.iframe || event.source !== state.iframe.contentWindow) return;
        if (!data || event.origin !== state.clientOrigin) return;
        if (data.type === 'shell-ready') {
            shell.onClientReady();
            return;
        }
        if (data.type === 'shell-alive') {
            shell.onClientAlive();
            return;
        }
        if (data.type !== 'shell-key-ack' || typeof data.handled !== 'boolean') return;
        if (pending && pending.seq && data.seq === pending.seq) onBackAck(data.handled);
    }

    shell.showRetry = showRetry;
    shell.mapKey = mapKey;
    shell.exitApp = exitApp;
    registerRemoteKeys();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('message', onMessage);
    document.addEventListener('tizenhwkey', onHwKey);
    shell.boot();
})();
