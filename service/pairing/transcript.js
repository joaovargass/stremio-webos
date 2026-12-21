'use strict';

// Hashing, the key schedule and the SAS derivation of SAS-HYBRID-8 (design
// Sections 4, 6.3, 6.4 and 6.5). HKDF is RFC 5869 over createHmac so it runs on
// Node 12.17 (crypto.hkdfSync only exists on Node 15+).

var crypto = require('crypto');
var enc = require('./encoding');

var SAS_MOD = 100000000;
var REJECT_LIMIT = 4200000000; // 42 * 10^8, the largest multiple of 10^8 below 2^32
var SAS_MAX_RETRIES = 255; // the retry counter is u8 in the design

function sha256(parts) {
  var hash = crypto.createHash('sha256');
  var i;
  for (i = 0; i < parts.length; i += 1) hash.update(parts[i]);
  return hash.digest();
}

function hmac(key, parts) {
  var mac = crypto.createHmac('sha256', key);
  var i;
  for (i = 0; i < parts.length; i += 1) mac.update(parts[i]);
  return mac.digest();
}

function hkdfExtract(salt, ikm) {
  return hmac(salt, [ikm]);
}

function hkdfExpand(prk, info, length) {
  var out = Buffer.alloc(0);
  var block = Buffer.alloc(0);
  var counter = 1;
  while (out.length < length) {
    block = hmac(prk, [block, info, enc.u8(counter)]);
    out = Buffer.concat([out, block]);
    counter += 1;
  }
  return out.slice(0, length);
}

function xor(a, b) {
  if (a.length !== b.length) throw new Error('xor length mismatch');
  var out = Buffer.alloc(a.length);
  var i;
  for (i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
  return out;
}

function ctEq(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildCtx(dId, pId) {
  return enc.cat([
    enc.label('product/pair'),
    enc.u8(enc.VERSION),
    enc.u16be(enc.SUITE),
    enc.lp(dId),
    enc.lp(pId)
  ]);
}

function commitCk(p) {
  return sha256([enc.label('P-mkem-m'), p.ctx, enc.lp(p.np), enc.lp(p.nd), enc.lp(p.m)]);
}

function commitCp(p) {
  return sha256([
    enc.label('P-commit'), p.ctx, enc.lp(p.np), enc.lp(p.nd), enc.lp(p.xp), enc.lp(p.ck)
  ]);
}

function commitCd(p) {
  return sha256([
    enc.label('D-commit'), p.ctx, enc.lp(p.np), enc.lp(p.nd), enc.lp(p.xd), enc.lp(p.md)
  ]);
}

function th7(p) {
  return sha256([
    enc.label('T7'), p.ctx, enc.lp(p.np), enc.lp(p.nd), enc.lp(p.xp),
    enc.lp(p.xd), enc.lp(p.md), enc.lp(p.ct)
  ]);
}

function transcriptHash(p) {
  return sha256([
    enc.label('T'), p.ctx, enc.lp(p.np), enc.lp(p.nd), enc.lp(p.xp), enc.lp(p.xd),
    enc.lp(p.md), enc.lp(p.ct), enc.lp(p.ck), enc.lp(p.cp), enc.lp(p.cd)
  ]);
}

function maskForM(ssm, th7Value) {
  if (!Buffer.isBuffer(ssm) || ssm.length !== 32) throw new Error('ssm must be 32 bytes');
  var prk = hkdfExtract(enc.label('m-mask'), ssm);
  return hkdfExpand(prk, th7Value, 32);
}

function deriveKeys(p) {
  if (!Buffer.isBuffer(p.ssx) || p.ssx.length !== 32) throw new Error('ssx must be 32 bytes');
  if (!Buffer.isBuffer(p.ssm) || p.ssm.length !== 32) throw new Error('ssm must be 32 bytes');
  var th = transcriptHash(p);
  var salt = sha256([enc.label('pair-salt'), p.ctx]);
  var prk = hkdfExtract(salt, Buffer.concat([p.ssx, p.ssm]));
  var kconf = hkdfExpand(prk, enc.cat([enc.label('pair-confirm'), th]), 32);
  var ksas = hkdfExpand(prk, enc.cat([enc.label('pair-sas'), th]), 32);
  var kp2d = hkdfExpand(prk, enc.cat([enc.label('pair-P2D'), th]), 32);
  var kd2p = hkdfExpand(prk, enc.cat([enc.label('pair-D2P'), th]), 32);
  return { th: th, kconf: kconf, ksas: ksas, kp2d: kp2d, kd2p: kd2p, sas: decimal8(ksas) };
}

function pad8(n) {
  var text = String(n);
  while (text.length < 8) text = '0' + text;
  return text;
}

function decimal8(key) {
  var block = key;
  var counter = 0;
  var i;
  for (;;) {
    for (i = 0; i + 4 <= block.length; i += 4) {
      var word = block.readUInt32BE(i);
      if (word < REJECT_LIMIT) return pad8(word % SAS_MOD);
    }
    counter += 1;
    if (counter > SAS_MAX_RETRIES) throw new Error('decimal8 retry counter exhausted');
    block = hmac(key, [enc.label('sas-retry'), enc.u8(counter)]);
  }
}

function confirmP(kconf, th) {
  return hmac(kconf, [enc.label('P-confirm'), th]);
}

function confirmD(kconf, th) {
  return hmac(kconf, [enc.label('D-confirm'), th]);
}

module.exports = {
  SAS_MOD: SAS_MOD,
  REJECT_LIMIT: REJECT_LIMIT,
  sha256: sha256,
  hmac: hmac,
  hkdfExtract: hkdfExtract,
  hkdfExpand: hkdfExpand,
  xor: xor,
  ctEq: ctEq,
  buildCtx: buildCtx,
  commitCk: commitCk,
  commitCp: commitCp,
  commitCd: commitCd,
  th7: th7,
  transcriptHash: transcriptHash,
  maskForM: maskForM,
  deriveKeys: deriveKeys,
  decimal8: decimal8,
  confirmP: confirmP,
  confirmD: confirmD
};
