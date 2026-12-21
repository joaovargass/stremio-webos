// Title-card press and auto-play: a short OK opens the title, a held OK keeps
// the card menu, and an episode chosen from a title page plays its best source.
// Loaded before webos-sources.js.
(function () {
    var shared = window.__twkShared;
    var t = window.__twkI18n.t;
    var simple = (window.STREMIO_TWEAKS || {}).simple || {};
    var press = { down: false, at: 0, held: 0 };
    var HOLD_MS = simple.holdMs || 500;
    var ENTER = 13;
    var NOTICE_MS = 6000;

    function notice(text) {
        shared.notify(text, NOTICE_MS);
    }

    function cardPress(onShort) {
        // A short OK opens the title at once; an OK held for HOLD_MS keeps the card menu open
        if (simple.directOpen === false) return;
        if (!press.down) {
            if (press.held < HOLD_MS) openTitle(onShort);
            return;
        }
        var watch = setInterval(function () {
            if (press.down && Date.now() - press.at < HOLD_MS) return;
            clearInterval(watch);
            if (!press.down) openTitle(onShort);
        }, 30);
    }

    function openTitle(navigateTo) {
        // Navigate to the title and say once how to reach the card options
        navigateTo();
        try {
            if (localStorage.getItem('twk.hint.cards')) return;
            localStorage.setItem('twk.hint.cards', '1');
        } catch (_e) {
            return;
        }
        setTimeout(function () { notice(t('restart.cardHint')); }, 1200);
    }

    function trackOk(e) {
        // Measure how long OK stays down, so a card can tell a press from a hold
        if (e.keyCode !== ENTER) return;
        // A keyup lost to a reload must not block OK: a press older than 10 s counts as released
        if (e.type === 'keydown' && press.down && Date.now() - press.at < 10000) {
            // A held OK repeats keydown; only the first press counts, or the repeats would activate the menu it opened
            e.preventDefault();
            e.stopImmediatePropagation();
        } else if (e.type === 'keydown') {
            press.down = true;
            press.at = Date.now();
        } else if (e.type === 'keyup') {
            press.down = false;
            press.held = Date.now() - press.at;
        }
    }

    function autoPlayEpisode() {
        // An episode or a movie played from its title page plays its best source at once; Back then returns to the title page
        if (!simple.enabled || simple.autoPlayEpisodes === false || !window.__stremioHistory) return;
        var entries = window.__stremioHistory.entries();
        var current = entries[entries.length - 1] || '';
        var previous = entries[entries.length - 2] || '';
        var match = /^#\/detail\/(movie|series)\/([^/?]+)\/([^/?]+)/.exec(current);
        if (!match || previous.split('?')[0] !== '#/detail/' + match[1] + '/' + match[2]) return;
        // All sources asks for the list itself, once
        if (window.__twkNoAutoPlay) {
            window.__twkNoAutoPlay = false;
            return;
        }
        var videoId = shared.safeDecode(match[3]);
        var started = Date.now();
        var wait = setInterval(function () {
            // The ranked list of this episode arrives once the addons answered
            if (location.hash !== current && location.hash.split('?')[0] !== current.split('?')[0]) return clearInterval(wait);
            var best = window.__stremioRankedFor === videoId ? (window.__stremioRankedStreams || [])[0] : null;
            if (!best && Date.now() - started < (simple.autoPlayWaitMs || 15000)) return;
            clearInterval(wait);
            var path = shared.playerPath(best);
            if (!path) return;
            var short = window.__stremioTweaks && window.__stremioTweaks.summary ? window.__stremioTweaks.summary(best) : '';
            notice(t('simple.playingBest', { summary: short || t('doctor.nextSource') }));
            if (window.__stremioDoctor) window.__stremioDoctor.navigate(path, true);
        }, 300);
    }

    window.__twkCardPress = cardPress;
    window.addEventListener('keydown', trackOk, true);
    window.addEventListener('keyup', trackOk, true);
    // A keyup lost while the window had no focus must not turn the next OK press into a repeat
    window.addEventListener('blur', function () { press.down = false; });
    window.addEventListener('historyChange', autoPlayEpisode);
})();
