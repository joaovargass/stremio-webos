'use strict';

var assert = require('assert');
var fixture = require('./support/service-fixture');
var harness = require('./support/harness');
var toyKem = require('./support/toy-kem');
var Phone = require('./support/phone').Phone;
var enc = require('../encoding');
var transcript = require('../transcript');

function refusal(suite, label, fn) { return suite.okAsync(label, fn); }

function run() {
  var suite = harness.makeSuite('device service: refused requests');
  return fixture.sequence(suite, [
    function () { return refusal(suite, 'a second M1 on the same offer is refused', function () {
      return fixture.withService(function (service) {
        return fixture.start(service, new Phone({ kem: toyKem })).then(function (started) {
          assert.strictEqual(started.response.status, 200);
          var again = new Phone({ kem: toyKem }).m1();
          return service.handleM1(fixture.request({ token: started.window.token, body: again }));
        }).then(function (result) {
          assert.strictEqual(result.status, 403);
          assert.strictEqual(result.error, 'token');
        });
      });
    }); },
    function () { return refusal(suite, 'repeated M1 nonce is refused as replay', function () {
      return fixture.withService(function (service) {
        var phone = new Phone({ kem: toyKem });
        return fixture.start(service, phone).then(function () {
          return service.closeWindow();
        }).then(function () {
          return service.openWindow();
        }).then(function (window) {
          var repeated = new Phone({ kem: toyKem, np: phone.np });
          return service.handleM1(fixture.request({ token: window.token, body: repeated.m1() }));
        }).then(function (result) {
          assert.strictEqual(result.status, 403);
          assert.strictEqual(result.error, 'replay');
        });
      });
    }); },
    function () { return refusal(suite, 'older protocol version is refused', function () {
      return fixture.withService(function (service) {
        return service.openWindow().then(function (window) {
          var body = new Phone({ kem: toyKem }).m1();
          body[0] = enc.VERSION - 1;
          return service.handleM1(fixture.request({ token: window.token, body: body }));
        }).then(function (result) {
          assert.strictEqual(result.status, 400);
          assert.strictEqual(result.error, 'suite');
        });
      });
    }); },
    function () { return refusal(suite, 'repeated wrong confirmations reach lockout', function () {
      return fixture.withService(function (service, clock) {
        var chain = Promise.resolve();
        var i;
        for (i = 0; i < 5; i += 1) {
          chain = chain.then(function () {
            var phone = new Phone({ kem: toyKem });
            return fixture.start(service, phone).then(function (started) {
              return service.handleMessage({ sessionId: started.sessionId, body: phone.m3() }).then(function (m4) {
                phone.receiveM4(m4.body);
                return service.handleMessage({ sessionId: started.sessionId, body: phone.m5() });
              }).then(function (m6) {
                phone.receiveM6(m6.body);
                phone.m7();
                var mask = transcript.maskForM(phone.ssm, phone.th7());
                var wrongM = Buffer.alloc(32, 0x5a);
                var malformed = enc.encodeM7(phone.ct, transcript.xor(wrongM, mask));
                return service.handleMessage({ sessionId: started.sessionId, body: malformed });
              });
            }).then(function (result) {
              assert.strictEqual(result.status, 409);
              assert.strictEqual(result.error, 'ck');
              clock.advance(60000);
              return service.closeWindow();
            });
          });
        }
        return chain.then(function () {
          return fixture.start(service, new Phone({ kem: toyKem }));
        }).then(function (started) {
          assert.strictEqual(started.response.status, 423);
          assert.strictEqual(started.response.error, 'locked');
        });
      });
    }); }
  ]).then(function () { return suite.summary(); });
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
