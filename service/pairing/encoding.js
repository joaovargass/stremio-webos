'use strict';

// Canonical encoding (design Section 4) and the SAS-HYBRID-8 message shapes
// (Section 6.2). Every parser checks the exact total length and the label, and
// rejects unknown fields and trailing bytes. Field order is fixed; there is no
// optional field.

var errors = require('./errors');

var SUITE = 0x0201;
var VERSION = 2;
var ID_LEN = 16;
var NONCE_LEN = 16;
var COMMIT_LEN = 32;
var X_LEN = 32;
var CONFIRM_LEN = 32;

function u8(n) {
  return Buffer.from([n & 0xff]);
}

function u16be(n) {
  var out = Buffer.alloc(2);
  out.writeUInt16BE(n & 0xffff, 0);
  return out;
}

function lp(buf) {
  if (!Buffer.isBuffer(buf)) errors.fail('encoding', 'lp() needs a Buffer');
  if (buf.length > 0xffff) errors.fail('encoding', 'lp() field too long');
  return Buffer.concat([u16be(buf.length), buf]);
}

function label(text) {
  return lp(Buffer.from(text, 'ascii'));
}

function cat(parts) {
  return Buffer.concat(parts);
}

function needs(buf, offset, length) {
  if (!Buffer.isBuffer(buf) || buf.length < offset + length) {
    errors.fail('parse', 'truncated message');
  }
}

function takeU8(buf, offset) {
  needs(buf, offset, 1);
  return { value: buf[offset], offset: offset + 1 };
}

function takeU16be(buf, offset) {
  needs(buf, offset, 2);
  return { value: buf.readUInt16BE(offset), offset: offset + 2 };
}

function takeFixed(buf, offset, length) {
  needs(buf, offset, length);
  return { value: buf.slice(offset, offset + length), offset: offset + length };
}

function takeLp(buf, offset) {
  var length = takeU16be(buf, offset);
  var body = takeFixed(buf, length.offset, length.value);
  return { value: body.value, offset: body.offset };
}

function takeLabel(buf, offset, expected) {
  var field = takeLp(buf, offset);
  if (!field.value.equals(Buffer.from(expected, 'ascii'))) {
    errors.fail('parse', 'unexpected label');
  }
  return field;
}

function finish(buf, offset) {
  if (offset !== buf.length) errors.fail('parse', 'trailing bytes');
}

function takeHeader(buf) {
  var version = takeU8(buf, 0);
  var suite = takeU16be(buf, version.offset);
  return { version: version.value, suite: suite.value, offset: suite.offset };
}

function checkHeader(version, suite) {
  if (version !== VERSION || suite !== SUITE) {
    errors.fail('suite', 'unsupported version or suite');
  }
}

function parseM1(buf) {
  var head = takeHeader(buf);
  checkHeader(head.version, head.suite);
  var tag = takeLabel(buf, head.offset, 'M1');
  var pId = takeLp(buf, tag.offset);
  var np = takeFixed(buf, pId.offset, NONCE_LEN);
  finish(buf, np.offset);
  if (pId.value.length !== ID_LEN) errors.fail('parse', 'P_id length');
  return { pId: pId.value, np: np.value };
}

function encodeM1(pId, np) {
  return cat([u8(VERSION), u16be(SUITE), label('M1'), lp(pId), np]);
}

function parseM2(buf) {
  var head = takeHeader(buf);
  checkHeader(head.version, head.suite);
  var tag = takeLabel(buf, head.offset, 'M2');
  var dId = takeLp(buf, tag.offset);
  var nd = takeFixed(buf, dId.offset, NONCE_LEN);
  finish(buf, nd.offset);
  if (dId.value.length !== ID_LEN) errors.fail('parse', 'D_id length');
  return { dId: dId.value, nd: nd.value };
}

function encodeM2(dId, nd) {
  return cat([u8(VERSION), u16be(SUITE), label('M2'), lp(dId), nd]);
}

function parseM3(buf) {
  var tag = takeLabel(buf, 0, 'M3');
  var ck = takeFixed(buf, tag.offset, COMMIT_LEN);
  var cp = takeFixed(buf, ck.offset, COMMIT_LEN);
  finish(buf, cp.offset);
  return { ck: ck.value, cp: cp.value };
}

function encodeM3(ck, cp) {
  return cat([label('M3'), ck, cp]);
}

function parseM4(buf) {
  var tag = takeLabel(buf, 0, 'M4');
  var cd = takeFixed(buf, tag.offset, COMMIT_LEN);
  finish(buf, cd.offset);
  return { cd: cd.value };
}

function encodeM4(cd) {
  return cat([label('M4'), cd]);
}

function parseM5(buf) {
  var tag = takeLabel(buf, 0, 'M5');
  var xp = takeFixed(buf, tag.offset, X_LEN);
  finish(buf, xp.offset);
  return { xp: xp.value };
}

function encodeM5(xp) {
  return cat([label('M5'), xp]);
}

function parseM6(buf, ekLength) {
  var tag = takeLabel(buf, 0, 'M6');
  var xd = takeFixed(buf, tag.offset, X_LEN);
  var md = takeFixed(buf, xd.offset, ekLength);
  finish(buf, md.offset);
  return { xd: xd.value, md: md.value };
}

function encodeM6(xd, md) {
  return cat([label('M6'), xd, md]);
}

function parseM7(buf, ctLength) {
  var tag = takeLabel(buf, 0, 'M7');
  var ct = takeFixed(buf, tag.offset, ctLength);
  var maskedM = takeFixed(buf, ct.offset, 32);
  finish(buf, maskedM.offset);
  return { ct: ct.value, maskedM: maskedM.value };
}

function encodeM7(ct, maskedM) {
  return cat([label('M7'), ct, maskedM]);
}

function parseM8(buf) {
  var tag = takeLabel(buf, 0, 'M8');
  var confirmP = takeFixed(buf, tag.offset, CONFIRM_LEN);
  finish(buf, confirmP.offset);
  return { confirmP: confirmP.value };
}

function encodeM8(confirmP) {
  return cat([label('M8'), confirmP]);
}

function parseM9(buf) {
  var tag = takeLabel(buf, 0, 'M9');
  var confirmD = takeFixed(buf, tag.offset, CONFIRM_LEN);
  finish(buf, confirmD.offset);
  return { confirmD: confirmD.value };
}

function encodeM9(confirmD) {
  return cat([label('M9'), confirmD]);
}

module.exports = {
  SUITE: SUITE,
  VERSION: VERSION,
  ID_LEN: ID_LEN,
  NONCE_LEN: NONCE_LEN,
  COMMIT_LEN: COMMIT_LEN,
  X_LEN: X_LEN,
  CONFIRM_LEN: CONFIRM_LEN,
  u8: u8,
  u16be: u16be,
  lp: lp,
  label: label,
  cat: cat,
  parseM1: parseM1,
  encodeM1: encodeM1,
  parseM2: parseM2,
  encodeM2: encodeM2,
  parseM3: parseM3,
  encodeM3: encodeM3,
  parseM4: parseM4,
  encodeM4: encodeM4,
  parseM5: parseM5,
  encodeM5: encodeM5,
  parseM6: parseM6,
  encodeM6: encodeM6,
  parseM7: parseM7,
  encodeM7: encodeM7,
  parseM8: parseM8,
  encodeM8: encodeM8,
  parseM9: parseM9,
  encodeM9: encodeM9
};
