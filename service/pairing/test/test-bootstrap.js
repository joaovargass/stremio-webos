'use strict';

var assert = require('assert');
var child = require('child_process');
var fs = require('fs');
var path = require('path');
var bootstrap = require('../bootstrap');
var hosts = require('../hosts');
var harness = require('./support/harness');

var BOOTSTRAP = path.join(__dirname, '..', 'bootstrap.js');
var LAUNCH = path.join(__dirname, '..', '..', 'launch.js');
var PORT = '8080';
var NODE12 = path.join(
  '/private',
  'tmp',
  'rev-pairing2-src',
  'node-runtimes',
  'v12.22.12-darwin-x64',
  'node-v12.22.12-darwin-x64',
  'bin',
  'node'
);
var NODE16 = path.join(
  '/private',
  'tmp',
  'rev-pairing2-src',
  'node-runtimes',
  'v16.20.2-darwin-arm64',
  'node-v16.20.2-darwin-arm64',
  'bin',
  'node'
);

function StubHttp(options) {
  this.service = options.service;
  this.holdMs = options.holdMs;
  this.idleMs = options.idleMs;
  this.listenCalls = 0;
  StubHttp.last = this;
}

StubHttp.prototype.listen = function () {
  this.listenCalls += 1;
};

function makeState() {
  return {
    tweaks: {
      servers: {
        bindLan: false,
        phonePair: {
          windowMs: 120000,
          sessionTtlMs: 120000,
          approvalMs: 60000,
          holdMs: 60000,
          idleMs: 190000,
          stateFile: 'pairing-state.json'
        }
      }
    },
    proxyUrl: { port: PORT }
  };
}

function collectLog() {
  var lines = [];
  return {
    lines: lines,
    log: function (message) { lines.push(message); }
  };
}

function startOpts(dir, extra) {
  var options = {
    appPath: dir,
    state: makeState(),
    Http: StubHttp,
    log: collectLog().log
  };
  var key;
  extra = extra || {};
  for (key in extra) {
    if (Object.prototype.hasOwnProperty.call(extra, key)) options[key] = extra[key];
  }
  return options;
}

function spawnNode(bin, args, cwd) {
  return child.spawnSync(bin, args, {
    cwd: cwd,
    encoding: 'utf8',
    timeout: 30000
  });
}

function floorChecks(suite) {
  suite.ok('Node 12.16 mock does not construct; design floor message', function () {
    var dir = harness.tmpDir('floor-1216');
    var collected = collectLog();
    var result = bootstrap.start(startOpts(dir, {
      version: 'v12.16.0',
      log: collected.log
    }));
    assert.strictEqual(result.constructed, false);
    assert.strictEqual(result.service, null);
    assert.strictEqual(result.handler, null);
    assert.strictEqual(result.reason, bootstrap.NODE_FLOOR_MESSAGE);
    assert.strictEqual(result.reason, 'Pairing needs Node 12.17 or newer.');
    assert.strictEqual(collected.lines.join('\n'), bootstrap.NODE_FLOOR_MESSAGE);
    assert.strictEqual(fs.existsSync(path.join(dir, 'pairing-state.json')), false);
    harness.removeDir(dir);
  });

  suite.ok('Node 12.22 mock does not construct real ML-KEM; honest Node 16 message', function () {
    var dir = harness.tmpDir('floor-1222');
    var collected = collectLog();
    var result = bootstrap.start(startOpts(dir, {
      version: 'v12.22.12',
      log: collected.log
    }));
    assert.strictEqual(result.constructed, false);
    assert.strictEqual(result.service, null);
    assert.strictEqual(result.reason, bootstrap.KEM_FLOOR_MESSAGE);
    assert.ok(collected.lines.indexOf(bootstrap.KEM_FLOOR_MESSAGE) !== -1);
    assert.strictEqual(fs.existsSync(path.join(dir, 'pairing-state.json')), false);
    harness.removeDir(dir);
  });
}

