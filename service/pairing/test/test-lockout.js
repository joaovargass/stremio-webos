'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var lockout = require('../lockout');
var StateStore = require('../state-store').StateStore;
var harness = require('./support/harness');

var MINUTE = 60 * 1000;

function makeClock(start) {
  var clock = { t: start, m: 0 };
  clock.now = function () { return clock.t; };
  clock.monotonic = function () { return clock.m; };
  clock.advance = function (ms) { clock.t += ms; clock.m += ms; };
  return clock;
}

function ladderChecks(suite, state, clock) {
  suite.ok('initial state: no lockout, five tokens', function () {
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).locked, false);
    assert.strictEqual(state.bucket_tokens, 5);
    assert.strictEqual(lockout.getDId(state).length, 16);
  });

  suite.ok('five failures lock level 1 for ten minutes', function () {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    var locked = lockout.isLocked(state, clock.now(), clock.monotonic);
    assert.strictEqual(locked.locked, true);
    assert.strictEqual(locked.level, 1);
    assert.strictEqual(locked.remainingMs, 10 * MINUTE);
  });

  suite.ok('the next five failures lock level 2 for thirty minutes', function () {
    clock.advance(10 * MINUTE);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).locked, false);
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    var locked = lockout.isLocked(state, clock.now(), clock.monotonic);
    assert.strictEqual(locked.level, 2);
    assert.strictEqual(locked.remainingMs, 30 * MINUTE);
  });

  suite.ok('the third ladder step is two hours, then capped', function () {
    clock.advance(30 * MINUTE);
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).remainingMs, 2 * 60 * MINUTE);
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    assert.strictEqual(state.lockout_level, 3);
    assert.strictEqual(state.consecutive_failures, 0);
    clock.advance(2 * 60 * MINUTE);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).locked, false);
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).remainingMs, 2 * 60 * MINUTE);
  });

  suite.ok('forward wall clock jumps do not end a live lock early', function () {
    var fresh = lockout.initialState(Buffer.alloc(16, 2));
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(fresh, clock.now(), clock.monotonic);
    clock.t += 24 * 60 * MINUTE;
    assert.strictEqual(lockout.isLocked(fresh, clock.now(), clock.monotonic).locked, true);
  });
}

function resetChecks(suite, state, clock) {
  suite.ok('a success resets the ladder', function () {
    lockout.recordSuccess(state);
    assert.strictEqual(state.lockout_level, 0);
    assert.strictEqual(state.lockout_until, 0);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).locked, false);
  });

  suite.ok('the owner clear resets the ladder', function () {
    var i;
    for (i = 0; i < 5; i += 1) lockout.recordFailure(state, clock.now(), clock.monotonic);
    lockout.clearLockout(state);
    assert.strictEqual(state.lockout_level, 0);
    assert.strictEqual(lockout.isLocked(state, clock.now(), clock.monotonic).locked, false);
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
  }).finally(function () {
    first.close();
  }).then(function () {
    var reopened = new StateStore({ file: file, now: clock.now }).open();
    return reopened.snapshot().then(function (state) {
      assert.strictEqual(lockout.isLocked(state, clock.now()).locked, true);
      assert.strictEqual(state.lockout_level, 1);
    }).finally(function () {
      reopened.close();
    });
  });
}

function withFixture(label, fn) {
  var dir = harness.tmpDir(label);
  return Promise.resolve().then(function () { return fn(dir); }).finally(function () {
    harness.removeDir(dir);
  });
}

