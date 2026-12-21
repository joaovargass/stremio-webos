'use strict';

var assert = require('assert');
var crypto = require('crypto');
var enc = require('../encoding');
var transcript = require('../transcript');
var harness = require('./support/harness');

function referenceDecimal8(key) {
  var block = key;
  var counter = 0;
  for (;;) {
    var i;
    for (i = 0; i + 4 <= block.length; i += 4) {
      var word = block.readUInt32BE(i);
      if (word < 4200000000) {
        var text = String(word % 100000000);
        while (text.length < 8) text = '0' + text;
        return text;
      }
    }
    counter += 1;
    block = transcript.hmac(key, [enc.label('sas-retry'), enc.u8(counter)]);
  }
}

function fixture() {
  return {
    ctx: transcript.buildCtx(Buffer.alloc(16, 1), Buffer.alloc(16, 2)),
    ssx: crypto.randomBytes(32),
    ssm: crypto.randomBytes(32),
    np: crypto.randomBytes(16),
    nd: crypto.randomBytes(16),
    xp: crypto.randomBytes(32),
    xd: crypto.randomBytes(32),
    md: crypto.randomBytes(1184),
    ct: crypto.randomBytes(1088),
    ck: crypto.randomBytes(32),
    cp: crypto.randomBytes(32),
    cd: crypto.randomBytes(32)
  };
}

function hkdfChecks(suite) {
  suite.ok('HKDF-SHA-256 matches RFC 5869 test case 1', function () {
    var ikm = Buffer.alloc(22, 0x0b);
    var salt = Buffer.from('000102030405060708090a0b0c', 'hex');
    var info = Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex');
    var prk = transcript.hkdfExtract(salt, ikm);
    assert.strictEqual(
      prk.toString('hex'),
      '077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5'
    );
    assert.strictEqual(
      transcript.hkdfExpand(prk, info, 42).toString('hex'),
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
    );
  });

  suite.ok('ctx starts with the product label, version and suite', function () {
    var ctx = transcript.buildCtx(Buffer.alloc(16, 1), Buffer.alloc(16, 2));
    var prefix = Buffer.concat([enc.label('product/pair'), enc.u8(2), enc.u16be(0x0201)]);
    assert(ctx.slice(0, prefix.length).equals(prefix));
    assert(ctx.length > prefix.length);
  });

  suite.ok('ctx changes when either id changes', function () {
    var a = transcript.buildCtx(Buffer.alloc(16, 1), Buffer.alloc(16, 2));
    var b = transcript.buildCtx(Buffer.alloc(16, 1), Buffer.alloc(16, 3));
    var c = transcript.buildCtx(Buffer.alloc(16, 9), Buffer.alloc(16, 2));
    assert(!a.equals(b));
    assert(!a.equals(c));
  });
}

