// YouTube billboard trailer: mute preference in page storage and the message listener that fades the embed in.
// Loaded before webos-home.js. Parameters come from window.STREMIO_TWEAKS.netflix.
(function () {
    var config = (window.STREMIO_TWEAKS || {}).netflix || {};

    function trailerMuted() {
        // The choice survives restarts; without one the setting decides
        var saved = null;
        try { saved = localStorage.getItem('twk.trailer.muted'); } catch (_e) {}
        return saved === null ? config.trailerSound === false : saved === '1';
    }

    function setTrailerMuted(muted) {
        try { localStorage.setItem('twk.trailer.muted', muted ? '1' : '0'); } catch (_e) {}
    }

    function attachReadyListener(screen, trailerNode, frame) {
        // Unmute and fade in once the embed reports playback state 1 (playing)
        var disposed = false;
        var readyTimer = 0;
        function dispose() {
            if (disposed) return;
            disposed = true;
            window.removeEventListener('message', onMessage);
            clearTimeout(readyTimer);
        }
        var onMessage = function (e) {
            if (e.source !== frame.contentWindow) return;
            var data = null;
            try { data = JSON.parse(e.data); } catch (_e) { return; }
            var state = data && (data.event === 'onStateChange' ? data.info : data.info && data.info.playerState);
            if (state !== 1) return;
            dispose();
            if (!trailerMuted()) screen.sendTrailer('unMute');
            // A fade of 0 shows the trailer at once, so only a missing value falls back to the default
            screen.timers.fade = setTimeout(function () { trailerNode.classList.add('twk-visible'); }, config.trailerFadeMs == null ? 1500 : config.trailerFadeMs);
        };
        window.addEventListener('message', onMessage);
        readyTimer = setTimeout(dispose, config.trailerReadyTimeoutMs || 30000);
        return dispose;
    }

    function clearSlideTimers(timers) {
        clearTimeout(timers.meta);
        clearTimeout(timers.trailer);
        clearTimeout(timers.next);
        timers.meta = timers.trailer = timers.next = 0;
    }

    function syncBillboardHero(screen, restart, element) {
        var titles = screen.page.billboard;
        if (!titles.length) {
            screen.heroMetaId = null;
            screen.stopTrailer();
            return screen.showMeta(null);
        }
        var meta = titles[screen.slide];
        var keepTrailer = !restart && screen.mode === 'billboard' && meta && meta.id === screen.heroMetaId && screen.trailer.firstChild;
        if (!keepTrailer) screen.stopTrailer();
        screen.heroMetaId = meta ? meta.id : null;
        screen.showMeta(meta);
        screen.dots.textContent = '';
        for (var i = 0; i < titles.length; i++) screen.dots.appendChild(element('span', 'twk-nf-dot' + (i === screen.slide ? ' twk-nf-dot-on' : '')));
        if (screen.mode !== 'billboard') return;
        clearTimeout(screen.timers.trailer);
        clearTimeout(screen.timers.next);
        if (keepTrailer && titles.length > 1) {
            var wt = config.trailers !== false && meta && meta.trailer;
            screen.timers.next = setTimeout(function () { screen.showSlide(screen.slide + 1); }, wt ? config.trailerMaxMs || 60000 : config.slideMs || 15000);
            return;
        }
        if (!keepTrailer) screen.planSlide();
    }

    window.__twkHomeTrailer = {
        muted: trailerMuted, setMuted: setTrailerMuted, attachReadyListener: attachReadyListener,
        clearSlideTimers: clearSlideTimers, syncBillboardHero: syncBillboardHero
    };
})();