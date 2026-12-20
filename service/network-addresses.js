var os = require('os');
var url = require('url');
var state = require('./state');

function familyOf(net) {
    return net.family === 6 || net.family === 'IPv6' ? 'IPv6' : 'IPv4';
}

function tvAddresses() {
    var nets = os.networkInterfaces();
    return Object.keys(nets).reduce(function(all, name) {
        return all.concat((nets[name] || []).filter(function(n) { return !n.internal && !/^fe80:/i.test(n.address); }).map(function(n) {
            return { address: n.address, family: familyOf(n), interface: name };
        }));
    }, []);
}

function tvAddress(family) {
    return (tvAddresses().filter(function(a) { return a.family === family; })[0] || {}).address || null;
}

function tvAddressFor(peerHost) {
    return tvAddress(String(peerHost).indexOf(':') !== -1 ? 'IPv6' : 'IPv4');
}

function urlHost(address) {
    return String(address).indexOf(':') !== -1 ? '[' + address + ']' : address;
}

function networkKey() {
    return tvAddresses().map(function(a) { return a.address; }).sort().join(',');
}

function normalizeHost(hostname) {
    var host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (host.indexOf('::ffff:') === 0) host = host.slice(7);
    return host.split('%')[0];
}

function isLocal(server) {
    var host = normalizeHost(server && server.hostname);
    return host === '::1' || /^(127\.|localhost)/.test(host);
}

function lanAllowed() {
    return state.tweaks.servers.useLan !== false;
}

function allowed(candidate) {
    return lanAllowed() || isLocal(url.parse(candidate));
}

function ipBits(address) {
    var plain = normalizeHost(address);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(plain)) return plain.split('.').map(function(n) { return (+n).toString(2).padStart(8, '0'); }).join('');
    if (plain.indexOf(':') === -1) return null;
    var halves = plain.split('::');
    var head = halves[0] ? halves[0].split(':') : [];
    var tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
    var groups = head.concat(new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
    return groups.map(function(g) { return parseInt(g, 16).toString(2).padStart(16, '0'); }).join('');
}

function isHomeNetwork(hostname) {
    var host = normalizeHost(hostname);
    if (/^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(host)) return true;
    var bits = ipBits(host);
    if (!bits) return false;
    var nets = os.networkInterfaces();
    return Object.keys(nets).some(function(name) {
        return (nets[name] || []).some(function(n) {
            var own = ipBits(n.address);
            var prefix = parseInt(String(n.cidr || '').split('/')[1], 10);
            return !!own && own.length === bits.length && prefix > 0 && own.slice(0, prefix) === bits.slice(0, prefix);
        });
    });
}

module.exports = {
    familyOf: familyOf,
    tvAddresses: tvAddresses,
    tvAddress: tvAddress,
    tvAddressFor: tvAddressFor,
    urlHost: urlHost,
    networkKey: networkKey,
    normalizeHost: normalizeHost,
    isLocal: isLocal,
    lanAllowed: lanAllowed,
    allowed: allowed,
    ipBits: ipBits,
    isHomeNetwork: isHomeNetwork
};