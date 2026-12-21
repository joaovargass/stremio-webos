// LAN device pairing for /__tweaks on non-loopback Theater origins (home server, PWA).
// Loopback TV simulation does nothing: no token storage, no keypad, no Authorization header.
(function () {
    var STORAGE_KEY = 'twk.lanDevice';
    var PANEL = 'lanPair';
    var KEYS = { left: 37, up: 38, right: 39, down: 40, enter: 13, back: 461, escape: 27 };
    var DIGIT_START = 48;
    var DIGIT_END = 57;
    var TOKEN_PATHS = {
        '/__tweaks/status': true,
        '/__tweaks/route': true,
        '/__tweaks/warm': true,
        '/__tweaks/mirror': true,
        '/__tweaks/forget': true,
        '/__tweaks/subsync': true,
        '/__tweaks/embedsubs': true,
        '/__tweaks/ai': true,
        '/__tweaks/overrides': true,
        '/__tweaks/lan-pair/revoke': true
    };
    var shared;
    var element;
    var digitsNeeded = (((window.STREMIO_TWEAKS || {}).servers || {}).secureLink || {}).pairCodeDigits || 10;
    var keypadLayout = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'del', '0', 'ok'];
    var keypadCols = 3;
    var view = null;
    var codeLine = null;
    var keyNodes = [];
    var keyFocus = 0;
    var code = '';
    var shown = false;
    var keyHandler = null;
    var claimSeq = 0;
    var claimBusy = false;
    var bootTries = 0;
    var BOOT_RETRY_MS = 200;
    var BOOT_TRIES_MAX = 50;

    function loopbackPage() {
        var host = location.hostname;
        return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
    }

    function readToken() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY) || '';
            return /^[0-9a-f]{64}$/.test(raw) ? raw : '';
        } catch (_e) {
            return '';
        }
    }

    function writeToken(token) {
        if (!/^[0-9a-f]{64}$/.test(token)) return false;
        try {
            localStorage.setItem(STORAGE_KEY, token);
            return readToken() === token;
        } catch (_e) {
            shared.logStorageWriteFailure();
            return false;
        }
    }

    function parseSameOrigin(target) {
        var text = String(target == null ? '' : target);
        if (!text) return null;
        try {
            var parsed = new URL(text, location.href);
            if (parsed.origin !== location.origin) return null;
            return parsed;
        } catch (_e) {
            return null;
        }
    }

    function authorizedTweaksUrl(target) {
        var parsed = parseSameOrigin(target);
        if (!parsed || parsed.username || parsed.password || !TOKEN_PATHS[parsed.pathname]) return false;
        if (parsed.pathname === '/__tweaks/status' && parsed.searchParams.has('health')) return false;
        return true;
    }

    function callerHasAuth(init) {
        return init && init.headers && new Headers(init.headers).has('Authorization');
    }

    function tokenForTarget(target, init) {
        if (loopbackPage() || callerHasAuth(init) || !authorizedTweaksUrl(target)) return '';
        return readToken();
    }

    function attachPairHeader(target, options) {
        // Mutating /__tweaks calls with no Origin need this header; a cross-site form cannot set it.
        if (!options) return;
        var method = String(options.method || 'GET').toUpperCase();
        if (method === 'GET' || method === 'HEAD') return;
        if (String(target || '').indexOf('/__tweaks') === -1) return;
        var headers = new Headers(options.headers || {});
        headers.set('X-Lan-Pair', '1');
        options.headers = headers;
    }

    function attachToken(target, options) {
        attachPairHeader(target, options);
        if (!options) return;
        var token = tokenForTarget(target, options);
        if (!token) return;
        var headers = new Headers(options.headers);
        headers.set('Authorization', 'Bearer ' + token);
        options.headers = headers;
    }

    function deviceName() {
        var host = location.hostname || 'device';
        return String(host).slice(0, 80);
    }

    function maskCode(value) {
        return value.replace(/./g, '\u2022');
    }

    function paintKeypad() {
        if (!view) return;
        codeLine.textContent = code.length ? maskCode(code) : t('lanPair.placeholder');
        keyNodes.forEach(function (node, i) {
            node.classList.toggle('twk-focus', i === keyFocus);
        });
        if (shown && view.root.classList.contains('twk-visible') && keyNodes[keyFocus]) {
            keyNodes[keyFocus].focus();
        }
    }

    function t(key, vars) {
        return window.__twkI18n.t(key, vars);
    }

    function closeKeypad() {
        if (!shown) return;
        claimSeq++;
        claimBusy = false;
        code = '';
        shown = false;
        if (keyHandler) {
            window.removeEventListener('keydown', keyHandler, true);
            keyHandler = null;
        }
        view.hide();
    }

    function openKeypad() {
        if (loopbackPage()) return;
        if (!view) buildKeypad();
        if (shown) {
            paintKeypad();
            return;
        }
        code = '';
        keyFocus = 0;
        shown = true;
        view.label(t('lanPair.title'), t('lanPair.tag'));
        paintKeypad();
        view.show(false, function () {
            paintKeypad();
        });
        keyHandler = onKeypadKey;
        window.addEventListener('keydown', keyHandler, true);
    }

    function onKeypadKey(event) {
        // Only while the keypad is the top panel; Back closes it even when a text field elsewhere has the focus
        if (!shown || window.__twkPanels.current() !== PANEL) return;
        var codeKey = event.keyCode;
        if (KEYS.back === codeKey || KEYS.escape === codeKey) {
            event.preventDefault();
            event.stopImmediatePropagation();
            closeKeypad();
            return;
        }
        if (shared.isTextField(document.activeElement)) return;
        if (codeKey >= DIGIT_START && codeKey <= DIGIT_END) {
            event.preventDefault();
            event.stopImmediatePropagation();
            appendDigit(String.fromCharCode(codeKey));
            return;
        }
        if (KEYS.left === codeKey) return moveKey(-1, 0, event);
        if (KEYS.right === codeKey) return moveKey(1, 0, event);
        if (KEYS.up === codeKey) return moveKey(0, -1, event);
        if (KEYS.down === codeKey) return moveKey(0, 1, event);
        if (KEYS.enter === codeKey) return pressKey(event);
    }

    function moveKey(dx, dy, event) {
        event.preventDefault();
        event.stopImmediatePropagation();
        var row = Math.floor(keyFocus / keypadCols);
        var col = keyFocus % keypadCols;
        col = Math.max(0, Math.min(keypadCols - 1, col + dx));
        row = Math.max(0, Math.min(Math.ceil(keypadLayout.length / keypadCols) - 1, row + dy));
        keyFocus = Math.min(keypadLayout.length - 1, row * keypadCols + col);
        paintKeypad();
    }

    function appendDigit(digit) {
        if (code.length >= digitsNeeded) return;
        code += digit;
        paintKeypad();
        if (code.length === digitsNeeded) submitClaim();
    }

    function pressKey(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
        var label = keypadLayout[keyFocus];
        if (label === 'del') {
            code = code.slice(0, -1);
            paintKeypad();
            return;
        }
        if (label === 'ok') {
            if (code.length === digitsNeeded) submitClaim();
            return;
        }
        appendDigit(label);
    }

    function failClaim(seq) {
        if (seq !== claimSeq) return;
        claimBusy = false;
        shared.notify(t('lanPair.fail'), 4000);
        code = '';
        paintKeypad();
    }

    function acceptClaim(seq, token) {
        if (seq !== claimSeq) return;
        if (!writeToken(token)) {
            failClaim(seq);
            return;
        }
        claimBusy = false;
        closeKeypad();
        shared.notify(t('lanPair.done'), 4000);
        if (window.__twkSendServiceOverrides) window.__twkSendServiceOverrides();
    }

    function submitClaim() {
        if (code.length !== digitsNeeded || claimBusy) return;
        claimBusy = true;
        var seq = ++claimSeq;
        claim(code, deviceName()).then(function (response) {
            if (!response || !response.ok) {
                failClaim(seq);
                return null;
            }
            return response.json();
        }).then(function (body) {
            var token = body && typeof body.token === 'string' ? body.token.toLowerCase() : '';
            if (seq !== claimSeq || !claimBusy) return keepLateToken(token);
            acceptClaim(seq, token);
        }).catch(function () {
            failClaim(seq);
        });
    }

    function keepLateToken(token) {
        // The server has already created this device when a claim answers after the keypad closed: keep its token
        // unless a token is stored, so the device is not left as a phantom entry on the TV
        if (!token || readToken()) return;
        if (!writeToken(token)) return;
        if (window.__twkSendServiceOverrides) window.__twkSendServiceOverrides();
    }

    function claim(pairCode, name) {
        return shared.fetchWithTimeout('/__tweaks/lan-pair/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: pairCode, name: name })
        });
    }

    function onForbidden(target, response, sentToken) {
        // A 403 has several causes (transport gates, the pairing lock, a revoked token) and the answer does not say which,
        // so the stored token is kept: a still-valid device keeps working, and a claim that succeeds replaces the token
        if (!sentToken) return;
        if (loopbackPage() || !response || response.status !== 403) return;
        if (!authorizedTweaksUrl(target)) return;
        if (readToken() !== sentToken) return;
        openKeypad();
    }

    function wrapFetch() {
        var ref = window.__twkShared;
        if (!ref || typeof ref.fetchWithTimeout !== 'function') return;
        var base = ref.fetchWithTimeout;
        ref.fetchWithTimeout = function (target, init, timeoutMs) {
            var sent = tokenForTarget(target, init);
            return base.call(ref, target, init, timeoutMs).then(function (response) {
                onForbidden(target, response, sent);
                return response;
            });
        };
    }

    function buildKeypad() {
        view = shared.frame(PANEL, 'twk-lan-pair', closeKeypad);
        var hint = view.root.appendChild(element('p', 'twk-lan-pair-hint'));
        hint.textContent = t('lanPair.hint');
        codeLine = view.root.appendChild(element('div', 'twk-lan-pair-code'));
        var grid = view.root.appendChild(element('div', 'twk-nf-keys twk-lan-pair-keys'));
        keypadLayout.forEach(function (label, i) {
            var text = label === 'del' ? t('lanPair.delete') : label === 'ok' ? t('lanPair.submit') : label;
            var node = grid.appendChild(element('button', 'twk-nf-key', text));
            node.type = 'button';
            node.tabIndex = -1;
            if (label !== 'del' && label !== 'ok') {
                node.setAttribute('data-twk-secret', '1');
                node.setAttribute('aria-label', 'pairing key');
            }
            node.addEventListener('click', function (event) {
                event.stopPropagation();
                keyFocus = i;
                pressKey(event);
            });
            keyNodes.push(node);
        });
    }

    function boot() {
        shared = window.__twkShared;
        if (!shared || !window.__twkI18n) return false;
        element = shared.element;
        if (loopbackPage()) {
            window.__twkLanPair = { attachToken: attachPairHeader };
            return true;
        }
        window.__twkLanPair = {
            attachToken: attachToken,
            claim: claim,
            show: openKeypad,
            overridesStatus: function (status, sentToken) {
                if (status === 403) onForbidden('/__tweaks/overrides', { status: 403 }, sentToken || '');
            }
        };
        wrapFetch();
        if (!readToken()) openKeypad();
        else shared.fetchWithTimeout('/__tweaks/status', {}).catch(function () {});
        return true;
    }

    function scheduleBoot() {
        // Waits for the shared helpers and the translations; a bounded retry keeps a missing script from pinning a TV core
        if (boot()) return;
        bootTries++;
        if (bootTries >= BOOT_TRIES_MAX) return;
        setTimeout(scheduleBoot, BOOT_RETRY_MS);
    }

    scheduleBoot();
})();
