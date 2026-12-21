var os = require('os');
var url = require('url');
var nodeNet = require('net');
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

function stripBrackets(hostname) {
    return String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
}

function parseHexGroup(text) {
    if (!/^[0-9a-f]{1,4}$/i.test(text)) return null;
    var n = parseInt(text, 16);
    if (!isFinite(n) || n < 0 || n > 0xffff) return null;
    return n;
}

function zeroGroups(count) {
    var out = [];
    var i;
    for (i = 0; i < count; i++) out.push(0);
    return out;
}

function parseHexList(text) {
    var parts = text.split(':');
    var out = [];
    var i;
    var group;
    for (i = 0; i < parts.length; i++) {
        group = parseHexGroup(parts[i]);
        if (group === null) return null;
        out.push(group);
    }
    return out;
}

function expandIpv6(text, count) {
    if (text === '::') return zeroGroups(count);
    var halves = text.split('::');
    if (halves.length > 2) return null;
    var head = halves[0] === '' ? [] : parseHexList(halves[0]);
    var tail = (halves.length === 1 || halves[1] === '') ? [] : parseHexList(halves[1]);
    if (!head || !tail) return null;
    if (halves.length === 1) return head.length === count ? head : null;
    var missing = count - head.length - tail.length;
    if (missing < 1) return null;
    return head.concat(zeroGroups(missing), tail);
}

function wordsToIpv4(hi, lo) {
    return ((hi >> 8) & 0xff) + '.' + (hi & 0xff) + '.' + ((lo >> 8) & 0xff) + '.' + (lo & 0xff);
}

function ipv4ToWords(dotted) {
    var parts = dotted.split('.').map(function(n) { return +n; });
    return [(parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]];
}

function splitIpv4Tail(host) {
    var idx = host.lastIndexOf(':');
    var tail = idx === -1 ? host : host.slice(idx + 1);
    if (tail.indexOf('.') === -1) return { head: host, ipv4: null };
    var dotted = ipv4FromDotted(tail);
    if (!dotted) return null;
    return { head: idx === -1 ? '' : host.slice(0, idx), ipv4: dotted };
}

function ipv6Groups(host) {
    var split = splitIpv4Tail(host);
    if (!split) return null;
    var head = split.head === ':' ? '::' : split.head;
    var groups = expandIpv6(head, split.ipv4 ? 6 : 8);
    if (!groups) return null;
    return split.ipv4 ? groups.concat(ipv4ToWords(split.ipv4)) : groups;
}

function groupsAreZero(groups) {
    var i;
    for (i = 0; i < groups.length; i++) {
        if (groups[i]) return false;
    }
    return true;
}

function v6GroupsUnspecified(groups) {
    return groups.length === 8 && groupsAreZero(groups);
}

function v6GroupsLoopback(groups) {
    return groups.length === 8 && groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
}

function ipv4FromMappedGroups(groups) {
    if (!groups || groups.length !== 8) return null;
    if (groups[0] || groups[1] || groups[2] || groups[3] || groups[4]) return null;
    if (groups[5] !== 0xffff) return null;
    return wordsToIpv4(groups[6], groups[7]);
}

function ipv4FromCompatGroups(groups) {
    if (!groups || groups.length !== 8) return null;
    if (groups[0] || groups[1] || groups[2] || groups[3] || groups[4] || groups[5]) return null;
    if (groups[6] === 0 && groups[7] <= 1) return null;
    return wordsToIpv4(groups[6], groups[7]);
}

function ipv4MappedFromV6(host) {
    if (String(host).indexOf(':') === -1) return null;
    var groups = ipv6Groups(host);
    if (!groups) return null;
    return ipv4FromMappedGroups(groups) || ipv4FromCompatGroups(groups);
}

function parseIpv4Octet(part) {
    if (!/^[0-9a-f]+$/i.test(part)) return null;
    var n;
    if (part.length > 1 && part.charAt(0) === '0' && part !== '0') n = parseInt(part, 8);
    else n = parseInt(part, 10);
    if (!isFinite(n) || n < 0 || n > 255) return null;
    return n;
}

