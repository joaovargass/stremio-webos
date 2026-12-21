'use strict';

// One JSON state file with owner-only permissions, written atomically (temp
// file, fsync, rename, directory fsync), guarded by a PID lock file created
// with 'wx', and by one in-process promise-chain queue (design Section 8).

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var lockout = require('./lockout');

function createQueue() {
  var tail = Promise.resolve();
  return function (job) {
    var run = tail.then(job, job);
    tail = run.then(function () {}, function () {});
    return run;
  };
}

function isProcessAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function StateStore(options) {
  if (!options || !options.file) throw new Error('StateStore needs a file path');
  this.file = options.file;
  this.now = options.now || Date.now;
  this.random = options.random || crypto.randomBytes;
  this.queue = createQueue();
  this.state = null;
  this.lockFd = null;
}

StateStore.prototype.open = function () {
  this.acquireLock();
  try {
    this.state = this.load();
  } catch (err) {
    this.releaseLock();
    throw err;
  }
  return this;
};

StateStore.prototype.acquireLock = function () {
  var lockFile = this.file + '.lock';
  var attempt;
  for (attempt = 0; attempt < 2; attempt += 1) {
    try {
      this.lockFd = fs.openSync(lockFile, 'wx', 0o600);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      var holder = parseInt(fs.readFileSync(lockFile, 'utf8'), 10);
      if (isProcessAlive(holder)) {
        throw new Error('pairing state is locked by another process');
      }
      fs.unlinkSync(lockFile); // stale lock from a dead process
    }
  }
  if (this.lockFd === null) throw new Error('could not acquire the pairing state lock');
  fs.writeSync(this.lockFd, String(process.pid));
  fs.fsyncSync(this.lockFd);
};

StateStore.prototype.releaseLock = function () {
  if (this.lockFd !== null) {
    fs.closeSync(this.lockFd);
    this.lockFd = null;
    try {
      fs.unlinkSync(this.file + '.lock');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
};

StateStore.prototype.load = function () {
  if (!fs.existsSync(this.file)) {
    var fresh = lockout.initialState(this.random(16));
    this.persist(fresh);
    return fresh;
  }
  var state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
  if (state.version !== lockout.STATE_VERSION) {
    throw new Error('unsupported pairing state version');
  }
  if (typeof state.D_id !== 'string' || state.D_id.length !== 32) {
    throw new Error('corrupt pairing state: D_id');
  }
  return state;
};

StateStore.prototype.persist = function (state) {
  var dir = path.dirname(this.file);
  var tmp = this.file + '.tmp-' + process.pid;
  var fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, this.file);
  var dirFd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } catch (err) {
    if (err.code !== 'EINVAL' && err.code !== 'EBADF') throw err;
  } finally {
    fs.closeSync(dirFd);
  }
};

StateStore.prototype.run = function (job) {
  var self = this;
  if (!this.state) throw new Error('StateStore is not open');
  return this.queue(function () {
    var result;
    try {
      result = job(self.state);
    } catch (err) {
      self.persist(self.state);
      throw err;
    }
    if (result && typeof result.then === 'function') {
      return result.then(
        function (value) { self.persist(self.state); return value; },
        function (err) { self.persist(self.state); throw err; }
      );
    }
    self.persist(self.state);
    return result;
  });
};

StateStore.prototype.snapshot = function () {
  return this.run(function (state) {
    return JSON.parse(JSON.stringify(state));
  });
};

StateStore.prototype.close = function () {
  this.releaseLock();
};

module.exports = {
  StateStore: StateStore,
  createQueue: createQueue
};
