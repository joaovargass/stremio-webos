// Extra Host names accepted after the loopback and bindLan allow-list.
// Loopback peers may omit or remap the listen port. This machine's own
// host names are accepted for a loopback peer, or for any peer when bindLan is on.
var os = require('os');
var child = require('child_process');
var nodeNet = require('net');
var net = require('./network-addresses');

var cachedNames = null;

function hostNameOnly(normalized) {
    if (!normalized) return '';
    var name;
    if (normalized.charAt(0) === '[') {
        var end = normalized.indexOf(']');
        name = end === -1 ? '' : normalized.slice(1, end);
    } else if (nodeNet.isIP(normalized)) {
        name = normalized;
    } else {
        var idx = normalized.lastIndexOf(':');
        name = idx === -1 ? normalized : normalized.slice(0, idx);
    }
    return String(name || '').toLowerCase().replace(/\.$/, '');
}

function pushName(names, value) {
    var name = String(value || '').toLowerCase().replace(/\.$/, '');
    if (!name || name === 'localhost' || names.indexOf(name) !== -1) return;
    names.push(name);
    if (name.slice(-6) === '.local') {
        if (names.indexOf(name.slice(0, -6)) === -1) names.push(name.slice(0, -6));
    } else if (nodeNet.isIP(name) === 0 && names.indexOf(name + '.local') === -1) {
        names.push(name + '.local');
    }
}

function localHostNames() {
    var names = [];
    if (cachedNames) return cachedNames;
    pushName(names, os.hostname());
    if (process.platform === 'darwin') {
        try {
            pushName(names, child.execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 1000 }).trim());
        } catch (_) {}
    }
    cachedNames = names;
    return names;
}

function extraHostOk(req, normalized, bindLan) {
    var name = hostNameOnly(normalized);
    var peer = req.socket && req.socket.remoteAddress;
    if (net.isLoopbackPeer(peer) && net.isLoopbackHost(name)) return true;
    if (localHostNames().indexOf(name) === -1) return false;
    return net.isLoopbackPeer(peer) || !!bindLan;
}

module.exports = {
    extraHostOk: extraHostOk,
    localHostNames: localHostNames
};
