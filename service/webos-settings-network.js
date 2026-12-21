// Settings rows for the service listener: servers.bindLan (network access, off by default, needs a
// second OK after a warning) and servers.bindHost (the address used when network access is on).
// Loaded before webos-settings.js. The rows show the address the service ACTUALLY listens on, read
// from /__tweaks/status, and show "restart needed" when the service reports (bindChoice.restartNeeded)
// that the choice it stored for its next start differs from that address: the listener binds once when
// the service starts and is never rebound by a setting. The service validates both keys again
// (bind-host.js) and keeps the choice itself; this file only keeps the viewer from saving a value the
// service would refuse. No listener is created here.
(function () {
    var LAN_KEY = 'servers.bindLan';
    var HOST_KEY = 'servers.bindHost';
    var DEFAULT_CHOICES = ['0.0.0.0', '127.0.0.1'];
    var FALLBACK_HOST = '127.0.0.1';
    var DEFAULT_CONFIRM_MS = 8000;
    var OCTET = '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
    var IPV4 = new RegExp('^' + OCTET + '(\\.' + OCTET + '){3}$');
    var armedAt = 0;
    // The address the service reported as bound, null until the status answers
    var actual = null;
    // The service's answer about its next start ({ next, restartNeeded }); null until the status answers or when it has none
    var upcoming = null;
    var repaint = function () {};

    function servers() {
        var tweaks = window.STREMIO_TWEAKS = window.STREMIO_TWEAKS || {};
        tweaks.servers = tweaks.servers || {};
        return tweaks.servers;
    }

    function validHost(value) {
        // Same rule as service/bind-host.js: a dotted IPv4 literal without leading zeros, or ::1; never a name
        return typeof value === 'string' && (IPV4.test(value) || value === '::1');
    }

    function isLoopback(host) {
        return host === '::1' || host === 'localhost' || /^127\./.test(String(host));
    }

    function loopbackPage() {
        // Only a page served over loopback may change the bind settings; the service drops them from any other peer
        return ['127.0.0.1', 'localhost', '[::1]', '::1'].indexOf(location.hostname) !== -1;
    }

    function sanitize() {
        // Mirror the service: a saved or configured value that is not valid never widens the listener
        var current = servers();
        if (typeof current.bindLan !== 'boolean') current.bindLan = false;
        if (current.bindHost !== undefined && !validHost(current.bindHost)) current.bindHost = FALLBACK_HOST;
    }

    function hostOptions() {
        // The addresses the row cycles through: the configured list plus the value in force, valid ones only, default first
        var listed = servers().bindHostChoices;
        var list = Array.isArray(listed) ? listed.filter(validHost) : [];
        if (!list.length) list = DEFAULT_CHOICES.slice();
        var now = servers().bindHost;
        if (validHost(now) && list.indexOf(now) === -1) list.push(now);
        return list;
    }

    function exposes(key) {
        // A row whose On state opens the service to the network: it is off by default and shown in the warning colour
        return key === LAN_KEY;
    }

    function visible(key) {
        // The bind rows exist only on the TV or a loopback page, since a LAN page cannot change them
        return (key !== LAN_KEY && key !== HOST_KEY) || loopbackPage();
    }

    function coreHost() {
        // The host of servers.coreUrl, where the listener stays while network access is off
        var match = /^https?:\/\/(\[[^\]]+\]|[^/:?#]+)/i.exec(String(servers().coreUrl || ''));
        return match ? match[1].replace(/^\[|\]$/g, '') : FALLBACK_HOST;
    }

    function wantedHost() {
        // The address the listener would take if the service started now with the saved choices
        var current = servers();
        return current.bindLan === true && validHost(current.bindHost) ? current.bindHost : coreHost();
    }

    function sameHost(a, b) {
        return a === b || (isLoopback(a) && isLoopback(b));
    }

    function restartNeeded() {
        return actual !== null && !!upcoming && upcoming.restartNeeded === true;
    }

    function nextHost() {
        return upcoming && typeof upcoming.next === 'string' ? upcoming.next : wantedHost();
    }

    function stateText(host, t) {
        return t(isLoopback(host) ? 'choice.off' : 'choice.on');
    }

    function lanText(entry, t) {
        // The row shows what the listener does now; a stored choice that differs is marked, never shown as if active
        if (actual === null) return t('settings.bind.unknown', { value: t(entry.on ? 'choice.on' : 'choice.off') });
        var now = stateText(actual, t);
        return restartNeeded() ? t('settings.bind.pending', { now: now, next: stateText(nextHost(), t) }) : now;
    }

    function hostText(entry, t) {
        if (actual === null) return t('settings.bind.unknown', { value: entry.on });
        if (restartNeeded()) return t('settings.bind.pending', { now: actual, next: nextHost() });
        return sameHost(actual, entry.on) ? actual : t('settings.bind.chosen', { now: actual, chosen: entry.on });
    }

    function shown(entry, t) {
        // The text of a row value; the bind rows read the service state, the others their stored choice
        if (entry.key === LAN_KEY) return lanText(entry, t);
        if (entry.key === HOST_KEY) return hostText(entry, t);
        return entry.choices ? t('choice.' + entry.choices + '.' + entry.on) : t(entry.on ? 'choice.on' : 'choice.off');
    }

    function good(entry) {
        // Switches are green when On; network access is green while the service listens on loopback only
        if (entry.key === LAN_KEY) return actual === null ? !entry.on : isLoopback(actual);
        return !!entry.on;
    }

    function disarm() {
        // The first OK of the confirmation belongs to one opening of the panel: closing or reopening it starts again
        armedAt = 0;
    }

    function refresh(done) {
        // Ask the service where it listens and what its next start will use; a failed answer leaves the rows marked as unknown
        // The panel calls this on every opening, which also drops a confirmation armed before
        disarm();
        repaint = done || repaint;
        return window.__twkShared.fetchJson('/__tweaks/status').then(function (status) {
            actual = status && typeof status.bound === 'string' ? status.bound : null;
            var choice = status && status.bindChoice;
            upcoming = choice && typeof choice === 'object' ? choice : null;
            repaint();
        });
    }

    function confirmMs() {
        var value = ((window.STREMIO_TWEAKS || {}).settings || {}).bindConfirmMs;
        return typeof value === 'number' && value > 0 ? value : DEFAULT_CONFIRM_MS;
    }

    function holdUnconfirmed(entry) {
        // Turning network access On needs two presses of OK inside the confirm window; the first shows the warning
        if (entry.key !== LAN_KEY || entry.on) return false;
        var now = Date.now();
        if (armedAt && now - armedAt <= confirmMs()) {
            armedAt = 0;
            window.__twkShared.hideNotice();
            return false;
        }
        armedAt = now;
        window.__twkShared.notify(window.__twkI18n.t('settings.servers.bindLan.warn'), confirmMs());
        return true;
    }

    function announce() {
        // Says what the service will do at its next start with the choice the viewer just made
        var t = window.__twkI18n.t;
        if (upcoming && typeof upcoming.next === 'string' && !sameHost(upcoming.next, wantedHost())) {
            window.__twkShared.notify(t('settings.bind.notstored', { next: upcoming.next }), confirmMs());
        } else if (restartNeeded()) {
            window.__twkShared.notify(t('settings.bind.saved', { host: actual }), confirmMs());
        } else if (actual === null && upcoming && upcoming.restartNeeded === true) {
            // The service did not say where it listens now, so the notice says that instead of naming an address
            window.__twkShared.notify(t('settings.bind.savedUnknown'), confirmMs());
        }
    }

    function onChanged(event) {
        // After a bind choice the service stores it and keeps listening where it does; ask it again once its answer to the post arrived
        var key = event && event.detail && event.detail.key;
        if (key !== LAN_KEY && key !== HOST_KEY) return;
        Promise.resolve(window.__twkLastServiceSend).then(function () { return refresh(); }).then(announce);
    }

    sanitize();
    window.addEventListener('twk-setting-changed', onChanged);
    window.__twkSettingsNet = {
        validHost: validHost,
        hostOptions: hostOptions,
        exposes: exposes,
        visible: visible,
        shown: shown,
        good: good,
        refresh: refresh,
        disarm: disarm,
        holdUnconfirmed: holdUnconfirmed
    };
})();
