// Encrypted channel between the TV and a computer on the home network, safe against a future quantum computer.
// The key exchange is hybrid: X25519 and ML-KEM-768 (FIPS 203) are both run and their secrets joined, so the
// channel holds unless both are broken. A 256-bit pre-shared key made at pairing is mixed into the key schedule,
// so only a paired TV and the computer that paired with it get matching keys (mutual authentication that does
// not rest on public-key cryptography). Records are AES-256-GCM with one key per direction and a counter nonce.
// The same file runs on the TV (Node 16) and on the computer.
//
// Wire format
//   client hello  "SPQ1" | mode(1) | key id(8) | X25519 public(32) | ML-KEM public(1184) | nonce(32)
//   server hello  "SPQ1" | X25519 public(32) | ML-KEM cipher text(1088) | nonce(32)
//   records       length(2, of the cipher text with its tag) | AES-256-GCM(type(1) | body)
// Mode 1 is a normal connection (the pre-shared key is the salt of the key schedule), mode 2 is pairing (the
// salt is the pairing code shown on the TV, and the computer answers with a new pre-shared key).
var crypto = require('crypto');
var net = require('net');
var stream = require('stream');
var mlkem = require('./mlkem.cjs').ml_kem768;

var MAGIC = Buffer.from('SPQ1');
var MODE_NORMAL = 1;
var MODE_PAIR = 2;
var CLIENT_HELLO_BYTES = 4 + 1 + 8 + 32 + 1184 + 32;
var SERVER_HELLO_BYTES = 4 + 32 + 1088 + 32;
var MAX_PLAINTEXT = 16384;
var TAG_BYTES = 16;
var TYPE = { DATA: 0x00, CONNECT: 0x01, PAIR: 0x02, OK: 0x80, PAIRED: 0x81, ERROR: 0x7F };
var X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
var HANDSHAKE_TIMEOUT_MS = 8000;
var KEM_REUSE_MS = 600000;
var PAIR_CODE_DIGITS = 10;
var PAIR_FAIL_LIMIT = 5;
var PAIR_LOCK_MS = 300000;
var kemCache = null;
var pairFails = {};
if (typeof crypto.hkdfSync !== 'function' || typeof crypto.diffieHellman !== 'function') console.warn('[secure] This Node build is missing hkdfSync or diffieHellman; the secure link cannot complete handshakes');

function pairingPeerLocked(addr) {
    var rec = pairFails[addr];
    if (!rec) return false;
    if (Date.now() > rec.until) {
        delete pairFails[addr];
        return false;
    }
    return rec.n >= PAIR_FAIL_LIMIT;
}

function notePairFail(addr) {
    if (!addr) return;
    var rec = pairFails[addr];
    if (!rec || Date.now() > rec.until) rec = pairFails[addr] = { n: 0, until: Date.now() + PAIR_LOCK_MS };
    rec.n++;
    rec.until = Date.now() + PAIR_LOCK_MS;
}

function keyIdOf(psk) {
    // Names a pre-shared key on the wire without revealing it
    return crypto.createHash('sha256').update('spq1 key id').update(psk).digest().slice(0, 8);
}

function x25519Pair() {
    var pair = crypto.generateKeyPairSync('x25519');
    return { privateKey: pair.privateKey, publicRaw: pair.publicKey.export({ type: 'spki', format: 'der' }).slice(-32) };
}

function x25519Shared(privateKey, peerRaw) {
    var peer = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, peerRaw]), format: 'der', type: 'spki' });
    return crypto.diffieHellman({ privateKey: privateKey, publicKey: peer });
}

function kemPair() {
    // The ML-KEM key pair is reused for a few minutes: the TV makes one in about 100 ms, and every connection of a playing video would pay it
    if (kemCache && Date.now() - kemCache.at < KEM_REUSE_MS) return kemCache.pair;
    kemCache = { at: Date.now(), pair: mlkem.keygen(crypto.randomBytes(64)) };
    return kemCache.pair;
}

function deriveKeys(salt, x25519Secret, kemSecret, transcript) {
    // HKDF-SHA256: the salt is the pre-shared key or the pairing code, the input both key exchanges, the context the whole handshake
    var okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.concat([x25519Secret, Buffer.from(kemSecret)]), salt, Buffer.concat([Buffer.from('spq1 keys'), crypto.createHash('sha256').update(transcript).digest()]), 64));
    return { clientToServer: okm.slice(0, 32), serverToClient: okm.slice(32, 64) };
}

function nonce(counter) {
    var iv = Buffer.alloc(12);
    iv.writeUInt32BE(Math.floor(counter / 4294967296), 4);
    iv.writeUInt32BE(counter % 4294967296, 8);
    return iv;
}

