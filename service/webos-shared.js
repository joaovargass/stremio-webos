// Shared building blocks of the webOS tweaks, loaded first: panel stack, frame, notice toast, and helpers.
(function () {
    var tweaks = window.STREMIO_TWEAKS || {};
    var BACK_KEYS = [461, 27, 8];
    var TORRENT_URL = /^(https?:\/\/[^/]+)\/([0-9a-f]{40})\/(\d+)/i;
    var LEARNED_MIN_SAMPLES = 30;
    // ISO 639-2 (bibliographic and terminology) and Stremio's own codes, as ISO 639-1
    var LANGUAGE_CODES = {
        eng: 'en', por: 'pt', pob: 'pt', spa: 'es', spl: 'es', spn: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de',
        ita: 'it', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', ara: 'ar', hin: 'hi', tur: 'tr', pol: 'pl',
        dut: 'nl', nld: 'nl', swe: 'sv', dan: 'da', nor: 'no', nob: 'no', fin: 'fi', cze: 'cs', ces: 'cs', gre: 'el',
        ell: 'el', heb: 'he', hun: 'hu', rum: 'ro', ron: 'ro', tha: 'th', vie: 'vi', ind: 'id', ukr: 'uk'
    };
    var closers = {};
    var stack = [];
    var notice = null;
    var noticeText = null;
    var noticeTimer = null;
    var noticeFrame = null;
    var noticeId = 0;

    function publish() {
        // The top panel is published on the page, so a panel left below a stacked one stops being drawn under it
        document.documentElement.setAttribute('data-twk-top', stack.length ? stack[stack.length - 1] : '');
    }

    var panels = {
        add: function (name, close) {
            // Each panel registers how it closes, so Back and a newly opened panel can close it
            closers[name] = close;
        },
        opened: function (name, stacked) {
            // A stacked panel sits above the current one; any other panel replaces every open panel
            if (!stacked) {
                stack.slice().reverse().forEach(function (active) {
                    if (active !== name && closers[active]) closers[active]();
                });
                stack = [];
            }
            stack = stack.filter(function (active) { return active !== name; });
            stack.push(name);
            publish();
        },
        closed: function (name) {
            // A closed panel leaves the stack wherever it was
            stack = stack.filter(function (active) { return active !== name; });
            publish();
        },
        current: function () {
            // The panel on top, the one Back closes
            return stack.length ? stack[stack.length - 1] : null;
        },
        closeCurrent: function () {
            // Close only the top panel
            var name = panels.current();
            if (name && closers[name]) closers[name]();
        }
    };

    function element(tag, className, text) {
        // DOM node with a class and a text, the way every tweak builds its interface
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function button(className, text, onPress) {
        // The one button of the tweaks: OK on the remote and a pointer click both press it
        var node = element('button', 'twk-button' + (className ? ' ' + className : ''), text);
        node.type = 'button';
        node.addEventListener('click', function (event) {
            event.stopPropagation();
            onPress(event);
        });
        return node;
    }

    function isTextField(node) {
        // Backspace edits text: only text inputs, textareas and contenteditable take it (checkboxes and buttons do not)
        if (!node || node === document.body) return false;
        var tag = (node.tagName || '').toLowerCase();
        if (tag === 'input') return ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].indexOf((node.type || '').toLowerCase()) !== -1;
        if (tag === 'textarea') return true;
        return !!node.isContentEditable;
    }

    function cssUrl(url) {
        // A background url() that cannot break out of the quotes if the meta contains " or \
        return 'url("' + String(url || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '")';
    }

    function frameLabel(nodes, titleText, tagText) {
        // Texts follow the current language every time the panel opens
        nodes.title.textContent = titleText;
        nodes.root.setAttribute('aria-label', titleText);
        nodes.tag.textContent = tagText || '';
        nodes.tag.hidden = !tagText;
        nodes.close.setAttribute('aria-label', window.__twkI18n.t('panel.close'));
    }

    function revealFrame(state, root, onShown) {
        state.showFrame = 0;
        if (!state.shown) return;
        root.classList.add('twk-visible');
        // Controls take the focus only once visible; an invisible control refuses it
        if (onShown) onShown();
    }

    function frameShow(state, root, name, stacked, onShown) {
        // Join the stack at once and slide in on the next frame, so a panel built in this frame still animates
        state.shown = true;
        panels.opened(name, stacked);
        if (state.showFrame) cancelAnimationFrame(state.showFrame);
        state.showFrame = requestAnimationFrame(function () { revealFrame(state, root, onShown); });
    }

    function frameHide(state, root, name) {
        // A hidden panel keeps no focus, so a later key never lands on a control nobody sees
        state.shown = false;
        if (state.showFrame) { cancelAnimationFrame(state.showFrame); state.showFrame = 0; }
        if (root.contains(document.activeElement)) document.activeElement.blur();
        root.classList.remove('twk-visible');
        panels.closed(name);
    }

    function frame(name, className, onClose) {
        // A panel on the stack: header with title, key or state tag and close button; the body belongs to the caller
        var root = element('section', 'twk-panel' + (className ? ' ' + className : ''));
        root.setAttribute('role', 'dialog');
        var header = root.appendChild(element('header', 'twk-panel-header'));
        var title = header.appendChild(element('div', 'twk-panel-title'));
        var tag = header.appendChild(element('span', 'twk-tag'));
        var close = header.appendChild(button('twk-button-icon', '✕', onClose));
        var state = { showFrame: 0, shown: false };
        var nodes = { root: root, title: title, tag: tag, close: close };
        document.body.appendChild(root);
        panels.add(name, onClose);
        return {
            root: root,
            header: header,
            tag: tag,
            close: close,
            label: function (titleText, tagText) { frameLabel(nodes, titleText, tagText); },
            show: function (stacked, onShown) { frameShow(state, root, name, stacked, onShown); },
            hide: function () { frameHide(state, root, name); }
        };
    }

    function hideNotice(id) {
        // Slide the toast out, only when the notice it shows is the one asked about; it stays built for the next notice
        if (id !== undefined && id !== noticeId) return;
        clearTimeout(noticeTimer);
        cancelAnimationFrame(noticeFrame);
        noticeTimer = null;
        if (notice) notice.classList.remove('twk-visible');
    }

    function notify(text, hideAfterMs) {
        // One notice at a time: a later one replaces the text and the timer, and without a time it stays until hidden
        if (!notice) {
            notice = element('div', 'twk-toast');
            notice.setAttribute('role', 'status');
            notice.appendChild(element('span', 'twk-pulse'));
            noticeText = notice.appendChild(element('span'));
            document.body.appendChild(notice);
        }
        noticeText.textContent = text;
        var id = ++noticeId;
        clearTimeout(noticeTimer);
        noticeTimer = hideAfterMs ? setTimeout(function () { hideNotice(id); }, hideAfterMs) : null;
        cancelAnimationFrame(noticeFrame);
        noticeFrame = requestAnimationFrame(function () { notice.classList.add('twk-visible'); });
        return id;
    }

    function pad(value) {
        // Two digits for clock fields
        return String(value).padStart(2, '0');
    }

    function timeOfDay(at) {
        // Local time with seconds, for log lines
        var date = new Date(at);
        return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
    }

    function duration(seconds) {
        // A playback position as h:mm:ss, or m:ss under an hour
        var total = Math.max(0, Math.floor(seconds || 0));
        var hours = Math.floor(total / 3600);
        var minutes = Math.floor(total % 3600 / 60);
        return (hours ? hours + ':' + pad(minutes) : minutes) + ':' + pad(total % 60);
    }

    function fetchWithTimeout(target, init, timeoutMs) {
        // AbortController (Chrome 66+) cancels on timeout; older engines race fetch against the same timer
        var ms = timeoutMs || (tweaks.doctor || {}).requestTimeoutMs || 4000;
        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var timer;
        var options = init ? Object.assign({}, init) : {};
        if (window.__twkLanPair) window.__twkLanPair.attachToken(target, options);
        if (controller) options.signal = controller.signal;
        timer = setTimeout(function () { if (controller) controller.abort(); }, ms);
        try { var pending = fetch(target, options); } catch (err) { clearTimeout(timer); return Promise.reject(err); }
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
    function fetchJson(target, timeoutMs) {
        // JSON or null on any failure, a 403 included; a held request must not freeze the caller. Sent through the export so the pairing wrapper sees it
        return ((window.__twkShared || {}).fetchWithTimeout || fetchWithTimeout)(target, {}, timeoutMs)
            .then(function (response) { return response.ok ? response.json() : null; })
            .catch(function () { return null; });
    }

    var storageWriteWarned = false;

    function logStorageWriteFailure() {
        if (storageWriteWarned) return;
        storageWriteWarned = true;
        if (window.__twkDebug && window.__twkDebug.action) {
            window.__twkDebug.action('storage', 'verbose', 'Page storage could not save; the change may be lost after restart');
        }
    }

    function parseStoredMs(value, fallback) {
        // Epoch ms or strict ISO-8601 UTC only; other strings fall back so sort and decay stay deterministic on Chromium 63
        var fb = fallback != null ? fallback : 0;
        if (value == null || value === '') return fb;
        if (typeof value === 'number' && isFinite(value)) return value;
        var text = String(value).trim();
        if (/^\d+(\.\d+)?$/.test(text)) {
            var num = Number(text);
            return isFinite(num) ? num : fb;
        }
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/i.test(text)) {
            var parsed = Date.parse(text);
            return isFinite(parsed) ? parsed : fb;
        }
        return fb;
    }

    function whenCoreReady(callback) {
        // The core bridge is created asynchronously by main.js
        if (window.core && typeof window.core.getState === 'function') return callback(window.core);
        setTimeout(function () { whenCoreReady(callback); }, 500);
    }

    function savedRate(key) {
        // Download rate the doctor learned for one server ('twk.tvRate', 'twk.lanRate'): bytes per second and sample count
        try {
            return JSON.parse(localStorage.getItem(key) || 'null') || { rate: 0, n: 0 };
        } catch (_e) {
            return { rate: 0, n: 0 };
        }
    }

    function learnedRate(key) {
        // The learned rate once enough samples exist, else null while the doctor is still learning
        var saved = savedRate(key);
        return saved.n >= LEARNED_MIN_SAMPLES ? saved.rate : null;
    }

    function onPlayer() {
        // Most tweaks act only on the player route
        return (location.hash || '').indexOf('#/player') === 0;
    }

    function torrentOf(url) {
        // A torrent file URL of a streaming server split into server, info hash and file index
        return TORRENT_URL.exec(url || '');
    }

    function safeDecode(value) {
        // Route and media values can hold a stray %; keep the raw text instead of throwing
        try { return decodeURIComponent(value); } catch (_e) { return value; }
    }

    function playerPath(stream) {
        // Player deep link without the leading hash, or empty when the stream has none
        var link = stream && stream.deepLinks && stream.deepLinks.player;
        return link ? String(link).replace(/^#/, '') : '';
    }

    function sourceTorrent(src) {
        // The torrent behind a video, also while the TV plays an HLS conversion of it
        var direct = torrentOf(src);
        if (direct) return direct;
        var media = /[?&]mediaURL=([^&]+)/.exec(src || '');
        return media && /\/hlsv2\//.test(src) ? torrentOf(safeDecode(media[1])) : null;
    }

    function bufferAhead(video) {
        // Seconds the media element holds past the playhead
        for (var i = 0; i < video.buffered.length; i++) {
            if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
                return video.buffered.end(i) - video.currentTime;
            }
        }
        return 0;
    }

    function languageCode(value) {
        // Any tag a profile, a track or an addon uses (en, eng, en-US, pob, pt_BR, fre, fra) as its two-letter language
        var head = String(value || '').toLowerCase().trim().split(/[-_ ]/)[0];
        return LANGUAGE_CODES[head] || head;
    }

    function sameLanguage(a, b) {
        // Two language tags name the same language, whatever standard each one follows
        var code = languageCode(a);
        return !!code && code === languageCode(b);
    }

    function resolution(text) {
        // Vertical pixel count a release names, 0 when it names none
        var words = String(text || '').toLowerCase();
        if (/2160p|\b4k\b|\buhd\b/.test(words)) return 2160;
        if (/1080p|\bfhd\b/.test(words)) return 1080;
        if (/720p/.test(words)) return 720;
        if (/480p|\bsd\b/.test(words)) return 480;
        return 0;
    }

    // Back closes the top panel before the app sees the key, so it never leaves the screen behind the panel
    window.addEventListener('keydown', function (event) {
        if (!panels.current() || BACK_KEYS.indexOf(event.keyCode) === -1) return;
        if (isTextField(document.activeElement)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        panels.closeCurrent();
    }, true);

    window.__twkPanels = panels;
    function icon(name, className) {
        // An icon of the shared table (webos-icons.js), drawn in the text colour; null when the name is unknown
        var def = window.__twkIcons && window.__twkIcons[name];
        if (!def) return null;
        var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', def.viewBox);
        svg.setAttribute('class', className || 'twk-icon');
        svg.setAttribute('aria-hidden', 'true');
        def.paths.forEach(function (part) {
            var shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            shape.setAttribute('d', part.d);
            Object.keys(part.style).forEach(function (key) { shape.style.setProperty(key, part.style[key]); });
            svg.appendChild(shape);
        });
        return svg;
    }

    window.__twkShared = {
        element: element,
        icon: icon,
        button: button,
        frame: frame,
        notify: notify,
        hideNotice: hideNotice,
        timeOfDay: timeOfDay,
        duration: duration,
        fetchJson: fetchJson,
        fetchWithTimeout: fetchWithTimeout,
        parseStoredMs: parseStoredMs,
        logStorageWriteFailure: logStorageWriteFailure,
        whenCoreReady: whenCoreReady,
        savedRate: savedRate,
        learnedRate: learnedRate,
        learnedMinSamples: LEARNED_MIN_SAMPLES,
        onPlayer: onPlayer,
        torrentOf: torrentOf,
        sourceTorrent: sourceTorrent,
        safeDecode: safeDecode,
        playerPath: playerPath,
        bufferAhead: bufferAhead,
        languageCode: languageCode,
        sameLanguage: sameLanguage,
        resolution: resolution,
        cssUrl: cssUrl,
        isTextField: isTextField,
        pageServerUrl: function (fallback) {
            if (location.protocol === 'https:') return location.origin;
            var host = location.hostname;
            return (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') ? fallback : location.origin;
        }
    };
})();
