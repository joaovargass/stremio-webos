'use strict';

// Reads the phone page files for GET /pair. The browser bundle is the
// concatenation of the ES2017 scripts; HTML stays a separate document so the
// CSP default-src 'self' can load /pair?asset=js from this origin.

var fs = require('fs');
var path = require('path');

var DIR = __dirname;
// Vendored and generated libraries load first; see vendor/README.md.
var VENDOR_FILES = [
  'vendor/nacl.min.js',
  'vendor/phone-mlkem768.js'
];
var JS_FILES = [
  'phone-bytes.js',
  'phone-sha256.js',
  'phone-hash.js',
  'phone-flow.js',
  'phone-crypto.js',
  'phone-ui.js'
];

var htmlCache = null;
var jsCache = null;

function loadHtml() {
  if (htmlCache === null) {
    htmlCache = fs.readFileSync(path.join(DIR, 'phone-page.html'), 'utf8');
  }
  return htmlCache;
}

function loadJs() {
  if (jsCache === null) {
    jsCache = VENDOR_FILES.concat(JS_FILES).map(function (name) {
      return fs.readFileSync(path.join(DIR, name), 'utf8');
    }).join('\n');
  }
  return jsCache;
}

function assetName(value) {
  if (value === 'js') return 'js';
  return 'html';
}

module.exports = {
  VENDOR_FILES: VENDOR_FILES,
  JS_FILES: JS_FILES,
  loadHtml: loadHtml,
  loadJs: loadJs,
  assetName: assetName
};