// A duplex stream over one TCP connection carrying encrypted records. The http client treats it as a socket.
function Channel(raw, sendKey, receiveKey) {
    stream.Duplex.call(this);
    this.raw = raw;
    this.sendKey = sendKey;
    this.receiveKey = receiveKey;
    this.sendCounter = 0;
    this.receiveCounter = 0;
    this.pending = Buffer.alloc(0);
    this.connecting = false;
    this.remoteAddress = raw.remoteAddress;
    this.remotePort = raw.remotePort;
    var self = this;
    raw.on('data', function(chunk) { self.receive(chunk); });
    raw.on('end', function() { self.push(null); });
    raw.on('error', function(err) { self.destroy(err); });
    raw.on('close', function() { self.destroy(); });
    raw.on('timeout', function() { self.emit('timeout'); });
    raw.on('drain', function() { self.emit('rawdrain'); });
    this.on('error', function() {});
}

Channel.prototype = Object.create(stream.Duplex.prototype);
Channel.prototype.constructor = Channel;

Channel.prototype.sendRecord = function(type, body) {
    // One encrypted record; false when the TCP buffer is full
    var plain = Buffer.concat([Buffer.from([type]), body || Buffer.alloc(0)]);
    var cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonce(this.sendCounter++));
    var head = Buffer.alloc(2);
    head.writeUInt16BE(plain.length + TAG_BYTES, 0);
    cipher.setAAD(head);
    var sealed = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return this.raw.write(Buffer.concat([head, sealed]));
};

Channel.prototype.receive = function(chunk) {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= 2) {
        var length = this.pending.readUInt16BE(0);
        if (length < 1 + TAG_BYTES || length > MAX_PLAINTEXT + 1 + TAG_BYTES) return this.destroy(new Error('invalid record length'));
        if (this.pending.length < 2 + length) return;
        var head = this.pending.slice(0, 2);
        var sealed = this.pending.slice(2, 2 + length);
        this.pending = this.pending.slice(2 + length);
        var plain;
        try {
            var decipher = crypto.createDecipheriv('aes-256-gcm', this.receiveKey, nonce(this.receiveCounter++));
            decipher.setAAD(head);
            decipher.setAuthTag(sealed.slice(length - TAG_BYTES));
            plain = Buffer.concat([decipher.update(sealed.slice(0, length - TAG_BYTES)), decipher.final()]);
        } catch (_) {
            // Anything not made with the shared keys, in order, is dropped with the connection
            return this.destroy(new Error('record authentication failed'));
        }
        var type = plain[0];
        var body = plain.slice(1);
        if (type === TYPE.DATA) {
            if (!this.push(body)) this.raw.pause();
        } else {
            this.emit('control', type, body);
        }
    }
};

Channel.prototype._read = function() {
    this.raw.resume();
};

Channel.prototype._write = function(chunk, encoding, callback) {
    var self = this;
    var offset = 0;
    var step = function() {
        while (offset < chunk.length) {
            var ok = self.sendRecord(TYPE.DATA, chunk.slice(offset, offset + MAX_PLAINTEXT));
            offset += MAX_PLAINTEXT;
            if (!ok && offset < chunk.length) return self.raw.once('drain', step);
        }
        callback();
    };
    step();
};

Channel.prototype._final = function(callback) {
    this.raw.end();
    callback();
};

Channel.prototype._destroy = function(err, callback) {
    this.raw.removeAllListeners('timeout');
    this.raw.destroy();
    callback(err);
};

// What the http client asks of a socket
Channel.prototype.setTimeout = function(ms, callback) {
    this.raw.setTimeout(ms);
    if (callback) this.once('timeout', callback);
    return this;
};
Channel.prototype.setNoDelay = function(on) { this.raw.setNoDelay(on); return this; };
Channel.prototype.setKeepAlive = function(on, delay) { this.raw.setKeepAlive(on, delay); return this; };
Channel.prototype.ref = function() { this.raw.ref(); return this; };
Channel.prototype.unref = function() { this.raw.unref(); return this; };
Channel.prototype.address = function() { return this.raw.address(); };

function readExactly(raw, bytes, timeoutMs, callback) {
    // The next `bytes` bytes of a connection, with anything after them handed back untouched
    var chunks = [];
    var have = 0;
    var finished = false;
    var finish = function(err, data, rest) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        raw.removeListener('data', onData);
        raw.removeListener('error', onError);
        raw.removeListener('close', onClose);
        callback(err, data, rest);
    };
    var onData = function(chunk) {
        chunks.push(chunk);
        have += chunk.length;
        if (have < bytes) return;
        var all = Buffer.concat(chunks);
        finish(null, all.slice(0, bytes), all.slice(bytes));
    };
    var onError = function(err) { finish(err); };
    var onClose = function() { finish(new Error('connection closed during the handshake')); };
    var timer = setTimeout(function() { finish(new Error('handshake timed out')); }, timeoutMs);
    raw.on('data', onData);
    raw.on('error', onError);
    raw.on('close', onClose);
}

