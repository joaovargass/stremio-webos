'use strict';

// Server-side orchestration: pairing window, one active session, admission,
// lockout and rate limit, the device approval step, and the pairing record.
// Every transition runs inside StateStore.run (one in-process queue).

var crypto = require('crypto');
var enc = require('./encoding');
var admission = require('./admission');
var lockout = require('./lockout');
var hybrid = require('./hybrid');
var Session = require('./session').Session;

// Buffer.from(hex) silently drops a bad tail, so the whole id is checked first.
function sessionIdBytes(value) {
  var text = String(value);
  return Buffer.from(/^[0-9a-f]{32}$/.test(text) ? text : '', 'hex');
}

function PairingService(options) {
  if (!options || !options.store || !options.kem) {
    throw new Error('PairingService needs a store and an injected KEM');
  }
  this.store = options.store;
  this.kem = options.kem;
  this.now = options.now || Date.now;
  this.random = options.random || crypto.randomBytes;
  this.x25519 = options.x25519 || hybrid;
  this.allowedHosts = options.allowedHosts || [];
  this.windowMs = options.windowMs || 120000;
  this.sessionTtlMs = options.sessionTtlMs || 120000;
  this.approvalMs = options.approvalMs || 60000;
  this.window = null;
  this.active = null;
  this.pending = null;
}

PairingService.prototype.openWindow = function () {
  var self = this;
  return this.store.run(function (state) {
    self.expireActive(state);
    if (self.active) return { status: 409, error: 'busy' };
    var kemPair = self.kem.keygen();
    var xPair = self.x25519.generateKeyPair();
    self.window = {
      token: self.random(32),
      expiresAt: self.now() + self.windowMs,
      used: false,
      nd: self.random(16),
      xd: xPair.publicKey,
      xdPrivate: xPair.privateKey,
      md: kemPair.ek,
      mdSecret: kemPair.dk
    };
    return { status: 200, token: self.window.token, expiresAt: self.window.expiresAt };
  });
};

PairingService.prototype.closeWindow = function () {
  var self = this;
  return this.store.run(function (state) {
    if (self.active) {
      self.active.localEnd();
      self.applyOutcome(state);
    }
    self.window = null;
    return { status: 200 };
  });
};

PairingService.prototype.handleM1 = function (req) {
  var self = this;
  return this.store.run(function (state) {
    var now = self.now();
    var refused = admission.checkRequest(req, { allowedHosts: self.allowedHosts });
    if (refused) return refused;
    self.expireActive(state);
    if (!self.window || now >= self.window.expiresAt) return { status: 403, error: 'no-window' };
    if (self.window.used || !admission.sameSecret(req.token, self.window.token)) {
      return { status: 403, error: 'token' };
    }
    var locked = lockout.isLocked(state, now);
    if (locked.locked) return { status: 423, error: 'locked', retryAfterMs: locked.remainingMs };
    if (self.active) return { status: 409, error: 'busy' };
    var m1;
    try {
      m1 = enc.parseM1(req.body);
    } catch (err) {
      if (err.code === 'parse' || err.code === 'suite') return { status: 400, error: err.code };
      throw err;
    }
    if (lockout.hasNp(state, m1.np)) return { status: 403, error: 'replay' };
    var bucket = lockout.takeToken(state, now);
    if (!bucket.ok) {
      return { status: 429, error: 'rate-limited', retryAfterMs: bucket.retryAfterMs };
    }
    lockout.addNp(state, m1.np, now);
    self.window.used = true;
    var session = new Session({
      id: self.random(16),
      pId: m1.pId,
      np: m1.np,
      dId: lockout.getDId(state),
      offer: self.window,
      kem: self.kem,
      x25519: self.x25519,
      now: self.now,
      ttlMs: self.sessionTtlMs,
      approvalMs: self.approvalMs
    });
    self.active = session;
    return { status: 200, headers: { 'X-Pair-Session': session.idHex }, body: session.m2 };
  });
};

PairingService.prototype.handleMessage = function (req) {
  var self = this;
  return this.store.run(function (state) {
    var session = self.active;
    var given = sessionIdBytes(req.sessionId);
    var wanted = session ? Buffer.from(session.idHex, 'hex') : Buffer.alloc(0);
    if (!session || !admission.sameSecret(given, wanted)) {
      return { status: 403, error: 'session' };
    }
    session.checkDeadlines();
    if (session.isTerminal()) {
      self.applyOutcome(state);
      return { status: 409, error: 'closed' };
    }
    var result;
    try {
      result = session.handleMessage(req.body);
    } catch (err) {
      if (err.code === 'parse' || err.code === 'suite' || err.code === 'x25519') {
        session.fail(err.code);
        self.applyOutcome(state);
        return { status: 400, error: err.code };
      }
      throw err;
    }
    if (result.error) {
      self.applyOutcome(state);
      return { status: 409, error: result.error };
    }
    return { status: result.body ? 200 : 202, body: result.body };
  });
};

