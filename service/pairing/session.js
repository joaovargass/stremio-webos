'use strict';

// Device-side state machine for SAS-HYBRID-8 (design Sections 6, 6.6 and 8).
// Phases: wait_m3, wait_m5, wait_m7, wait_m8, awaiting_approval, terminal.
// The device marks the phone paired only through ApprovalPrompt.allow() for
// this exact session; M8 alone never pairs.

var enc = require('./encoding');
var transcript = require('./transcript');
var hybrid = require('./hybrid');

var PHASE = {
  WAIT_M3: 'wait_m3',
  WAIT_M5: 'wait_m5',
  WAIT_M7: 'wait_m7',
  WAIT_M8: 'wait_m8',
  AWAITING_APPROVAL: 'awaiting_approval',
  TERMINAL: 'terminal'
};

var FAILURE = {
  TIMEOUT: 'timeout',
  NO_M8: 'no_m8',
  APPROVAL_TIMEOUT: 'approval_timeout',
  CLOSED: 'closed',
  COMMITMENT: 'commitment',
  CK: 'ck',
  CT: 'ct',
  CONFIRM: 'confirm',
  X25519: 'x25519',
  DENIED: 'denied',
  PARSE: 'parse'
};

function ApprovalPrompt(session) {
  this.session = session;
  this.createdAt = session.now();
  this.settled = false;
}

ApprovalPrompt.prototype.isCurrent = function () {
  return !this.settled &&
    this.session.phase === PHASE.AWAITING_APPROVAL &&
    this.session.prompt === this;
};

ApprovalPrompt.prototype.settle = function (decision) {
  // The caller may not have polled: an expired session must not be approved.
  this.session.checkDeadlines();
  if (!this.isCurrent()) return false;
  this.settled = true;
  this.session.resolvePrompt(decision);
  return true;
};

ApprovalPrompt.prototype.allow = function () {
  return this.settle('allow');
};

ApprovalPrompt.prototype.deny = function () {
  return this.settle('deny');
};

function Session(options) {
  if (!options || !options.kem) throw new Error('Session needs an injected KEM');
  this.id = options.id;
  this.idHex = this.id.toString('hex');
  this.pId = options.pId;
  this.np = options.np;
  this.dId = options.dId;
  this.offer = options.offer;
  this.kem = options.kem;
  this.x25519 = options.x25519 || hybrid;
  this.now = options.now || Date.now;
  this.ttlMs = options.ttlMs || 120000;
  this.noM8Ms = options.noM8Ms || 60000;
  this.approvalMs = options.approvalMs || 60000;
  this.ctx = transcript.buildCtx(this.dId, this.pId);
  this.startedAt = this.now();
  this.phase = PHASE.WAIT_M3;
  this.m2 = enc.encodeM2(this.dId, this.offer.nd);
  this.ck = null;
  this.cp = null;
  this.cd = null;
  this.xp = null;
  this.keys = null;
  this.prompt = null;
  this.outcome = null;
  this.m7At = 0;
  this.approvalStartedAt = 0;
}

Session.prototype.isTerminal = function () {
  return this.phase === PHASE.TERMINAL;
};

Session.prototype.sas = function () {
  return this.keys ? this.keys.sas : null;
};

Session.prototype.finish = function (outcome) {
  if (this.isTerminal()) return false;
  this.phase = PHASE.TERMINAL;
  this.outcome = outcome;
  if (this.prompt) this.prompt.settled = true;
  return true;
};

Session.prototype.fail = function (reason) {
  return this.finish({ paired: false, reason: reason, countsFailure: true });
};

Session.prototype.localEnd = function () {
  return this.finish({ paired: false, reason: 'ended', countsFailure: false });
};

Session.prototype.connectionClosed = function () {
  if (this.isTerminal()) return false;
  if (this.phase === PHASE.WAIT_M3) {
    return this.finish({ paired: false, reason: 'abandoned', countsFailure: false });
  }
  return this.fail(FAILURE.CLOSED);
};

Session.prototype.checkDeadlines = function () {
  if (this.isTerminal()) return false;
  var now = this.now();
  if (now - this.startedAt >= this.ttlMs) return this.fail(FAILURE.TIMEOUT);
  if (this.phase === PHASE.WAIT_M8 && now - this.m7At >= this.noM8Ms) {
    return this.fail(FAILURE.NO_M8);
  }
  if (this.phase === PHASE.AWAITING_APPROVAL &&
      now - this.approvalStartedAt >= this.approvalMs) {
    return this.fail(FAILURE.APPROVAL_TIMEOUT);
  }
  return false;
};

Session.prototype.nextDeadline = function () {
  if (this.isTerminal()) return null;
  var next = this.startedAt + this.ttlMs;
  if (this.phase === PHASE.WAIT_M8) {
    var noM8 = this.m7At + this.noM8Ms;
    if (noM8 < next) next = noM8;
  }
  if (this.phase === PHASE.AWAITING_APPROVAL) {
    var approval = this.approvalStartedAt + this.approvalMs;
    if (approval < next) next = approval;
  }
  return next;
};