// The first control record of a new channel; `rest` holds bytes that came with the handshake, read once the listener exists
function waitForRecord(channel, expected, timeoutMs, callback, rest) {
    var done = false;
    var finish = function(err, type, body) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        channel.removeListener('control', onControl);
        channel.removeListener('error', onError);
        channel.removeListener('close', onClose);
        callback(err, type, body);
    };
    var onControl = function(type, body) { finish(expected.indexOf(type) === -1 ? new Error('unexpected record ' + type) : null, type, body); };
    var onError = function(err) { finish(err); };
    var onClose = function() { finish(new Error('connection closed during the handshake')); };
    var timer = setTimeout(function() { finish(new Error('handshake timed out')); }, timeoutMs);
    channel.on('control', onControl);
    channel.on('error', onError);
    channel.on('close', onClose);
    if (rest && rest.length) channel.receive(rest);
}

function pairCodeOk(code) {
    return new RegExp('^\\d{' + PAIR_CODE_DIGITS + '}$').test(String(code || ''));
}

function completePairing(channel, rest, timeoutMs, done) {
    channel.sendRecord(TYPE.PAIR);
    waitForRecord(channel, [TYPE.PAIRED], timeoutMs, function(waitErr, type, body) {
        if (waitErr) return done(waitErr);
        if (!body || body.length < 32) return done(new Error('paired key missing'));
        channel.psk = body.slice(0, 32);
        channel.serverName = body.slice(32).toString('utf8');
        done(null, channel);
    }, rest);
}

function completeTargetConnect(channel, rest, options, timeoutMs, done) {
    var port = Buffer.alloc(2);
    port.writeUInt16BE(options.target, 0);
    channel.sendRecord(TYPE.CONNECT, port);
    waitForRecord(channel, [TYPE.OK], timeoutMs, function(waitErr) { done(waitErr, waitErr ? null : channel); }, rest);
}

function applyServerHello(raw, err, reply, rest, secret, hello, kem, ecdh, pairing, options, timeoutMs, done) {
    if (err) return done(err);
    if (!reply.slice(0, 4).equals(MAGIC)) return done(new Error('not a secure gateway'));
    var keys;
    try {
        var kemSecret = mlkem.decapsulate(reply.slice(36, 36 + 1088), kem.secretKey);
        keys = deriveKeys(secret, x25519Shared(ecdh.privateKey, reply.slice(4, 36)), kemSecret, Buffer.concat([hello, reply]));
    } catch (e) {
        return done(e);
    }
    raw.setTimeout(0);
    var channel = new Channel(raw, keys.clientToServer, keys.serverToClient);
    if (pairing) return completePairing(channel, rest, timeoutMs, done);
    completeTargetConnect(channel, rest, options, timeoutMs, done);
}

function onClientConnected(raw, options, secret, pairing, timeoutMs, done) {
    var kem = kemPair();
    var ecdh = x25519Pair();
    var clientNonce = crypto.randomBytes(32);
    var hello = Buffer.concat([MAGIC, Buffer.from([pairing ? MODE_PAIR : MODE_NORMAL]), pairing ? Buffer.alloc(8) : keyIdOf(options.psk), ecdh.publicRaw, Buffer.from(kem.publicKey), clientNonce]);
    raw.write(hello);
    readExactly(raw, SERVER_HELLO_BYTES, timeoutMs, function(err, reply, rest) {
        applyServerHello(raw, err, reply, rest, secret, hello, kem, ecdh, pairing, options, timeoutMs, done);
    });
}

function connectDone(raw, state, callback, err, channel) {
    if (state.settled) return;
    state.settled = true;
    if (err) raw.destroy();
    callback(err, channel);
}

// Client side: connect to a gateway, prove the shared key, ask it to reach `target` (a port on the computer) and return the channel.
// options: host, port (gateway), psk (Buffer, 32 bytes) or pairingCode (string), target (port), mode 'normal' or 'pair', timeoutMs
function connect(options, callback) {
    var timeoutMs = options.timeoutMs || HANDSHAKE_TIMEOUT_MS;
    var pairing = options.mode === 'pair';
    var valid = pairing ? pairCodeOk(options.pairingCode) : Buffer.isBuffer(options.psk) && options.psk.length === 32 && Number.isInteger(options.target) && options.target > 0 && options.target < 65536;
    if (!valid) return process.nextTick(callback, new Error('secure link options are invalid'));
    var secret = pairing ? Buffer.from(String(options.pairingCode), 'utf8') : options.psk;
    var raw = net.connect({ host: options.host, port: options.port });
    var state = { settled: false };
    var done = function(err, channel) { connectDone(raw, state, callback, err, channel); };
    raw.setNoDelay(true);
    raw.on('error', function(err) { done(err); });
    raw.setTimeout(timeoutMs, function() { done(new Error('connection timed out')); });
    raw.on('connect', function() { onClientConnected(raw, options, secret, pairing, timeoutMs, done); });
}

