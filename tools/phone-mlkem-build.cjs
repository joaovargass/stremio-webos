'use strict';

// esbuild driver for tools/build-phone-mlkem.sh. The page encapsulates with a
// caller-supplied m, so the Web Crypto delegation of the mlkem package
// (native.js, which also needs a globalThis proxy) is replaced by a stub that
// never delegates. Everything else is the package as published.

var path = require('path');
var esbuild = require('esbuild');

var NATIVE_STUB = [
  'export function nativeSubtle() { return undefined; }',
  'export function importNativeKey() { return Promise.resolve(undefined); }'
].join('\n');

var stubNative = {
  name: 'stub-native',
  setup: function (build) {
    build.onResolve({ filter: /\/native\.js$/ }, function (args) {
      if (args.importer.indexOf(path.join('mlkem', 'esm')) === -1) return null;
      return { path: 'native-stub', namespace: 'stub-native' };
    });
    build.onLoad({ filter: /.*/, namespace: 'stub-native' }, function () {
      return { contents: NATIVE_STUB, loader: 'js' };
    });
  }
};

esbuild.build({
  entryPoints: [process.argv[2]],
  outfile: process.argv[3],
  bundle: true,
  format: 'iife',
  globalName: 'PairPhoneMlKem768',
  platform: 'browser',
  target: 'es2017',
  legalComments: 'none',
  plugins: [stubNative]
}).catch(function () {
  process.exit(1);
});
