// The viewer's network access choice (servers.bindLan, servers.bindHost), kept in one small JSON file
// in the service data folder so a restart applies it. It is read BEFORE the main listener binds.
// Order of authority at start: operator setting (a key in the BOMBAFLIX_TWEAKS overlay) > stored viewer
// choice > tweaks.json default. A stored LAN choice counts only with its confirmation marker, which the
// control route writes after the Settings second OK; without it the whole file is ignored.
// The file is written only from a trusted loopback request. This module never logs file content.
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var bindHost = require('./bind-host');

// Named invariants of the file format and of the checks around it.
var FILE_NAME = 'bind-choice.json';
var MAX_BYTES = 512;
var SCHEMA_VERSION = 1;
var FILE_MODE = 0o600;
var WRITE_BITS = 0o022;
var NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
var WARNING = '[service] The saved network access choice was not used, so it is ignored';
var KEYS = ['v', 'bindLan', 'bindHost', 'lanConfirmed'];

function refuse(reason) {
    var err = new Error(reason);
    err.reason = reason;
    return err;
}

function reasonOf(err) {
    return err && err.reason ? err.reason : 'unreadable';
}

function trustedOwner(stat, options) {
    // Only the service user (or root) may own what the service trusts; skipped where uids do not exist
    var uid = options && options.uid !== undefined ? options.uid : (process.getuid ? process.getuid() : null);
    return uid === null || stat.uid === uid || stat.uid === 0;
}

function insideFolder(child, parent) {
    var rel = path.relative(parent, child);
    return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

// The data folder after symlinks: it must be a folder only the service user can write, outside the web-served folder.
function checkedFolder(dir, webRoot, options) {
    var real;
    var stat;
    try {
        real = fs.realpathSync(dir);
        stat = fs.lstatSync(real);
    } catch (_) {
        throw refuse('folder');
    }
    if (!stat.isDirectory()) throw refuse('folder');
    if (stat.mode & WRITE_BITS) throw refuse('folder-open');
    if (!trustedOwner(stat, options)) throw refuse('folder-owner');
    if (webRoot && insideFolder(real, safeReal(webRoot))) throw refuse('web-folder');
    return real;
}

function safeReal(target) {
    try { return fs.realpathSync(target); } catch (_) { return path.resolve(target); }
}

function readChecked(file, options) {
    var fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw refuse(err.code === 'ELOOP' ? 'symlink' : 'unreadable');
    }
    try {
        var stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw refuse('not-file');
        if (stat.size > MAX_BYTES) throw refuse('oversized');
        if (stat.mode & WRITE_BITS) throw refuse('file-open');
        if (!trustedOwner(stat, options)) throw refuse('file-owner');
        var buffer = Buffer.alloc(MAX_BYTES + 1);
        var count = fs.readSync(fd, buffer, 0, MAX_BYTES + 1, 0);
        if (count > MAX_BYTES) throw refuse('oversized');
        return buffer.slice(0, count).toString('utf8');
    } finally {
        fs.closeSync(fd);
    }
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The stored shape: exactly the four known keys with the right types, the address as strict as bind-host.js.
function validChoice(value) {
    if (!isPlainObject(value)) return false;
    var keys = Object.keys(value);
    if (keys.length !== KEYS.length || !KEYS.every(function(key) { return keys.indexOf(key) !== -1; })) return false;
    return value.v === SCHEMA_VERSION && typeof value.bindLan === 'boolean' && typeof value.lanConfirmed === 'boolean' &&
        bindHost.validBindHost(value.bindHost);
}

function parseChoice(text) {
    var parsed;
    try { parsed = JSON.parse(text); } catch (_) { throw refuse('malformed'); }
    if (!validChoice(parsed)) throw refuse('schema');
    // A LAN choice without the confirmation marker is never honoured
    if (parsed.bindLan && !parsed.lanConfirmed) throw refuse('unconfirmed');
    return { bindLan: parsed.bindLan, bindHost: parsed.bindHost, lanConfirmed: parsed.lanConfirmed };
}

// Reads the stored choice. Never throws: { choice, reason }; a missing file is { choice: null, reason: null }.
function read(dir, webRoot, options) {
    try {
        var text = readChecked(path.join(checkedFolder(dir, webRoot, options), FILE_NAME), options);
        return text === null ? { choice: null, reason: null } : { choice: parseChoice(text), reason: null };
    } catch (err) {
        return { choice: null, reason: reasonOf(err) };
    }
}

// Reads the choice at start and logs one fixed warning (the reason is a closed code, never file content).
function load(dir, webRoot, options) {
    var found = read(dir, webRoot, options);
    if (found.reason) console.warn(WARNING + ' (' + found.reason + ')');
    return found.choice;
}

function normalized(choice) {
    if (!isPlainObject(choice) || typeof choice.bindLan !== 'boolean' || !bindHost.validBindHost(choice.bindHost)) throw refuse('schema');
    // LAN On is stored only together with its confirmation marker; Off never carries one
    if (choice.bindLan && choice.lanConfirmed !== true) throw refuse('unconfirmed');
    return { v: SCHEMA_VERSION, bindLan: choice.bindLan, bindHost: choice.bindHost, lanConfirmed: choice.bindLan };
}

function syncFolder(dir) {
    // Makes the rename durable; some platforms cannot fsync a folder, which is not an error
    try {
        var fd = fs.openSync(dir, fs.constants.O_RDONLY);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (_) {}
}

function refuseLink(file) {
    var stat;
    try { stat = fs.lstatSync(file); } catch (err) {
        if (err.code === 'ENOENT') return;
        throw refuse('unreadable');
    }
    if (stat.isSymbolicLink()) throw refuse('symlink');
    if (!stat.isFile()) throw refuse('not-file');
}

function writeTemp(temp, text) {
    var fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, FILE_MODE);
    try {
        fs.writeSync(fd, text);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

// Writes the choice atomically (temp file in the same folder, fsync, rename), mode 0600. Throws an Error
// with a closed `reason` on refusal or on an I/O failure; the previous file stays intact then.
function write(dir, webRoot, choice, options) {
    var text = JSON.stringify(normalized(choice));
    var real = checkedFolder(dir, webRoot, options);
    var file = path.join(real, FILE_NAME);
    var temp = path.join(real, '.' + FILE_NAME + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
    refuseLink(file);
    try {
        writeTemp(temp, text);
        fs.renameSync(temp, file);
    } catch (err) {
        try { fs.unlinkSync(temp); } catch (_) {}
        throw refuse(err.code === 'ENOSPC' ? 'disk-full' : 'write');
    }
    syncFolder(real);
}

// What a start with these layers would use: a key the operator set keeps the operator's value, the
// other keys take the stored viewer choice when there is one, else the base (tweaks.json default).
function effective(base, operator, stored) {
    var op = operator || {};
    var take = function(key) { return !op[key] && stored ? stored[key] : base[key]; };
    return { bindLan: take('bindLan'), bindHost: take('bindHost') };
}

module.exports = {
    FILE_NAME: FILE_NAME,
    MAX_BYTES: MAX_BYTES,
    WARNING: WARNING,
    read: read,
    load: load,
    write: write,
    effective: effective
};
