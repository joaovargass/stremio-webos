(function (root, factory) {
  'use strict';
  var bytes;
  var sha;
  if (typeof module === 'object' && module.exports) {
    bytes = require('./phone-bytes');
    sha = require('./phone-sha256');
    module.exports = factory(bytes, sha);
  } else {
    root.PairPhoneHash = factory(root.PairPhoneBytes, root.PairPhoneSha256);
  }
}(typeof self !== 'undefined' ? self : this, function (bytes, sha) {
  'use strict';

  var BLOCK = 64;
  var SAS_MOD = 100000000;
  var REJECT_LIMIT = 4200000000;
  var SAS_MAX_RETRIES = 255;

  function hmac(key, parts) {
    var blockKey = key.length > BLOCK ? sha.sha256(key) : key;
    var ipad = new Uint8Array(BLOCK);
    var opad = new Uint8Array(BLOCK);
    var i;
    ipad.set(blockKey);
    opad.set(blockKey);
    for (i = 0; i < BLOCK; i += 1) {
      ipad[i] ^= 0x36;
      opad[i] ^= 0x5c;
    }
    return sha.hashParts([opad, sha.hashParts([ipad].concat(parts))]);
  }

  function hkdfExtract(salt, ikm) {
    return hmac(salt, [ikm]);
  }

  function hkdfExpand(prk, info, length) {
    var out = new Uint8Array(0);
    var block = new Uint8Array(0);
    var counter = 1;
    var next;
    var joined;
    while (out.length < length) {
      block = hmac(prk, [block, info, bytes.u8(counter)]);
      joined = new Uint8Array(out.length + block.length);
      joined.set(out);
      joined.set(block, out.length);
      out = joined;
      counter += 1;
    }
    next = new Uint8Array(length);
    next.set(out.subarray(0, length));
    return next;
  }

  function xor(a, b) {
    var out;
    var i;
    if (a.length !== b.length) throw new Error('xor length mismatch');
    out = new Uint8Array(a.length);
    for (i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
    return out;
  }

  function ctEq(a, b) {
    var acc = 0;
    var i;
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
    if (a.length !== b.length) return false;
    for (i = 0; i < a.length; i += 1) acc |= a[i] ^ b[i];
    return acc === 0;
  }

  function sha256(parts) {
    return sha.hashParts(parts);
  }

  function buildCtx(dId, pId) {
    return bytes.concat([
      bytes.label('product/pair'),
      bytes.u8(bytes.VERSION),
      bytes.u16be(bytes.SUITE),
      bytes.lp(dId),
      bytes.lp(pId)
    ]);
  }

  function commitCk(p) {
    return sha256([bytes.label('P-mkem-m'), p.ctx, bytes.lp(p.np), bytes.lp(p.nd), bytes.lp(p.m)]);
  }

  function commitCp(p) {
    return sha256([
      bytes.label('P-commit'), p.ctx, bytes.lp(p.np), bytes.lp(p.nd), bytes.lp(p.xp), bytes.lp(p.ck)
    ]);
  }

  function commitCd(p) {
    return sha256([
      bytes.label('D-commit'), p.ctx, bytes.lp(p.np), bytes.lp(p.nd), bytes.lp(p.xd), bytes.lp(p.md)
    ]);
  }

  function th7(p) {
    return sha256([
      bytes.label('T7'), p.ctx, bytes.lp(p.np), bytes.lp(p.nd), bytes.lp(p.xp),
      bytes.lp(p.xd), bytes.lp(p.md), bytes.lp(p.ct)
    ]);
  }

  function transcriptHash(p) {
    return sha256([
      bytes.label('T'), p.ctx, bytes.lp(p.np), bytes.lp(p.nd), bytes.lp(p.xp), bytes.lp(p.xd),
      bytes.lp(p.md), bytes.lp(p.ct), bytes.lp(p.ck), bytes.lp(p.cp), bytes.lp(p.cd)
    ]);
  }

  function maskForM(ssm, th7Value) {
    var prk = hkdfExtract(bytes.label('m-mask'), ssm);
    return hkdfExpand(prk, th7Value, 32);
  }

  function pad8(n) {
    var text = String(n);
    while (text.length < 8) text = '0' + text;
    return text;
  }

  function readU32be(buf, offset) {
    return ((buf[offset] * 16777216) + (buf[offset + 1] << 16) +
      (buf[offset + 2] << 8) + buf[offset + 3]) >>> 0;
  }

  function decimal8(key) {
    var block = key;
    var counter = 0;
    var i;
    var word;
    for (;;) {
      for (i = 0; i + 4 <= block.length; i += 4) {
        word = readU32be(block, i);
        if (word < REJECT_LIMIT) return pad8(word % SAS_MOD);
      }
      counter += 1;
      if (counter > SAS_MAX_RETRIES) throw new Error('decimal8 retry counter exhausted');
      block = hmac(key, [bytes.label('sas-retry'), bytes.u8(counter)]);
    }
  }

  function deriveKeys(p) {
    var th = transcriptHash(p);
    var salt = sha256([bytes.label('pair-salt'), p.ctx]);
    var prk = hkdfExtract(salt, sha.joinParts([p.ssx, p.ssm]));
    var kconf = hkdfExpand(prk, bytes.concat([bytes.label('pair-confirm'), th]), 32);
    var ksas = hkdfExpand(prk, bytes.concat([bytes.label('pair-sas'), th]), 32);
    return {
      th: th,
      kconf: kconf,
      ksas: ksas,
      kp2d: hkdfExpand(prk, bytes.concat([bytes.label('pair-P2D'), th]), 32),
      kd2p: hkdfExpand(prk, bytes.concat([bytes.label('pair-D2P'), th]), 32),
      sas: decimal8(ksas)
    };
  }

  function confirmP(kconf, th) {
    return hmac(kconf, [bytes.label('P-confirm'), th]);
  }

  function confirmD(kconf, th) {
    return hmac(kconf, [bytes.label('D-confirm'), th]);
  }

  function pinDigest(url, dId, xd, md, nd) {
    return sha256([
      bytes.label('pair-qr'),
      bytes.u8(bytes.VERSION),
      bytes.u16be(bytes.SUITE),
      bytes.lp(bytes.ascii(url)),
      bytes.lp(dId),
      bytes.lp(xd),
      bytes.lp(md),
      bytes.lp(nd)
    ]);
  }

  return {
    hmac: hmac,
    hkdfExtract: hkdfExtract,
    hkdfExpand: hkdfExpand,
    xor: xor,
    ctEq: ctEq,
    sha256: sha256,
    buildCtx: buildCtx,
    commitCk: commitCk,
    commitCp: commitCp,
    commitCd: commitCd,
    th7: th7,
    transcriptHash: transcriptHash,
    maskForM: maskForM,
    decimal8: decimal8,
    deriveKeys: deriveKeys,
    confirmP: confirmP,
    confirmD: confirmD,
    pinDigest: pinDigest
  };
}));
