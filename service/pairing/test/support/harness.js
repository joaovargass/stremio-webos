'use strict';

// Minimal test harness, Node 12 compatible: labelled checks, async checks and
// a scratch directory that the test removes itself.

var assert = require('assert');
var fs = require('fs');
var path = require('path');

function makeSuite(name) {
  var suite = { name: name, passed: 0, failed: 0, failures: [] };
  suite.ok = function (label, fn) {
    try {
      fn();
      suite.passed += 1;
      console.log('  ok ' + label);
    } catch (err) {
      suite.failed += 1;
      suite.failures.push(label + ': ' + err.message);
      console.log('  FAIL ' + label + ' :: ' + err.message);
    }
  };
  suite.okAsync = function (label, fn) {
    return Promise.resolve()
      .then(fn)
      .then(function () {
        suite.passed += 1;
        console.log('  ok ' + label);
      }, function (err) {
        suite.failed += 1;
        suite.failures.push(label + ': ' + err.message);
        console.log('  FAIL ' + label + ' :: ' + err.message);
      });
  };
  suite.summary = function () {
    return { passed: suite.passed, failed: suite.failed, failures: suite.failures };
  };
  return suite;
}

function expectThrow(fn, code) {
  var caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert(caught, 'expected an error');
  if (code) assert.strictEqual(caught.code, code, 'expected code ' + code + ', got ' + caught.code);
  return caught;
}

function expectReject(promise, code) {
  return promise.then(function () {
    throw new Error('expected a rejection');
  }, function (err) {
    if (code) assert.strictEqual(err.code, code, 'expected code ' + code + ', got ' + err.code);
    return err;
  });
}

function tmpDir(label) {
  var base = path.join(__dirname, '..', '.tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, label + '-'));
}

function removeDir(dir) {
  if (!fs.existsSync(dir)) return;
  fs.readdirSync(dir).forEach(function (entry) {
    var full = path.join(dir, entry);
    if (fs.lstatSync(full).isDirectory()) removeDir(full);
    else fs.unlinkSync(full);
  });
  fs.rmdirSync(dir);
  var base = path.join(__dirname, '..', '.tmp');
  if (fs.existsSync(base)) {
    try {
      fs.rmdirSync(base); // only succeeds when every test cleaned its subdirectory
    } catch (err) {
      if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err;
    }
  }
}

module.exports = {
  makeSuite: makeSuite,
  expectThrow: expectThrow,
  expectReject: expectReject,
  tmpDir: tmpDir,
  removeDir: removeDir
};
