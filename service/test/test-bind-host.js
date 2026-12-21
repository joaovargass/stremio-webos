'use strict';

// Checks servers.bindHost and servers.bindLan on the main listener: the validator, the state
// loader, the loopback override route and the launch.js listen call. Node 12 compatible.
// Child modes: `node test-bind-host.js state|control|launch <overlay> [json]`.

var assert = require('assert');
var cp = require('child_process');
var events = require('events');
var fs = require('fs');
var os = require('os');
var path = require('path');
var bindHost = require('../bind-host');
var harness = require('../pairing/test/support/harness');

var SERVICE = path.join(__dirname, '..');
var LISTEN_STUB = path.join(__dirname, 'support', 'listen-stub.js');

function child(args, env) {
  var out = cp.spawnSync(process.execPath, [__filename].concat(args), {
    env: Object.assign({}, process.env, env),
    encoding: 'utf8',
    timeout: 30000
  });
  return { stdout: out.stdout || '', stderr: out.stderr || '', status: out.status };
}

function lastJson(text) {
  var lines = text.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

function removeTree(dir) {
  fs.readdirSync(dir).forEach(function (name) {
    var full = path.join(dir, name);
    if (fs.lstatSync(full).isDirectory()) removeTree(full);
    else fs.unlinkSync(full);
  });
  fs.rmdirSync(dir);
}

function withOverlay(servers, fn) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-host-'));
  var file = path.join(dir, 'overlay.json');
  fs.writeFileSync(file, JSON.stringify({ servers: servers }));
  try {
    return fn(file, dir);
  } finally {
    removeTree(dir);
  }
}

function validatorChecks(suite) {
  suite.ok('validBindHost accepts IPv4 literals and ::1', function () {
    ['0.0.0.0', '127.0.0.1', '192.168.1.20', '10.0.0.1', '255.255.255.255', '::1'].forEach(function (v) {
      assert.strictEqual(bindHost.validBindHost(v), true, v);
    });
  });
  suite.ok('validBindHost rejects names, garbage, other IPv6, leading zeros and non-strings', function () {
    var bad = ['', ' ', 'localhost', 'example.com', 'not a host', '0.0.0.0 ', ' 127.0.0.1', '127.0.0.1:8080',
      '256.0.0.1', '1.2.3', '1.2.3.4.5', '01.2.3.4', '0177.0.0.1', '::', 'fe80::1', '[::1]', '0.0.0.0\n',
      '127.0.0.1\u0000', 'http://127.0.0.1', '-1.0.0.1'];
    bad.forEach(function (v) { assert.strictEqual(bindHost.validBindHost(v), false, JSON.stringify(v)); });
    [null, undefined, 0, 1, true, {}, [], ['127.0.0.1']].forEach(function (v) {
      assert.strictEqual(bindHost.validBindHost(v), false, String(typeof v));
    });
  });
  suite.ok('listenHost keeps the fallback unless bindLan is exactly true', function () {
    [undefined, null, false, 'true', 1, 0, {}].forEach(function (lan) {
      assert.strictEqual(bindHost.listenHost({ bindLan: lan, bindHost: '0.0.0.0' }, '127.0.0.1'), '127.0.0.1');
    });
    assert.strictEqual(bindHost.listenHost(undefined, '127.0.0.1'), '127.0.0.1');
    assert.strictEqual(bindHost.listenHost({}, '127.0.0.1'), '127.0.0.1');
  });
  suite.ok('listenHost uses bindHost when bindLan is true and the value is valid', function () {
    assert.strictEqual(bindHost.listenHost({ bindLan: true, bindHost: '0.0.0.0' }, '127.0.0.1'), '0.0.0.0');
    assert.strictEqual(bindHost.listenHost({ bindLan: true, bindHost: '192.168.1.20' }, '127.0.0.1'), '192.168.1.20');
  });
  suite.ok('listenHost never widens on an invalid value and logs a fixed message without the value', function () {
    var logged = [];
    var original = console.error;
    console.error = function (text) { logged.push(String(text)); };
    try {
      ['localhost', 'evil.example', '', null, 5, 'SECRET-garbage'].forEach(function (v) {
        assert.strictEqual(bindHost.listenHost({ bindLan: true, bindHost: v }, '127.0.0.1'), '127.0.0.1');
      });
    } finally {
      console.error = original;
    }
    assert.strictEqual(logged.length, 6);
    logged.forEach(function (text) {
      assert.strictEqual(text, '[service] ' + bindHost.REFUSED);
      assert.strictEqual(text.indexOf('SECRET'), -1);
    });
  });
}

function stateChecks(suite) {
  suite.ok('state keeps the 0.0.0.0 default and bindLan false without an overlay', function () {
    var out = child(['state'], { BOMBAFLIX_TWEAKS: '' });
    assert.deepStrictEqual(lastJson(out.stdout), { bindLan: false, bindHost: '0.0.0.0' });
  });
  suite.ok('state keeps a valid configured bindHost', function () {
    withOverlay({ bindHost: '192.168.1.20' }, function (file) {
      var out = child(['state'], { BOMBAFLIX_TWEAKS: file });
      assert.deepStrictEqual(lastJson(out.stdout), { bindLan: false, bindHost: '192.168.1.20' });
    });
  });
  suite.ok('state replaces an invalid bindHost with loopback and logs a fixed message', function () {
    ['localhost', 'bad-garbage-host', 7, '999.1.1.1'].forEach(function (v) {
      withOverlay({ bindLan: true, bindHost: v }, function (file) {
        var out = child(['state'], { BOMBAFLIX_TWEAKS: file });
        assert.deepStrictEqual(lastJson(out.stdout), { bindLan: true, bindHost: '127.0.0.1' });
        assert.ok(out.stderr.indexOf(bindHost.REFUSED) !== -1, 'fixed message');
        assert.strictEqual(out.stderr.indexOf('bad-garbage-host'), -1);
        assert.strictEqual(out.stderr.indexOf('999.1.1.1'), -1);
      });
    });
  });
}

