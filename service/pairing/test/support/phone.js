'use strict';

// Test-only phone driver for SAS-HYBRID-8. It plays the initiator so the tests
// can exercise the device modules end to end; it is not part of the server
// deliverable. It also exposes the hook points the attack tests need
// (a chosen m, a pinned QR digest, hand-built M7s).

var crypto = require('crypto');
var enc = require('../../encoding');
var transcript = require('../../transcript');
var hybrid = require('../../hybrid');
var errors = require('../../errors');

function Phone(options) {
  this.kem = options.kem;
  this.pId = options.pId || crypto.randomBytes(16);
  this.np = options.np || crypto.randomBytes(16);
  this.m = options.m || crypto.randomBytes(32);
  this.pinned = options.pinned || null; // { url, dId, nd, f } with f the raw digest
  this.dId = null;
  this.nd = null;
  this.ctx = null;
  this.xpPair = hybrid.generateKeyPair();
  this.xp = this.xpPair.publicKey;
  this.ck = null;
  this.cp = null;
  this.cd = null;
  this.xd = null;
  this.md = null;
  this.ct = null;
  this.ssm = null;
  this.keys = null;
}

Phone.prototype.m1 = function () {
  return enc.encodeM1(this.pId, this.np);
};

Phone.prototype.receiveM2 = function (buf) {
  var m2 = enc.parseM2(buf);
  if (this.pinned) {
    if (!transcript.ctEq(m2.dId, this.pinned.dId)) errors.fail('pin', 'pinned D_id mismatch');
    if (!transcript.ctEq(m2.nd, this.pinned.nd)) errors.fail('pin', 'pinned Nd mismatch');
  }
  this.dId = m2.dId;
  this.nd = m2.nd;
  this.ctx = transcript.buildCtx(this.dId, this.pId);
  return this;
};

Phone.prototype.m3 = function () {
  this.ck = transcript.commitCk({ ctx: this.ctx, np: this.np, nd: this.nd, m: this.m });
  this.cp = transcript.commitCp({
    ctx: this.ctx, np: this.np, nd: this.nd, xp: this.xp, ck: this.ck
  });
  return enc.encodeM3(this.ck, this.cp);
};

Phone.prototype.receiveM4 = function (buf) {
  this.cd = enc.parseM4(buf).cd;
};

Phone.prototype.m5 = function () {
  return enc.encodeM5(this.xp);
};

Phone.prototype.receiveM6 = function (buf) {
  var m6 = enc.parseM6(buf, this.kem.ekLength);
  this.kem.validateEk(m6.md);
  var expected = transcript.commitCd({
    ctx: this.ctx, np: this.np, nd: this.nd, xd: m6.xd, md: m6.md
  });
  if (!transcript.ctEq(expected, this.cd)) errors.fail('commitment', 'Cd mismatch');
  if (this.pinned) this.checkPin(m6.xd, m6.md);
  this.xd = m6.xd;
  this.md = m6.md;
};

Phone.prototype.checkPin = function (xd, md) {
  var f = transcript.sha256([
    enc.label('pair-qr'),
    enc.u8(enc.VERSION),
    enc.u16be(enc.SUITE),
    enc.lp(Buffer.from(this.pinned.url, 'ascii')),
    enc.lp(this.dId),
    enc.lp(xd),
    enc.lp(md),
    enc.lp(this.nd)
  ]);
  if (!transcript.ctEq(f, this.pinned.f)) errors.fail('pin', 'QR pin mismatch');
};

Phone.prototype.th7 = function () {
  return transcript.th7({
    ctx: this.ctx, np: this.np, nd: this.nd, xp: this.xp,
    xd: this.xd, md: this.md, ct: this.ct
  });
};

Phone.prototype.m7 = function () {
  var result = this.kem.encapsulate(this.md, this.m);
  this.ct = result.ct;
  this.ssm = result.ss;
  var mask = transcript.maskForM(this.ssm, this.th7());
  return enc.encodeM7(this.ct, transcript.xor(this.m, mask));
};

Phone.prototype.derive = function () {
  var ssx = hybrid.sharedSecret(this.xpPair.privateKey, this.xd);
  this.keys = transcript.deriveKeys({
    ctx: this.ctx, ssx: ssx, ssm: this.ssm, np: this.np, nd: this.nd,
    xp: this.xp, xd: this.xd, md: this.md, ct: this.ct,
    ck: this.ck, cp: this.cp, cd: this.cd
  });
  return this.keys;
};

Phone.prototype.m8 = function () {
  this.derive();
  return enc.encodeM8(transcript.confirmP(this.keys.kconf, this.keys.th));
};

Phone.prototype.receiveM9 = function (buf) {
  var m9 = enc.parseM9(buf);
  var expected = transcript.confirmD(this.keys.kconf, this.keys.th);
  if (!transcript.ctEq(expected, m9.confirmD)) errors.fail('confirm', 'confirm_d mismatch');
  return true;
};

module.exports = {
  Phone: Phone
};
