'use strict';

// X25519 for the device (design Sections 6.1, 9 and 12.2). Node 12.17 has
// crypto.diffieHellman and crypto.generateKeyPairSync('x25519'), but no raw key
// format, so raw keys are carried as the tail of the RFC 8410 DER encodings.
// ML-KEM is not here: it is an injected interface (see session.js).

var crypto = require('crypto');
var errors = require('./errors');

var X_LEN = 32;
var SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
var PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

function isZero(buf) {
  var acc = 0;
  var i;
  for (i = 0; i < buf.length; i += 1) acc |= buf[i];
  return acc === 0;
}

function checkRaw(raw, what) {
  if (!Buffer.isBuffer(raw) || raw.length !== X_LEN) {
    errors.fail('x25519', what + ' must be 32 bytes');
  }
}

function exportRaw(keyObject, isPrivate) {
  var der = keyObject.export(isPrivate
    ? { format: 'der', type: 'pkcs8' }
    : { format: 'der', type: 'spki' });
  var prefix = isPrivate ? PKCS8_PREFIX : SPKI_PREFIX;
  return Buffer.from(der.slice(prefix.length));
}

function generateKeyPair() {
  var pair = crypto.generateKeyPairSync('x25519');
  return {
    publicKey: exportRaw(pair.publicKey, false),
    privateKey: exportRaw(pair.privateKey, true)
  };
}

function validatePublic(raw) {
  checkRaw(raw, 'X25519 public key');
  var masked = Buffer.from(raw);
  masked[X_LEN - 1] &= 0x7f; // RFC 7748: mask the high bit
  if (isZero(masked)) errors.fail('x25519', 'X25519 public key is all zero');
  return masked;
}

function importPublic(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, validatePublic(raw)]),
    format: 'der',
    type: 'spki'
  });
}

function importPrivate(raw) {
  checkRaw(raw, 'X25519 private key');
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, raw]),
    format: 'der',
    type: 'pkcs8'
  });
}

function sharedSecret(privateKeyRaw, peerPublicRaw) {
  var secret;
  try {
    secret = crypto.diffieHellman({
      privateKey: importPrivate(privateKeyRaw),
      publicKey: importPublic(peerPublicRaw)
    });
  } catch (err) {
    errors.fail('x25519', 'X25519 key agreement failed');
  }
  if (isZero(secret)) errors.fail('x25519', 'X25519 shared secret is all zero');
  return secret;
}

module.exports = {
  X_LEN: X_LEN,
  isZero: isZero,
  generateKeyPair: generateKeyPair,
  validatePublic: validatePublic,
  importPublic: importPublic,
  importPrivate: importPrivate,
  sharedSecret: sharedSecret
};
