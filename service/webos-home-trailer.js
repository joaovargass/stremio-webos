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
            screen.timers.fade = setTimeout(function () { trailerNode.classList.add('twk-visible'); }, config.trailerFadeMs || 1500);
        };
        window.addEventListener('message', onMessage);
        readyTimer = setTimeout(dispose, config.trailerReadyTimeoutMs || 30000);
        return dispose;
    }

    window.__twkHomeTrailer = { muted: trailerMuted, setMuted: setTrailerMuted, attachReadyListener: attachReadyListener };
})();