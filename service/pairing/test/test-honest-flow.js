'use strict';

// The honest end-to-end flow and the approval gate (design Sections 6.6, 8).

var assert = require('assert');
var fixture = require('./support/service-fixture');
var harness = require('./support/harness');
var toyKem = require('./support/toy-kem');
var Phone = require('./support/phone').Phone;

var withService = fixture.withService;
var start = fixture.start;
var driveToApproval = fixture.driveToApproval;

function honestFlow(suite) {
  return suite.okAsync('honest flow: approval, M9, and the pairing record', function () {
    return withService(function (service) {
      var phone = new Phone({ kem: toyKem });
      var flow;
      return start(service, phone).then(function (started) {
        flow = started;
        assert.strictEqual(started.response.status, 200);
        return driveToApproval(service, phone, started.sessionId);
      }).then(function () {
        var approval = service.getApproval();
        assert(approval, 'approval prompt exists after M8');
        assert.strictEqual(approval.sas, phone.keys.sas);
        return service.allow(approval.prompt);
      }).then(function (allowed) {
        assert.strictEqual(allowed.status, 200);
        assert.strictEqual(allowed.sas, phone.keys.sas);
        var poll = service.poll(flow.sessionId);
        assert.strictEqual(poll.status, 200);
        phone.receiveM9(poll.body);
        assert.strictEqual(service.window, null, 'the window closes on success');
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.paired.length, 1);
        assert.strictEqual(state.paired[0].P_id, phone.pId.toString('hex'));
        assert.strictEqual(state.paired[0].suite, 0x0201);
        assert.strictEqual(state.D_id, phone.dId.toString('hex'));
        assert.strictEqual(state.consecutive_failures, 0);
      });
    });
  });
}

function noDeviceAction(suite) {
  return suite.okAsync('no device action: no M9, no record, one failure after 60 s', function () {
    return withService(function (service, clock) {
      var phone = new Phone({ kem: toyKem });
      var flow;
      return start(service, phone).then(function (started) {
        flow = started;
        return driveToApproval(service, phone, started.sessionId);
      }).then(function () {
        clock.advance(60000);
        return service.checkDeadlines();
      }).then(function () {
        var poll = service.poll(flow.sessionId);
        assert.strictEqual(poll.status, 409);
        assert.strictEqual(poll.error, 'approval_timeout');
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.paired.length, 0);
        assert.strictEqual(state.consecutive_failures, 1);
      });
    });
  });
}

function deviceDeny(suite) {
  return suite.okAsync('device Deny: no M9, one failure', function () {
    return withService(function (service) {
      var phone = new Phone({ kem: toyKem });
      var flow;
      return start(service, phone).then(function (started) {
        flow = started;
        return driveToApproval(service, phone, started.sessionId);
      }).then(function () {
        return service.deny(service.getApproval().prompt);
      }).then(function () {
        assert.strictEqual(service.poll(flow.sessionId).error, 'denied');
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.paired.length, 0);
        assert.strictEqual(state.consecutive_failures, 1);
      });
    });
  });
}

function lateAllow(suite) {
  return suite.okAsync('a late Allow without polling is refused', function () {
    return withService(function (service, clock) {
      var phone = new Phone({ kem: toyKem });
      return start(service, phone).then(function (started) {
        return driveToApproval(service, phone, started.sessionId);
      }).then(function () {
        var prompt = service.getApproval().prompt;
        clock.advance(60000);
        return service.allow(prompt);
      }).then(function (result) {
        assert.strictEqual(result.status, 409);
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.paired.length, 0);
      });
    });
  });
}

function staleAllow(suite) {
  return suite.okAsync('a stale Allow cannot approve a newer session', function () {
    return withService(function (service, clock) {
      var first = new Phone({ kem: toyKem });
      var stale;
      return start(service, first).then(function (started) {
        return driveToApproval(service, first, started.sessionId);
      }).then(function () {
        stale = service.getApproval().prompt;
        clock.advance(60000);
        return service.checkDeadlines();
      }).then(function () {
        var second = new Phone({ kem: toyKem });
        return start(service, second).then(function (started) {
          return driveToApproval(service, second, started.sessionId);
        });
      }).then(function () {
        return service.allow(stale);
      }).then(function (result) {
        assert.strictEqual(result.status, 409);
        assert.strictEqual(result.error, 'stale');
        assert(service.getApproval(), 'the new prompt is still pending');
      });
    });
  });
}

function concurrentM1(suite) {
  return suite.okAsync('two concurrent M1: exactly one active session', function () {
    return withService(function (service) {
      var a = new Phone({ kem: toyKem });
      var b = new Phone({ kem: toyKem });
      return service.openWindow().then(function (window) {
        return Promise.all([
          service.handleM1(fixture.request({ token: window.token, body: a.m1() })),
          service.handleM1(fixture.request({ token: window.token, body: b.m1() }))
        ]);
      }).then(function (results) {
        var accepted = results.filter(function (r) { return r.status === 200; });
        assert.strictEqual(accepted.length, 1);
        assert.strictEqual(results.filter(function (r) { return r.status !== 200; }).length, 1);
        assert(service.getStatus().active);
      });
    });
  });
}

function expiredSession(suite) {
  return suite.okAsync('an expired session is failed, not forgotten, by the next M1', function () {
    return withService(function (service, clock) {
      var phone = new Phone({ kem: toyKem });
      return start(service, phone).then(function () {
        clock.advance(120000);
        return start(service, new Phone({ kem: toyKem }));
      }).then(function (started) {
        assert.strictEqual(started.response.status, 200);
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.consecutive_failures, 1);
      });
    });
  });
}

function ownerEnd(suite) {
  return suite.okAsync('the owner End it is not a failure', function () {
    return withService(function (service) {
      var phone = new Phone({ kem: toyKem });
      return start(service, phone).then(function (started) {
        return service.handleMessage({ sessionId: started.sessionId, body: phone.m3() });
      }).then(function () {
        return service.endSession();
      }).then(function () {
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.consecutive_failures, 0);
      });
    });
  });
}

function run() {
  var suite = harness.makeSuite('device service: honest flow and approval');
  return fixture.sequence(suite, [
    honestFlow,
    noDeviceAction,
    deviceDeny,
    lateAllow,
    staleAllow,
    concurrentM1,
    expiredSession,
    ownerEnd
  ]).then(function () {
    return suite.summary();
  });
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
