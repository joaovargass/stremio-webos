'use strict';

// Checks the stored network access choice (bind-choice-store.js): the strict file format, every refusal
// (missing, oversized, malformed, schema, unconfirmed LAN, symlink, open folder or file, wrong owner, web
// folder), the atomic 0600 write, disk full, concurrent writers, a file deleted between read and write,
// and the precedence of the layers. No listener is opened. Node 12 compatible.
// Child mode: `node test-bind-choice-store.js writer <dir> <host>`.

var assert = require('assert');
var cp = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');
var store = require('../bind-choice-store');
var harness = require('../pairing/test/support/harness');

var GOOD = { bindLan: true, bindHost: '192.168.1.20', lanConfirmed: true };
var WARN_TEXT = 'SECRET-content-marker';

function folder() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-store-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function removeTree(dir) {
  try { fs.chmodSync(dir, 0o700); } catch (_) { return; }
  fs.readdirSync(dir).forEach(function (name) {
    var full = path.join(dir, name);
    if (fs.lstatSync(full).isDirectory()) removeTree(full);
    else fs.unlinkSync(full);
  });
  fs.rmdirSync(dir);
}

function inFolder(fn) {
  var dir = folder();
  try { return fn(dir, path.join(dir, store.FILE_NAME)); } finally { removeTree(dir); }
}

function put(file, text, mode) {
  fs.writeFileSync(file, text, { mode: mode || 0o600 });
  fs.chmodSync(file, mode || 0o600);
}

function raw(overrides) {
  return JSON.stringify(Object.assign({ v: 1, bindLan: false, bindHost: '127.0.0.1', lanConfirmed: false }, overrides));
}

function reasonOf(dir, webRoot, options) {
  return store.read(dir, webRoot, options).reason;
}

function readChecks(suite) {
  suite.ok('a missing file is the normal case: no choice, no reason, no warning', function () {
    inFolder(function (dir) {
      assert.deepStrictEqual(store.read(dir), { choice: null, reason: null });
      var logged = [];
      var original = console.warn;
      console.warn = function (text) { logged.push(text); };
      try { assert.strictEqual(store.load(dir), null); } finally { console.warn = original; }
      assert.strictEqual(logged.length, 0);
    });
  });
  suite.ok('a valid file is read back with the stored values', function () {
    inFolder(function (dir, file) {
      put(file, raw({ bindLan: true, bindHost: '192.168.1.20', lanConfirmed: true }));
      assert.deepStrictEqual(store.read(dir).choice, GOOD);
      put(file, raw({}));
      assert.deepStrictEqual(store.read(dir).choice, { bindLan: false, bindHost: '127.0.0.1', lanConfirmed: false });
    });
  });
  suite.ok('an oversized file is refused, also when it is exactly one byte over the cap', function () {
    inFolder(function (dir, file) {
      var pad = ' '.repeat(store.MAX_BYTES - raw({}).length);
      put(file, raw({}) + pad);
      assert.strictEqual(fs.statSync(file).size, store.MAX_BYTES);
      assert.strictEqual(reasonOf(dir), null, 'exactly the cap is read');
      put(file, raw({}) + pad + ' ');
      assert.strictEqual(reasonOf(dir), 'oversized');
      put(file, 'x'.repeat(store.MAX_BYTES * 20));
      assert.strictEqual(reasonOf(dir), 'oversized');
    });
  });
}

function schemaChecks(suite) {
  suite.ok('malformed JSON and every schema violation are refused', function () {
    inFolder(function (dir, file) {
      ['', '{', 'null', '[]', '"text"', '7', raw({}).slice(0, -1)].forEach(function (text) {
        put(file, text);
        assert.ok(['malformed', 'schema'].indexOf(reasonOf(dir)) !== -1, JSON.stringify(text));
      });
      var bad = [{ v: 2 }, { bindLan: 'true' }, { bindLan: 1 }, { bindHost: 'localhost' }, { bindHost: '01.2.3.4' },
        { bindHost: '' }, { bindHost: 5 }, { lanConfirmed: 'yes' }, { lanConfirmed: null }, { extra: 1 }];
      bad.forEach(function (change) {
        put(file, raw(change));
        assert.strictEqual(reasonOf(dir), 'schema', JSON.stringify(change));
      });
      put(file, '{"v":1,"bindLan":false,"bindHost":"127.0.0.1"}');
      assert.strictEqual(reasonOf(dir), 'schema', 'missing key');
      put(file, '{"v":1,"bindLan":false,"bindHost":"127.0.0.1","lanConfirmed":false,"__proto__":{"x":1}}');
      assert.strictEqual(reasonOf(dir), 'schema', 'extra proto key');
    });
  });
  suite.ok('a LAN choice without the confirmation marker is ignored, 0.0.0.0 included', function () {
    inFolder(function (dir, file) {
      put(file, raw({ bindLan: true, bindHost: '0.0.0.0', lanConfirmed: false }));
      assert.deepStrictEqual(store.read(dir), { choice: null, reason: 'unconfirmed' });
    });
  });
  suite.ok('load logs one fixed warning that never carries the file content or the bad value', function () {
    inFolder(function (dir, file) {
      var logged = [];
      var original = console.warn;
      console.warn = function (text) { logged.push(String(text)); };
      try {
        put(file, raw({ bindHost: WARN_TEXT }));
        assert.strictEqual(store.load(dir), null);
        put(file, '{"' + WARN_TEXT + '":');
        assert.strictEqual(store.load(dir), null);
      } finally { console.warn = original; }
      assert.strictEqual(logged.length, 2);
      logged.forEach(function (text) {
        assert.strictEqual(text.indexOf(WARN_TEXT), -1);
        assert.strictEqual(text.indexOf(store.WARNING), 0);
        assert.ok(/\((schema|malformed)\)$/.test(text), text);
      });
    });
  });
}

