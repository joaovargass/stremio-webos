'use strict';

var assert = require('assert');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var harness = require('./support/harness');
var fixture = require('./support/service-fixture');
var toyKem = require('./support/toy-kem');
var enc = require('../encoding');
var transcript = require('../transcript');
var hybrid = require('../hybrid');
var bytes = require('../phone-bytes');
var sha = require('../phone-sha256');
var hash = require('../phone-hash');
var flow = require('../phone-flow');
var ui = require('../phone-ui');
var serve = require('../phone-serve');

function u8(buf) {
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}

function nodeCrypto() {
  return {
    x25519: {
      generateKeyPair: function () {
        var pair = hybrid.generateKeyPair();
        return { publicKey: u8(pair.publicKey), privateKey: u8(pair.privateKey) };
      },
      sharedSecret: function (priv, pub) {
        return u8(hybrid.sharedSecret(Buffer.from(priv), Buffer.from(pub)));
      }
    },
    kem: {
      validateEk: function (ek) { toyKem.validateEk(Buffer.from(ek)); },
      encapsulate: function (ek, m) {
        var out = toyKem.encapsulate(Buffer.from(ek), Buffer.from(m));
        return { ct: u8(out.ct), ss: u8(out.ss) };
      }
    }
  };
}

function hashChecks(suite) {
  suite.ok('SHA-256 matches Node crypto for abc and empty', function () {
    assert.strictEqual(
      Buffer.from(sha.sha256(bytes.ascii('abc'))).toString('hex'),
      crypto.createHash('sha256').update('abc').digest('hex')
    );
    assert.strictEqual(
      Buffer.from(sha.sha256(new Uint8Array(0))).toString('hex'),
      crypto.createHash('sha256').update('').digest('hex')
    );
  });

  suite.ok('HKDF-SHA-256 matches RFC 5869 test case 1', function () {
    var ikm = new Uint8Array(22);
    var salt = bytes.hexToBytes('000102030405060708090a0b0c');
    var info = bytes.hexToBytes('f0f1f2f3f4f5f6f7f8f9');
    var i;
    for (i = 0; i < ikm.length; i += 1) ikm[i] = 0x0b;
    assert.strictEqual(
      Buffer.from(hash.hkdfExtract(salt, ikm)).toString('hex'),
      '077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5'
    );
    assert.strictEqual(
      Buffer.from(hash.hkdfExpand(hash.hkdfExtract(salt, ikm), info, 42)).toString('hex'),
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'
    );
  });

  suite.ok('decimal8 matches the device transcript', function () {
    var key = Buffer.alloc(32, 0);
    key.writeUInt32BE(123456789, 0);
    assert.strictEqual(hash.decimal8(u8(key)), transcript.decimal8(key));
  });
}

function encodeChecks(suite) {
  suite.ok('phone M1 matches device encoding length 41', function () {
    var pId = new Uint8Array(16);
    var np = new Uint8Array(16);
    pId.fill(0x11);
    np.fill(0x22);
    var wire = bytes.encodeM1(pId, np);
    assert.strictEqual(wire.length, 41);
    assert(enc.encodeM1(Buffer.from(pId), Buffer.from(np)).equals(Buffer.from(wire)));
  });
}

function pageChecks(suite) {
  suite.ok('served HTML has design 6.6 no-offer text and a same-origin script', function () {
    var html = serve.loadHtml();
    assert.strictEqual(html.indexOf('placeholder'), -1);
    assert(html.indexOf(ui.TEXTS.noOffer) !== -1);
    assert(html.indexOf(ui.TEXTS.trust) !== -1);
    assert(html.indexOf('<script src="/pair?asset=js">') !== -1);
    assert(html.indexOf('<script>') === -1);
  });

  suite.ok('concatenated JS includes encoding, hash and screens', function () {
    var js = serve.loadJs();
    assert(js.indexOf('PairPhoneBytes') !== -1);
    assert(js.indexOf('PairPhoneSha256') !== -1);
    assert(js.indexOf(ui.TEXTS.connecting) !== -1);
    assert.strictEqual(js.indexOf('BigInt'), -1);
  });

  suite.ok('offer parser, SAS grouping and error mapping', function () {
    var token = new Uint8Array(32);
    token.fill(7);
    assert.strictEqual(ui.offerFromSearch(''), null);
    assert.strictEqual(ui.offerFromSearch('?t=ab'), null);
    assert.deepStrictEqual(
      Array.prototype.slice.call(ui.offerFromSearch('?t=' + bytes.bytesToHex(token))),
      Array.prototype.slice.call(token)
    );
    assert.strictEqual(ui.formatSas('48291376'), '4829 1376');
    assert.strictEqual(ui.mapError('locked'), 'locked');
    assert.strictEqual(ui.mapError('busy'), 'busy');
    assert.strictEqual(ui.mapError('approval_timeout'), 'denied');
    assert.strictEqual(ui.mapError('parse'), 'failed');
  });

  suite.ok('browser crypto is not ready without an injected suite', function () {
    flow.configure(null);
    assert.strictEqual(flow.ready(), false);
  });
}

function flowCheck(suite) {
  return suite.okAsync('injected Node crypto completes an honest service flow', function () {
    flow.configure(nodeCrypto());
    assert.strictEqual(flow.ready(), true);
    return fixture.withService(function (service) {
      var phone = new flow.Phone({
        pId: u8(crypto.randomBytes(16)),
        np: u8(crypto.randomBytes(16)),
        m: u8(crypto.randomBytes(32))
      });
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
          assert(approval, 'approval prompt exists after M8');
          assert.strictEqual(approval.sas, phone.keys.sas);
          return service.allow(approval.prompt).then(function (allowed) {
            assert.strictEqual(allowed.status, 200);
            var poll = service.poll(started.sessionId);
            assert.strictEqual(poll.status, 200);
            phone.receiveM9(u8(poll.body));
            assert.strictEqual(phone.keys.sas, allowed.sas);
          });
        });
      });
    });
  });
}

function sizeCheck(suite) {
  suite.ok('phone page files stay within the 400-line cap', function () {
    var root = path.join(__dirname, '..');
    serve.JS_FILES.concat(['phone-page.html', 'phone-serve.js']).forEach(function (name) {
      var lines = fs.readFileSync(path.join(root, name), 'utf8').split('\n').length;
      assert(lines <= 400, name + ' has ' + lines + ' lines');
    });
  });
}

function sequence(suite, steps) {
  var chain = Promise.resolve();
  steps.forEach(function (step) {
    chain = chain.then(function () { return step(suite); });
  });
  return chain;
}

function run() {
  var suite = harness.makeSuite('phone page');
  hashChecks(suite);
  encodeChecks(suite);
  pageChecks(suite);
  sizeCheck(suite);
  return sequence(suite, [flowCheck]).then(function () {
    return suite.summary();
  });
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
