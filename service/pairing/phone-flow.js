(function (root, factory) {
  'use strict';
  var bytes;
  var hash;
  if (typeof module === 'object' && module.exports) {
    bytes = require('./phone-bytes');
    hash = require('./phone-hash');
    module.exports = factory(bytes, hash);
  } else {
    root.PairPhoneFlow = factory(root.PairPhoneBytes, root.PairPhoneHash);
  }
}(typeof self !== 'undefined' ? self : this, function (bytes, hash) {
  'use strict';

  var cryptoImpl = null;

  function configure(options) {
    cryptoImpl = options || null;
  }

  function ready() {
    return !!(cryptoImpl && cryptoImpl.x25519 && cryptoImpl.kem);
  }

  function asBytes(value) {
    if (value instanceof Uint8Array) return value;
    throw new Error('expected bytes');
  }

  function Phone(options) {
    options = options || {};
    if (!ready()) bytes.fail('crypto', 'X25519 and ML-KEM are not available on this page');
    this.kem = cryptoImpl.kem;
    this.x25519 = cryptoImpl.x25519;
    this.pId = options.pId || randomBytes(16);
    this.np = options.np || randomBytes(16);
    this.m = options.m || randomBytes(32);
    this.pinned = options.pinned || null;
    this.dId = null;
    this.nd = null;
    this.ctx = null;
    this.xpPair = this.x25519.generateKeyPair();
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

  function randomBytes(n) {
    var out = new Uint8Array(n);
    var web = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : null;
    if (!web && typeof require === 'function') {
      web = require('crypto').webcrypto;
    }
    if (!web || typeof web.getRandomValues !== 'function') {
      bytes.fail('crypto', 'crypto.getRandomValues is required');
    }
    web.getRandomValues(out);
    return out;
  }

  Phone.prototype.m1 = function () {
    return bytes.encodeM1(this.pId, this.np);
  };

  Phone.prototype.receiveM2 = function (buf) {
    var m2 = bytes.parseM2(asBytes(buf));
    if (this.pinned && this.pinned.dId && !hash.ctEq(m2.dId, this.pinned.dId)) {
      bytes.fail('pin', 'pinned D_id mismatch');
    }
    if (this.pinned && this.pinned.nd && !hash.ctEq(m2.nd, this.pinned.nd)) {
      bytes.fail('pin', 'pinned Nd mismatch');
    }
    this.dId = bytes.copy(m2.dId);
    this.nd = bytes.copy(m2.nd);
    this.ctx = hash.buildCtx(this.dId, this.pId);
    return this;
  };

  Phone.prototype.m3 = function () {
    this.ck = hash.commitCk({ ctx: this.ctx, np: this.np, nd: this.nd, m: this.m });
    this.cp = hash.commitCp({
      ctx: this.ctx, np: this.np, nd: this.nd, xp: this.xp, ck: this.ck
    });
    return bytes.encodeM3(this.ck, this.cp);
  };

  Phone.prototype.receiveM4 = function (buf) {
    this.cd = bytes.copy(bytes.parseM4(asBytes(buf)).cd);
  };

  Phone.prototype.m5 = function () {
    return bytes.encodeM5(this.xp);
  };

  Phone.prototype.receiveM6 = function (buf) {
    var m6 = bytes.parseM6(asBytes(buf));
    var expected;
    this.kem.validateEk(m6.md);
    expected = hash.commitCd({
      ctx: this.ctx, np: this.np, nd: this.nd, xd: m6.xd, md: m6.md
    });
    if (!hash.ctEq(expected, this.cd)) bytes.fail('commitment', 'Cd mismatch');
    if (this.pinned) this.checkPin(m6.xd, m6.md);
    this.xd = bytes.copy(m6.xd);
    this.md = bytes.copy(m6.md);
  };

  Phone.prototype.checkPin = function (xd, md) {
    var digest;
    if (!this.pinned || !this.pinned.f) return;
    digest = hash.pinDigest(this.pinned.url, this.dId, xd, md, this.nd);
    if (!hash.ctEq(digest, this.pinned.f)) bytes.fail('pin', 'QR pin mismatch');
  };

  Phone.prototype.th7 = function () {
    return hash.th7({
      ctx: this.ctx, np: this.np, nd: this.nd, xp: this.xp,
      xd: this.xd, md: this.md, ct: this.ct
    });
  };

  Phone.prototype.m7 = function () {
    var result = this.kem.encapsulate(this.md, this.m);
    this.ct = asBytes(result.ct);
    this.ssm = asBytes(result.ss);
    return bytes.encodeM7(this.ct, hash.xor(this.m, hash.maskForM(this.ssm, this.th7())));
  };

  Phone.prototype.derive = function () {
    var ssx = asBytes(this.x25519.sharedSecret(this.xpPair.privateKey, this.xd));
    this.keys = hash.deriveKeys({
      ctx: this.ctx, ssx: ssx, ssm: this.ssm, np: this.np, nd: this.nd,
      xp: this.xp, xd: this.xd, md: this.md, ct: this.ct,
      ck: this.ck, cp: this.cp, cd: this.cd
    });
    return this.keys;
  };

  Phone.prototype.m8 = function () {
    this.derive();
    return bytes.encodeM8(hash.confirmP(this.keys.kconf, this.keys.th));
  };

  Phone.prototype.receiveM9 = function (buf) {
    var m9 = bytes.parseM9(asBytes(buf));
    var expected = hash.confirmD(this.keys.kconf, this.keys.th);
    if (!hash.ctEq(expected, m9.confirmD)) bytes.fail('confirm', 'confirm_d mismatch');
    return true;
  };

  function loadPId(storage) {
    var raw;
    var parsed;
    if (!storage || typeof storage.getItem !== 'function') return randomBytes(16);
    raw = storage.getItem('pair.P_id');
    parsed = raw ? bytes.hexToBytes(raw) : null;
    if (!parsed || parsed.length !== 16) {
      parsed = randomBytes(16);
      try {
        storage.setItem('pair.P_id', bytes.bytesToHex(parsed));
      } catch (err) {
        return parsed;
      }
    }
    return parsed;
  }

  return {
    configure: configure,
    ready: ready,
    Phone: Phone,
    randomBytes: randomBytes,
    loadPId: loadPId
  };
}));
