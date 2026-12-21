'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var fixture = require('./support/service-fixture');
var harness = require('./support/harness');
var toyKem = require('./support/toy-kem');
var Phone = require('./support/phone').Phone;
var StateStore = require('../state-store').StateStore;
var lockout = require('../lockout');
var hosts = require('../hosts');
var Session = require('../session').Session;
var ProductService = require('../service').PairingService;

var PAIRING = path.join(__dirname, '..');
var SERVICE_SRC = path.join(PAIRING, 'service.js');
var HOSTS_SRC = path.join(PAIRING, 'hosts.js');
var PORT = 8080;

function retarget(src, fromDir) {
  return src.replace(/require\('(\.\.?\/[^']+)'\)/g, function (_m, rel) {
    return 'require(' + JSON.stringify(path.join(fromDir, rel)) + ')';
  });
}

function loadMutated(srcFile, fromDir, rewrite) {
  var dir = harness.tmpDir('mut');
  var dest = path.join(dir, path.basename(srcFile));
  var original = fs.readFileSync(srcFile, 'utf8');
  var rewritten = rewrite(original);
  assert.notStrictEqual(rewritten, original, 'mutation must change the source');
  fs.writeFileSync(dest, retarget(rewritten, fromDir));
  delete require.cache[dest];
  var loaded = require(dest);
  harness.removeDir(dir);
  return { dir: dir, mod: loaded };
}

function withCtor(Ctor, fn) {
  var dir = harness.tmpDir('flow');
  var clock = fixture.makeClock(1000000);
  var store = new StateStore({
    file: path.join(dir, 'pairing-state.json'),
    now: clock.now
  }).open();
  var service = new Ctor({
    store: store,
    kem: toyKem,
    now: clock.now,
    allowedHosts: [fixture.HOST]
  });
  return Promise.resolve(fn(service, clock)).then(
    function (value) { store.close(); harness.removeDir(dir); return value; },
    function (err) { store.close(); harness.removeDir(dir); throw err; }
  );
}

function skipSessionDeadlines(fn) {
  var orig = Session.prototype.handleMessage;
  Session.prototype.handleMessage = function (buf) {
    if (this.isTerminal()) return { error: 'closed' };
    try {
      if (this.phase === 'wait_m3') return this.receiveM3(buf);
      if (this.phase === 'wait_m5') return this.receiveM5(buf);
      if (this.phase === 'wait_m7') return this.receiveM7(buf);
      if (this.phase === 'wait_m8') return this.receiveM8(buf);
      if (this.phase === 'awaiting_approval') return { error: 'approval_pending' };
      return { error: 'unexpected' };
    } catch (err) {
      this.failIncoming(err);
      throw err;
    }
  };
  return Promise.resolve().then(fn).then(
    function (value) { Session.prototype.handleMessage = orig; return value; },
    function (err) { Session.prototype.handleMessage = orig; throw err; }
  );
}

function drop(src, needle) {
  assert.notStrictEqual(src.indexOf(needle), -1, 'missing needle: ' + needle);
  return src.split(needle).join('');
}

function mutatedService(needle) {
  return loadMutated(SERVICE_SRC, PAIRING, function (src) { return drop(src, needle); })
    .mod.PairingService;
}

function mutatedHosts(needle) {
  return loadMutated(HOSTS_SRC, PAIRING, function (src) { return drop(src, needle); }).mod;
}

function secondOffer(service, firstToken) {
  return service.endSession().then(function () {
    var again = new Phone({ kem: toyKem });
    return service.handleM1(fixture.request({ token: firstToken, body: again.m1() }));
  });
}

function replayNonce(service, phone) {
  return service.closeWindow().then(function () {
    return service.openWindow();
  }).then(function (window) {
    var repeated = new Phone({ kem: toyKem, np: phone.np });
    return service.handleM1(fixture.request({ token: window.token, body: repeated.m1() }));
  });
}

function lockThenM1(service) {
  return service.store.run(function (state) {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, service.now());
  }).then(function () {
    return fixture.start(service, new Phone({ kem: toyKem }));
  });
}

function sixthM1(service) {
  var chain = Promise.resolve();
  var i;
  for (i = 0; i < 5; i += 1) {
    chain = chain.then(function () {
      return fixture.start(service, new Phone({ kem: toyKem })).then(function (started) {
        assert.strictEqual(started.response.status, 200);
        return service.endSession();
      });
    });
  }
  return chain.then(function () {
    return fixture.start(service, new Phone({ kem: toyKem }));
  });
}

