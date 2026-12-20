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

function ipv4MappedFromV6(host) {
    if (host === '::ffff:0:0' || host === '::ffff:0000:0000') return '0.0.0.0';
    if (host.indexOf('::ffff:') !== 0) return null;
    var tail = host.slice(7);
    if (nodeNet.isIP(tail) === 4) return tail;
    var parts = tail.split(':');
    if (parts.length !== 2) return null;
    var a = parseInt(parts[0], 16);
    var b = parseInt(parts[1], 16);
    if (!isFinite(a) || !isFinite(b) || a < 0 || b < 0 || a > 0xffff || b > 0xffff) return null;
    return ((a >> 8) & 0xff) + '.' + (a & 0xff) + '.' + ((b >> 8) & 0xff) + '.' + (b & 0xff);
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
    if (nodeNet.isIP(host) === 6) {
        if (host === '::' || host === '0:0:0:0:0:0:0:0') return '::';
        return host;
    }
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
    return host === '::' || host === '0:0:0:0:0:0:0:0';
}

function v6IsLoopback(host) {
    return host === '::1';
}

function isLoopbackHost(hostname) {
    var host = stripBrackets(hostname);
    if (host === 'localhost') return true;
    var nums = ipv4Nums(host);
    if (nums) return ipv4IsLoopback(nums);
    if (nodeNet.isIP(host) === 6) {
        if (v6IsLoopback(host)) return true;
        var mapped = ipv4MappedFromV6(host);
        if (mapped) return ipv4IsLoopback(mapped.split('.').map(function(n) { return +n; }));
    }
    return false;
}

function isLocal(server) {
    var host = stripBrackets(server && server.hostname);
    if (host === 'localhost') return true;
    if (isLoopbackHost(host)) return true;
    var nums = ipv4Nums(host);
    if (nums && ipv4IsUnspecified(nums)) return true;
    if (nodeNet.isIP(host) === 6 && v6IsUnspecified(host)) return true;
    return false;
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
    if (/^\d+\.\d+\.\d+\.\d+$/.test(plain)) return plain.split('.').map(function(n) { return (+n).toString(2).padStart(8, '0'); }).join('');
    if (plain.indexOf(':') === -1) return null;
    var halves = plain.split('::');
    var head = halves[0] ? halves[0].split(':') : [];
    var tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
    var groups = head.concat(new Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
    return groups.map(function(g) { return parseInt(g, 16).toString(2).padStart(16, '0'); }).join('');
}

function ipv4HomeByRange(nums) {
    return ipv4IsLoopback(nums) || ipv4IsPrivate(nums) || ipv4IsLinkLocal(nums);
}

function isHomeNetwork(hostname) {
    var host = stripBrackets(hostname);
    if (host === 'localhost') return true;
    var nums = ipv4Nums(host);
    if (nums) {
        if (ipv4IsUnspecified(nums)) return true;
        if (ipv4HomeByRange(nums)) return true;
    }
    if (nodeNet.isIP(host) === 6) {
        if (v6IsUnspecified(host) || v6IsLoopback(host)) return true;
        if (/^fe80:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
        var mappedNums = ipv4Nums(host);
        if (mappedNums && (ipv4IsUnspecified(mappedNums) || ipv4HomeByRange(mappedNums))) return true;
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