function node12SpawnChecks(suite) {
  suite.ok('Node 12.22 loads bootstrap without parsing mlkem.cjs and refuses', function () {
    assert.strictEqual(fs.existsSync(NODE12), true, 'official Node 12.22.12 binary');
    var script = [
      "var bootstrap = require('./bootstrap');",
      "var logs = [];",
      "var result = bootstrap.start({",
      "  log: function (m) { logs.push(m); },",
      "  state: { tweaks: { servers: { phonePair: { stateFile: 'pairing-state.json' } } } },",
      "  appPath: require('os').tmpdir()",
      "});",
      "if (result.constructed) throw new Error('service was constructed');",
      "if (logs.join('\\n').indexOf('Node 16') === -1) throw new Error(logs.join('\\n'));",
      "console.log('refused');"
    ].join('\n');
    var result = spawnNode(NODE12, ['-e', script], path.join(__dirname, '..'));
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.indexOf('refused') !== -1);
    assert.strictEqual(String(result.stderr).indexOf('SyntaxError'), -1);
  });

  suite.ok('Node 12.22 parses launch.js and bootstrap.js without a crash', function () {
    var boot = spawnNode(NODE12, ['--check', BOOTSTRAP], path.join(__dirname, '..'));
    assert.strictEqual(boot.status, 0, boot.stderr);
    var launch = spawnNode(NODE12, ['--check', LAUNCH], path.join(__dirname, '..', '..'));
    assert.strictEqual(launch.status, 0, launch.stderr);
  });
}

function closeRuntime(runtime) {
  if (runtime && runtime.store) runtime.store.close();
}

function singletonChecks(suite) {
  suite.ok('Node 16 constructs one StateStore, service, and handler; file mode 0600', function () {
    var dir = harness.tmpDir('singleton');
    var runtime = bootstrap.start(startOpts(dir, { version: 'v16.20.2' }));
    try {
      assert.strictEqual(runtime.constructed, true);
      assert.ok(runtime.store);
      assert.ok(runtime.service);
      assert.ok(runtime.handler);
      assert.strictEqual(runtime.handler.listenCalls, 0);
      assert.strictEqual(typeof runtime.service.openWindow, 'function');
      var file = path.join(dir, 'pairing-state.json');
      assert.strictEqual(runtime.file, file);
      assert.strictEqual(fs.existsSync(file), true);
      var mode = fs.statSync(file).mode & parseInt('777', 8);
      assert.strictEqual(mode, parseInt('600', 8));
      assert.strictEqual(file.indexOf('lan-devices.json'), -1);
      var persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(Array.isArray(persisted.paired));
      assert.strictEqual(persisted.paired.length, 0);
      assert.ok(persisted.D_id);
    } finally {
      closeRuntime(runtime);
      harness.removeDir(dir);
    }
  });

  suite.ok('allowedHosts come from hosts.pairingOptions', function () {
    var dir = harness.tmpDir('hosts');
    var runtime = bootstrap.start(startOpts(dir, { version: 'v16.20.2' }));
    try {
      assert.deepStrictEqual(
        runtime.service.allowedHosts,
        hosts.loopbackHosts(PORT)
      );
    } finally {
      closeRuntime(runtime);
      harness.removeDir(dir);
    }
  });

}

function handlerAndLockChecks(suite) {
  suite.ok('product PairingHttp is constructed and does not listen', function () {
    var dir = harness.tmpDir('real-http');
    var options = startOpts(dir, { version: 'v16.20.2' });
    delete options.Http;
    var runtime = bootstrap.start(options);
    try {
      assert.ok(runtime.handler);
      assert.ok(runtime.handler.server);
      assert.strictEqual(runtime.handler.server.listening, false);
    } finally {
      closeRuntime(runtime);
      harness.removeDir(dir);
    }
  });

  suite.ok('PID wx lock refuses a second store on the same file', function () {
    var dir = harness.tmpDir('lock');
    var first = bootstrap.start(startOpts(dir, { version: 'v16.20.2' }));
    var caught = null;
    try {
      bootstrap.start(startOpts(dir, { version: 'v16.20.2' }));
    } catch (err) {
      caught = err;
    }
    try {
      assert.ok(caught, 'second start must fail while the first store is open');
      assert.ok(/locked/.test(String(caught.message)));
    } finally {
      closeRuntime(first);
      harness.removeDir(dir);
    }
  });
}

