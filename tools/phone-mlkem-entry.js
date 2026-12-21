// Build entry for tools/build-phone-mlkem.sh. It reaches the synchronous
// ML-KEM.Encaps_internal path of the pinned mlkem package, which the public
// async API (Web Crypto first, random m) does not expose. The relative
// imports bypass the package "exports" map on purpose.
import { baseOf } from './node_modules/mlkem/esm/src/mlKemBase.js';
import { ML_KEM_768_ENCAP, ctSizeOf, pkSizeOf, MSG_SIZE } from './node_modules/mlkem/esm/src/params.js';
import {
  checkModulus,
  decodeEncapKey,
  encapsInternal
} from './node_modules/mlkem/esm/src/mlKemEncapsulator.js';

export var ekLength = pkSizeOf(ML_KEM_768_ENCAP);
export var ctLength = ctSizeOf(ML_KEM_768_ENCAP);
export var ssLength = 32;

function checkBytes(value, length, what) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error('mlkem768: ' + what + ' length');
  }
}

// FIPS 203 Section 7.2 input check: length and reduced coefficients.
export function validateEk(ek) {
  checkBytes(ek, ekLength, 'ek');
  if (!checkModulus(ek, ML_KEM_768_ENCAP.k)) {
    throw new Error('mlkem768: ek modulus');
  }
}

// ML-KEM.Encaps_internal with the caller's 32-byte m: { ct, ss }.
export function encapsulate(ek, m) {
  var base;
  var entropy;
  var key;
  var out;
  validateEk(ek);
  checkBytes(m, MSG_SIZE, 'm');
  entropy = m.slice();
  key = ek.slice();
  base = baseOf(ML_KEM_768_ENCAP);
  try {
    decodeEncapKey(base, base._key, key);
    out = encapsInternal(ML_KEM_768_ENCAP, base, base._key, entropy);
    return { ct: out[0], ss: out[1] };
  } finally {
    base._zero();
    entropy.fill(0);
  }
}
