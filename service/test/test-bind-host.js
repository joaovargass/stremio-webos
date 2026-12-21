'use strict';

// Checks servers.bindHost and servers.bindLan on the main listener: the validator, the state
// loader, the loopback override route and the launch.js listen call, plus the stored viewer choice that a
// restart applies (precedence, refusals, who may write it, the status flag). Node 12 compatible.
// Child modes: `node test-bind-host.js state|control|launch|route <overlay> [json]`.

var assert = require('assert');
var cp = require('child_process');
var events = require('events');
var fs = require('fs');
var os = require('os');
var path = require('path');
var bindHost = require('../bind-host');
var store = require('../bind-choice-store');
var harness = require('../pairing/test/support/harness');

var SERVICE = path.join(__dirname, '..');
var LISTEN_STUB = path.join(__dirname, 'support', 'listen-stub.js');

// Children keep their state files in a fresh temporary folder (APP_PATH) unless a test names one, never in the service folder
function child(args, env) {
  var data = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-host-data-'));
  try {
    var out = cp.spawnSync(process.execPath, [__filename].concat(args), {
      env: Object.assign({}, process.env, { APP_PATH: data }, env),
      encoding: 'utf8',
      timeout: 30000
    });
    return { stdout: out.stdout || '', stderr: out.stderr || '', status: out.status };
  } finally {
    removeTree(data);
  }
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

function launchedHost(servers, prepare) {
  return withOverlay(servers, function (file, dir) {
    if (prepare) prepare(dir);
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


function readStored() {
  var file = path.join(process.env.APP_PATH, store.FILE_NAME);
  if (!fs.existsSync(file)) return null;
  return { content: JSON.parse(fs.readFileSync(file, 'utf8')), mode: fs.statSync(file).mode & 0o777, mtime: fs.statSync(file).mtimeMs };
}

function statusFor(trusted) {
  var text = '';
  require('../diagnostics').serveStatus('/__tweaks/status', { writeHead: function () {}, end: function (body) { text = body; } }, trusted);
  return text;
}

function runRoute() {
  var spec = JSON.parse(process.argv[3]);
  var control = require('../control');
  var state = require('../state');
  state.boundHost = spec.bound === undefined ? null : spec.bound;
  if (spec.failWrite) fs.writeSync = function () { throw Object.assign(new Error('no space at ' + process.env.APP_PATH), { code: 'ENOSPC' }); };
  var steps = [];
  (function next(i) {
    if (i === spec.steps.length) {
      console.log(JSON.stringify({ steps: steps, trusted: JSON.parse(statusFor(true)), lan: statusFor(false) }));
      return process.exit(0);
    }
    var res = { headersSent: false, writeHead: function () {}, end: function (text) {
      var servers = state.tweaks.servers;
      steps.push({ answer: JSON.parse(text), stored: readStored(), memory: { bindLan: servers.bindLan, bindHost: servers.bindHost } });
      next(i + 1);
    } };
    control.serveOverrides(fakeRequest(spec.steps[i][0], spec.steps[i][1]), res);
  }(0));
}

function route(spec, env) {
  var out = child(['route', JSON.stringify(spec)], Object.assign({ BOMBAFLIX_TWEAKS: '' }, env));
  return Object.assign(lastJson(out.stdout), { stderr: out.stderr });
}

var CONFIRMED = { 'servers.bindLan': true, 'servers.bindHost': '192.168.1.20', 'servers.bindLanConfirmed': true };
var LOOPBACK = '127.0.0.1';
var LAN_PEER = '192.168.1.5';

function routeChecks(suite) {
  suite.ok('a trusted loopback post stores the confirmed choice, mode 0600, and the answer says so', function () {
    var seen = route({ steps: [[LOOPBACK, CONFIRMED]], bound: LOOPBACK });
    var step = seen.steps[0];
    assert.deepStrictEqual(step.answer.refused, []);
    assert.strictEqual(step.answer.bindSaved, true);
    assert.deepStrictEqual(step.stored.content, { v: 1, bindLan: true, bindHost: '192.168.1.20', lanConfirmed: true });
    assert.strictEqual(step.stored.mode, 0o600);
  });
  suite.ok('the running listener is not rebound: the status keeps the bound address and flags a restart', function () {
    var seen = route({ steps: [[LOOPBACK, CONFIRMED]], bound: LOOPBACK });
    assert.strictEqual(seen.trusted.bound, LOOPBACK);
    assert.deepStrictEqual(seen.trusted.bindChoice, { next: '192.168.1.20', restartNeeded: true });
  });
  suite.ok('the status flag is false when the stored choice matches what is bound, and while nothing listens yet', function () {
    var off = { 'servers.bindLan': false, 'servers.bindHost': '0.0.0.0' };
    assert.deepStrictEqual(route({ steps: [[LOOPBACK, off]], bound: LOOPBACK }).trusted.bindChoice, { next: LOOPBACK, restartNeeded: false });
    assert.deepStrictEqual(route({ steps: [[LOOPBACK, CONFIRMED]], bound: '192.168.1.20' }).trusted.bindChoice, { next: '192.168.1.20', restartNeeded: false });
    assert.strictEqual(route({ steps: [[LOOPBACK, CONFIRMED]] }).trusted.bindChoice.restartNeeded, false);
    assert.deepStrictEqual(route({ steps: [], bound: 'localhost' }).trusted.bindChoice, { next: LOOPBACK, restartNeeded: false });
  });
}

function routeLanChecks(suite) {
  suite.ok('a LAN peer can never write the store and never sees the stored choice in the status', function () {
    var seen = route({ steps: [[LAN_PEER, CONFIRMED]], bound: LOOPBACK });
    var step = seen.steps[0];
    assert.deepStrictEqual(step.answer.refused, ['servers.bindLan', 'servers.bindHost', 'servers.bindLanConfirmed']);
    assert.strictEqual(step.answer.bindSaved, undefined);
    assert.strictEqual(step.stored, null, 'no file was written');
    assert.deepStrictEqual(step.memory, { bindLan: false, bindHost: '0.0.0.0' });
    var status = route({ steps: [[LOOPBACK, CONFIRMED]], bound: LOOPBACK }).lan;
    assert.strictEqual(status.indexOf('bindChoice'), -1);
    assert.strictEqual(status.indexOf('192.168.1.20'), -1);
  });
  suite.ok('a LAN peer cannot change or delete what a loopback post stored', function () {
    var seen = route({ steps: [[LOOPBACK, CONFIRMED], [LAN_PEER, { 'servers.bindLan': false, 'servers.bindHost': '10.9.9.9' }]], bound: LOOPBACK });
    assert.deepStrictEqual(seen.steps[1].stored.content, seen.steps[0].stored.content);
    assert.strictEqual(seen.steps[1].stored.mtime, seen.steps[0].stored.mtime);
  });
  suite.ok('network access On without the confirmation marker is not stored (it applies in memory only)', function () {
    var seen = route({ steps: [[LOOPBACK, { 'servers.bindLan': true, 'servers.bindHost': '0.0.0.0' }]], bound: LOOPBACK });
    assert.strictEqual(seen.steps[0].answer.bindSaved, false);
    assert.strictEqual(seen.steps[0].stored, null);
    assert.strictEqual(seen.steps[0].memory.bindLan, true);
    assert.strictEqual(seen.trusted.bindChoice.restartNeeded, false);
  });
  suite.ok('the same choice posted again does not rewrite the file; turning Off stores Off without a marker', function () {
    var off = { 'servers.bindLan': false };
    var seen = route({ steps: [[LOOPBACK, CONFIRMED], [LOOPBACK, CONFIRMED], [LOOPBACK, off]], bound: '192.168.1.20' });
    assert.strictEqual(seen.steps[1].stored.mtime, seen.steps[0].stored.mtime);
    assert.deepStrictEqual(seen.steps[2].stored.content, { v: 1, bindLan: false, bindHost: '192.168.1.20', lanConfirmed: false });
    assert.deepStrictEqual(seen.trusted.bindChoice, { next: LOOPBACK, restartNeeded: true });
  });
}

function routeFailureChecks(suite) {
  suite.ok('an invalid address or a post without bind keys stores nothing', function () {
    var seen = route({ steps: [[LOOPBACK, { 'servers.bindHost': 'localhost' }], [LOOPBACK, { 'servers.useLan': true }]], bound: LOOPBACK });
    seen.steps.forEach(function (step) {
      assert.strictEqual(step.answer.bindSaved, undefined);
      assert.strictEqual(step.stored, null);
    });
  });
  suite.ok('disk full: the answer says not saved, the memory value applies, the log names a reason but no path', function () {
    var seen = route({ steps: [[LOOPBACK, CONFIRMED]], bound: LOOPBACK, failWrite: true });
    assert.strictEqual(seen.steps[0].answer.bindSaved, false);
    assert.strictEqual(seen.steps[0].stored, null);
    assert.strictEqual(seen.steps[0].memory.bindLan, true);
    assert.ok(seen.stderr.indexOf('could not be saved (disk-full)') !== -1, seen.stderr);
    assert.strictEqual(seen.stderr.indexOf('bind-host-data'), -1, 'no path in the log');
    assert.strictEqual(seen.trusted.bindChoice.restartNeeded, false);
  });
  suite.ok('an operator setting wins over the stored choice in the flag as well', function () {
    withOverlay({ bindLan: false }, function (file) {
      var seen = route({ steps: [[LOOPBACK, CONFIRMED]], bound: LOOPBACK }, { BOMBAFLIX_TWEAKS: file });
      assert.strictEqual(seen.steps[0].answer.bindSaved, true);
      assert.deepStrictEqual(seen.trusted.bindChoice, { next: LOOPBACK, restartNeeded: false });
    });
  });
}

function storedState(servers, prepare) {
  return withOverlay(servers, function (file, dir) {
    prepare(dir);
    var out = child(['state'], { BOMBAFLIX_TWEAKS: file, APP_PATH: dir });
    return Object.assign(lastJson(out.stdout), { stderr: out.stderr });
  });
}

function saveChoice(choice) {
  return function (dir) { store.write(dir, null, choice); };
}

function handWritten(text, mode) {
  return function (dir) { fs.writeFileSync(path.join(dir, store.FILE_NAME), text, { mode: mode || 0o600 }); };
}

var STORED_LAN = { bindLan: true, bindHost: '192.168.1.20', lanConfirmed: true };

function storedStateChecks(suite) {
  suite.ok('a stored confirmed choice replaces the tweaks.json default at start', function () {
    var seen = storedState({}, saveChoice(STORED_LAN));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: true, bindHost: '192.168.1.20' });
    assert.strictEqual(seen.stderr.indexOf(store.WARNING), -1);
  });
  suite.ok('a stored loopback choice keeps the listener on loopback', function () {
    var seen = storedState({}, saveChoice({ bindLan: false, bindHost: '127.0.0.1' }));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: false, bindHost: '127.0.0.1' });
  });
  suite.ok('an operator setting wins over the stored choice, key by key', function () {
    var seen = storedState({ bindLan: false }, saveChoice(STORED_LAN));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: false, bindHost: '192.168.1.20' });
    seen = storedState({ bindHost: '10.0.0.9' }, saveChoice(STORED_LAN));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: true, bindHost: '10.0.0.9' });
    seen = storedState({ bindLan: true, bindHost: '10.0.0.9' }, saveChoice({ bindLan: false, bindHost: '127.0.0.1' }));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: true, bindHost: '10.0.0.9' });
  });
  suite.ok('a restart listens where the stored choice says; an operator value or a refused file keeps loopback', function () {
    var core = 'http://127.0.0.1:18090/';
    assert.strictEqual(launchedHost({ coreUrl: core }, saveChoice(STORED_LAN)).host, '192.168.1.20');
    assert.strictEqual(launchedHost({ coreUrl: core }, saveChoice({ bindLan: false, bindHost: '0.0.0.0' })).host, '127.0.0.1');
    assert.strictEqual(launchedHost({ coreUrl: core, bindLan: false }, saveChoice(STORED_LAN)).host, '127.0.0.1');
    assert.strictEqual(launchedHost({ coreUrl: core }, handWritten('{"v":1,"bindLan":true,"bindHost":"0.0.0.0","lanConfirmed":false}')).host, '127.0.0.1');
  });
}

