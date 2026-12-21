'use strict';

// TOY KEM for tests only. It has the ML-KEM-768 sizes (ek 1184, ct 1088,
// ss 32) and the interface shape the device expects, but no cryptographic
// strength: it is a hash/XOR construction that proves protocol flow only.
// The real implementation is injected in production.

var crypto = require('crypto');

var EK_LENGTH = 1184;
var CT_LENGTH = 1088;
var SS_LENGTH = 32;
var DK_LENGTH = 32;
var M_LENGTH = 32;

function h(parts) {
  var hash = crypto.createHash('sha256');
  var i;
  for (i = 0; i < parts.length; i += 1) hash.update(parts[i]);
  return hash.digest();
}

function expand(seed, length) {
  var out = Buffer.alloc(0);
  var counter = 0;
  while (out.length < length) {
    out = Buffer.concat([out, h([seed, Buffer.from([counter & 0xff])])]);
    counter += 1;
  }
  return out.slice(0, length);
}

function xor(a, b) {
  var out = Buffer.alloc(a.length);
  var i;
  for (i = 0; i < a.length; i += 1) out[i] = a[i] ^ b[i];
  return out;
}

function validateEk(ek) {
  if (!Buffer.isBuffer(ek) || ek.length !== EK_LENGTH) {
    throw new Error('toy-kem: encapsulation key length');
  }
  return true;
}

function keygen() {
  var dk = crypto.randomBytes(DK_LENGTH);
  return { dk: dk, ek: expand(Buffer.concat([Buffer.from('ek'), dk]), EK_LENGTH) };
}

function encapsulate(ek, m) {
  validateEk(ek);
  if (!Buffer.isBuffer(m) || m.length !== M_LENGTH) throw new Error('toy-kem: m length');
  var pad = expand(Buffer.concat([Buffer.from('ct'), ek]), CT_LENGTH);
  var ct = Buffer.concat([xor(m, pad.slice(0, M_LENGTH)), pad.slice(M_LENGTH)]);
  var ss = h([Buffer.from('ss'), ek, m]);
  return { ct: ct, ss: ss };
}

function decapsulate(dk, ct) {
  if (!Buffer.isBuffer(ct) || ct.length !== CT_LENGTH) throw new Error('toy-kem: ct length');
  var ek = expand(Buffer.concat([Buffer.from('ek'), dk]), EK_LENGTH);
  var pad = expand(Buffer.concat([Buffer.from('ct'), ek]), CT_LENGTH);
  var m = xor(ct.slice(0, M_LENGTH), pad.slice(0, M_LENGTH));
  return h([Buffer.from('ss'), ek, m]); // implicit rejection: no error oracle
}

module.exports = {
  ekLength: EK_LENGTH,
  ctLength: CT_LENGTH,
  ssLength: SS_LENGTH,
  keygen: keygen,
  validateEk: validateEk,
  encapsulate: encapsulate,
  decapsulate: decapsulate
};
