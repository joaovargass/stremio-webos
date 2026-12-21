(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PairPhoneBytes = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var SUITE = 0x0201;
  var VERSION = 2;
  var ID_LEN = 16;
  var NONCE_LEN = 16;
  var COMMIT_LEN = 32;
  var X_LEN = 32;
  var CONFIRM_LEN = 32;
  var EK_LEN = 1184;
  var CT_LEN = 1088;
  var MASK_LEN = 32;

  function fail(code, message) {
    var err = new Error(message || code);
    err.code = code;
    throw err;
  }

  function isU8(value) {
    return value instanceof Uint8Array;
  }

  function need(value, length, what) {
    if (!isU8(value)) fail('encoding', what + ' must be bytes');
    if (value.length !== length) fail('encoding', what + ' length');
  }

  function u8(n) {
    if (typeof n !== 'number' || n !== Math.floor(n) || n < 0 || n > 255) {
      fail('encoding', 'u8 out of range');
    }
    return new Uint8Array([n]);
  }

  function u16be(n) {
    if (typeof n !== 'number' || n !== Math.floor(n) || n < 0 || n > 65535) {
      fail('encoding', 'u16be out of range');
    }
    return new Uint8Array([n >> 8, n & 255]);
  }

  function concat(parts) {
    var total = 0;
    var i;
    var offset = 0;
    var out;
    for (i = 0; i < parts.length; i += 1) {
      if (!isU8(parts[i])) fail('encoding', 'concat needs bytes');
      total += parts[i].length;
    }
    out = new Uint8Array(total);
    for (i = 0; i < parts.length; i += 1) {
      out.set(parts[i], offset);
      offset += parts[i].length;
    }
    return out;
  }

  function lp(buf) {
    if (!isU8(buf)) fail('encoding', 'lp() needs bytes');
    if (buf.length > 65535) fail('encoding', 'lp() field too long');
    return concat([u16be(buf.length), buf]);
  }

  function ascii(text) {
    var out = new Uint8Array(text.length);
    var i;
    for (i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 255;
    return out;
  }

  function label(text) {
    if (typeof text !== 'string') fail('encoding', 'label needs a string');
    return lp(ascii(text));
  }

  function readU16be(buf, offset) {
    if (buf.length < offset + 2) fail('parse', 'truncated message');
    return (buf[offset] << 8) | buf[offset + 1];
  }

  function takeFixed(buf, offset, length) {
    if (buf.length < offset + length) fail('parse', 'truncated message');
    return { value: buf.subarray(offset, offset + length), offset: offset + length };
  }

  function takeLp(buf, offset) {
    var length = readU16be(buf, offset);
    return takeFixed(buf, offset + 2, length);
  }

  function takeLabel(buf, offset, expected) {
    var field = takeLp(buf, offset);
    var want = ascii(expected);
    var i;
    if (field.value.length !== want.length) fail('parse', 'unexpected label');
    for (i = 0; i < want.length; i += 1) {
      if (field.value[i] !== want[i]) fail('parse', 'unexpected label');
    }
    return field;
  }

  function finish(buf, offset) {
    if (offset !== buf.length) fail('parse', 'trailing bytes');
  }

  function checkHeader(buf) {
    if (buf.length < 3) fail('parse', 'truncated message');
    if (buf[0] !== VERSION || ((buf[1] << 8) | buf[2]) !== SUITE) {
      fail('suite', 'unsupported version or suite');
    }
    return 3;
  }

  function encodeM1(pId, np) {
    need(pId, ID_LEN, 'P_id');
    need(np, NONCE_LEN, 'nonce');
    return concat([u8(VERSION), u16be(SUITE), label('M1'), lp(pId), np]);
  }

  function parseM2(buf) {
    var offset = checkHeader(buf);
    var tag = takeLabel(buf, offset, 'M2');
    var dId = takeLp(buf, tag.offset);
    var nd = takeFixed(buf, dId.offset, NONCE_LEN);
    finish(buf, nd.offset);
    if (dId.value.length !== ID_LEN) fail('parse', 'D_id length');
    return { dId: dId.value, nd: nd.value };
  }

  function encodeM3(ck, cp) {
    need(ck, COMMIT_LEN, 'Ck');
    need(cp, COMMIT_LEN, 'Cp');
    return concat([label('M3'), ck, cp]);
  }

  function parseM4(buf) {
    var tag = takeLabel(buf, 0, 'M4');
    var cd = takeFixed(buf, tag.offset, COMMIT_LEN);
    finish(buf, cd.offset);
    return { cd: cd.value };
  }

  function encodeM5(xp) {
    need(xp, X_LEN, 'Xp');
    return concat([label('M5'), xp]);
  }

  function parseM6(buf) {
    var tag = takeLabel(buf, 0, 'M6');
    var xd = takeFixed(buf, tag.offset, X_LEN);
    var md = takeFixed(buf, xd.offset, EK_LEN);
    finish(buf, md.offset);
    return { xd: xd.value, md: md.value };
  }

  function encodeM7(ct, maskedM) {
    need(ct, CT_LEN, 'ct');
    need(maskedM, MASK_LEN, 'masked_m');
    return concat([label('M7'), ct, maskedM]);
  }

  function encodeM8(confirmP) {
    need(confirmP, CONFIRM_LEN, 'confirm_p');
    return concat([label('M8'), confirmP]);
  }

  function parseM9(buf) {
    var tag = takeLabel(buf, 0, 'M9');
    var confirmD = takeFixed(buf, tag.offset, CONFIRM_LEN);
    finish(buf, confirmD.offset);
    return { confirmD: confirmD.value };
  }

  function hexToBytes(text) {
    if (typeof text !== 'string' || text.length % 2 !== 0) return null;
    if (!/^[0-9a-fA-F]*$/.test(text)) return null;
    var out = new Uint8Array(text.length / 2);
    var i;
    for (i = 0; i < out.length; i += 1) {
      out[i] = parseInt(text.substr(i * 2, 2), 16);
    }
    return out;
  }

  function bytesToHex(buf) {
    var hex = '0123456789abcdef';
    var out = '';
    var i;
    for (i = 0; i < buf.length; i += 1) {
      out += hex[(buf[i] >> 4) & 15] + hex[buf[i] & 15];
    }
    return out;
  }

  function copy(buf) {
    var out = new Uint8Array(buf.length);
    out.set(buf);
    return out;
  }

  return {
    SUITE: SUITE,
    VERSION: VERSION,
    ID_LEN: ID_LEN,
    NONCE_LEN: NONCE_LEN,
    COMMIT_LEN: COMMIT_LEN,
    X_LEN: X_LEN,
    CONFIRM_LEN: CONFIRM_LEN,
    EK_LEN: EK_LEN,
    CT_LEN: CT_LEN,
    fail: fail,
    u8: u8,
    u16be: u16be,
    concat: concat,
    lp: lp,
    ascii: ascii,
    label: label,
    encodeM1: encodeM1,
    parseM2: parseM2,
    encodeM3: encodeM3,
    parseM4: parseM4,
    encodeM5: encodeM5,
    parseM6: parseM6,
    encodeM7: encodeM7,
    encodeM8: encodeM8,
    parseM9: parseM9,
    hexToBytes: hexToBytes,
    bytesToHex: bytesToHex,
    copy: copy
  };
}));
