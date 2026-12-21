'use strict';

// Phone page crypto bundle: vendored tweetnacl (X25519) and the generated
// ML-KEM-768 encapsulator. Syntax floor, hash pins, RFC 7748 vectors,
// interoperability with the service's real KEM adapter and X25519, and an
// honest hybrid flow in an old-browser vm against the real service.

var assert = require('assert');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var harness = require('./support/harness');
var fixture = require('./support/service-fixture');
var browser = require('./support/phone-browser');
var serve = require('../phone-serve');
var realKem = require('../mlkem768');
var hybrid = require('../hybrid');

var ROOT = path.join(__dirname, '..');
var KAT = require('./support/mlkem-kat.json');
var FORBIDDEN = [
  { name: 'BigInt', source: 'BigInt|[0-9]n\\b' },
  { name: 'optional chaining', source: '\\?\\.(?![0-9])' },
  { name: 'nullish operators', source: '\\?\\?' },
  { name: 'private field', source: '[^\\w$"\'/]#[A-Za-z_]' },
  { name: 'globalThis', source: 'globalThis' }
];

function hex(buf) { return Buffer.from(buf).toString('hex'); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function u8(buf) { return new Uint8Array(buf); }

function readAcorn() {
  try {
    return require('../../../node_modules/acorn');
  } catch (err) {
    return null;
  }
}

function syntaxChecks(suite) {
  var served = serve.loadJs();
  var acorn = readAcorn();
  suite.ok('served script parses as ES2017 (acorn, ecmaVersion 2017)', function () {
    if (!acorn) {
      console.log('  SKIP acorn is not installed; the token scan below still runs');
      return;
    }
    acorn.parse(served, { ecmaVersion: 2017, sourceType: 'script' });
  });
  suite.ok('vendor files carry none of the post-ES2017 tokens', function () {
    serve.VENDOR_FILES.forEach(function (name) {
      var code = fs.readFileSync(path.join(ROOT, name), 'utf8');
      FORBIDDEN.forEach(function (rule) {
        assert(!new RegExp(rule.source).test(code), name + ': ' + rule.name);
      });
    });
  });
  suite.ok('vendor files match the SHA-256 pins in vendor/SHA256SUMS', function () {
    var lines = fs.readFileSync(path.join(ROOT, 'vendor', 'SHA256SUMS'), 'utf8').trim().split('\n');
    assert(lines.length >= 4, 'pins listed');
    lines.forEach(function (line) {
      var parts = line.split(/\s+/);
      var file = fs.readFileSync(path.join(ROOT, 'vendor', parts[1]));
      assert.strictEqual(sha(file), parts[0], parts[1]);
    });
  });
}

function x25519Checks(suite) {
  var ctx = browser.loadCryptoPage();
  var nacl = ctx.nacl;
  var suiteObj = ctx.PairPhoneCrypto.build(nacl, ctx.PairPhoneMlKem768, ctx.PairPhoneFlow.randomBytes);
  var x = suiteObj.x25519;

  function hx(s) { return u8(Buffer.from(s, 'hex')); }

  suite.ok('RFC 7748 section 5.2 vector 1 and section 6.1 Diffie-Hellman', function () {
    var out = nacl.scalarMult(
      hx('a546e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449ac4'),
      hx('e6db6867583030db3594c1a424b15f7c726624ec26b3353b10a903a6d0ab1c4c')
    );
    assert.strictEqual(hex(out), 'c3da55379de9c6908e94ea4df28d084f32eccf03491c71f754b4075577a28552');
    var ap = hx('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    var bp = hx('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    var apub = nacl.scalarMult.base(ap);
    var bpub = nacl.scalarMult.base(bp);
    assert.strictEqual(hex(apub), '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
    assert.strictEqual(hex(bpub), 'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
    var shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
    assert.strictEqual(hex(x.sharedSecret(ap, bpub)), shared);
    assert.strictEqual(hex(x.sharedSecret(bp, apub)), shared);
  });

  suite.ok('page X25519 agrees with the service X25519 both ways', function () {
    var i;
    for (i = 0; i < 20; i += 1) {
      var page = x.generateKeyPair();
      var svc = hybrid.generateKeyPair();
      assert.strictEqual(page.publicKey.length, 32);
      var a = x.sharedSecret(page.privateKey, u8(svc.publicKey));
      var b = hybrid.sharedSecret(Buffer.from(svc.privateKey), Buffer.from(page.publicKey));
      assert.strictEqual(hex(a), hex(b));
    }
  });

  suite.ok('page X25519 rejects bad lengths and an all-zero shared secret', function () {
    var pair = x.generateKeyPair();
    assert.throws(function () { x.sharedSecret(pair.privateKey, new Uint8Array(31)); }, /32 bytes/);
    assert.throws(function () { x.sharedSecret(new Uint8Array(5), pair.publicKey); }, /32 bytes/);
    assert.throws(function () { x.sharedSecret(pair.privateKey, new Uint8Array(32)); }, /all zero/);
  });
}

function kemKnownAnswers(suite) {
  var kem = browser.loadCryptoPage().PairPhoneMlKem768;
  suite.ok('browser ML-KEM-768 matches the pinned vectors and the service adapter', function () {
    KAT.vectors.forEach(function (v) {
      var pair = require('../../mlkem.cjs').ml_kem768.keygen(Buffer.from(v.seed, 'hex'));
      assert.strictEqual(sha(pair.publicKey), v.ekSha256);
      var out = kem.encapsulate(u8(pair.publicKey), u8(Buffer.from(v.m, 'hex')));
      assert.strictEqual(sha(out.ct), v.ctSha256);
      assert.strictEqual(hex(out.ss), v.ss);
      var svc = realKem.encapsulate(Buffer.from(pair.publicKey), Buffer.from(v.m, 'hex'));
      assert.strictEqual(hex(svc.ct), hex(out.ct));
      assert.strictEqual(hex(svc.ss), hex(out.ss));
    });
  });
}

function kemInterop(suite) {
  var ctx = browser.loadCryptoPage();
  var kem = ctx.PairPhoneMlKem768;
  suite.ok('sizes match the service adapter', function () {
    assert.strictEqual(kem.ekLength, realKem.ekLength);
    assert.strictEqual(kem.ctLength, realKem.ctLength);
    assert.strictEqual(kem.ssLength, realKem.ssLength);
  });
  suite.ok('browser encapsulates, service decapsulates: 100 random keys', function () {
    var i;
    for (i = 0; i < 100; i += 1) {
      var pair = realKem.keygen();
      var m = crypto.randomBytes(32);
      var out = kem.encapsulate(u8(pair.ek), u8(m));
      assert.strictEqual(out.ct.length, 1088);
      assert.strictEqual(hex(realKem.decapsulate(pair.dk, Buffer.from(out.ct))), hex(out.ss));
      var svc = realKem.encapsulate(pair.ek, m);
      assert.strictEqual(hex(svc.ct), hex(out.ct), 'same m gives the same ciphertext');
      assert.strictEqual(hex(svc.ss), hex(out.ss));
    }
  });
  suite.ok('encapsulation leaves its inputs unchanged and is repeatable', function () {
    var pair = realKem.keygen();
    var other = realKem.keygen();
    var ek = u8(pair.ek);
    var m = u8(crypto.randomBytes(32));
    var copyEk = hex(ek);
    var copyM = hex(m);
    var first = kem.encapsulate(ek, m);
    kem.encapsulate(u8(other.ek), u8(crypto.randomBytes(32)));
    var again = kem.encapsulate(ek, m);
    assert.strictEqual(hex(first.ct), hex(again.ct));
    assert.strictEqual(copyEk, hex(ek));
    assert.strictEqual(copyM, hex(m));
  });
  suite.ok('input checks reject bad ek, unreduced ek, bad m and non-bytes', function () {
    var pair = realKem.keygen();
    var bad = u8(pair.ek);
    assert.throws(function () { kem.validateEk(new Uint8Array(1183)); }, /length/);
    assert.throws(function () { kem.validateEk(Array.prototype.slice.call(pair.ek)); }, /length/);
    bad[0] = 0xff;
    bad[1] = 0x0f;
    assert.throws(function () { kem.validateEk(bad); }, /modulus/);
    assert.throws(function () { kem.encapsulate(u8(pair.ek), new Uint8Array(31)); }, /length/);
    assert.throws(function () { realKem.validateEk(Buffer.from(bad)); });
  });
}

function hybridFlow(suite) {
  return suite.okAsync('browser bundle completes an honest hybrid flow with the real KEM', function () {
    var ctx = browser.loadCryptoPage();
    var flow = ctx.PairPhoneFlow;
    assert.strictEqual(flow.ready(), true, 'page installs the suite itself');
    return fixture.withService(function (service) {
      var phone = new flow.Phone({});
      return fixture.start(service, {
        m1: function () { return Buffer.from(phone.m1()); },
        receiveM2: function (body) { phone.receiveM2(u8(body)); }
      }).then(function (started) {
        assert.strictEqual(started.response.status, 200);
        return fixture.driveToApproval(service, {
          m3: function () { return Buffer.from(phone.m3()); },
          receiveM4: function (body) { phone.receiveM4(u8(body)); },
          m5: function () { return Buffer.from(phone.m5()); },
          receiveM6: function (body) { phone.receiveM6(u8(body)); },
          m7: function () { return Buffer.from(phone.m7()); },
          m8: function () { return Buffer.from(phone.m8()); }
        }, started.sessionId).then(function () {
          var approval = service.getApproval();
          assert.strictEqual(approval.sas, phone.keys.sas, 'SAS equal on both sides');
          return service.allow(approval.prompt).then(function (allowed) {
            assert.strictEqual(allowed.status, 200);
            phone.receiveM9(u8(service.poll(started.sessionId).body));
            assert.strictEqual(phone.keys.sas, allowed.sas);
          });
        });
      });
    }, { kem: realKem });
  });
}

function failClosed(suite) {
  suite.ok('without a vendored library the flow stays not ready', function () {
    var ctx = browser.load(['phone-bytes.js', 'phone-sha256.js', 'phone-hash.js', 'phone-flow.js'],
      browser.browserSandbox());
    browser.load(['phone-crypto.js'], ctx);
    assert.strictEqual(ctx.PairPhoneFlow.ready(), false);
    browser.load(['vendor/nacl.min.js'], ctx);
    assert.strictEqual(ctx.PairPhoneCrypto.install(ctx), false);
    assert.strictEqual(ctx.PairPhoneFlow.ready(), false);
  });
}

function run() {
  var suite = harness.makeSuite('phone page crypto bundle');
  syntaxChecks(suite);
  x25519Checks(suite);
  kemKnownAnswers(suite);
  kemInterop(suite);
  failClosed(suite);
  return hybridFlow(suite).then(function () { return suite.summary(); });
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
