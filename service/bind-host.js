// Listen address of the main service listener.
// servers.bindHost applies only when servers.bindLan is true; otherwise the listener stays on the
// host of servers.coreUrl (loopback by default). A value is an IPv4 literal or ::1, never a name.
var OCTET = '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
var IPV4 = new RegExp('^' + OCTET + '(\\.' + OCTET + '){3}$');
var REFUSED = 'servers.bindHost must be an IPv4 address or ::1, so the loopback listener is kept';

function validBindHost(value) {
    return typeof value === 'string' && (IPV4.test(value) || value === '::1');
}

// Returns the host for server.listen. An invalid value never widens the listener.
function listenHost(servers, fallbackHost) {
    var settings = servers || {};
    if (settings.bindLan !== true) return fallbackHost;
    if (validBindHost(settings.bindHost)) return settings.bindHost;
    console.error('[service] ' + REFUSED);
    return fallbackHost;
}

function isLoopback(host) {
    return host === '::1' || host === 'localhost' || /^127\./.test(String(host));
}

// True when two listener addresses are the same place; every loopback alias counts as one.
function sameBinding(a, b) {
    return a === b || (isLoopback(a) && isLoopback(b));
}

module.exports = {
    validBindHost: validBindHost,
    listenHost: listenHost,
    sameBinding: sameBinding,
    REFUSED: REFUSED
};
