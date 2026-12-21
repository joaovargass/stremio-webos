(function () {
    var STORAGE_URL = 'cinder.serverUrl';
    var STORAGE_GOOD = 'cinder.lastGoodUrl';
    var PROBE_TIMEOUT_MS = 5000;
    var RETRY_EVERY_S = 5;
    var READY_TIMEOUT_MS = 20000;
    var READY_GROWTH_MAX = 3;
    var ALIVE_TIMEOUT_MS = 10000;
    var state = {
        mode: 'probe', url: '', draft: '', lastGood: '', probeUrl: '',
        retryLeft: RETRY_EVERY_S, lastBackAt: 0, lastBackEventAt: 0, buttons: [],
        retryTimer: null, readyTimer: null, iframe: null, clientReady: false,
        pendingBack: null, exitCount: 0, clientOrigin: '',
        probeGen: 0, keySeq: 0, notReady: 0, storageFailed: false
    };
    var shell = window.__twkShell || {};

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
        try { raw = localStorage.getItem(key); } catch (err) {
            state.storageFailed = true;
            return '';
        }
        if (raw == null || raw === '') return '';
        try { parsed = JSON.parse(raw); } catch (err) {
            return isAllowedUrl(raw) ? raw : '';
        }
        if (typeof parsed === 'string') return parsed;
        if (parsed && typeof parsed.url === 'string') return parsed.url;
        return '';
    }
    function writeStore(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (err) {
            state.storageFailed = true;
        }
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

    function setProbe() {
        window.__probe = {
            ready: true, mode: state.mode, url: state.probeUrl, draft: state.draft,
            lastGood: state.lastGood, clientReady: !!state.clientReady,
            retryRunning: !!state.retryTimer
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
        var node = document.getElementById('countdown');
        if (state.retryTimer) clearInterval(state.retryTimer);
        state.retryTimer = null;
        if (node) node.textContent = 'Press Retry to try again.';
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
                if (state.draft) state.probeUrl = state.draft;
                tryConnect();
                return;
            }
            paintCountdown();
        }, 1000);
    }

    function clearReadyTimer() {
        if (state.readyTimer) clearTimeout(state.readyTimer);
        state.readyTimer = null;
    }

    function readyTimeoutMs() {
        var value = shell.READY_TIMEOUT_MS;
        var base = typeof value === 'number' && value > 0 ? value : READY_TIMEOUT_MS;
        return base * Math.min(state.notReady + 1, READY_GROWTH_MAX);
    }

    // One watchdog covers both phases: the first ready (readyTimeoutMs) and, after it,
    // the liveness heartbeat (ALIVE_TIMEOUT_MS). Either expiring means the frame is gone.
    function armWatch(ms) {
        clearReadyTimer();
        state.readyTimer = setTimeout(onWatchTimeout, ms);
    }

    function onWatchTimeout() {
        var wasReady = state.clientReady;
        var url = state.url;
        if (state.mode !== 'client') return;
        removeClient();
        if (wasReady) {
            showRetrySafe('BombaFlix stopped answering at ' + url + '.', false);
            return;
        }
        state.notReady += 1;
        showRetrySafe('Server answered at ' + url + ' but BombaFlix did not finish loading.', false);
    }

    function showFrame() {
        var root = shellRoot();
        if (state.iframe) state.iframe.className = 'client';
        root.className = 'shell is-hidden';
    }

    // Trust comes only from the bridge in the frame that posts from the pinned origin.
    function onClientReady() {
        if (state.mode !== 'client' || !state.iframe) return;
        if (!state.clientReady) {
            state.clientReady = true;
            state.notReady = 0;
            showFrame();
            if (state.url) rememberGood(state.url);
        }
        armWatch(ALIVE_TIMEOUT_MS);
        setProbe();
    }

    function onClientAlive() {
        if (state.mode === 'client' && state.clientReady) armWatch(ALIVE_TIMEOUT_MS);
    }

    function clearPendingBack() {
        if (state.pendingBack && state.pendingBack.timer) clearTimeout(state.pendingBack.timer);
        state.pendingBack = null;
    }

    function removeClient() {
        clearReadyTimer();
        clearPendingBack();
        state.lastBackAt = 0;
        if (state.iframe && state.iframe.parentNode) {
            state.iframe.parentNode.removeChild(state.iframe);
        }
        state.iframe = null;
        state.clientReady = false;
        state.clientOrigin = '';
    }

    function originOf(url) {
        return new URL(url).origin;
    }

    function cancelAttempt() {
        state.probeGen += 1;
        removeClient();
        showRetrySafe('Connection cancelled.', true);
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

    // The shell keeps its "Connecting" line visible and the frame hidden until the first ready.
    function showClient(url) {
        var frame = document.createElement('iframe');
        stopRetryClock();
        state.mode = 'client';
        state.url = url;
        removeClient();
        state.clientOrigin = originOf(url);
        frame.className = 'client is-hidden';
        frame.setAttribute('title', 'BombaFlix');
        frame.setAttribute('allowfullscreen', 'true');
        frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen');
        frame.src = url;
        document.body.appendChild(frame);
        state.iframe = frame;
        armWatch(readyTimeoutMs());
        setProbe();
    }

    function rememberGood(url) {
        writeStore(STORAGE_URL, url);
        writeStore(STORAGE_GOOD, url);
        state.lastGood = url;
        state.url = url;
        state.probeUrl = url;
        state.draft = url;
    }

    function showRetrySafe(message, manualOnly) {
        if (typeof shell.showRetry === 'function') shell.showRetry(message, manualOnly);
    }

    function tryConnect() {
        var url = state.probeUrl;
        var gen = state.probeGen + 1;
        state.probeGen = gen;
        stopRetryClock();
        if (!isAllowedUrl(url)) {
            showRetrySafe('That address is not a valid http or https URL.', true);
            return;
        }
        showConnecting(url);
        // An HTTP answer only proves the port is open (no-cors hides the status); success is the bridge's ready.
        probeUrl(url, PROBE_TIMEOUT_MS).then(function (reachable) {
            if (gen !== state.probeGen) return;
            if (reachable) {
                showClient(url);
                return;
            }
            showRetrySafe('No answer from ' + url);
        });
    }

    function submitUrl(url) {
        state.draft = url;
        state.probeUrl = url;
        tryConnect();
    }

    function configuredUrl() {
        var stored = readStore(STORAGE_URL);
        var good = readStore(STORAGE_GOOD);
        state.lastGood = isAllowedUrl(good) ? good : '';
        if (isAllowedUrl(stored)) return stored;
        return state.lastGood;
    }

    function boot() {
        var url = configuredUrl();
        if (!url) {
            state.probeUrl = '';
            state.draft = '';
            state.url = '';
            setProbe();
            showRetrySafe('Enter the home server address.', true);
            return;
        }
        state.probeUrl = url;
        state.draft = url;
        state.url = url;
        setProbe();
        tryConnect();
    }

    shell.state = state;
    shell.RETRY_EVERY_S = RETRY_EVERY_S;
    shell.READY_TIMEOUT_MS = READY_TIMEOUT_MS;
    shell.onClientReady = onClientReady;
    shell.onClientAlive = onClientAlive;
    shell.cancelAttempt = cancelAttempt;
    shell.clearPendingBack = clearPendingBack;
    shell.shellRoot = shellRoot;
    shell.clearNode = clearNode;
    shell.addLine = addLine;
    shell.setProbe = setProbe;
    shell.removeClient = removeClient;
    shell.paintDraft = paintDraft;
    shell.stopRetryClock = stopRetryClock;
    shell.startRetryClock = startRetryClock;
    shell.tryConnect = tryConnect;
    shell.submit = submitUrl;
    shell.validate = isAllowedUrl;
    shell.boot = boot;
    shell.mode = function () { return state.mode; };
    shell.url = function () { return state.url; };
    shell.draft = function () { return state.draft; };
    window.__twkShell = shell;
})();