function guardChecks(suite) {
  suite.ok('a symlink at the file path is never followed, for read or write', function () {
    inFolder(function (dir, file) {
      var target = path.join(dir, 'elsewhere.json');
      put(target, raw({}));
      fs.symlinkSync(target, file);
      assert.strictEqual(reasonOf(dir), 'symlink');
      assert.throws(function () { store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' }); }, function (err) { return err.reason === 'symlink'; });
      assert.strictEqual(fs.readFileSync(target, 'utf8'), raw({}), 'the link target is untouched');
      assert.ok(fs.lstatSync(file).isSymbolicLink());
    });
  });
  suite.ok('a data folder that group or others can write is refused, for read and write', function () {
    inFolder(function (dir, file) {
      put(file, raw({}));
      [0o770, 0o707, 0o777, 0o722].forEach(function (mode) {
        fs.chmodSync(dir, mode);
        assert.strictEqual(reasonOf(dir), 'folder-open', mode.toString(8));
        assert.throws(function () { store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' }); }, function (err) { return err.reason === 'folder-open'; });
      });
      fs.chmodSync(dir, 0o755);
      assert.strictEqual(reasonOf(dir), null, 'readable by others is fine, writable is not');
    });
  });
}

function ownerChecks(suite) {
  suite.ok('a file that group or others can write is refused', function () {
    inFolder(function (dir, file) {
      put(file, raw({}), 0o666);
      assert.strictEqual(reasonOf(dir), 'file-open');
      put(file, raw({}), 0o620);
      assert.strictEqual(reasonOf(dir), 'file-open');
    });
  });
  suite.ok('a folder or file owned by another user is refused (root excepted)', function () {
    inFolder(function (dir, file) {
      put(file, raw({}));
      assert.strictEqual(reasonOf(dir, null, { uid: 99999 }), 'folder-owner');
      assert.throws(function () { store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' }, { uid: 99999 }); }, function (err) { return err.reason === 'folder-owner'; });
    });
  });
  suite.ok('a data folder inside the web-served folder is refused, also through a symlink', function () {
    inFolder(function (web) {
      var inner = path.join(web, 'data');
      fs.mkdirSync(inner, 0o700);
      assert.strictEqual(reasonOf(inner, web), 'web-folder');
      assert.strictEqual(reasonOf(web, web), 'web-folder');
      var link = path.join(os.tmpdir(), 'bind-store-link-' + process.pid);
      fs.symlinkSync(inner, link);
      try { assert.strictEqual(reasonOf(link, web), 'web-folder'); } finally { fs.unlinkSync(link); }
      assert.throws(function () { store.write(inner, web, { bindLan: false, bindHost: '127.0.0.1' }); }, function (err) { return err.reason === 'web-folder'; });
    });
  });
  suite.ok('a missing data folder or a plain file in its place is refused', function () {
    inFolder(function (dir, file) {
      assert.strictEqual(reasonOf(path.join(dir, 'absent')), 'folder');
      put(file, raw({}));
      assert.strictEqual(reasonOf(file), 'folder');
    });
  });
}

function writeChecks(suite) {
  suite.ok('write stores mode 0600 through a same-folder temp file, leaves no temp file and round-trips', function () {
    inFolder(function (dir, file) {
      store.write(dir, null, GOOD);
      assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
      assert.deepStrictEqual(fs.readdirSync(dir), [store.FILE_NAME]);
      assert.deepStrictEqual(store.read(dir).choice, GOOD);
      assert.ok(fs.statSync(file).size <= store.MAX_BYTES);
    });
  });
  suite.ok('write keeps the marker only for LAN On and refuses values the reader would refuse', function () {
    inFolder(function (dir) {
      store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1', lanConfirmed: true });
      assert.strictEqual(store.read(dir).choice.lanConfirmed, false);
      assert.throws(function () { store.write(dir, null, { bindLan: true, bindHost: '0.0.0.0' }); }, function (err) { return err.reason === 'unconfirmed'; });
      assert.strictEqual(store.read(dir).choice.bindLan, false, 'On without a marker is never stored');
      [{ bindLan: false, bindHost: 'localhost' }, { bindLan: 'yes', bindHost: '127.0.0.1' }, null, 'x', { bindLan: true }].forEach(function (bad) {
        assert.throws(function () { store.write(dir, null, bad); }, function (err) { return err.reason === 'schema'; });
      });
    });
  });
}

function failureChecks(suite) {
  suite.ok('a file deleted between the read and the write does not break the write', function () {
    inFolder(function (dir, file) {
      store.write(dir, null, GOOD);
      assert.ok(store.read(dir).choice);
      fs.unlinkSync(file);
      store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' });
      assert.strictEqual(store.read(dir).choice.bindLan, false);
    });
  });
  suite.ok('disk full: the write fails with a closed reason, the old file stays intact and no temp file remains', function () {
    inFolder(function (dir, file) {
      store.write(dir, null, GOOD);
      var before = fs.readFileSync(file, 'utf8');
      var original = fs.writeSync;
      fs.writeSync = function () { var err = new Error('no space left on /secret/path'); err.code = 'ENOSPC'; throw err; };
      try {
        assert.throws(function () { store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' }); }, function (err) {
          return err.reason === 'disk-full' && err.message.indexOf('/secret') === -1;
        });
      } finally { fs.writeSync = original; }
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
      assert.deepStrictEqual(fs.readdirSync(dir), [store.FILE_NAME]);
    });
  });
  suite.ok('a failed rename leaves the old file and no temp file', function () {
    inFolder(function (dir, file) {
      store.write(dir, null, GOOD);
      var before = fs.readFileSync(file, 'utf8');
      var original = fs.renameSync;
      fs.renameSync = function () { throw Object.assign(new Error('x'), { code: 'EIO' }); };
      try {
        assert.throws(function () { store.write(dir, null, { bindLan: false, bindHost: '127.0.0.1' }); }, function (err) { return err.reason === 'write'; });
      } finally { fs.renameSync = original; }
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
      assert.deepStrictEqual(fs.readdirSync(dir), [store.FILE_NAME]);
    });
  });
}

function writer(dir, host) {
  for (var i = 0; i < 25; i++) store.write(dir, null, { bindLan: true, bindHost: host, lanConfirmed: true });
  process.exit(0);
}

function concurrentCheck(suite) {
  return suite.okAsync('concurrent writers always leave one complete valid file and no temp file', function () {
    var dir = folder();
    var hosts = ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6'];
    var running = hosts.map(function (host) {
      return new Promise(function (resolve) {
        cp.spawn(process.execPath, [__filename, 'writer', dir, host]).on('exit', resolve);
      });
    });
    return Promise.all(running).then(function (codes) {
      try {
        assert.deepStrictEqual(codes, [0, 0, 0, 0, 0, 0]);
        var found = store.read(dir);
        assert.strictEqual(found.reason, null);
        assert.ok(hosts.indexOf(found.choice.bindHost) !== -1);
        assert.deepStrictEqual(fs.readdirSync(dir), [store.FILE_NAME]);
      } finally { removeTree(dir); }
    });
  });
}

function effectiveChecks(suite) {
  var base = { bindLan: false, bindHost: '0.0.0.0' };
  suite.ok('precedence: operator setting > stored viewer choice > tweaks.json default', function () {
    var stored = { bindLan: true, bindHost: '10.0.0.7', lanConfirmed: true };
    assert.deepStrictEqual(store.effective(base, {}, null), base);
    assert.deepStrictEqual(store.effective(base, {}, stored), { bindLan: true, bindHost: '10.0.0.7' });
    assert.deepStrictEqual(store.effective(base, { bindLan: true }, stored), { bindLan: false, bindHost: '10.0.0.7' });
    assert.deepStrictEqual(store.effective(base, { bindHost: true }, stored), { bindLan: true, bindHost: '0.0.0.0' });
    assert.deepStrictEqual(store.effective(base, { bindLan: true, bindHost: true }, stored), base);
    assert.deepStrictEqual(store.effective(base, undefined, undefined), base);
  });
}

function main() {
  if (process.argv[2] === 'writer') return writer(process.argv[3], process.argv[4]);
  var suite = harness.makeSuite('bind choice store');
  readChecks(suite);
  schemaChecks(suite);
  guardChecks(suite);
  ownerChecks(suite);
  writeChecks(suite);
  failureChecks(suite);
  effectiveChecks(suite);
  concurrentCheck(suite).then(function () {
    var sum = suite.summary();
    console.log(sum.passed + ' passed, ' + sum.failed + ' failed');
    process.exit(sum.failed ? 1 : 0);
  });
}

main();