Session.prototype.failIncoming = function (err) {
  if (err.code === 'parse') return this.fail(FAILURE.PARSE);
  if (err.code === 'suite') return this.fail(err.code);
  if (err.code === 'x25519') return this.fail(FAILURE.X25519);
  return false;
};

Session.prototype.handleMessage = function (buf) {
  this.checkDeadlines();
  if (this.isTerminal()) return { error: 'closed' };
  try {
    if (this.phase === PHASE.WAIT_M3) return this.receiveM3(buf);
    if (this.phase === PHASE.WAIT_M5) return this.receiveM5(buf);
    if (this.phase === PHASE.WAIT_M7) return this.receiveM7(buf);
    if (this.phase === PHASE.WAIT_M8) return this.receiveM8(buf);
    if (this.phase === PHASE.AWAITING_APPROVAL) return { error: 'approval_pending' };
    return { error: 'unexpected' };
  } catch (err) {
    this.failIncoming(err);
    throw err;
  }
};

Session.prototype.receiveM3 = function (buf) {
  var m3 = enc.parseM3(buf);
  this.ck = m3.ck;
  this.cp = m3.cp;
  this.cd = transcript.commitCd({
    ctx: this.ctx,
    np: this.np,
    nd: this.offer.nd,
    xd: this.offer.xd,
    md: this.offer.md
  });
  this.phase = PHASE.WAIT_M5;
  return { body: enc.encodeM4(this.cd) };
};

Session.prototype.receiveM5 = function (buf) {
  var m5 = enc.parseM5(buf);
  this.xp = m5.xp;
  this.x25519.validatePublic(this.xp);
  var expected = transcript.commitCp({
    ctx: this.ctx,
    np: this.np,
    nd: this.offer.nd,
    xp: this.xp,
    ck: this.ck
  });
  if (!transcript.ctEq(expected, this.cp)) {
    this.fail(FAILURE.COMMITMENT);
    return { error: 'commitment' };
  }
  this.phase = PHASE.WAIT_M7;
  return { body: enc.encodeM6(this.offer.xd, this.offer.md) };
};

Session.prototype.receiveM7 = function (buf) {
  var m7 = enc.parseM7(buf, this.kem.ctLength);
  var th7 = transcript.th7({
    ctx: this.ctx,
    np: this.np,
    nd: this.offer.nd,
    xp: this.xp,
    xd: this.offer.xd,
    md: this.offer.md,
    ct: m7.ct
  });
  var ssm = this.kem.decapsulate(this.offer.mdSecret, m7.ct);
  var mPrime = transcript.xor(m7.maskedM, transcript.maskForM(ssm, th7));
  var ckExpected = transcript.commitCk({
    ctx: this.ctx,
    np: this.np,
    nd: this.offer.nd,
    m: mPrime
  });
  if (!transcript.ctEq(ckExpected, this.ck)) {
    this.fail(FAILURE.CK);
    return { error: 'ck' };
  }
  var reEncapsulated = this.kem.encapsulate(this.offer.md, mPrime);
  if (!transcript.ctEq(reEncapsulated.ct, m7.ct)) {
    this.fail(FAILURE.CT);
    return { error: 'ct' };
  }
  return this.finalizeM7(m7, ssm);
};

Session.prototype.finalizeM7 = function (m7, ssm) {
  var ssx;
  try {
    ssx = this.x25519.sharedSecret(this.offer.xdPrivate, this.xp);
  } catch (err) {
    this.fail(FAILURE.X25519);
    return { error: 'x25519' };
  }
  this.keys = transcript.deriveKeys({
    ctx: this.ctx,
    ssx: ssx,
    ssm: ssm,
    np: this.np,
    nd: this.offer.nd,
    xp: this.xp,
    xd: this.offer.xd,
    md: this.offer.md,
    ct: m7.ct,
    ck: this.ck,
    cp: this.cp,
    cd: this.cd
  });
  this.m7At = this.now();
  this.phase = PHASE.WAIT_M8;
  return { pending: true };
};

Session.prototype.receiveM8 = function (buf) {
  var m8 = enc.parseM8(buf);
  var expected = transcript.confirmP(this.keys.kconf, this.keys.th);
  if (!transcript.ctEq(expected, m8.confirmP)) {
    this.fail(FAILURE.CONFIRM);
    return { error: 'confirm' };
  }
  this.approvalStartedAt = this.now();
  this.phase = PHASE.AWAITING_APPROVAL;
  this.prompt = new ApprovalPrompt(this);
  return { pending: true, approval: this.prompt };
};

Session.prototype.resolvePrompt = function (decision) {
  this.checkDeadlines();
  if (this.phase !== PHASE.AWAITING_APPROVAL) return false;
  if (decision === 'allow') {
    var m9 = enc.encodeM9(transcript.confirmD(this.keys.kconf, this.keys.th));
    return this.finish({ paired: true, reason: 'allowed', countsFailure: false, response: m9 });
  }
  return this.fail(FAILURE.DENIED);
};

module.exports = {
  Session: Session,
  ApprovalPrompt: ApprovalPrompt,
  PHASE: PHASE,
  FAILURE: FAILURE
};