function storedRefusalChecks(suite) {
  suite.ok('0.0.0.0 stored without the marker is ignored with one fixed warning', function () {
    var seen = storedState({}, handWritten('{"v":1,"bindLan":true,"bindHost":"0.0.0.0","lanConfirmed":false}'));
    assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: false, bindHost: '0.0.0.0' });
    assert.strictEqual(seen.stderr.split(store.WARNING).length - 1, 1);
    assert.ok(seen.stderr.indexOf('(unconfirmed)') !== -1);
  });
  suite.ok('an unreadable, oversized, malformed or schema-invalid file keeps the defaults and never echoes its content', function () {
    var secret = 'SECRET-garbage-value';
    var files = [
      ['{' + secret, 'malformed'],
      [JSON.stringify({ v: 1, bindLan: true, bindHost: secret, lanConfirmed: true }), 'schema'],
      [secret + ' '.repeat(store.MAX_BYTES), 'oversized'],
      [JSON.stringify({ v: 1, bindLan: true, bindHost: '0.0.0.0', lanConfirmed: true, note: secret }), 'schema']
    ];
    files.forEach(function (item) {
      var seen = storedState({}, handWritten(item[0]));
      assert.deepStrictEqual({ bindLan: seen.bindLan, bindHost: seen.bindHost }, { bindLan: false, bindHost: '0.0.0.0' }, item[1]);
      assert.ok(seen.stderr.indexOf('(' + item[1] + ')') !== -1, item[1] + ': ' + seen.stderr);
      assert.strictEqual(seen.stderr.indexOf(secret), -1);
    });
  });
  suite.ok('a symlinked file, an open data folder and an open file are ignored', function () {
    var link = function (dir) {
      fs.writeFileSync(path.join(dir, 'real.json'), JSON.stringify({ v: 1, bindLan: true, bindHost: '0.0.0.0', lanConfirmed: true }));
      fs.symlinkSync(path.join(dir, 'real.json'), path.join(dir, store.FILE_NAME));
    };
    var openFolder = function (dir) { saveChoice(STORED_LAN)(dir); fs.chmodSync(dir, 0o777); };
    var openFile = function (dir) { saveChoice(STORED_LAN)(dir); fs.chmodSync(path.join(dir, store.FILE_NAME), 0o666); };
    [[link, 'symlink'], [openFolder, 'folder-open'], [openFile, 'file-open']].forEach(function (item) {
      var seen = storedState({}, item[0]);
      assert.strictEqual(seen.bindLan, false, item[1]);
      assert.ok(seen.stderr.indexOf('(' + item[1] + ')') !== -1, item[1] + ': ' + seen.stderr);
    });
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
  if (mode === 'route') return runRoute();
  var suite = harness.makeSuite('main listener bind host');
  validatorChecks(suite);
  stateChecks(suite);
  controlChecks(suite);
  launchChecks(suite);
  storedStateChecks(suite);
  storedRefusalChecks(suite);
  routeChecks(suite);
  routeLanChecks(suite);
  routeFailureChecks(suite);
  var sum = suite.summary();
  console.log(sum.passed + ' passed, ' + sum.failed + ' failed');
  process.exit(sum.failed ? 1 : 0);
}

main();
