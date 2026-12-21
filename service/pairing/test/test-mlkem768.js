'use strict';

var assert = require('assert');
var child = require('child_process');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var harness = require('./support/harness');
var kem = require('../mlkem768');

var ADAPTER = path.join(__dirname, '..', 'mlkem768.js');
var PRODUCT = path.join(__dirname, '..', '..', 'mlkem.cjs');
var NODE12 = path.join(
  '/private',
  'tmp',
  'rev-pairing2-src',
  'node-runtimes',
  'v12.22.12-darwin-x64',
  'node-v12.22.12-darwin-x64',
  'bin',
  'node'
);

function lengthChecks(suite) {
  suite.ok('wrong lengths rejected', function () {
    var pair = kem.keygen();
    assert.throws(function () {
      kem.validateEk(Buffer.alloc(kem.ekLength - 1));
    }, /encapsulation key length/);
    assert.throws(function () {
      kem.encapsulate(pair.ek, Buffer.alloc(16));
    }, /m length/);
    assert.throws(function () {
      kem.decapsulate(pair.dk, Buffer.alloc(kem.ctLength - 1));
    }, /ct length/);
    assert.throws(function () {
      kem.validateEk(crypto.randomBytes(kem.ekLength));
    }, /wrong publicKey modulus/);
  });
}

function deterministicEncaps(suite) {
  suite.ok('encapsulate with caller m is deterministic', function () {
    var pair = kem.keygen();
    var fixed = Buffer.alloc(32, 0x2a);
    var a = kem.encapsulate(pair.ek, fixed);
    var b = kem.encapsulate(pair.ek, fixed);
    assert.ok(crypto.timingSafeEqual(a.ct, b.ct));
    assert.ok(crypto.timingSafeEqual(a.ss, b.ss));
  });
}

function implicitRejection(suite) {
  suite.ok('tampered ciphertext uses implicit rejection not a throw oracle', function () {
    var pair = kem.keygen();
    var enc = kem.encapsulate(pair.ek, crypto.randomBytes(32));
    var honest = kem.decapsulate(pair.dk, enc.ct);
    var tampered = Buffer.from(enc.ct);
    tampered[0] ^= 0x01;
    var rejected;
    var tamperErr = null;
    try {
      rejected = kem.decapsulate(pair.dk, tampered);
    } catch (err) {
      tamperErr = err;
    }
    assert.strictEqual(tamperErr, null, 'tampered ct must not throw');
    assert.ok(!crypto.timingSafeEqual(rejected, honest), 'implicit rejection changes ss');
    assert.throws(function () {
      kem.decapsulate(pair.dk, enc.ct.slice(0, 64));
    }, /ct length/);
  });
}

function productLoads(suite) {
  suite.ok('product mlkem.cjs loads on current Node', function () {
    var mod = require(PRODUCT);
    assert.ok(mod && mod.ml_kem768 && typeof mod.ml_kem768.keygen === 'function');
  });
}

function node12ParseFails(suite) {
  suite.ok('Node 12.22 require of mlkem.cjs fails to parse', function () {
    assert.strictEqual(fs.existsSync(NODE12), true, 'official Node 12.22.12 binary');
    var result = child.spawnSync(
      NODE12,
      ['-e', "require('../mlkem.cjs')"],
      {
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8',
        timeout: 30000
      }
    );
    assert.notStrictEqual(result.status, 0, 'Node 12 must not load mlkem.cjs');
    assert.ok(
      String(result.stderr).indexOf('SyntaxError') !== -1,
      'failure is a parse error, not a fake KEM'
    );
  });
}

function adapterSource(suite) {
  suite.ok('adapter requires product mlkem.cjs, seeded keygen, no fake KEM', function () {
    var src = fs.readFileSync(ADAPTER, 'utf8');
    assert.ok(src.indexOf("require('../mlkem.cjs')") !== -1);
    assert.ok(/\brandomBytes\s*\(\s*64\s*\)/.test(src));
    assert.strictEqual(src.indexOf('toy-kem'), -1);
    assert.strictEqual(/PRODUCT_MLKEM\.keygen\(\s*\)/.test(src), false);
  });
}

function run() {
  var suite = harness.makeSuite('ML-KEM-768 product adapter');
  lengthChecks(suite);
  deterministicEncaps(suite);
  implicitRejection(suite);
  productLoads(suite);
  node12ParseFails(suite);
  adapterSource(suite);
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