function pairAfterFailures(service) {
  var phone = new Phone({ kem: toyKem });
  return service.store.run(function (state) {
    var i;
    for (i = 0; i < 3; i += 1) lockout.recordFailure(state, service.now());
  }).then(function () {
    return fixture.start(service, phone);
  }).then(function (started) {
    return fixture.driveToApproval(service, phone, started.sessionId);
  }).then(function () {
    return service.allow(service.getApproval().prompt);
  }).then(function () {
    return service.store.snapshot();
  });
}

function foreignHostM1(service) {
  return service.openWindow().then(function (window) {
    var req = fixture.request({
      token: window.token,
      body: new Phone({ kem: toyKem }).m1(),
      host: 'evil.example:' + PORT,
      origin: 'http://evil.example:' + PORT
    });
    return service.handleM1(req);
  });
}

function wrongSession(service) {
  var phone = new Phone({ kem: toyKem });
  return fixture.start(service, phone).then(function () {
    return service.handleMessage({
      sessionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      body: phone.m3()
    });
  });
}

function lateMessage(service, clock) {
  var phone = new Phone({ kem: toyKem });
  return fixture.start(service, phone).then(function (started) {
    clock.advance(service.sessionTtlMs);
    return service.handleMessage({ sessionId: started.sessionId, body: phone.m3() });
  });
}

function failThenStatus(service) {
  var phone = new Phone({ kem: toyKem });
  return fixture.start(service, phone).then(function (started) {
    return fixture.driveToApproval(service, phone, started.sessionId);
  }).then(function () {
    return service.deny(service.getApproval().prompt);
  }).then(function () {
    return service.getStatus();
  });
}

function proveRemoved(suite, label, needle, run, expectLive, expectGone) {
  return function () {
    return suite.okAsync(label, function () {
      return withCtor(ProductService, function (service, clock) {
        return run(service, clock).then(function (result) {
          expectLive(result);
          return withCtor(mutatedService(needle), function (broken, brokenClock) {
            return run(broken, brokenClock).then(function (mutated) {
              expectGone(mutated);
            });
          });
        });
      });
    });
  };
}

