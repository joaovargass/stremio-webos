'use strict';

// Loads the served phone-page scripts into a vm context that looks like an
// old browser: classic scripts, `self`, `crypto.getRandomValues`, no
// `require`, no `module`, no `globalThis` property of its own, no BigInt.

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var serve = require('../../phone-serve');

var DIR = path.join(__dirname, '..', '..');

function browserSandbox() {
  var sandbox = {
    Uint8Array: Uint8Array,
    Float64Array: Float64Array,
    Int32Array: Int32Array,
    Error: Error,
    TypeError: TypeError,
    Array: Array,
    Object: Object,
    Math: Math,
    String: String,
    Number: Number,
    Promise: Promise,
    WeakMap: WeakMap,
    WeakSet: WeakSet,
    Map: Map,
    Reflect: Reflect,
    Symbol: Symbol,
    Uint16Array: Uint16Array,
    Int16Array: Int16Array,
    Uint32Array: Uint32Array,
    ArrayBuffer: ArrayBuffer,
    DataView: DataView
  };
  sandbox.crypto = {
    getRandomValues: function (view) {
      return crypto.randomFillSync(view);
    }
  };
  sandbox.self = sandbox;
  return vm.createContext(sandbox);
}

function load(files, context) {
  files.forEach(function (name) {
    var source = fs.readFileSync(path.join(DIR, name), 'utf8');
    vm.runInContext(source, context, { filename: name });
  });
  return context;
}

// Everything the page serves except phone-ui.js, which needs a document.
function loadCryptoPage() {
  var files = serve.VENDOR_FILES.concat(serve.JS_FILES.filter(function (name) {
    return name !== 'phone-ui.js';
  }));
  return load(files, browserSandbox());
}

module.exports = { browserSandbox: browserSandbox, load: load, loadCryptoPage: loadCryptoPage };
