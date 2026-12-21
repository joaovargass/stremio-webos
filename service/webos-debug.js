// On-screen debug log: what the tweaks, the service, the remote and the router did, one readable line each
// (time, level, area, sentence), in a corner box that never takes focus or clicks and steps aside while a panel
// is open. The detail setting picks how much shows: "essential" (warnings and errors), "detailed" (plus what the
// tweaks did) or "everything" (plus every server request, key press and the code behind each route change).
// The compact corner box follows "debug.overlay"; the full reader remains available from settings.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).debug || {};
    var shared = window.__twkShared;
    var DETAIL = { essential: 0, detailed: 1, everything: 2 };
    var WIDTHS = ['narrow', 'wide', 'full'];
    var POSITIONS = ['bottomLeft', 'topLeft', 'topRight', 'bottomRight'];
    var LEVEL_RANK = { error: 0, warn: 0, action: 0, info: 1, verbose: 2 };
    var LEVEL_LABEL = { error: 'ERROR', warn: 'WARN', action: 'ACTION', info: 'INFO', verbose: 'MORE' };
    var LEVEL_TONE = { error: 'twk-bad', warn: 'twk-warn', action: 'twk-good', info: '', verbose: 'twk-faint' };
    var KEY_NAMES = { 13: 'OK', 37: 'Left', 38: 'Up', 39: 'Right', 40: 'Down', 461: 'Back', 27: 'Esc', 403: 'Red', 404: 'Green', 405: 'Yellow', 406: 'Blue', 415: 'Play', 19: 'Pause', 413: 'Stop', 417: 'Forward', 412: 'Rewind' };
    var SCREENS = [[/^#\/player/, 'Player'], [/^#\/detail\/series\/[^/]+\/[^/]+/, 'Episode'], [/^#\/detail/, 'Title page'], [/^#\/discover/, 'Discover'], [/^#\/library/, 'Library'], [/^#\/search/, 'Search'], [/^#\/settings/, 'Stremio settings'], [/^#\/addons/, 'Addons'], [/^#\/login/, 'Login'], [/^#\/?(home)?$/, 'Home']];
    var CAUSES = [[/webos-doctor/, 'the playback doctor'], [/webos-sources/, 'the source picker'], [/webos-subs/, 'the subtitle tweak'], [/webos-settings/, 'the tweak settings'], [/login\.chunk/, 'the login screen'], [/<anonymous>/, 'a script outside the app']];
    var ring = config.ring || {};
    var RING_LIMITS = [
        ring.important == null ? 200 : ring.important,
        ring.normal == null ? 300 : ring.normal,
        ring.verbose == null ? 400 : ring.verbose
    ];
    var detailName = DETAIL[config.detail] !== undefined ? config.detail : 'detailed';
    var detail = DETAIL[detailName];
    var lines = [];
    var held = [0, 0, 0];
    var box = null;
    var serviceSeq = 0;
    var pendingActivation = null;
    var pending = false;
    var pollTimer = 0;

    function rankOf(line) {
        // Detail rank of a line's level; an unknown level counts as the most detailed
        return LEVEL_RANK[line.level] === undefined ? DETAIL.everything : LEVEL_RANK[line.level];
    }

    function add(area, level, text, at, raw) {
        // Keep every line for test scripts; repaint on the next frame only when this one is shown at the current detail
        var line = { source: area, level: level, text: safeText(text), at: at || Date.now() };
        if (raw) line.raw = safeText(raw);
        var rank = rankOf(line);
        lines.push(line);
        // Each level has its own share of the ring, so a burst of detail lines never drops a warning
        if (++held[rank] > RING_LIMITS[rank]) {
            var idx = lines.findIndex(function (old) { return rankOf(old) === rank; });
            if (idx >= 0) {
                lines.splice(idx, 1);
                held[rank]--;
            } else {
                held = [0, 0, 0];
                lines.forEach(function (old) { held[rankOf(old)]++; });
            }
        }
        window.dispatchEvent(new CustomEvent('twk-debug-line', { detail: line }));
        if (!shows(line) || pending) return;
        pending = true;
        requestAnimationFrame(paint);
    }

    function safeText(text) {
        // Credentials and personal data never reach the log, the same rules the service applies to its own lines
        return String(text)
            .replace(/\b(https?:\/\/)([^/\s?#@]+(?::[^/@\s?#]*)?@)/gi, '$1[REDACTED]@')
            .replace(
                /([?&](?:access_token|token|key|auth|password|profile|sessionToken|from|api[_-]?key|apikey|code|sig|signature|secret|session|refresh_token)=)[^&\s#]+/gi,
                '$1[REDACTED]'
            )
            .replace(/\bBearer\s+[^\s]+/gi, 'Bearer [REDACTED]')
            .replace(/\bAuthorization:\s*Basic\s+\S+/gi, 'Authorization: Basic [REDACTED]')
            .replace(/\bCookie:\s*[^\n]+/gi, 'Cookie: [REDACTED]')
            .replace(/"((?:token|password|secret|api[_-]?key|refresh_token|access_token))"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
            .replace(/"code"\s*:\s*"\d{4,}"/gi, '"code":"[REDACTED]"')
            .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]');
    }

    function isSecretControl(node) {
        // Pairing keys, password fields, and anything marked secret never contribute their value to a log line
        if (!node || !node.matches) return false;
        if (node.matches('input[type="password"],[data-twk-secret]')) return true;
        return !!(node.closest && node.closest('[data-twk-secret],.twk-lan-pair-keys'));
    }

    function secretControlName(node, panelName) {
        var suffix = panelName ? ' (' + panelName + ')' : '';
        if (node.matches && node.matches('input[type="password"]')) return 'password field' + suffix;
        return 'pairing key' + suffix;
    }

    function keyName(code, secret) {
        // Named remote keys stay; a typed character on a secret control is only "typed key"
        if (secret && KEY_NAMES[code] === undefined) return 'typed key';
        return KEY_NAMES[code] || 'key ' + code;
    }

    function controlLabel(node) {
        // The name of the control a key or click reached: its label, else its text, else its navigation id
        var current = node;
        while (current && current !== document.body) {
            if (current.matches && current.matches('button,a,[role="button"],[role="link"],input,select,[data-nav-id],[nav-id],.twk-item')) {
                var panel = current.closest && current.closest('.twk-panel');
                var panelName = panel && panel.getAttribute('aria-label');
                if (isSecretControl(current)) return secretControlName(current, panelName);
                var label = current.getAttribute('aria-label') || current.getAttribute('title') || current.getAttribute('data-testid') || current.id;
                if (!label && current.matches('button,a,[role="button"],[role="link"],.twk-item')) label = current.textContent;
                if (!label && current.hasAttribute('nav-id')) label = 'control ' + current.getAttribute('nav-id');
                label = safeText(label || current.tagName.toLowerCase()).replace(/\s+/g, ' ').trim();
                return (label.slice(0, 100) || current.tagName.toLowerCase()) + (panelName ? ' (' + panelName + ')' : '');
            }
            current = current.parentElement;
        }
        return '';
    }

    function shows(line, name) {
        // A line shows when its level ranks within the chosen detail
        return rankOf(line) <= (DETAIL[name] === undefined ? detail : DETAIL[name]);
    }

    function row(line, withRaw) {
        // One log line in fixed columns: dim time, level tag in its tone, dim area, then the sentence
        var node = shared.element('div', 'twk-log-row');
        node.appendChild(shared.element('span', 'twk-log-time', shared.timeOfDay(line.at)));
        node.appendChild(shared.element('span', 'twk-tag twk-tag-s ' + (LEVEL_TONE[line.level] || LEVEL_TONE.verbose), LEVEL_LABEL[line.level] || String(line.level || LEVEL_LABEL.verbose)));
        node.appendChild(shared.element('span', 'twk-log-area', String(line.source || '')));
        var text = node.appendChild(shared.element('span', 'twk-log-text', String(line.text || '')));
        // The full reader also shows the original server trace under its sentence
        if (withRaw && line.raw) text.appendChild(shared.element('span', 'twk-log-raw', line.raw));
        return node;
    }

    function visibleLines() {
        // The newest lines allowed by the detail setting, in time order: service lines arrive a moment after they happened
        return lines.filter(function (line) { return shows(line); })
            .map(function (line, i) { return { line: line, i: i }; })
            .sort(function (a, b) { return a.line.at - b.line.at || a.i - b.i; })
            .slice(-(config.lines > 0 ? config.lines : 10))
            .map(function (entry) { return entry.line; });
    }

    function paint() {
        // Redraw the corner card with the newest visible lines; it fades out by itself while a panel is open
        pending = false;
        if (!config.overlay) return;
        if (!box) {
            if (!document.body) return;
            box = document.body.appendChild(shared.element('div'));
        }
        // Width and corner follow the settings, which can change them while the card is shown
        box.className = 'twk-debug twk-debug-' + (WIDTHS.indexOf(config.width) !== -1 ? config.width : 'wide') + ' twk-debug-' + (POSITIONS.indexOf(config.position) !== -1 ? config.position : 'bottomLeft');
        box.textContent = '';
        visibleLines().forEach(function (line) { box.appendChild(row(line)); });
    }

    function describe(value) {
        // Objects read as their content, never as [object Object]; circular ones fall back to their type
        if (value instanceof Error) return value.name + ': ' + value.message;
        if (!value || typeof value !== 'object') return String(value);
        try { return JSON.stringify(value); } catch (_e) { return Object.prototype.toString.call(value); }
    }

    function pageLine(level, text) {
        // Tweak lines start with their area in brackets; a deliberately cancelled request is routine, not an error
        var match = /^\[([a-z-]+)\]\s*/i.exec(text);
        var area = match ? match[1] : 'page';
        var body = match ? text.slice(match[0].length) : text;
        if (/AbortError|aborted a request/.test(body) && level === 'error') level = 'verbose';
        add(area, level === 'log' ? 'info' : level, body);
    }

    function wrapConsole() {
        // Tweak logs start with a [tag]; errors from anywhere are kept too
        ['info', 'log', 'warn', 'error'].forEach(function (level) {
            var original = console[level].bind(console);
            console[level] = function () {
                var text = Array.prototype.map.call(arguments, describe).join(' ');
                if (level === 'error' || text.charAt(0) === '[') pageLine(level, text);
                original.apply(null, arguments);
            };
        });
    }

    function serviceLine(line) {
        // The service names the area and the level of every line it keeps
        add(line.area, line.level === 'log' ? 'info' : line.level, line.text, line.at, line.raw);
    }

    function pollDelay() {
        // Fast while the overlay or the reader is open; slow (or skip the fetch) when both are hidden
        var fast = config.pollMs > 0 ? config.pollMs : 1000;
        if (config.overlay) return fast;
        if (window.__twkLogView && window.__twkLogView.isOpen()) return fast;
        return config.pollHiddenMs > 0 ? config.pollHiddenMs : 15000;
    }

    function schedulePoll(ms) {
        clearTimeout(pollTimer);
        pollTimer = setTimeout(pollService, ms);
    }

    function pollService() {
        // Request all levels to retain a complete client-side audit ring; the overlay filters its own view
        var delay = pollDelay();
        var fast = config.pollMs > 0 ? config.pollMs : 1000;
        if (delay !== fast) {
            schedulePoll(delay);
            return;
        }
        fetch('/__tweaks/logs?since=' + serviceSeq + '&detail=everything').then(function (r) { return r.json(); }).then(function (body) {
            if (!body || !Array.isArray(body.lines)) return;
            body.lines.forEach(serviceLine);
            if (typeof body.last === 'number') serviceSeq = body.last;
        }).catch(function () {}).then(function () { schedulePoll(pollDelay()); });
    }

    function screenName(hash) {
        // The screen a route shows, in words
        for (var i = 0; i < SCREENS.length; i++) if (SCREENS[i][0].test(hash)) return SCREENS[i][1];
        return 'Other screen';
    }

    function safeRoute(hash) {
        // The route without the stream and title ids, which say what is being watched
        var route = hash.split('?')[0];
        if (/^#\/player\//.test(route)) return '#/player/[stream]';
        var detail = route.match(/^#\/detail\/(movie|series)\//);
        if (detail) return '#/detail/' + detail[1] + '/[id]';
        var section = route.match(/^#\/([a-z-]+)/i);
        return section ? '#/' + section[1] : '#/';
    }

    function onSettingChanged(e) {
        // The detail level and the corner card follow the settings panel at once
        var key = e.detail.key;
        if (key === 'debug.detail' && DETAIL[e.detail.value] !== undefined) {
            detailName = e.detail.value;
            detail = DETAIL[detailName];
        }
        if (!/^debug\.(detail|overlay|width|position)$/.test(key)) return;
        if (!config.overlay && box) {
            box.remove();
            box = null;
        }
        if (key === 'debug.overlay' && e.detail.value) schedulePoll(0);
        paint();
    }

    function causeName(frames) {
        // Who asked for a route change, read from the code that called the router
        for (var i = 0; i < CAUSES.length; i++) if (CAUSES[i][0].test(frames)) return CAUSES[i][1];
        return 'the app';
    }

    function onKeyDown(e) {
        // Every key is low-level evidence; OK and the colour and media keys also log what they activated, once settled
        var name = keyName(e.keyCode, isSecretControl(document.activeElement));
        add('keys', 'verbose', name);
        if (e.repeat || [13, 403, 404, 405, 406, 415, 19, 413].indexOf(e.keyCode) === -1) return;
        var target = document.activeElement;
        // A control inside a closed panel keeps the browser focus but is not what the viewer pressed
        if (target && (target.offsetParent === null || (target.closest && target.closest('.twk-panel:not(.twk-visible)')))) target = null;
        var label = controlLabel(target);
        if (!label) {
            target = document.querySelector('.focused,.twk-panel.twk-visible .twk-focus,[aria-selected="true"],[aria-current="true"]');
            label = controlLabel(target);
        }
        // Settings rows log what they changed themselves
        if (target && target.closest && target.closest('.twk-setting')) return;
        var activation = { code: e.keyCode, label: label, route: location.hash.split('?')[0] };
        pendingActivation = activation;
        setTimeout(function () {
            // A click the key produced logs the activation itself; otherwise say whether the key opened another screen
            if (pendingActivation !== activation) return;
            pendingActivation = null;
            var currentRoute = location.hash.split('?')[0];
            var outcome = currentRoute !== activation.route ? ' opened ' + screenName(currentRoute) : ' pressed';
            add('actions', 'action', name + outcome + (activation.label ? ' on ' + activation.label : ''));
        }, 120);
    }

    function onClick(e) {
        // A click without a pointer position came from OK on the remote
        var label = controlLabel(e.target);
        if (!label || e.target.closest && e.target.closest('.twk-setting')) return;
        if (e.detail === 0) {
            if (pendingActivation) pendingActivation = null;
            add('actions', 'action', 'Activated ' + label + ' with remote');
            return;
        }
        add('actions', 'action', 'Activated ' + label + ' with pointer');
    }

    function onFocus(e) {
        // Focus moves are detail-only evidence of where the remote is
        var label = controlLabel(e.target);
        if (label) add('focus', 'verbose', 'Focused ' + label);
    }

    function onPageError(e) {
        // Uncaught page errors with the file and line that threw
        add('page', 'error', e.message + ' @ ' + String(e.filename || '').split('/').pop() + ':' + e.lineno);
    }

    // Test scripts read every line, whatever the detail setting shows; the log viewer draws them with the same row
    window.__twkDebug = { lines: lines, limit: RING_LIMITS[0] + RING_LIMITS[1] + RING_LIMITS[2], action: add, row: row, shows: shows, detail: function () { return detailName; }, pollNow: function () { schedulePoll(0); } };
    wrapConsole();
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('focusin', onFocus, true);
    var navCause = 'link';
    ['pushState', 'replaceState'].forEach(function (name) {
        // Each route change remembers how it happened and the code that asked for it, so an unexpected one can be traced
        var original = history[name];
        history[name] = function () {
            var frames = (new Error().stack || '').split('\n').slice(2, 5).map(function (line) { return line.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+\//, ''); });
            navCause = (name === 'pushState' ? 'opened' : 'replaced') + ' by ' + causeName(frames.join(' ')) + ' (' + frames.slice(0, 2).join(' < ') + ')';
            return original.apply(this, arguments);
        };
    });
    window.addEventListener('popstate', function () { navCause = 'Back'; });
    window.addEventListener('historyChange', function () {
        // The screen in words for everyone; the exact route and the code behind it only at the highest detail
        var route = safeRoute(location.hash);
        try { route = decodeURIComponent(route); } catch (_e) {}
        add('screens', 'info', screenName(location.hash) + (navCause === 'Back' ? ' (Back)' : ''));
        add('screens', 'verbose', route.slice(0, 80) + ' · ' + navCause.slice(0, 120));
        navCause = 'link';
    });
    window.addEventListener('error', onPageError);
    window.addEventListener('twk-setting-changed', onSettingChanged);
    add('debug', 'info', 'debug log on, ' + { essential: 'essential', detailed: 'standard', everything: 'full' }[detailName] + ' detail');
    pollService();
})();