function ipv4FromDotted(host) {
    var parts = host.split('.');
    if (parts.length < 1 || parts.length > 4) return null;
    var nums = parts.map(parseIpv4Octet);
    if (nums.indexOf(null) !== -1) return null;
    while (nums.length < 4) nums.push(0);
    return nums.join('.');
}

function canonicalIpv4(host) {
    var mapped = ipv4MappedFromV6(host);
    if (mapped) return mapped;
    if (nodeNet.isIP(host) === 4) return ipv4FromDotted(host) || host;
    if (/^[0-9.]+$/.test(host)) return ipv4FromDotted(host);
    return null;
}

function normalizeHost(hostname) {
    var host = stripBrackets(hostname);
    var v4 = canonicalIpv4(host);
    if (v4) return v4;
    var groups = ipv6Groups(host);
    if (!groups) return host;
    if (v6GroupsUnspecified(groups)) return '::';
    if (v6GroupsLoopback(groups)) return '::1';
    return host;
}

function ipv4IsUnspecified(nums) {
    return nums[0] === 0 && nums[1] === 0 && nums[2] === 0 && nums[3] === 0;
}

function ipv4IsLoopback(nums) {
    return nums[0] === 127;
}

function ipv4IsLinkLocal(nums) {
    return nums[0] === 169 && nums[1] === 254;
}

function ipv4IsPrivate(nums) {
    if (nums[0] === 10) return true;
    if (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) return true;
    if (nums[0] === 192 && nums[1] === 168) return true;
    return false;
}

function ipv4Nums(host) {
    var v4 = canonicalIpv4(host);
    if (!v4) return null;
    return v4.split('.').map(function(n) { return +n; });
}

function v6IsUnspecified(host) {
    var groups = ipv6Groups(host);
    return !!(groups && v6GroupsUnspecified(groups));
}

function v6IsLoopback(host) {
    var groups = ipv6Groups(host);
    return !!(groups && v6GroupsLoopback(groups));
}

function isLoopbackHost(hostname) {
    var host = stripBrackets(hostname);
    if (host === 'localhost') return true;
    var nums = ipv4Nums(host);
    if (nums) return ipv4IsLoopback(nums);
    return v6IsLoopback(host);
}

function isLocal(server) {
    var host = stripBrackets(server && server.hostname);
    if (host === 'localhost') return true;
    if (isLoopbackHost(host)) return true;
    var nums = ipv4Nums(host);
    if (nums && ipv4IsUnspecified(nums)) return true;
    return v6IsUnspecified(host);
}

function isLoopbackPeer(hostname) {
    return isLoopbackHost(hostname);
}

function lanAllowed() {
    return state.tweaks.servers.useLan !== false;
}

function allowed(candidate) {
    return lanAllowed() || isLocal(url.parse(candidate));
}

function ipBits(address) {
    var plain = normalizeHost(address);
    var nums = ipv4Nums(plain);
    if (nums) return nums.map(function(n) { return n.toString(2).padStart(8, '0'); }).join('');
    var groups = ipv6Groups(plain);
    if (!groups) return null;
    return groups.map(function(g) { return g.toString(2).padStart(16, '0'); }).join('');
}

function ipv4HomeByRange(nums) {
    return ipv4IsLoopback(nums) || ipv4IsPrivate(nums) || ipv4IsLinkLocal(nums);
}

function isHomeNetwork(hostname) {
    var host = stripBrackets(hostname);
    if (host === 'localhost') return true;
    var nums = ipv4Nums(host);
    if (nums) {
        if (ipv4IsUnspecified(nums)) return false;
        if (ipv4HomeByRange(nums)) return true;
    }
    var groups = ipv6Groups(host);
    if (groups) {
        if (v6GroupsUnspecified(groups)) return false;
        if (v6GroupsLoopback(groups)) return true;
        if ((groups[0] & 0xffc0) === 0xfe80 || (groups[0] & 0xfe00) === 0xfc00) return true;
    }
    var bits = ipBits(normalizeHost(host));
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
    isLoopbackHost: isLoopbackHost,
    isLoopbackPeer: isLoopbackPeer,
    lanAllowed: lanAllowed,
    allowed: allowed,
    ipBits: ipBits,
    isHomeNetwork: isHomeNetwork
};