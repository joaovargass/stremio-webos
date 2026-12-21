// Loads first, before every other script of index.html, and is prepended to v5-worker.js because a page script
// does not run in the video worker. Fills the few standard APIs that the Samsung Tizen 5.0 engine (Chromium 63)
// lacks and that the bundled Stremio code calls without feature detection or without its own polyfill.
// Each fill is skipped when the engine already has the API, so it does nothing on newer engines.
(function (root) {
    'use strict';

    function define(target, name, value) {
        Object.defineProperty(target, name, { value: value, writable: true, configurable: true, enumerable: false });
    }

    // globalThis (Chrome 71): the platform key handling in main.js reads globalThis.tizen and globalThis.webOS
    if (!('globalThis' in root)) define(root, 'globalThis', root);

    // Promise.allSettled (Chrome 76): the subtitle hash lookup in the video and 1477 chunks calls it without a fallback
    var PromiseCtor = root.Promise;
    if (typeof PromiseCtor === 'function' && typeof PromiseCtor.allSettled !== 'function') {
        define(PromiseCtor, 'allSettled', function allSettled(iterable) {
            var Ctor = this;
            if (Ctor === null || (typeof Ctor !== 'object' && typeof Ctor !== 'function')) {
                throw new TypeError('Promise.allSettled called on a non-object');
            }
            return new Ctor(function (resolve) {
                if (iterable == null || typeof iterable[Symbol.iterator] !== 'function') throw new TypeError('Promise.allSettled needs an iterable');
                var items = Array.from(iterable);
                var results = new Array(items.length);
                var pending = items.length;
                if (pending === 0) { resolve(results); return; }
                function settle(index, outcome) {
                    results[index] = outcome;
                    pending -= 1;
                    if (pending === 0) resolve(results);
                }
                items.forEach(function (item, index) {
                    Ctor.resolve(item).then(
                        function (value) { settle(index, { status: 'fulfilled', value: value }); },
                        function (reason) { settle(index, { status: 'rejected', reason: reason }); }
                    );
                });
            });
        });
    }
}(typeof window !== 'undefined' ? window : self));
