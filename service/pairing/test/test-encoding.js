'use strict';

var assert = require('assert');
var enc = require('../encoding');
var harness = require('./support/harness');

function fixtures() {
  return {
    pId: Buffer.alloc(16, 0x11),
    np: Buffer.alloc(16, 0x22),
    dId: Buffer.alloc(16, 0x33),
    nd: Buffer.alloc(16, 0x44),
    ck: Buffer.alloc(32, 0xa1),
    cp: Buffer.alloc(32, 0xa2),
    cd: Buffer.alloc(32, 0xa3),
    xp: Buffer.alloc(32, 0xb1),
    xd: Buffer.alloc(32, 0xb2),
    ek: Buffer.alloc(1184, 0xc1),
    ct: Buffer.alloc(1088, 0xd1),
    masked: Buffer.alloc(32, 0xe1),
    conf: Buffer.alloc(32, 0x55)
  };
}

function expectPairing(fn, code, forbidden) {
  var err = harness.expectThrow(fn, code);
  assert.strictEqual(err.name, 'PairingError');
  if (forbidden) {
    assert.strictEqual(String(err.message).indexOf(forbidden), -1);
  }
  return err;
}

function basicChecks(suite) {
  var v = fixtures();

  suite.ok('M1 round trip, 41 bytes', function () {
    var wire = enc.encodeM1(v.pId, v.np);
    assert.strictEqual(wire.length, 41);
    var m1 = enc.parseM1(wire);
    assert(m1.pId.equals(v.pId));
    assert(m1.np.equals(v.np));
  });

  suite.ok('M2 round trip, 41 bytes', function () {
    var wire = enc.encodeM2(v.dId, v.nd);
    assert.strictEqual(wire.length, 41);
    var m2 = enc.parseM2(wire);
    assert(m2.dId.equals(v.dId));
    assert(m2.nd.equals(v.nd));
  });

  suite.ok('M3 round trip, 68 bytes', function () {
    var wire = enc.encodeM3(v.ck, v.cp);
    assert.strictEqual(wire.length, 68);
    var m3 = enc.parseM3(wire);
    assert(m3.ck.equals(v.ck));
    assert(m3.cp.equals(v.cp));
  });

  suite.ok('M4 round trip, 36 bytes', function () {
    var wire = enc.encodeM4(v.cd);
    assert.strictEqual(wire.length, 36);
    assert(enc.parseM4(wire).cd.equals(v.cd));
  });

  suite.ok('M5 round trip, 36 bytes', function () {
    var wire = enc.encodeM5(v.xp);
    assert.strictEqual(wire.length, 36);
    assert(enc.parseM5(wire).xp.equals(v.xp));
  });

  suite.ok('lp round trip and length prefix', function () {
    var wire = enc.lp(Buffer.from('abc'));
    assert.deepStrictEqual(Array.prototype.slice.call(wire), [0, 3, 97, 98, 99]);
  });
}

function kemChecks(suite) {
  var v = fixtures();

  suite.ok('M6 round trip, 1220 bytes', function () {
    var wire = enc.encodeM6(v.xd, v.ek);
    assert.strictEqual(wire.length, 1220);
    var m6 = enc.parseM6(wire, v.ek.length);
    assert(m6.xd.equals(v.xd));
    assert(m6.md.equals(v.ek));
  });

  suite.ok('M7 round trip, 1124 bytes', function () {
    var wire = enc.encodeM7(v.ct, v.masked);
    assert.strictEqual(wire.length, 1124);
    var m7 = enc.parseM7(wire, v.ct.length);
    assert(m7.ct.equals(v.ct));
    assert(m7.maskedM.equals(v.masked));
  });

  suite.ok('M8 and M9 round trip, 36 bytes each', function () {
    assert.strictEqual(enc.encodeM8(v.conf).length, 36);
    assert(enc.parseM8(enc.encodeM8(v.conf)).confirmP.equals(v.conf));
    assert.strictEqual(enc.encodeM9(v.conf).length, 36);
    assert(enc.parseM9(enc.encodeM9(v.conf)).confirmD.equals(v.conf));
  });
}

