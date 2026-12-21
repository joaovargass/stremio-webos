(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.PairPhoneCrypto = api;
    api.install(root);
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Protocol invariants of X25519 (RFC 7748) and ML-KEM-768 (FIPS 203).
  var X_LEN = 32;

  function isZero(buf) {
    var acc = 0;
    var i;
    for (i = 0; i < buf.length; i += 1) acc |= buf[i];
    return acc === 0;
  }

  function checkLen(value, what) {
    if (!(value instanceof Uint8Array) || value.length !== X_LEN) {
      throw new Error('x25519: ' + what + ' must be 32 bytes');
    }
  }

  // X25519 over tweetnacl: scalarMult clamps the scalar and ignores the
  // high bit of the point, as RFC 7748 requires.
  function makeX25519(nacl, randomBytes) {
    return {
      generateKeyPair: function () {
        var privateKey = randomBytes(X_LEN);
        return { publicKey: nacl.scalarMult.base(privateKey), privateKey: privateKey };
      },
      sharedSecret: function (privateKey, peerPublic) {
        var secret;
        checkLen(privateKey, 'private key');
        checkLen(peerPublic, 'public key');
        secret = nacl.scalarMult(privateKey, peerPublic);
        if (isZero(secret)) throw new Error('x25519: shared secret is all zero');
        return secret;
      }
    };
  }

  function makeKem(mlkem) {
    return {
      ekLength: mlkem.ekLength,
      ctLength: mlkem.ctLength,
      ssLength: mlkem.ssLength,
      validateEk: mlkem.validateEk,
      encapsulate: mlkem.encapsulate
    };
  }

  function build(nacl, mlkem, randomBytes) {
    return { x25519: makeX25519(nacl, randomBytes), kem: makeKem(mlkem) };
  }

  // Wires the vendored libraries into the page flow. Without both libraries
  // the flow stays not ready and sends nothing: crypto fails closed.
  function install(root) {
    var flow = root.PairPhoneFlow;
    if (!flow || !root.nacl || !root.PairPhoneMlKem768) return false;
    flow.configure(build(root.nacl, root.PairPhoneMlKem768, flow.randomBytes));
    return true;
  }

  return { build: build, install: install };
}));