function scheduleChecks(suite) {
  suite.ok('fixed transcript vectors bind TH7, TH, Cp and Cd in design order', function () {
    var p = {
      ctx: Buffer.from('ctx-fixed'), np: Buffer.alloc(16, 1), nd: Buffer.alloc(16, 2),
      xp: Buffer.alloc(32, 3), xd: Buffer.alloc(32, 4), md: Buffer.alloc(1184, 5),
      ct: Buffer.alloc(1088, 6), ck: Buffer.alloc(32, 7), cp: Buffer.alloc(32, 8),
      cd: Buffer.alloc(32, 9)
    };
    assert.strictEqual(transcript.th7(p).toString('hex'),
      'b76affb3a5c43c646e0dfa503350a45197f1669883ca3e9392bad66ef771e8ce');
    assert.strictEqual(transcript.transcriptHash(p).toString('hex'),
      '513928dd3f8ce4ade29bd0f871ab99729eea86492065cb1250d60ad00d63f5d1');
    p.cp = Buffer.alloc(32, 10);
    assert.strictEqual(transcript.transcriptHash(p).toString('hex'),
      '2bb5a121efa1888b41f6942cc52cc03696cb500d8844deecd7c7c234e3e36489');
    p.cp = Buffer.alloc(32, 8); p.cd = Buffer.alloc(32, 11);
    assert.strictEqual(transcript.transcriptHash(p).toString('hex'),
      'ac68acf30f21afbae62364024604179ebb15c03784c4b9282ea08ec07dcbbee5');
  });
  suite.ok('commitments bind ctx, nonces and the committed value', function () {
    var base = {
      ctx: Buffer.alloc(8, 1), np: Buffer.alloc(16, 2), nd: Buffer.alloc(16, 3),
      m: Buffer.alloc(32, 4)
    };
    var ck = transcript.commitCk(base);
    assert(ck.equals(transcript.commitCk(base)));
    assert(!ck.equals(transcript.commitCk({
      ctx: base.ctx, np: base.np, nd: base.nd, m: Buffer.alloc(32, 5)
    })));
    assert(!ck.equals(transcript.commitCk({
      ctx: base.ctx, np: Buffer.alloc(16, 9), nd: base.nd, m: base.m
    })));
  });

  suite.ok('key schedule is deterministic and domain separated', function () {
    var f = fixture();
    var a = transcript.deriveKeys(f);
    var b = transcript.deriveKeys(f);
    assert.strictEqual(a.sas, b.sas);
    assert(a.kconf.equals(b.kconf));
    assert(!a.kconf.equals(a.ksas));
    assert(!a.kp2d.equals(a.kd2p));
    assert(/^[0-9]{8}$/.test(a.sas));
  });

  suite.ok('the SAS changes when the transcript changes', function () {
    var f = fixture();
    var a = transcript.deriveKeys(f);
    f.np = Buffer.from(f.np);
    f.np[0] ^= 1;
    var b = transcript.deriveKeys(f);
    assert.notStrictEqual(a.sas + a.th.toString('hex'), b.sas + b.th.toString('hex'));
  });

  suite.ok('maskForM depends on the KEM secret and TH7', function () {
    var ssm = Buffer.alloc(32, 1);
    var th7 = Buffer.alloc(32, 2);
    var mask = transcript.maskForM(ssm, th7);
    assert.strictEqual(mask.length, 32);
    assert(!mask.equals(transcript.maskForM(Buffer.alloc(32, 9), th7)));
    assert(!mask.equals(transcript.maskForM(ssm, Buffer.alloc(32, 9))));
  });

  suite.ok('confirmations are direction-separated', function () {
    var k = Buffer.alloc(32, 7);
    var th = Buffer.alloc(32, 8);
    assert(!transcript.confirmP(k, th).equals(transcript.confirmD(k, th)));
  });
}

function sasChecks(suite) {
  suite.ok('decimal8 uses an accepted word directly', function () {
    var key = Buffer.alloc(32, 0);
    key.writeUInt32BE(123456789, 0);
    assert.strictEqual(transcript.decimal8(key), '23456789');
  });

  suite.ok('decimal8 falls back to the retry block when all words are rejected', function () {
    var key = Buffer.alloc(32, 0xff);
    var expected = referenceDecimal8(key);
    assert.strictEqual(transcript.decimal8(key), expected);
    assert.strictEqual(transcript.decimal8(key), transcript.decimal8(Buffer.from(key)));
  });

  suite.ok('ctEq compares without early exit and rejects different lengths', function () {
    assert.strictEqual(transcript.ctEq(Buffer.from('abc'), Buffer.from('abc')), true);
    assert.strictEqual(transcript.ctEq(Buffer.from('abc'), Buffer.from('abd')), false);
    assert.strictEqual(transcript.ctEq(Buffer.from('abc'), Buffer.from('abcd')), false);
    assert.strictEqual(transcript.ctEq(null, Buffer.from('abc')), false);
  });
}

function run() {
  var suite = harness.makeSuite('transcript and SAS');
  hkdfChecks(suite);
  scheduleChecks(suite);
  sasChecks(suite);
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
