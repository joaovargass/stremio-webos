'use strict';

var assert = require('assert');
var harness = require('./support/harness');
var routes = require('../control-routes').controlRoutes;

function response() {
  return {
    headers: null,
    status: null,
    body: null,
    writeHead: function(status, headers) { this.status = status; this.headers = headers; },
    end: function(body) { this.body = body; }
  };
}

function run() {
  var suite = harness.makeSuite('pairing device control routes');
  var calls = [];
  var service = {
    window: { used: false, expiresAt: Date.now() + 10000 },
    store: { snapshot: function() { return Promise.resolve({ lockout_until: 0 }); } },
    getApproval: function() { return { sas: '12345678', createdAt: 10, prompt: {} }; },
    openWindow: function() { calls.push('open'); return Promise.resolve({ status: 200, token: 'secret-token' }); },
    allow: function() { calls.push('allow'); return Promise.resolve({ status: 409, error: 'stale' }); },
    deny: function() { calls.push('deny'); return Promise.resolve({ status: 200 }); },
    endSession: function() { calls.push('end'); return Promise.resolve({ status: 200 }); },
    clearLockout: function() { calls.push('clear'); return Promise.resolve({ status: 200 }); }
  };
  var handler = routes(service);

  suite.ok('status returns only device state and SAS, with no session or offer token', function() {
    var res = response();
    return handler.serve({ method: 'GET' }, res, 'status').then(function() {
      var body = JSON.parse(res.body);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(body.windowOpen, true);
      assert.strictEqual(body.approval.sas, '12345678');
      assert.strictEqual(Object.prototype.hasOwnProperty.call(body, 'sessionId'), false);
      assert.strictEqual(res.headers['Cache-Control'], 'no-store');
    });
  });
  suite.ok('open strips its offer token from the JSON response', function() {
    var res = response();
    return handler.serve({ method: 'POST' }, res, 'open').then(function() {
      assert.deepStrictEqual(JSON.parse(res.body), { status: 200 });
      assert.strictEqual(res.body.indexOf('secret-token'), -1);
    });
  });
  suite.ok('allow preserves stale 409 and dispatches deny, end, and clear', function() {
    var res = response();
    return handler.serve({ method: 'POST' }, res, 'allow').then(function() {
      assert.strictEqual(res.status, 409);
      assert.deepStrictEqual(JSON.parse(res.body), { status: 409, error: 'stale' });
      return handler.serve({ method: 'POST' }, response(), 'deny');
    }).then(function() { return handler.serve({ method: 'POST' }, response(), 'end'); })
      .then(function() { return handler.serve({ method: 'POST' }, response(), 'clear'); })
      .then(function() { assert.deepStrictEqual(calls, ['open', 'allow', 'deny', 'end', 'clear']); });
  });
  suite.ok('mutations require POST and unknown names are rejected', function() {
    var res = response();
    return handler.serve({ method: 'GET' }, res, 'open').then(function() {
      assert.strictEqual(res.status, 405);
      var missing = response();
      return handler.serve({ method: 'POST' }, missing, 'other').then(function() {
        assert.strictEqual(missing.status, 404);
      });
    });
  });
  suite.ok('without a pairing service every action answers 503 and nothing throws', function() {
    var absent = routes(null);
    var res = response();
    return absent.serve({ method: 'POST' }, res, 'allow').then(function() {
      assert.strictEqual(res.status, 503);
    });
  });
  return Promise.resolve(suite.summary());
}

function main() {
  return run().then(function(summary) {
    console.log(summary.passed + ' passed, ' + summary.failed + ' failed');
    if (summary.failed) process.exitCode = 1;
  });
}

module.exports = { run: run };
if (require.main === module) main().catch(function(err) {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
