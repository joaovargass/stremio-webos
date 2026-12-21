'use strict';

var assert = require('assert');
var hybrid = require('../hybrid');
var harness = require('./support/harness');

function run() {
  var suite = harness.makeSuite('X25519 hybrid');
  suite.ok('valid exchange agrees on the shared secret', function () {
    var a = hybrid.generateKeyPair();
    var b = hybrid.generateKeyPair();
    assert(hybrid.sharedSecret(a.privateKey, b.publicKey).equals(
      hybrid.sharedSecret(b.privateKey, a.publicKey)));
  });
  suite.ok('all-zero public key raises PairingError', function () {
    var pair = hybrid.generateKeyPair();
    var caught;
    try { hybrid.sharedSecret(pair.privateKey, Buffer.alloc(32)); } catch (err) { caught = err; }
    assert(caught instanceof Error);
    assert.strictEqual(caught.name, 'PairingError');
    assert.strictEqual(caught.code, 'x25519');
  });
  suite.ok('low-order peer keys raise PairingError', function () {
    var pair = hybrid.generateKeyPair();
    var low = Buffer.alloc(32); low[0] = 1;
    var caught;
    try { hybrid.sharedSecret(pair.privateKey, low); } catch (err) { caught = err; }
    assert(caught instanceof Error);
    assert.strictEqual(caught.name, 'PairingError');
    assert.strictEqual(caught.code, 'x25519');
  });
  suite.ok('high bit is masked before key agreement', function () {
    var a = hybrid.generateKeyPair();
    var b = hybrid.generateKeyPair();
    var masked = Buffer.from(b.publicKey); masked[31] &= 0x7f;
    var high = Buffer.from(masked); high[31] |= 0x80;
    assert(hybrid.sharedSecret(a.privateKey, high).equals(
      hybrid.sharedSecret(a.privateKey, masked)));
  });
  return Promise.resolve(suite.summary());
}

module.exports = { run: run };

if (require.main === module) {
  run().then(function (result) {
    console.log(result.passed + ' passed, ' + result.failed + ' failed');
    if (result.failed) process.exitCode = 1;
  }).catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