PairingService.prototype.getApproval = function () {
  var session = this.active;
  if (!session || !session.prompt || !session.prompt.isCurrent()) return null;
  return {
    sessionId: session.idHex,
    sas: session.keys.sas,
    prompt: session.prompt,
    createdAt: session.prompt.createdAt
  };
};

PairingService.prototype.allow = function (prompt) {
  var self = this;
  return this.store.run(function (state) {
    var session = self.active;
    if (!prompt || !session || prompt.session !== session || !prompt.isCurrent()) {
      return { status: 409, error: 'stale' };
    }
    // allow() refuses once a deadline has passed, even if nobody polled.
    var allowed = prompt.allow();
    self.applyOutcome(state);
    return allowed ? { status: 200, sas: session.keys.sas } : { status: 409, error: 'stale' };
  });
};

PairingService.prototype.deny = function (prompt) {
  var self = this;
  return this.store.run(function (state) {
    var session = self.active;
    if (!prompt || !session || prompt.session !== session || !prompt.isCurrent()) {
      return { status: 409, error: 'stale' };
    }
    var denied = prompt.deny();
    self.applyOutcome(state);
    return denied ? { status: 200 } : { status: 409, error: 'stale' };
  });
};

PairingService.prototype.poll = function (sessionId) {
  var pending = this.pending;
  if (!pending || pending.sessionId !== sessionId) return { status: 202 };
  this.pending = null;
  if (pending.body) return { status: 200, body: pending.body };
  return { status: 409, error: pending.error };
};

PairingService.prototype.checkDeadlines = function () {
  var self = this;
  return this.store.run(function (state) {
    if (!self.active) return { status: 202 };
    self.active.checkDeadlines();
    if (!self.active.isTerminal()) return { status: 202 };
    var reason = self.active.outcome.reason;
    self.applyOutcome(state);
    return { status: 409, error: reason };
  });
};

PairingService.prototype.clearLockout = function () {
  return this.store.run(function (state) {
    lockout.clearLockout(state);
    return { status: 200 };
  });
};

PairingService.prototype.endSession = function () {
  var self = this;
  return this.store.run(function (state) {
    if (!self.active) return { status: 404, error: 'no-session' };
    self.active.localEnd();
    self.applyOutcome(state);
    return { status: 200 };
  });
};

PairingService.prototype.connectionClosed = function (sessionId) {
  var self = this;
  return this.store.run(function (state) {
    var session = self.active;
    var given = sessionIdBytes(sessionId);
    var wanted = session ? Buffer.from(session.idHex, 'hex') : Buffer.alloc(0);
    if (!session || !admission.sameSecret(given, wanted)) {
      return { status: 404, error: 'no-session' };
    }
    session.connectionClosed();
    self.applyOutcome(state);
    return { status: 200 };
  });
};

PairingService.prototype.expireActive = function (state) {
  if (!this.active) return false;
  this.active.checkDeadlines();
  if (!this.active.isTerminal()) return false;
  this.applyOutcome(state);
  return true;
};

PairingService.prototype.applyOutcome = function (state) {
  var session = this.active;
  if (!session || !session.isTerminal()) return false;
  var outcome = session.outcome;
  if (outcome.paired) {
    lockout.recordSuccess(state);
    lockout.addPaired(state, session.pId, enc.SUITE, this.now());
    this.window = null;
  } else if (outcome.countsFailure) {
    lockout.recordFailure(state, this.now());
  }
  this.pending = {
    sessionId: session.idHex,
    body: outcome.response || null,
    error: outcome.reason
  };
  this.active = null;
  return true;
};

PairingService.prototype.getStatus = function () {
  var now = this.now();
  var locked = lockout.isLocked(this.store.state, now);
  return {
    windowOpen: !!this.window && now < this.window.expiresAt && !this.window.used,
    locked: locked.locked,
    lockoutRemainingMs: locked.remainingMs,
    lockoutLevel: locked.level,
    active: this.active ? { id: this.active.idHex, phase: this.active.phase } : null
  };
};

module.exports = {
  PairingService: PairingService
};
