'use strict';

// ML-KEM-768 pairing KEM adapter. Wraps product service/mlkem.cjs (ml_kem768)
// and matches the injected KEM interface used by the pairing core. keygen is
// seeded with crypto.randomBytes(64) so it runs on Node 16, where
// globalThis.crypto is not Web Crypto. Unseeded keygen fails there.
// Product mlkem.cjs does not parse on Node 12 (class fields and 64-bit ints).

var crypto = require('crypto');
var PRODUCT_MLKEM = require('../mlkem.cjs').ml_kem768;

var EK_LENGTH = 1184;
var CT_LENGTH = 1088;
var SS_LENGTH = 32;
var M_LENGTH = 32;

function toU8(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (Buffer.isBuffer(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('mlkem768: expected Buffer or Uint8Array');
}

function toBuffer(u8) {
  return Buffer.from(u8);
}

function validateEk(ek) {
  var encoded = toU8(ek);
  if (encoded.length !== EK_LENGTH) {
    throw new Error('mlkem768: encapsulation key length');
  }
  PRODUCT_MLKEM.prepare(encoded);
}

function keygen() {
  var pair = PRODUCT_MLKEM.keygen(crypto.randomBytes(64));
  return {
    ek: toBuffer(pair.publicKey),
    dk: toBuffer(pair.secretKey)
  };
}

function encapsulate(ek, m) {
  validateEk(ek);
  var entropy = toU8(m);
  if (entropy.length !== M_LENGTH) {
    throw new Error('mlkem768: m length');
  }
  var out = PRODUCT_MLKEM.encapsulate(toU8(ek), entropy);
  return {
    ct: toBuffer(out.cipherText),
    ss: toBuffer(out.sharedSecret)
  };
}

function decapsulate(dk, ct) {
  var encodedCt = toU8(ct);
  if (encodedCt.length !== CT_LENGTH) {
    throw new Error('mlkem768: ct length');
  }
  var ss = PRODUCT_MLKEM.decapsulate(encodedCt, toU8(dk));
  return toBuffer(ss);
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