function stateFileOptions(dir, stateFile) {
  var options = startOpts(dir, { version: 'v16.20.2' });
  var phonePair = options.state.tweaks.servers.phonePair;
  if (stateFile === undefined) delete phonePair.stateFile;
  else phonePair.stateFile = stateFile;
  return options;
}

function expectRefused(dir, stateFile) {
  var collected = collectLog();
  var options = stateFileOptions(dir, stateFile);
  options.log = collected.log;
  var result = bootstrap.start(options);
  if (result.store) result.store.close();
  assert.strictEqual(result.constructed, false, 'refused: ' + JSON.stringify(stateFile));
  assert.strictEqual(result.reason, bootstrap.STATE_FILE_MESSAGE);
  assert.strictEqual(result.store, null);
  assert.strictEqual(result.handler, null);
  assert.deepStrictEqual(collected.lines, [bootstrap.STATE_FILE_MESSAGE]);
}

function expectAccepted(dir, stateFile, expectedFile) {
  var result = bootstrap.start(stateFileOptions(dir, stateFile));
  try {
    assert.strictEqual(result.constructed, true, 'accepted: ' + JSON.stringify(stateFile));
    assert.strictEqual(result.file, expectedFile);
    assert.strictEqual(fs.existsSync(expectedFile), true);
  } finally {
    closeRuntime(result);
  }
}

function sandbox(label) {
  var dir = harness.tmpDir(label);
  var data = path.join(dir, 'data');
  fs.mkdirSync(data);
  fs.mkdirSync(path.join(dir, 'outside'));
  return { root: dir, data: data, outside: path.join(dir, 'outside') };
}

function stateFileValueChecks(suite) {
  suite.ok('stateFile accepts default, plain, nested and absolute-inside names', function () {
    var box = sandbox('sf-accept');
    try {
      fs.mkdirSync(path.join(box.data, 'sub'));
      expectAccepted(box.data, undefined, path.join(box.data, 'pairing-state.json'));
      expectAccepted(box.data, null, path.join(box.data, 'pairing-state.json'));
      expectAccepted(box.data, 'custom.json', path.join(box.data, 'custom.json'));
      expectAccepted(box.data, 'sub/nested.json', path.join(box.data, 'sub', 'nested.json'));
      expectAccepted(box.data, 'sub/../back.json', path.join(box.data, 'back.json'));
      expectAccepted(box.data, '..state.json', path.join(box.data, '..state.json'));
      var inside = path.join(box.data, 'abs.json');
      expectAccepted(box.data, inside, inside);
    } finally {
      harness.removeDir(box.root);
    }
  });

  suite.ok('stateFile rejects traversal, outside-absolute, empty and non-string values', function () {
    var box = sandbox('sf-reject');
    var outsideFile = path.join(box.outside, 'x.json');
    var bad = ['../outside/x.json', 'a/../../outside/x.json', '..', '.', './', 'sub/..',
      outsideFile, '/etc/passwd', '', 42, true, {}, ['x.json'], 'x\0.json'];
    try {
      bad.forEach(function (value) { expectRefused(box.data, value); });
      assert.deepStrictEqual(fs.readdirSync(box.outside), []);
      assert.deepStrictEqual(fs.readdirSync(box.data), []);
    } finally {
      harness.removeDir(box.root);
    }
  });

  suite.ok('stateFile rejects a missing parent and a missing data folder', function () {
    var box = sandbox('sf-missing');
    var savedAppPath = process.env.APP_PATH;
    try {
      expectRefused(box.data, 'no-such-dir/state.json');
      expectRefused(path.join(box.root, 'absent'), undefined);
      var noPath = stateFileOptions(box.data, undefined);
      delete noPath.appPath;
      delete process.env.APP_PATH;
      assert.strictEqual(bootstrap.start(noPath).constructed, false);
    } finally {
      if (savedAppPath === undefined) delete process.env.APP_PATH;
      else process.env.APP_PATH = savedAppPath;
      harness.removeDir(box.root);
    }
  });
}

