'use strict';

// One JSON state file with owner-only permissions, written atomically (temp
// file, fsync, rename, directory fsync), guarded by a PID lock file created
// with 'wx', and by one in-process promise-chain queue (design Section 8).

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var lockout = require('./lockout');
var errors = require('./errors');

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

var LOCK_RECOVERY_AGE_MS = 30000;

function processStartedAt() {
  return Date.now() - Math.floor(process.uptime() * 1000);
}

var PROCESS_STARTED_AT = processStartedAt();

function StateStore(options) {
  if (!options || !options.file) throw new Error('StateStore needs a file path');
  this.file = options.file;
  this.now = options.now || Date.now;
  this.processStartedAt = PROCESS_STARTED_AT;
  this.random = options.random || crypto.randomBytes;
  this.queue = createQueue();
  this.state = null;
  this.lockFd = null;
  this.lockToken = null;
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
  this.lockToken = String(process.pid) + ':' + this.random(16).toString('hex');
  for (attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockFile, 0o700);
      try {
        this.lockFd = fs.openSync(path.join(lockFile, 'owner'), 'wx', 0o600);
      } catch (openErr) {
        try { fs.rmdirSync(lockFile); } catch (cleanupErr) {}
        throw openErr;
      }
      fs.writeSync(this.lockFd, JSON.stringify({ token: this.lockToken, pid: process.pid, started_at: this.processStartedAt, heartbeat: this.now() }));
      fs.fsyncSync(this.lockFd);
      break;
    } catch (err) {
      if (this.lockFd !== null) {
        try { fs.closeSync(this.lockFd); } catch (closeErr) {}
        this.lockFd = null;
        try { fs.unlinkSync(path.join(lockFile, 'owner')); } catch (unlinkErr) {}
        try { fs.rmdirSync(lockFile); } catch (rmdirErr) {}
        throw err;
      }
      if (err.code !== 'EEXIST') throw err;
      var ownerFile = path.join(lockFile, 'owner');
      var ownerText = '';
      var owner;
      var lockStat;
      try { ownerText = fs.readFileSync(ownerFile, 'utf8'); owner = JSON.parse(ownerText); } catch (readErr) {}
      try { lockStat = fs.statSync(lockFile); } catch (statErr) { if (statErr.code === 'ENOENT') continue; throw statErr; }
      var age = this.now() - (owner && typeof owner.heartbeat === 'number' ? owner.heartbeat : lockStat.mtime.getTime());
      if (owner && owner.pid && isProcessAlive(owner.pid)) {
        if (typeof owner.started_at !== 'number' || owner.started_at >= this.processStartedAt) throw new Error('pairing state is locked by another process');
      }
      if (age < LOCK_RECOVERY_AGE_MS && (!owner || typeof owner.token !== 'string')) throw new Error('pairing state lock is being initialized or is corrupt');
      // Rename the observed stale directory aside; only remove it if its owner
      // record still matches the one observed. A new owner can then mkdir atomically.
      var stale = lockFile + '.stale-' + this.random(8).toString('hex');
      try {
        fs.renameSync(lockFile, stale);
        var moved = '';
        try { moved = fs.readFileSync(path.join(stale, 'owner'), 'utf8'); } catch (ignore) {}
        if (moved === ownerText) {
          try { fs.unlinkSync(path.join(stale, 'owner')); } catch (ignoreUnlink) {}
          fs.rmdirSync(stale);
        } else {
          try { fs.renameSync(stale, lockFile); } catch (restoreErr) { throw new Error('pairing state lock owner changed and restoration failed: ' + restoreErr.message); }
          throw new Error('pairing state lock owner changed during stale-lock takeover');
        }
      } catch (renameErr) {
        if (renameErr.code !== 'ENOENT') throw renameErr;
      }
    }
  }
  if (this.lockFd === null) throw new Error('could not acquire the pairing state lock');
};

StateStore.prototype.releaseLock = function () {
  if (this.lockFd !== null) {
    fs.closeSync(this.lockFd);
    this.lockFd = null;
    try {
      var lockDir = this.file + '.lock';
      var ownerFile = path.join(lockDir, 'owner');
      var owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      if (owner.token === this.lockToken) {
        fs.unlinkSync(ownerFile);
        fs.rmdirSync(lockDir);
      }
    } catch (err) {
      // Ignore unreadable or malformed owner records during close.
    }
  }
};

StateStore.prototype.load = function () {
  if (!fs.existsSync(this.file)) {
    var fresh = lockout.initialState(this.random(16));
    this.persist(fresh);
    return fresh;
  }
  var state;
  try {
    state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    validateState(state);
  } catch (err) {
    if (err && err.name === 'PairingError') throw err;
    throw errors.PairingError('state', 'invalid persisted pairing state');
  }
  return state;
};

function validateState(s) {
  function integer(v, min, max) { return Number.isSafeInteger(v) && v >= min && v <= max; }
  function hex(v, length) { return typeof v === 'string' && v.length === length * 2 && /^[0-9a-f]+$/i.test(v); }
  function exactKeys(value, keys) {
    var actual = Object.keys(value).sort();
    var expected = keys.slice().sort();
    return actual.length === expected.length && actual.every(function (key, index) { return key === expected[index]; });
  }
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.version !== lockout.STATE_VERSION ||
      !exactKeys(s, ['version', 'consecutive_failures', 'lockout_level', 'lockout_until', 'bucket_tokens', 'bucket_refill_at', 'recent_np', 'paired', 'D_id']) ||
      !integer(s.consecutive_failures, 0, lockout.FAILURES_PER_LEVEL - 1) ||
      !integer(s.lockout_level, 0, lockout.MAX_LEVEL) || !integer(s.lockout_until, 0, Number.MAX_SAFE_INTEGER) ||
      !integer(s.bucket_tokens, 0, lockout.BUCKET_CAPACITY) ||
      !(s.bucket_refill_at === null || integer(s.bucket_refill_at, 0, Number.MAX_SAFE_INTEGER)) ||
      !hex(s.D_id, 16) || !Array.isArray(s.recent_np) || s.recent_np.length > lockout.RECENT_NP_MAX || !Array.isArray(s.paired)) {
    throw errors.PairingError('state', 'invalid persisted pairing state');
  }
  s.recent_np.forEach(function (n) {
    if (!n || typeof n !== 'object' || Array.isArray(n) || !exactKeys(n, ['np', 'at']) || !hex(n.np, 16) || !integer(n.at, 0, Number.MAX_SAFE_INTEGER)) throw errors.PairingError('state', 'invalid persisted pairing state');
  });
  s.paired.forEach(function (p) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || !exactKeys(p, ['P_id', 'suite', 'paired_at']) || !hex(p.P_id, 16) || !integer(p.suite, 0, 65535) || !integer(p.paired_at, 0, Number.MAX_SAFE_INTEGER)) throw errors.PairingError('state', 'invalid persisted pairing state');
  });
}

StateStore.prototype.persist = function (state) {
  var dir = path.dirname(this.file);
  var tmp = this.file + '.tmp-' + process.pid + '-' + this.random(8).toString('hex');
  var fd = fs.openSync(tmp, 'wx', 0o600);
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
