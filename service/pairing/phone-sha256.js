(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PairPhoneSha256 = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function ch(x, y, z) {
    return (x & y) ^ (~x & z);
  }

  function maj(x, y, z) {
    return (x & y) ^ (x & z) ^ (y & z);
  }

  function sigma0(x) {
    return rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22);
  }

  function sigma1(x) {
    return rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25);
  }

  function gamma0(x) {
    return rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
  }

  function gamma1(x) {
    return rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10);
  }

  function processBlock(h, w) {
    var a = h[0];
    var b = h[1];
    var c = h[2];
    var d = h[3];
    var e = h[4];
    var f = h[5];
    var g = h[6];
    var hh = h[7];
    var i;
    var t1;
    var t2;
    for (i = 16; i < 64; i += 1) {
      w[i] = (gamma1(w[i - 2]) + w[i - 7] + gamma0(w[i - 15]) + w[i - 16]) | 0;
    }
    for (i = 0; i < 64; i += 1) {
      t1 = (hh + sigma1(e) + ch(e, f, g) + K[i] + w[i]) | 0;
      t2 = (sigma0(a) + maj(a, b, c)) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + hh) | 0;
  }

  function fillWords(block, w) {
    var i;
    for (i = 0; i < 16; i += 1) {
      w[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) |
        (block[i * 4 + 2] << 8) | block[i * 4 + 3];
    }
  }

  function padMessage(bytes) {
    var len = bytes.length;
    var bitLenHi = Math.floor(len / 536870912);
    var bitLenLo = (len * 8) >>> 0;
    var rem = len % 64;
    var padLen = rem < 56 ? 64 - rem : 128 - rem;
    var padded = new Uint8Array(len + padLen);
    var end = padded.length;
    padded.set(bytes);
    padded[len] = 0x80;
    padded[end - 8] = (bitLenHi >>> 24) & 255;
    padded[end - 7] = (bitLenHi >>> 16) & 255;
    padded[end - 6] = (bitLenHi >>> 8) & 255;
    padded[end - 5] = bitLenHi & 255;
    padded[end - 4] = (bitLenLo >>> 24) & 255;
    padded[end - 3] = (bitLenLo >>> 16) & 255;
    padded[end - 2] = (bitLenLo >>> 8) & 255;
    padded[end - 1] = bitLenLo & 255;
    return padded;
  }

  function writeDigest(h) {
    var out = new Uint8Array(32);
    var i;
    for (i = 0; i < 8; i += 1) {
      out[i * 4] = (h[i] >>> 24) & 255;
      out[i * 4 + 1] = (h[i] >>> 16) & 255;
      out[i * 4 + 2] = (h[i] >>> 8) & 255;
      out[i * 4 + 3] = h[i] & 255;
    }
    return out;
  }

  function sha256(bytes) {
    var h = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    var padded = padMessage(bytes);
    var w = new Int32Array(64);
    var block = new Uint8Array(64);
    var offset = 0;
    while (offset < padded.length) {
      block.set(padded.subarray(offset, offset + 64));
      fillWords(block, w);
      processBlock(h, w);
      offset += 64;
    }
    return writeDigest(h);
  }

  function joinParts(parts) {
    var total = 0;
    var i;
    var offset = 0;
    var out;
    for (i = 0; i < parts.length; i += 1) total += parts[i].length;
    out = new Uint8Array(total);
    for (i = 0; i < parts.length; i += 1) {
      out.set(parts[i], offset);
      offset += parts[i].length;
    }
    return out;
  }

  function hashParts(parts) {
    return sha256(joinParts(parts));
  }

  return {
    sha256: sha256,
    hashParts: hashParts,
    joinParts: joinParts
  };
}));
