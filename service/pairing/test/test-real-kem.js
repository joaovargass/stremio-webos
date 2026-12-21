'use strict';

// Honest ML-KEM-768 adapter checks. PairingService flow tests stay on the
// toy KEM until that unit lands; this file is the real-KEM path: sizes,
// injected interface, seeded keygen, and encapsulate/decapsulate.

var assert = require('assert');
var crypto = require('crypto');
var harness = require('./support/harness');
var realKem = require('../mlkem768');

function sizes(suite) {
  suite.ok('real adapter matches ML-KEM-768 sizes and the injected interface', function () {
    assert.strictEqual(realKem.ekLength, 1184);
    assert.strictEqual(realKem.ctLength, 1088);
    assert.strictEqual(realKem.ssLength, 32);
    assert.strictEqual(typeof realKem.keygen, 'function');
    assert.strictEqual(typeof realKem.validateEk, 'function');
    assert.strictEqual(typeof realKem.encapsulate, 'function');
    assert.strictEqual(typeof realKem.decapsulate, 'function');
    var pair = realKem.keygen();
    assert.strictEqual(pair.ek.length, 1184);
    assert.ok(pair.dk.length > realKem.ssLength);
    realKem.validateEk(pair.ek);
  });
}

function honestFlow(suite) {
  suite.ok('honest encapsulate/decapsulate round trip with seeded keygen', function () {
    var pair = realKem.keygen();
    var m = crypto.randomBytes(32);
    var enc = realKem.encapsulate(pair.ek, m);
    assert.strictEqual(enc.ct.length, realKem.ctLength);
    assert.strictEqual(enc.ss.length, realKem.ssLength);
    var ss = realKem.decapsulate(pair.dk, enc.ct);
    assert.ok(crypto.timingSafeEqual(ss, enc.ss));
  });
}

function run() {
  var suite = harness.makeSuite('device service: honest flow with real ML-KEM-768');
  sizes(suite);
  honestFlow(suite);
  return Promise.resolve(suite.summary());
}

function main() {
  return run().then(function (summary) {
    console.log(summary.passed + ' passed, ' + summary.failed + ' failed');
    if (summary.failed > 0) process.exitCode = 1;
  });
}

module.exports = { run: run };

if (require.main === module) {
  main().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
