// Add-ons Sync: wait for AddonsPulledFromAPI on onCoreEvent, then toast.
(function () {
    var SUCCESS = 'STREMIO_TV_ADDONS_SYNC_SUCCESS';
    var FAILED = 'STREMIO_TV_ADDONS_SYNC_FAILED';
    var TITLE = 'STREMIO_TV_ADDONS_SYNC_ADDONS';
    var PULLED = 'AddonsPulledFromAPI';
    var DEFAULT_TIMEOUT_MS = 30000;
    var busy = false;
    var hooked = false;
    var appHandler = null;
    var listeners = [];

    function timeoutMs() {
        var value = ((window.STREMIO_TWEAKS || {}).addons || {}).syncTimeoutMs;
        return typeof value === 'number' && isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
    }

    function toast(ui, t, key) {
        ui.show({
            title: t(TITLE),
            message: t(key)
        });
    }

    function collectNames(node, out, depth) {
        if (!node || typeof node !== 'object' || depth > 5) return;
        if (typeof node.name === 'string') out.push(node.name);
        if (typeof node.event === 'string') out.push(node.event);
        collectNames(node.args, out, depth + 1);
        collectNames(node.source, out, depth + 1);
    }

    function namesOf(event) {
        var out = [];
        collectNames(event, out, 0);
        return out;
    }

    function pulled(event) {
        var names = namesOf(event);
        return names.indexOf(PULLED) !== -1 && names.indexOf('Error') === -1;
    }

    function failed(event) {
        var names = namesOf(event);
        return names.indexOf('Error') !== -1 && names.indexOf(PULLED) !== -1;
    }

    function deliver(event) {
        if (typeof appHandler === 'function') appHandler(event);
        var copy = listeners.slice();
        var i;
        for (i = 0; i < copy.length; i++) copy[i](event);
    }

    function hookCoreEvent() {
        if (hooked) return;
        hooked = true;
        if (typeof window.onCoreEvent === 'function') appHandler = window.onCoreEvent;
        Object.defineProperty(window, 'onCoreEvent', {
            configurable: true,
            enumerable: true,
            get: function () { return deliver; },
            set: function (fn) { appHandler = fn; }
        });
    }

    function waitForPull(ms) {
        var timer;
        var onEvent;
        var settled = false;
        function stop() {
            clearTimeout(timer);
            var idx = listeners.indexOf(onEvent);
            if (idx !== -1) listeners.splice(idx, 1);
        }
        var promise = new Promise(function (resolve, reject) {
            function done(ok, err) {
                if (settled) return;
                settled = true;
                stop();
                if (ok) resolve(true);
                else reject(err || new Error('timeout'));
            }
            onEvent = function (event) {
                if (pulled(event)) done(true, null);
                else if (failed(event)) done(false, new Error('core'));
            };
            listeners.push(onEvent);
            timer = setTimeout(function () { done(false, new Error('timeout')); }, ms);
        });
        return {
            promise: promise,
            cancel: function () {
                if (settled) return;
                settled = true;
                stop();
            }
        };
    }

    function finish(ui, t, ok) {
        toast(ui, t, ok ? SUCCESS : FAILED);
        busy = false;
    }

    window.__twkAddonsSync = function (ctx, ui, t) {
        if (busy) return;
        if (!ctx || !ui || typeof t !== 'function' || typeof ui.show !== 'function') return;
        busy = true;
        hookCoreEvent();
        var wait = waitForPull(timeoutMs());
        var pull;
        try {
            pull = ctx.syncAddons ? ctx.syncAddons() : Promise.reject(new Error('missing'));
        } catch (_err) {
            wait.cancel();
            finish(ui, t, false);
            return;
        }
        Promise.resolve(pull).then(function () {
            return wait.promise;
        }, function () {
            wait.cancel();
            throw new Error('dispatch');
        }).then(function () {
            finish(ui, t, true);
        }, function () {
            finish(ui, t, false);
        });
    };
})();
