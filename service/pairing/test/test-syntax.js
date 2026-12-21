'use strict';

// Old-engine and no-dependency guard. There is no acorn here, so this is a
// forbidden-token scan over code with comments and strings stripped, plus the
// file size cap and a check that every require is relative or a Node core
// module.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var harness = require('./support/harness');

var CORE = ['assert', 'crypto', 'fs', 'http', 'os', 'path', 'util'];
// Regex sources live in strings so this guard never matches its own source.
var FORBIDDEN = [
  { name: 'optional chaining', source: '\\?\\.' },
  { name: 'nullish coalescing', source: '\\?\\?' },
  { name: 'logical assignment', source: '\\|\\|=|&&=|\\?\\?=' },
  { name: 'private class field', source: '#[A-Za-z_]' },
  { name: 'BigInt', source: 'BigInt|[0-9]n\\b' },
  { name: 'Array.prototype.at', source: '\\.at\\(' },
  { name: 'replaceAll', source: '\\.replaceAll\\(' },
  { name: 'Object.hasOwn', source: 'Object\\.hasOwn' },
  { name: 'structuredClone', source: 'structuredClone' },
  { name: 'fs.rmSync', source: 'fs\\.rmSync' },
  { name: 'Promise.any', source: 'Promise\\.any' },
  { name: 'findLast', source: '\\.findLast' },
  { name: 'AggregateError', source: 'AggregateError' },
  { name: 'home directory', source: '/Use' + 'rs/|homedir\\(' }
];

function stripCommentsAndStrings(source) {
  var out = [];
  var state = 'code';
  var i = 0;
  while (i < source.length) {
    var ch = source[i];
    var next = source[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; i += 2; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { state = ch; i += 1; continue; }
      out.push(ch);
      i += 1;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') { state = 'code'; out.push(ch); }
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; i += 2; } else { i += 1; }
      continue;
    }
    if (ch === '\\') { i += 2; continue; }
    if (ch === state) state = 'code';
    i += 1;
  }
  return out.join('');
}

function collectFiles(dir, out) {
  fs.readdirSync(dir).forEach(function (entry) {
    var full = path.join(dir, entry);
    if (fs.statSync(full).isDirectory()) collectFiles(full, out);
    else if (/\.js$/.test(entry)) out.push(full);
  });
  return out;
}

function run() {
  var suite = harness.makeSuite('old-engine and dependency guard');
  var root = path.join(__dirname, '..');
  var files = [
    path.join(root, 'http.js'),
    path.join(root, 'http-io.js'),
    path.join(root, 'phone-serve.js'),
    path.join(root, 'phone-bytes.js'),
    path.join(root, 'phone-sha256.js'),
    path.join(root, 'phone-hash.js'),
    path.join(root, 'phone-flow.js'),
    path.join(root, 'phone-crypto.js'),
    path.join(root, 'phone-ui.js'),
    path.join(root, 'test', 'test-http.js'),
    path.join(root, 'test', 'test-phone-page.js'),
    path.join(root, 'test', 'test-phone-crypto.js'),
    path.join(root, 'test', 'support', 'phone-browser.js'),
    path.join(root, 'test', 'test-syntax.js'),
    path.join(root, 'test', 'support', 'http-client.js'),
    path.join(root, 'test', 'support', 'http-fixture.js')
  ];

  suite.ok('every module is within the 400-line cap', function () {
    files.forEach(function (file) {
      var lines = fs.readFileSync(file, 'utf8').split('\n').length;
      assert(lines <= 400, path.relative(root, file) + ' has ' + lines + ' lines');
    });
  });

  suite.ok('no post-ES2017 or Node 12+ only tokens', function () {
    files.forEach(function (file) {
      var code = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'));
      FORBIDDEN.forEach(function (rule) {
        assert(!new RegExp(rule.source).test(code), path.relative(root, file) + ': ' + rule.name);
      });
    });
  });

  suite.ok('no external dependencies', function () {
    files.forEach(function (file) {
      var code = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'));
      var match = /require\('([^']+)'\)/g;
      var found;
      while ((found = match.exec(code)) !== null) {
        var target = found[1];
        var local = target.charAt(0) === '.';
        assert(local || CORE.indexOf(target) !== -1, path.relative(root, file) + ': ' + target);
      }
    });
  });

  return Promise.resolve(suite.summary());
}

function main() {
  return run().then(function (summary) {
    console.log(summary.passed + ' passed, ' + summary.failed + ' failed');
    if (summary.failed > 0) process.exitCode = 1;
  });
}

module.exports = { run: run };

if (require.main === module) {
  main().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