function fakeRequest(remote, body) {
  var req = new events.EventEmitter();
  req.method = 'POST';
  req.url = '/__tweaks/overrides';
  req.headers = { host: '127.0.0.1:8080' };
  req.socket = { remoteAddress: remote };
  req.setTimeout = function () {};
  req.pause = function () {};
  req.destroy = function () {};
  setImmediate(function () { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
  return req;
}

function runControl() {
  var control = require('../control');
  var state = require('../state');
  var cases = [
    ['127.0.0.1', { 'servers.bindHost': '192.168.1.20' }],
    ['127.0.0.1', { 'servers.bindHost': 'localhost' }],
    ['127.0.0.1', { 'servers.bindHost': '' }],
    ['127.0.0.1', { 'servers.bindHost': 12 }],
    ['127.0.0.1', { 'servers.bindLan': true }],
    ['192.168.1.5', { 'servers.bindHost': '10.0.0.9' }]
  ];
  var results = [];
  (function next(i) {
    if (i === cases.length) {
      console.log(JSON.stringify({ results: results, bindHost: state.tweaks.servers.bindHost }));
      return process.exit(0);
    }
    var res = { headersSent: false, writeHead: function () {}, end: function (text) {
      results.push({ refused: JSON.parse(text).refused, bindHost: state.tweaks.servers.bindHost });
      next(i + 1);
    } };
    control.serveOverrides(fakeRequest(cases[i][0], cases[i][1]), res);
  }(0));
}

function controlChecks(suite) {
  suite.ok('override route stores a valid bindHost from a trusted local request only', function () {
    var out = child(['control'], { BOMBAFLIX_TWEAKS: '' });
    var seen = lastJson(out.stdout);
    var r = seen.results;
    assert.deepStrictEqual(r[0], { refused: [], bindHost: '192.168.1.20' });
    assert.deepStrictEqual(r[1], { refused: ['servers.bindHost'], bindHost: '192.168.1.20' });
    assert.deepStrictEqual(r[2], { refused: ['servers.bindHost'], bindHost: '192.168.1.20' });
    assert.deepStrictEqual(r[3], { refused: ['servers.bindHost'], bindHost: '192.168.1.20' });
    assert.deepStrictEqual(r[4], { refused: [], bindHost: '192.168.1.20' });
    assert.deepStrictEqual(r[5], { refused: ['servers.bindHost'], bindHost: '192.168.1.20' });
  });
}

function runLaunch() {
  var state = require('../state');
  console.log(JSON.stringify({ configured: state.tweaks.servers.bindHost }));
  require('../launch');
}

function launchedHost(servers) {
  return withOverlay(servers, function (file, dir) {
    var out = child(['launch'], {
      BOMBAFLIX_TWEAKS: file,
      APP_PATH: dir,
      NODE_OPTIONS: '--require "' + LISTEN_STUB + '"'
    });
    var line = out.stdout.split('\n').filter(function (l) { return l.indexOf('LISTEN ') === 0; })[0];
    assert.ok(line, 'no listen call seen: ' + out.stderr.slice(0, 300));
    return Object.assign(JSON.parse(line.slice(7)), { stderr: out.stderr });
  });
}

function launchChecks(suite) {
  var core = 'http://127.0.0.1:18090/';
  suite.ok('default configuration listens on the coreUrl host (loopback), not 0.0.0.0', function () {
    assert.strictEqual(launchedHost({ coreUrl: core }).host, '127.0.0.1');
  });
  suite.ok('bindHost is ignored while bindLan is false', function () {
    assert.strictEqual(launchedHost({ coreUrl: core, bindLan: false, bindHost: '0.0.0.0' }).host, '127.0.0.1');
  });
  suite.ok('bindLan true with the default bindHost listens on 0.0.0.0', function () {
    var seen = launchedHost({ coreUrl: core, bindLan: true });
    assert.strictEqual(seen.host, '0.0.0.0');
    assert.strictEqual(String(seen.port), '18090');
  });
  suite.ok('bindLan true with a configured IPv4 literal listens on it', function () {
    assert.strictEqual(launchedHost({ coreUrl: core, bindLan: true, bindHost: '192.168.1.20' }).host, '192.168.1.20');
  });
  suite.ok('bindLan true with an invalid bindHost stays on loopback', function () {
    var seen = launchedHost({ coreUrl: core, bindLan: true, bindHost: 'lan.example' });
    assert.strictEqual(seen.host, '127.0.0.1');
    assert.strictEqual(seen.stderr.indexOf('lan.example'), -1);
  });
  suite.ok('a coreUrl host still decides the listener while bindLan is false', function () {
    assert.strictEqual(launchedHost({ coreUrl: 'http://0.0.0.0:18090/' }).host, '0.0.0.0');
  });
}

function main() {
  var mode = process.argv[2];
  if (mode === 'state') {
    var servers = require('../state').tweaks.servers;
    console.log(JSON.stringify({ bindLan: servers.bindLan, bindHost: servers.bindHost }));
    return process.exit(0);
  }
  if (mode === 'control') return runControl();
  if (mode === 'launch') return runLaunch();
  var suite = harness.makeSuite('main listener bind host');
  validatorChecks(suite);
  stateChecks(suite);
  controlChecks(suite);
  launchChecks(suite);
  var sum = suite.summary();
  console.log(sum.passed + ' passed, ' + sum.failed + ' failed');
  process.exit(sum.failed ? 1 : 0);
}

main();