function acceptSecretForHello(mode, keyId, options, remoteAddress) {
    if (mode === MODE_PAIR && pairingPeerLocked(remoteAddress)) return null;
    if (mode === MODE_NORMAL) return options.lookupPsk(keyId);
    if (mode === MODE_PAIR) {
        var code = options.pairingCode();
        return code ? Buffer.from(String(code), 'utf8') : null;
    }
    return null;
}

function serverHelloReply(secret, hello) {
    var clientEcdh = hello.slice(13, 45);
    var clientKem = hello.slice(45, 45 + 1184);
    var ecdh = x25519Pair();
    var sealed = mlkem.encapsulate(clientKem, crypto.randomBytes(32));
    var reply = Buffer.concat([MAGIC, ecdh.publicRaw, Buffer.from(sealed.cipherText), crypto.randomBytes(32)]);
    var keys = deriveKeys(secret, x25519Shared(ecdh.privateKey, clientEcdh), sealed.sharedSecret, Buffer.concat([hello, reply]));
    return { reply: reply, keys: keys };
}

function finishAcceptChannel(channel, mode, type, body, options, remoteAddress, onReady) {
    if (type === TYPE.PAIR) {
        var made = options.onPair(channel);
        if (!made) return channel.destroy();
        return channel.sendRecord(TYPE.PAIRED, Buffer.concat([made.psk, Buffer.from(made.name || '', 'utf8')]));
    }
    var port = body.length === 2 ? body.readUInt16BE(0) : 0;
    if ((options.allowedPorts || []).indexOf(port) === -1) return channel.destroy();
    channel.sendRecord(TYPE.OK);
    onReady(channel, port);
}

function failPairHandshake(mode, remote, options) {
    if (mode !== MODE_PAIR) return;
    notePairFail(remote);
    if (options.onPairFailed) options.onPairFailed();
}

function onAcceptRecord(channel, mode, options, remote, onReady, waitErr, type, body) {
    // A wrong key makes the first record fail its authentication: the connection just ends
    if (waitErr) {
        failPairHandshake(mode, remote, options);
        return channel.destroy();
    }
    finishAcceptChannel(channel, mode, type, body, options, remote, onReady);
}

function onClientHello(raw, options, onReady, err, hello, rest) {
    // Every refusal closes without a reply, so a stranger learns nothing about what is paired
    if (err || !hello.slice(0, 4).equals(MAGIC)) return raw.destroy();
    var mode = hello[4];
    var keyId = hello.slice(5, 13);
    var secret = acceptSecretForHello(mode, keyId, options, raw.remoteAddress);
    if (!secret) return raw.destroy();
    var built;
    try {
        built = serverHelloReply(secret, hello);
    } catch (_) {
        return raw.destroy();
    }
    raw.setTimeout(0);
    raw.write(built.reply);
    var channel = new Channel(raw, built.keys.serverToClient, built.keys.clientToServer);
    var remote = raw.remoteAddress;
    waitForRecord(channel, mode === MODE_PAIR ? [TYPE.PAIR] : [TYPE.CONNECT], HANDSHAKE_TIMEOUT_MS, function(waitErr, type, body) {
        onAcceptRecord(channel, mode, options, remote, onReady, waitErr, type, body);
    }, rest);
}

// Server side: take a TCP connection. options: lookupPsk(keyId Buffer) -> Buffer|null, pairingCode() -> string|null,
// onPair(channel) -> { psk, name }|null, onPairFailed() after a pairing hello with a wrong code, allowedPorts [..]. onReady(channel, targetPort) runs for an authenticated normal connection.
function accept(raw, options, onReady) {
    raw.setNoDelay(true);
    raw.on('error', function() {});
    raw.setTimeout(HANDSHAKE_TIMEOUT_MS, function() { raw.destroy(); });
    readExactly(raw, CLIENT_HELLO_BYTES, HANDSHAKE_TIMEOUT_MS, function(err, hello, rest) {
        onClientHello(raw, options, onReady, err, hello, rest);
    });
}

module.exports = { connect: connect, accept: accept, keyIdOf: keyIdOf, Channel: Channel, TYPE: TYPE, MODE: { NORMAL: MODE_NORMAL, PAIR: MODE_PAIR }, PAIR_CODE_DIGITS: PAIR_CODE_DIGITS, pairCodeOk: pairCodeOk };
