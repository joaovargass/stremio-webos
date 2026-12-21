'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var lockout = require('../lockout');
var StateStore = require('../state-store').StateStore;
var harness = require('./support/harness');

var MINUTE = 60 * 1000;

function makeClock(start) {
  var clock = { t: start };
  clock.now = function () { return clock.t; };
  clock.advance = function (ms) { clock.t += ms; };
  return clock;
}

function ladderChecks(suite, state, clock) {
  suite.ok('initial state: no lockout, five tokens', function () {
    assert.strictEqual(lockout.isLocked(state, clock.now()).locked, false);
    assert.strictEqual(state.bucket_tokens, 5);
    assert.strictEqual(lockout.getDId(state).length, 16);
  });

  suite.ok('five failures lock level 1 for ten minutes', function () {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
    var locked = lockout.isLocked(state, clock.now());
    assert.strictEqual(locked.locked, true);
    assert.strictEqual(locked.level, 1);
    assert.strictEqual(locked.remainingMs, 10 * MINUTE);
  });

  suite.ok('the next five failures lock level 2 for thirty minutes', function () {
    clock.advance(10 * MINUTE);
    assert.strictEqual(lockout.isLocked(state, clock.now()).locked, false);
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
    var locked = lockout.isLocked(state, clock.now());
    assert.strictEqual(locked.level, 2);
    assert.strictEqual(locked.remainingMs, 30 * MINUTE);
  });

  suite.ok('the third ladder step is two hours, then capped', function () {
    clock.advance(30 * MINUTE);
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
    assert.strictEqual(lockout.isLocked(state, clock.now()).remainingMs, 2 * 60 * MINUTE);
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
    assert.strictEqual(state.lockout_level, 3);
  });
}

function resetChecks(suite, state, clock) {
  suite.ok('a success resets the ladder', function () {
    lockout.recordSuccess(state);
    assert.strictEqual(state.lockout_level, 0);
    assert.strictEqual(state.lockout_until, 0);
    assert.strictEqual(lockout.isLocked(state, clock.now()).locked, false);
  });

  suite.ok('the owner clear resets the ladder', function () {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
    lockout.clearLockout(state);
    assert.strictEqual(state.lockout_level, 0);
    assert.strictEqual(lockout.isLocked(state, clock.now()).locked, false);
  });
}

function stateChecks(suite) {
  suite.ok('token bucket: five takes, then refuse, then one per twelve seconds', function () {
    var fresh = lockout.initialState(Buffer.alloc(16, 1));
    var now = 500000;
    var i;
    for (i = 0; i < 5; i += 1) assert.strictEqual(lockout.takeToken(fresh, now).ok, true);
    var refused = lockout.takeToken(fresh, now);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.retryAfterMs, 12000);
    assert.strictEqual(lockout.takeToken(fresh, now + 12000).ok, true);
    assert.strictEqual(lockout.takeToken(fresh, now + 12000).ok, false);
  });

  suite.ok('token bucket refills no further than five', function () {
    var fresh = lockout.initialState(Buffer.alloc(16, 1));
    lockout.takeToken(fresh, 0);
    lockout.takeToken(fresh, 1000 * 12000);
    assert.strictEqual(fresh.bucket_tokens, 4);
  });

  suite.ok('recent nonces keep the last sixteen and detect repeats', function () {
    var fresh = lockout.initialState(Buffer.alloc(16, 1));
    var np = Buffer.alloc(16, 0);
    var i;
    for (i = 0; i < 17; i += 1) {
      np.writeUInt32BE(i, 12);
      lockout.addNp(fresh, np, i);
    }
    assert.strictEqual(fresh.recent_np.length, 16);
    np.writeUInt32BE(16, 12);
    assert.strictEqual(lockout.hasNp(fresh, np), true);
    np.writeUInt32BE(0, 12);
    assert.strictEqual(lockout.hasNp(fresh, np), false);
  });

  suite.ok('paired records deduplicate by P_id', function () {
    var fresh = lockout.initialState(Buffer.alloc(16, 1));
    var pId = Buffer.alloc(16, 3);
    lockout.addPaired(fresh, pId, 0x0201, 10);
    lockout.addPaired(fresh, pId, 0x0201, 20);
    assert.strictEqual(fresh.paired.length, 1);
    assert.strictEqual(lockout.findPaired(fresh, pId).paired_at, 20);
  });
}

function persistAndReboot(file, clock) {
  var first = new StateStore({ file: file, now: clock.now }).open();
  return first.run(function (state) {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now());
  }).then(function () {
    first.close();
    var reopened = new StateStore({ file: file, now: clock.now }).open();
    return reopened.snapshot().then(function (state) {
      assert.strictEqual(lockout.isLocked(state, clock.now()).locked, true);
      assert.strictEqual(state.lockout_level, 1);
      reopened.close();
    });
  });
}

function storeChecks(suite) {
  var dir = harness.tmpDir('state');
  var file = path.join(dir, 'pairing-state.json');
  var clock = makeClock(2000 * 1000);

  return suite.okAsync('state persists across a reboot', function () {
    assert.strictEqual(path.basename(file), 'pairing-state.json');
    assert.strictEqual(file.indexOf('lan-devices.json'), -1);
    assert.strictEqual(file.indexOf('APP_PATH'), -1);
    return persistAndReboot(file, clock);
  }).then(function () {
    return suite.okAsync('the state file is private JSON with no temp leftovers', function () {
      var mode = fs.statSync(file).mode & parseInt('777', 8);
      assert.strictEqual(mode, parseInt('600', 8));
      JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(fs.readdirSync(dir), ['pairing-state.json']);
    });
  }).then(function () {
    return suite.okAsync('a second process is refused by the PID lock', function () {
      var held = new StateStore({ file: file }).open();
      harness.expectThrow(function () {
        new StateStore({ file: file }).open();
      });
      held.close();
      var after = new StateStore({ file: file }).open();
      after.close();
    });
  }).then(function () {
    return suite.okAsync('one queue: concurrent jobs never lose an update', function () {
      var queued = new StateStore({ file: file }).open();
      var counter = { value: 0 };
      var jobs = [];
      var i;
      for (i = 0; i < 10; i += 1) {
        jobs.push(queued.run(function () {
          var seen = counter.value;
          return new Promise(function (resolve) { setTimeout(resolve, 1); }).then(function () {
            counter.value = seen + 1;
          });
        }));
      }
      return Promise.all(jobs).then(function () {
        assert.strictEqual(counter.value, 10);
        queued.close();
        harness.removeDir(dir);
      });
    });
  });
}

function run() {
  var suite = harness.makeSuite('lockout and state');
  var clock = makeClock(1000 * 1000);
  var state = lockout.initialState(Buffer.alloc(16, 7));
  ladderChecks(suite, state, clock);
  resetChecks(suite, state, clock);
  stateChecks(suite);
  return storeChecks(suite).then(function () {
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
