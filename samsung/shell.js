(function () {
    var STORAGE_URL = 'cinder.serverUrl';
    var STORAGE_GOOD = 'cinder.lastGoodUrl';
    var DEFAULT_URL = 'http://127.0.0.1:8090/';
    var PROBE_TIMEOUT_MS = 5000;
    var RETRY_EVERY_S = 5;
    var BACK_DOUBLE_MS = 2000;
    var BACK_KEY = 10009;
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
    var state = {
        mode: 'probe', url: '', draft: '', lastGood: '', probeUrl: '',
        retryLeft: RETRY_EVERY_S, lastBackAt: 0, buttons: [], retryTimer: null, iframe: null
    };

    function copyInit(init) {
        var out = {};
        var key;
        if (!init) return out;
        for (key in init) {
            if (Object.prototype.hasOwnProperty.call(init, key)) out[key] = init[key];
        }
        return out;
    }
    function isAllowedUrl(raw) {
        var parsed;
        if (!raw || typeof raw !== 'string') return false;
        try { parsed = new URL(raw); } catch (err) { return false; }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        if (parsed.username || parsed.password) return false;
        return !!parsed.hostname;
    }
    function readStore(key) {
        var raw;
        var parsed;
        try { raw = localStorage.getItem(key); } catch (err) { return ''; }
        if (raw == null || raw === '') return '';
        try { parsed = JSON.parse(raw); } catch (err) {
            return isAllowedUrl(raw) ? raw : '';
        }
        if (typeof parsed === 'string') return parsed;
        if (parsed && typeof parsed.url === 'string') return parsed.url;
        return '';
    }
    function writeStore(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) { return; }
    }
    function fetchWithTimeout(target, init, timeoutMs) {
        var ms = timeoutMs || PROBE_TIMEOUT_MS;
        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var options = copyInit(init);
        var pending;
        var timer;
        if (controller) options.signal = controller.signal;
        timer = setTimeout(function () { if (controller) controller.abort(); }, ms);
        pending = fetch(target, options);
        if (!controller) {
            pending = Promise.race([
                pending,
                new Promise(function (_resolve, reject) {
                    setTimeout(function () { reject(new Error('timeout')); }, ms);
                })
            ]);
        }
        function clearTimer(value) {
            clearTimeout(timer);
            return value;
        }
        return pending.then(clearTimer, function (err) {
            clearTimeout(timer);
            throw err;
        });
    }

    function probeUrl(url, timeoutMs) {
        var init = {};
        init.mode = 'no-cors';
        init.cache = 'no-store';
        return fetchWithTimeout(url, init, timeoutMs).then(function () {
            return true;
        }, function () {
            return false;
        });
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
        try {
            if (!window.tizen || !window.tizen.application) return;
            if (typeof window.tizen.application.getCurrentApplication !== 'function') return;
            app = window.tizen.application.getCurrentApplication();
            if (app && typeof app.exit === 'function') app.exit();
        } catch (err) {
            return;
        }
    }

    function setProbe() {
        window.__probe = {
            ready: true, mode: state.mode, url: state.probeUrl, draft: state.draft
        };
    }

    function shellRoot() {
        return document.getElementById('shell');
    }
    function clearNode(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }
    function addLine(parent, className, text) {
        var line = parent.appendChild(document.createElement('div'));
        line.className = className;
        line.textContent = text;
        return line;
    }

    function stopRetryClock() {
        if (state.retryTimer) clearInterval(state.retryTimer);
        state.retryTimer = null;
    }

    function paintCountdown() {
        var node = document.getElementById('countdown');
        if (!node) return;
        node.textContent = 'Retrying in ' + state.retryLeft + 's';
    }

    function startRetryClock() {
        stopRetryClock();
        state.retryLeft = RETRY_EVERY_S;
        paintCountdown();
        state.retryTimer = setInterval(function () {
            state.retryLeft -= 1;
            if (state.retryLeft <= 0) {
                tryConnect();
                return;
            }
            paintCountdown();
        }, 1000);
    }

    function removeClient() {
        if (state.iframe && state.iframe.parentNode) {
            state.iframe.parentNode.removeChild(state.iframe);
        }
        state.iframe = null;
    }

    function showConnecting(url) {
        var root = shellRoot();
        state.mode = 'probe';
        removeClient();
        root.className = 'shell';
        clearNode(root);
        addLine(root, 'status', 'Connecting to ' + url + '…');
        setProbe();
    }

    function paintDraft() {
        var field = document.getElementById('url-field');
        if (field) field.textContent = state.draft;
        setProbe();
    }

    function handlePadValue(value) {
        if (value === 'del') {
            state.draft = state.draft.slice(0, -1);
            paintDraft();
            return;
        }
        if (value === 'clear') {
            state.draft = '';
            paintDraft();
            return;
        }
        if (value === 'retry') {
            state.probeUrl = state.draft;
            tryConnect();
            return;
        }
        if (value === 'http') {
            if (state.draft.indexOf('http://') !== 0 && state.draft.indexOf('https://') !== 0) {
                state.draft = 'http://' + state.draft;
            }
            paintDraft();
            return;
        }
        state.draft += value;
        paintDraft();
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

    function showRetry(message) {
        var root = shellRoot();
        var box = document.createElement('div');
        var retryBtn;
        state.mode = 'retry';
        removeClient();
        if (!state.draft) state.draft = state.lastGood || state.probeUrl || DEFAULT_URL;
        root.className = 'shell';
        clearNode(root);
        box.className = 'retry';
        addLine(box, 'retry-title', 'Can\'t reach Cinder');
        addLine(box, 'retry-text', message);
        addLine(box, 'url-field', state.draft).id = 'url-field';
        box.appendChild(buildKeypad());
        addLine(box, 'countdown', '').id = 'countdown';
        root.appendChild(box);
        retryBtn = box.querySelector('.key-retry');
        if (retryBtn) retryBtn.focus();
        setProbe();
        startRetryClock();
    }

    function showClient(url) {
        var frame = document.createElement('iframe');
        var root = shellRoot();
        stopRetryClock();
        state.mode = 'client';
        state.url = url;
        removeClient();
        root.className = 'shell is-hidden';
        clearNode(root);
        frame.className = 'client';
        frame.setAttribute('title', 'Cinder');
        frame.setAttribute('allowfullscreen', 'true');
        frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen');
        frame.src = url;
        document.body.appendChild(frame);
        state.iframe = frame;
        setProbe();
    }

    function onBack(event) {
        var now;
        if (state.mode !== 'client') {
            if (event && event.preventDefault) event.preventDefault();
            exitApp();
            return;
        }
        now = Date.now();
        if (state.lastBackAt && now - state.lastBackAt < BACK_DOUBLE_MS) {
            if (event && event.preventDefault) event.preventDefault();
            state.lastBackAt = 0;
            exitApp();
            return;
        }
        state.lastBackAt = now;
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
            onBack(event);
            return;
        }
        if (state.mode === 'retry') onRetryKey(code, event);
    }

    function onHwKey(event) {
        if (event && event.keyName === 'back') onBack(event);
    }
    function rememberGood(url) {
        writeStore(STORAGE_URL, url);
        writeStore(STORAGE_GOOD, url);
        state.lastGood = url;
        state.url = url;
        state.probeUrl = url;
        state.draft = url;
    }

    function tryConnect() {
        var url = state.probeUrl;
        stopRetryClock();
        if (!isAllowedUrl(url)) {
            showRetry('That address is not a valid http or https URL.');
            return;
        }
        showConnecting(url);
        probeUrl(url, PROBE_TIMEOUT_MS).then(function (ok) {
            if (ok) {
                rememberGood(url);
                showClient(url);
                return;
            }
            showRetry('Can\'t reach Cinder at ' + url);
        });
    }

    function submitUrl(url) {
        state.draft = url;
        state.probeUrl = url;
        tryConnect();
    }

    function boot() {
        var stored = readStore(STORAGE_URL);
        var good = readStore(STORAGE_GOOD);
        registerRemoteKeys();
        window.addEventListener('keydown', onKeyDown);
        document.addEventListener('tizenhwkey', onHwKey);
        state.lastGood = isAllowedUrl(good) ? good : '';
        state.probeUrl = isAllowedUrl(stored) ? stored : (state.lastGood || DEFAULT_URL);
        state.draft = state.lastGood || state.probeUrl;
        state.url = state.probeUrl;
        window.__cinderShell = {
            mode: function () { return state.mode; },
            url: function () { return state.url; },
            draft: function () { return state.draft; },
            validate: isAllowedUrl,
            submit: submitUrl
        };
        setProbe();
        tryConnect();
    }
    boot();
})();