function rejectionChecks(suite) {
  var v = fixtures();

  suite.ok('M1 rejects a trailing byte', function () {
    var wire = Buffer.concat([enc.encodeM1(v.pId, v.np), Buffer.from([0])]);
    harness.expectThrow(function () { enc.parseM1(wire); }, 'parse');
  });

  suite.ok('M1 rejects the wrong label', function () {
    harness.expectThrow(function () { enc.parseM1(enc.encodeM2(v.dId, v.nd)); }, 'parse');
  });

  suite.ok('M1 rejects suite 0x0101 (downgrade)', function () {
    var wire = enc.encodeM1(v.pId, v.np);
    wire.writeUInt16BE(0x0101, 1);
    harness.expectThrow(function () { enc.parseM1(wire); }, 'suite');
  });

  suite.ok('M6 without the ML-KEM field is a parse error', function () {
    var classicalOnly = Buffer.concat([enc.label('M6'), v.xd]);
    harness.expectThrow(function () { enc.parseM6(classicalOnly, v.ek.length); }, 'parse');
  });

  suite.ok('M7 with a short ciphertext is a parse error', function () {
    var classicalOnly = Buffer.concat([enc.label('M7'), Buffer.alloc(32, 1), v.masked]);
    harness.expectThrow(function () { enc.parseM7(classicalOnly, v.ct.length); }, 'parse');
  });

  suite.ok('M7 with a trailing byte is rejected', function () {
    var wire = Buffer.concat([enc.encodeM7(v.ct, v.masked), Buffer.from([0])]);
    harness.expectThrow(function () { enc.parseM7(wire, v.ct.length); }, 'parse');
  });
}

function encoderLengthChecks(suite) {
  var v = fixtures();

  suite.ok('encodeM1 rejects a short nonce instead of emitting an unparsable M1', function () {
    expectPairing(function () { enc.encodeM1(v.pId, Buffer.alloc(15, 0x22)); }, 'encoding');
  });

  suite.ok('encodeM3 rejects a short commitment instead of emitting an unparsable M3', function () {
    expectPairing(function () { enc.encodeM3(Buffer.alloc(31, 0xa1), v.cp); }, 'encoding');
  });

  suite.ok('encodeM5 rejects a short X25519 public key instead of emitting an unparsable M5', function () {
    expectPairing(function () { enc.encodeM5(Buffer.alloc(31, 0xb1)); }, 'encoding');
  });
}

function typeChecks(suite) {
  var v = fixtures();
  var marker = 'secret-marker-xyz';

  suite.ok('a string nonce is a PairingError and does not echo the value', function () {
    expectPairing(function () { enc.encodeM1(v.pId, marker); }, 'encoding', marker);
  });

  suite.ok('a string M5 argument is a PairingError and does not echo the value', function () {
    expectPairing(function () { enc.encodeM5(marker); }, 'encoding', marker);
  });

  suite.ok('a string M3 argument is a PairingError and does not echo the value', function () {
    expectPairing(function () { enc.encodeM3(marker, v.cp); }, 'encoding', marker);
  });
}

function integerChecks(suite) {
  suite.ok('u8 and u16be accept the inclusive range and reject maskable values', function () {
    assert.deepStrictEqual(Array.prototype.slice.call(enc.u8(0)), [0]);
    assert.deepStrictEqual(Array.prototype.slice.call(enc.u8(255)), [255]);
    assert.strictEqual(enc.u16be(0).readUInt16BE(0), 0);
    assert.strictEqual(enc.u16be(65535).readUInt16BE(0), 65535);
    expectPairing(function () { enc.u8(256); }, 'encoding');
    expectPairing(function () { enc.u8(-1); }, 'encoding');
    expectPairing(function () { enc.u8('5'); }, 'encoding');
    expectPairing(function () { enc.u8(1.5); }, 'encoding');
    expectPairing(function () { enc.u16be(65536); }, 'encoding');
    expectPairing(function () { enc.u16be('1'); }, 'encoding');
  });
}

function callerLengthChecks(suite) {
  var v = fixtures();
  var m6 = enc.encodeM6(v.xd, v.ek);
  var m7 = enc.encodeM7(v.ct, v.masked);

  suite.ok('parseM6 rejects a missing or zero encapsulation length', function () {
    expectPairing(function () { enc.parseM6(m6); }, 'parse');
    expectPairing(function () { enc.parseM6(m6, 0); }, 'parse');
  });

  suite.ok('parseM7 rejects a missing or zero ciphertext length', function () {
    expectPairing(function () { enc.parseM7(m7); }, 'parse');
    expectPairing(function () { enc.parseM7(m7, 0); }, 'parse');
  });
  suite.ok('M6 and M7 reject non-protocol KEM lengths', function () {
    harness.expectThrow(function () { enc.parseM6(m6, 1183); }, 'parse');
    harness.expectThrow(function () { enc.parseM7(m7, 1087); }, 'parse');
  });

  suite.ok('parseM6 refuses a hand-built 1183-byte encapsulation even when the caller length matches', function () {
    var body = Buffer.concat([enc.label('M6'), v.xd, Buffer.alloc(1183, 0xc1)]);
    assert.strictEqual(body.length, 4 + 32 + 1183);
    expectPairing(function () { enc.parseM6(body, 1183); }, 'parse');
  });
}

function run() {
  var suite = harness.makeSuite('message encoding');
  basicChecks(suite);
  kemChecks(suite);
  rejectionChecks(suite);
  encoderLengthChecks(suite);
  typeChecks(suite);
  integerChecks(suite);
  callerLengthChecks(suite);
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