function liveChecks(suite) {
  return fixture.sequence(suite, [
    proveRemoved(
      suite,
      'single use of an offer token',
      'self.window.used || ',
      function (service) {
        return fixture.start(service, new Phone({ kem: toyKem })).then(function (started) {
          assert.strictEqual(started.response.status, 200);
          return secondOffer(service, started.window.token);
        });
      },
      function (result) {
        assert.strictEqual(result.status, 403);
        assert.strictEqual(result.error, 'token');
      },
      function (result) { assert.strictEqual(result.status, 200); }
    ),
    proveRemoved(
      suite,
      'repeated nonce is refused',
      'if (lockout.hasNp(state, m1.np)) return { status: 403, error: \'replay\' };',
      function (service) {
        var phone = new Phone({ kem: toyKem });
        return fixture.start(service, phone).then(function () {
          return replayNonce(service, phone);
        });
      },
      function (result) {
        assert.strictEqual(result.status, 403);
        assert.strictEqual(result.error, 'replay');
      },
      function (result) { assert.strictEqual(result.status, 200); }
    ),
    proveRemoved(
      suite,
      'lockout check on the opening message',
      'if (locked.locked) return { status: 423, error: \'locked\', retryAfterMs: locked.remainingMs };',
      lockThenM1,
      function (started) {
        assert.strictEqual(started.response.status, 423);
        assert.strictEqual(started.response.error, 'locked');
      },
      function (started) { assert.strictEqual(started.response.status, 200); }
    ),
    proveRemoved(
      suite,
      'request rate limit',
      'if (!bucket.ok) {\n      return { status: 429, error: \'rate-limited\', retryAfterMs: bucket.retryAfterMs };\n    }',
      sixthM1,
      function (started) {
        assert.strictEqual(started.response.status, 429);
        assert.strictEqual(started.response.error, 'rate-limited');
      },
      function (started) { assert.strictEqual(started.response.status, 200); }
    ),
    proveRemoved(
      suite,
      'success reset of the lockout ladder',
      'lockout.recordSuccess(state);\n    ',
      pairAfterFailures,
      function (state) {
        assert.strictEqual(state.consecutive_failures, 0);
        assert.strictEqual(state.lockout_level, 0);
        assert.strictEqual(state.paired.length, 1);
      },
      function (state) {
        assert.strictEqual(state.consecutive_failures, 3);
        assert.strictEqual(state.paired.length, 1);
      }
    ),
    proveRemoved(
      suite,
      'request admission on the opening message',
      'var refused = admission.checkRequest(req, { allowedHosts: self.allowedHosts });\n    if (refused) return refused;\n    ',
      foreignHostM1,
      function (result) {
        assert.strictEqual(result.status, 421);
        assert.strictEqual(result.error, 'host');
      },
      function (result) { assert.strictEqual(result.status, 200); }
    ),
    proveRemoved(
      suite,
      'session id comparison',
      'var given = sessionIdBytes(req.sessionId);\n    var wanted = session ? Buffer.from(session.idHex, \'hex\') : Buffer.alloc(0);\n    if (!session || !admission.sameSecret(given, wanted)) {\n      return { status: 403, error: \'session\' };\n    }',
      wrongSession,
      function (result) {
        assert.strictEqual(result.status, 403);
        assert.strictEqual(result.error, 'session');
      },
      function (result) { assert.strictEqual(result.status, 200); }
    ),
    function () {
      return suite.okAsync('deadline check on later messages', function () {
        return skipSessionDeadlines(function () {
          return withCtor(ProductService, function (service, clock) {
            return lateMessage(service, clock).then(function (result) {
              assert.strictEqual(result.status, 409);
              assert.strictEqual(result.error, 'closed');
              return withCtor(
                mutatedService('session.checkDeadlines();\n    '),
                function (broken, brokenClock) {
                  return skipSessionDeadlines(function () {
                    return lateMessage(broken, brokenClock);
                  }).then(function (mutated) {
                    assert.strictEqual(mutated.status, 200);
                  });
                }
              );
            });
          });
        });
      });
    },
    function () {
      return suite.okAsync('failed session does not report an open window', function () {
        return withCtor(ProductService, function (service) {
          return failThenStatus(service).then(function (status) {
            assert.strictEqual(status.windowOpen, false);
            assert.strictEqual(status.active, null);
            return withCtor(
              mutatedService(' && !this.window.used'),
              function (broken) {
                return failThenStatus(broken).then(function (mutated) {
                  assert.strictEqual(mutated.windowOpen, true);
                });
              }
            );
          });
        });
      });
    }
  ]);
}

function hostChecks(suite) {
  suite.ok('duplicate extra names are stored once', function () {
    var list = hosts.buildAllowedHosts({
      port: PORT,
      bindLan: true,
      extraNames: ['tv.local', 'tv.local', 'TV.local'],
      addresses: []
    });
    var host = 'tv.local:' + PORT;
    var count = 0;
    var i;
    for (i = 0; i < list.length; i += 1) {
      if (list[i] === host) count += 1;
    }
    assert.strictEqual(count, 1);
    var broken = mutatedHosts('if (list.indexOf(host) !== -1) return;\n  ').buildAllowedHosts({
      port: PORT,
      bindLan: true,
      extraNames: ['tv.local', 'tv.local'],
      addresses: []
    });
    var mutatedCount = 0;
    for (i = 0; i < broken.length; i += 1) {
      if (broken[i] === host) mutatedCount += 1;
    }
    assert.strictEqual(mutatedCount, 2);
  });

  suite.ok('extra names are refused when bindLan is false', function () {
    var list = hosts.buildAllowedHosts({
      port: PORT,
      bindLan: false,
      extraNames: ['tv.local'],
      addresses: [{ address: '192.168.1.20' }]
    });
    assert.strictEqual(list.indexOf('tv.local:' + PORT), -1);
    assert.strictEqual(list.indexOf('192.168.1.20:' + PORT), -1);
    var broken = mutatedHosts('if (!options.bindLan) return list;\n  ').buildAllowedHosts({
      port: PORT,
      bindLan: false,
      extraNames: ['tv.local'],
      addresses: [{ address: '192.168.1.20' }]
    });
    assert.notStrictEqual(broken.indexOf('tv.local:' + PORT), -1);
  });
}

function run() {
  var suite = harness.makeSuite('device service: coverage of dropped checks');
  hostChecks(suite);
  return liveChecks(suite).then(function () { return suite.summary(); });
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