function stateFileSymlinkChecks(suite) {
  suite.ok('stateFile rejects a symlink file and a symlinked parent that leave or hit the folder', function () {
    var box = sandbox('sf-link');
    try {
      fs.symlinkSync(path.join(box.outside, 'x.json'), path.join(box.data, 'link.json'));
      fs.symlinkSync(box.outside, path.join(box.data, 'dirlink'));
      fs.writeFileSync(path.join(box.data, 'real.json'), '{}');
      fs.symlinkSync(path.join(box.data, 'real.json'), path.join(box.data, 'inside-link.json'));
      expectRefused(box.data, 'link.json');
      expectRefused(box.data, 'dirlink/x.json');
      expectRefused(box.data, 'inside-link.json');
      assert.deepStrictEqual(fs.readdirSync(box.outside), []);
    } finally {
      harness.removeDir(box.root);
    }
  });

  suite.ok('stateFile accepts a data folder that is itself a symlink', function () {
    var box = sandbox('sf-rootlink');
    var viaLink = path.join(box.root, 'via-link');
    try {
      fs.symlinkSync(box.data, viaLink);
      expectAccepted(viaLink, undefined, path.join(viaLink, 'pairing-state.json'));
    } finally {
      harness.removeDir(box.root);
    }
  });
}

function wiringChecks(suite) {
  suite.ok('bootstrap lazy-loads KEM, never listens, never reads lan-devices.json', function () {
    var src = fs.readFileSync(BOOTSTRAP, 'utf8');
    var header = src.split('function parseVersion')[0];
    assert.strictEqual(header.indexOf("require('./mlkem768')"), -1);
    assert.ok(src.indexOf("require('./mlkem768')") !== -1);
    assert.strictEqual(src.indexOf("require('../mlkem.cjs')"), -1);
    assert.ok(src.indexOf("require('./hosts')") !== -1);
    assert.strictEqual(header.indexOf("require('./hosts')"), -1);
    assert.ok(src.indexOf('hosts.pairingOptions') !== -1);
    assert.strictEqual(src.indexOf('.listen('), -1);
    assert.strictEqual(src.indexOf('openWindow'), -1);
    assert.strictEqual(src.indexOf('lan-devices.json'), -1);
    assert.strictEqual(src.indexOf('createServer'), -1);
    assert.ok(src.indexOf('{P_id, D_id, suite, paired_at}') !== -1);
    assert.ok(src.indexOf('Node 16') !== -1);
  });

  suite.ok('launch.js dispatches /pair through the bootstrapped handler', function () {
    var src = fs.readFileSync(LAUNCH, 'utf8');
    var appAt = src.indexOf('process.env.APP_PATH');
    var bootAt = src.indexOf("require('./pairing/bootstrap')");
    assert.ok(appAt !== -1);
    assert.ok(bootAt !== -1);
    assert.ok(appAt < bootAt);
    var dispatchAt = src.indexOf("if (urlPath === '/pair') return dispatchPair(req, res);");
    assert.ok(dispatchAt !== -1);
    assert.ok(dispatchAt > bootAt);
    assert.ok(src.indexOf("urlPath === '/__tweaks/pair'") !== -1);
  });

  suite.ok('official Node 16.20.2 --check of bootstrap.js and launch.js', function () {
    assert.strictEqual(fs.existsSync(NODE16), true, 'official Node 16.20.2 binary');
    var boot = spawnNode(NODE16, ['--check', BOOTSTRAP], path.join(__dirname, '..'));
    assert.strictEqual(boot.status, 0, boot.stderr);
    var launch = spawnNode(NODE16, ['--check', LAUNCH], path.join(__dirname, '..', '..'));
    assert.strictEqual(launch.status, 0, launch.stderr);
  });

  suite.ok('Node 12 syntax: no optional chaining or Object.hasOwn', function () {
    var code = fs.readFileSync(BOOTSTRAP, 'utf8');
    assert.strictEqual(code.indexOf('?.'), -1);
    assert.strictEqual(code.indexOf('??'), -1);
    assert.strictEqual(code.indexOf('Object.hasOwn'), -1);
    assert.strictEqual(code.indexOf('123n'), -1);
    assert.strictEqual(/BigInt/.test(code), false);
  });
}

function run() {
  var suite = harness.makeSuite('pairing runtime floor and singleton');
  floorChecks(suite);
  node12SpawnChecks(suite);
  singletonChecks(suite);
  handlerAndLockChecks(suite);
  stateFileValueChecks(suite);
  stateFileSymlinkChecks(suite);
  wiringChecks(suite);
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