function storeChecks(suite) {
  var clock = makeClock(2000 * 1000);
  var checks = suite.okAsync('state persists across a reboot', function () {
    return withFixture('reboot', function (dir) {
      var file = path.join(dir, 'pairing-state.json');
    assert.strictEqual(path.basename(file), 'pairing-state.json');
    assert.strictEqual(file.indexOf('lan-devices.json'), -1);
    assert.strictEqual(file.indexOf('APP_PATH'), -1);
    return persistAndReboot(file, clock);
    });
  }).then(function () {
    return suite.okAsync('throwing jobs persist their state changes', function () {
      return withFixture('throwing-job', function (dir) {
        var store = new StateStore({ file: path.join(dir, 'pairing-state.json') }).open();
        return store.run(function (state) { state.consecutive_failures = 2; throw new Error('job failed'); })
          .then(function () { throw new Error('expected rejection'); }, function () {
            store.close();
            var reopened = new StateStore({ file: path.join(dir, 'pairing-state.json') }).open();
            assert.strictEqual(reopened.state.consecutive_failures, 2);
            reopened.close();
          }).finally(function () { store.close(); });
        });
    });
  }).then(function () {
    return suite.okAsync('version, D_id and persisted fields fail closed with PairingError', function () {
      return withFixture('invalid-state', function (dir) {
      var file = path.join(dir, 'pairing-state.json');
      var mutations = [
        function (state) { state.version += 1; },
        function (state) { state.D_id = 'not-hex'; },
        function (state) { state.bucket_tokens = '5'; }
      ];
      mutations.forEach(function (mutate) {
        var invalid = lockout.initialState(Buffer.alloc(16, 1));
        mutate(invalid);
        fs.writeFileSync(file, JSON.stringify(invalid));
        var caught;
        try { new StateStore({ file: file }).open(); } catch (err) { caught = err; }
        assert.strictEqual(caught && caught.name, 'PairingError');
        assert.strictEqual(caught && caught.message, 'invalid persisted pairing state');
      });
      });
    });
  }).then(function () {
    return suite.okAsync('the state file is private JSON with no temp leftovers', function () {
      return withFixture('private-json', function (dir) {
      var file = path.join(dir, 'pairing-state.json');
      var store = new StateStore({ file: file }).open();
      store.close();
      var mode = fs.statSync(file).mode & parseInt('777', 8);
      assert.strictEqual(mode, parseInt('600', 8));
      JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(fs.readdirSync(dir), ['pairing-state.json']);
      });
    });
  }).then(function () {
    return suite.okAsync('a second process is refused by the PID lock', function () {
      return withFixture('pid-lock', function (dir) {
      var file = path.join(dir, 'pairing-state.json');
      var held = new StateStore({ file: file }).open();
      harness.expectThrow(function () {
        new StateStore({ file: file }).open();
      });
      held.close();
      var after = new StateStore({ file: file }).open();
      after.close();
      });
    });
  }).then(function () {
    return suite.okAsync('alive owner from before boot is stale', function () {
      return withFixture('preboot-lock', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var lockDir = file + '.lock';
        fs.mkdirSync(lockDir);
        fs.writeFileSync(path.join(lockDir, 'owner'), JSON.stringify({ token: 'old', pid: process.pid, started_at: 1, heartbeat: Date.now() }));
        var store = new StateStore({ file: file }).open();
        store.close();
      });
    });
  }).then(function () {
    return suite.okAsync('close ignores unreadable owner record', function () {
      return withFixture('unreadable-owner', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var store = new StateStore({ file: file }).open();
        fs.unlinkSync(path.join(file + '.lock', 'owner'));
        fs.mkdirSync(path.join(file + '.lock', 'owner'));
        assert.doesNotThrow(function () { store.close(); });
      });
    });
  }).then(function () {
    return suite.okAsync('owner open failure removes new lock folder', function () {
      return withFixture('owner-open-failure', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var owner = path.join(file + '.lock', 'owner');
        var original = fs.openSync;
        fs.openSync = function (p) { if (p === owner) { var e = new Error('denied'); e.code = 'EACCES'; throw e; } return original.apply(fs, arguments); };
        try { assert.throws(function () { new StateStore({ file: file }).open(); }, /denied/); }
        finally { fs.openSync = original; }
        assert.strictEqual(fs.existsSync(file + '.lock'), false);
      });
    });
  }).then(function () {
    return suite.okAsync('state updates use a separate temp file and atomic rename', function () {
      return withFixture('atomic-write', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var store = new StateStore({ file: file }).open();
        var originalRename = fs.renameSync;
        var observed = false;
        fs.renameSync = function (source, target) {
          if (target === file) {
            observed = true;
            assert.notStrictEqual(source, file);
            assert.strictEqual(fs.existsSync(file), true);
            assert.strictEqual(JSON.parse(fs.readFileSync(source, 'utf8')).version, lockout.STATE_VERSION);
          }
          return originalRename.call(fs, source, target);
        };
        return store.run(function (state) { state.consecutive_failures = 1; }).finally(function () {
          fs.renameSync = originalRename;
          store.close();
          assert.strictEqual(observed, true);
          assert.deepStrictEqual(fs.readdirSync(dir), ['pairing-state.json']);
        });
      });
    });
  }).then(function () {
    return suite.okAsync('stale lock is cleaned and released by its new owner', function () {
      return withFixture('stale-lock', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var lockDir = file + '.lock';
        fs.mkdirSync(lockDir);
        fs.writeFileSync(path.join(lockDir, 'owner'), '99999999:dead');
        var old = new Date(Date.now() - 60000);
        fs.utimesSync(lockDir, old, old);
        fs.utimesSync(path.join(lockDir, 'owner'), old, old);
        var store = new StateStore({ file: file }).open();
        store.close();
        assert.strictEqual(fs.existsSync(lockDir), false);
      });
    });
  }).then(function () {
    return suite.okAsync('aged incomplete lock owners are recovered', function () {
      return withFixture('incomplete-lock', function (dir) {
        ['', '{"pid":', '99999999:dead'].forEach(function (content) {
          var lockDir = path.join(dir, 'state-' + content.length + '-' + Math.random() + '.lock');
          fs.mkdirSync(lockDir);
          if (content) fs.writeFileSync(path.join(lockDir, 'owner'), content);
          var old = new Date(Date.now() - 60000);
          fs.utimesSync(lockDir, old, old);
          var store = new StateStore({ file: lockDir.slice(0, -5) }).open();
          store.close();
          assert.strictEqual(fs.existsSync(lockDir), false);
        });
      });
    });
  }).then(function () {
    return suite.okAsync('owner write failure closes and releases the lock', function () {
      return withFixture('owner-write-failure', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var originalWrite = fs.writeSync;
        fs.writeSync = function () { throw new Error('simulated owner write failure'); };
        try { assert.throws(function () { new StateStore({ file: file }).open(); }, /simulated owner write failure/); }
        finally { fs.writeSync = originalWrite; }
        assert.strictEqual(fs.existsSync(file + '.lock'), false);
      });
    });
  }).then(function () {
    return suite.okAsync('a mismatched stale owner is restored and fails loudly', function () {
      return withFixture('owner-mismatch', function (dir) {
        var file = path.join(dir, 'pairing-state.json');
        var lockDir = file + '.lock';
        fs.mkdirSync(lockDir);
        fs.writeFileSync(path.join(lockDir, 'owner'), '99999999:dead');
        var old = new Date(Date.now() - 60000);
        fs.utimesSync(lockDir, old, old);
        var originalRename = fs.renameSync;
        var moved = false;
        fs.renameSync = function (source, target) {
          originalRename(source, target);
          if (source === lockDir && !moved) {
            moved = true;
            fs.writeFileSync(path.join(target, 'owner'), 'different-owner');
          }
        };
        try { assert.throws(function () { new StateStore({ file: file }).open(); }, /owner changed/); }
        finally { fs.renameSync = originalRename; }
        assert.strictEqual(fs.existsSync(lockDir), true);
      });
    });
  }).then(function () {
    return suite.okAsync('one queue: concurrent jobs never lose an update', function () {
      return withFixture('queue', function (dir) {
      var file = path.join(dir, 'pairing-state.json');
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
      }).finally(function () { queued.close(); });
      });
    });
  });
  return checks;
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
