'use strict';

// Checks the Settings rows for servers.bindLan and servers.bindHost: the rows exist on a loopback page
// only, network access is Off by default and needs a second OK after the warning, the address row only
// offers valid literals, the rows show the address the service ACTUALLY bound (from /__tweaks/status) and
// mark a differing saved choice "restart needed", saved choices win over tweaks.json and reach the
// service route, and the service still refuses what the page would never send. Node 12 compatible; no
// socket is opened. Child modes: `serve <json body>`, `status`, `bound`.

var assert = require('assert');
var cp = require('child_process');
var events = require('events');
var fs = require('fs');
var os = require('os');
var path = require('path');
var vm = require('vm');
var bindHost = require('../bind-host');
var harness = require('../pairing/test/support/harness');
var fake = require('./support/fake-page');

var SERVICE = path.join(__dirname, '..');
var LAN = 'settings.servers.bindLan';
var HOST = 'settings.servers.bindHost';
var DEFAULTS = JSON.parse(fs.readFileSync(path.join(SERVICE, 'tweaks.json'), 'utf8'));

function tweaksWith(servers) {
  var copy = JSON.parse(JSON.stringify(DEFAULTS));
  Object.assign(copy.servers, servers || {});
  return copy;
}

function open(servers, extra) {
  return fake.openSettings(Object.assign({ tweaks: tweaksWith(servers) }, extra || {}));
}

// The text the fake translator gives a key with parameters.
function said(key, params) {
  return key + ' ' + JSON.stringify(params);
}

function has(node, name) {
  return node.className.indexOf(name) !== -1;
}

function sequence(suite, cases) {
  return cases.reduce(function (chain, item) {
    return chain.then(function () { return suite.okAsync(item[0], item[1]); });
  }, Promise.resolve());
}

function rowChecks(suite) {
  return sequence(suite, [
    ['both rows exist with their defaults: network access Off in the good colour, listening on loopback', function () {
      return open().then(function (page) {
        var lan = fake.row(page, LAN);
        assert.ok(lan && fake.row(page, HOST), 'rows exist');
        assert.strictEqual(lan.value.textContent, 'choice.off');
        assert.ok(has(lan.value, 'twk-good'), 'Off is the safe, good colour');
        assert.strictEqual(fake.row(page, HOST).value.textContent, said('settings.bind.chosen', { now: '127.0.0.1', chosen: '0.0.0.0' }));
      });
    }],
    ['without any servers section the rows still start Off', function () {
      return fake.openSettings({ tweaks: {} }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN).value.textContent, 'choice.off');
        assert.strictEqual(page.window.STREMIO_TWEAKS.servers.bindLan, false);
      });
    }],
    ['a LAN page does not get the rows', function () {
      return open({}, { hostname: '192.168.1.40' }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN), null);
        assert.strictEqual(fake.row(page, HOST), null);
        assert.ok(fake.row(page, 'settings.servers.secure'), 'other network rows stay');
      });
    }]
  ]);
}

function confirmChecks(suite) {
  return sequence(suite, [
    ['the first OK shows the warning and changes nothing', function () {
      return open().then(function (page) {
        fake.press(page, LAN);
        assert.strictEqual(page.notices.length, 1);
        assert.deepStrictEqual(page.notices[0], { text: 'settings.servers.bindLan.warn', ms: 8000 });
        assert.deepStrictEqual(fake.savedOverrides(page), {});
        assert.strictEqual(page.sent, 0);
      });
    }]
  ]);
}

function confirmSaveChecks(suite) {
  return sequence(suite, [
    ['a second OK inside the window saves On, tells the service and, once the service reports a restart is needed, says so', function () {
      var service = { next: '127.0.0.1', restartNeeded: false };
      return open({}, { status: function () { return { bound: '127.0.0.1', bindChoice: service }; } }).then(function (page) {
        fake.press(page, LAN);
        page.now += 3000;
        var lan = fake.press(page, LAN);
        assert.strictEqual(fake.savedOverrides(page)['servers.bindLan'], true);
        assert.strictEqual(page.window.STREMIO_TWEAKS.servers.bindLan, true);
        assert.strictEqual(page.sent, 1);
        service.next = '0.0.0.0';
        service.restartNeeded = true;
        return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
          assert.strictEqual(lan.value.textContent, said('settings.bind.pending', { now: 'choice.off', next: 'choice.on' }));
          assert.ok(has(lan.value, 'twk-good'), 'the service is still on loopback, so the row is not red');
          assert.deepStrictEqual(page.notices[page.notices.length - 1], { text: said('settings.bind.saved', { host: '127.0.0.1' }), ms: 8000 });
        });
      });
    }]
  ]);
}

function confirmWindowChecks(suite) {
  return sequence(suite, [
    ['a second OK after the window only warns again', function () {
      return open().then(function (page) {
        fake.press(page, LAN);
        page.now += 8001;
        fake.press(page, LAN);
        assert.deepStrictEqual(fake.savedOverrides(page), {});
        assert.strictEqual(page.notices.length, 2);
        page.now += 100;
        fake.press(page, LAN);
        assert.strictEqual(fake.savedOverrides(page)['servers.bindLan'], true);
      });
    }],
    ['LAN chosen then reverted: Off needs one OK, saves false and no restart is left pending', function () {
      return open().then(function (page) {
        fake.press(page, LAN);
        fake.press(page, LAN);
        var before = page.notices.length;
        var lan = fake.press(page, LAN);
        assert.strictEqual(page.notices.length, before, 'no warning and no restart notice when turning Off');
        assert.strictEqual(fake.savedOverrides(page)['servers.bindLan'], false);
        assert.strictEqual(lan.value.textContent, 'choice.off');
      });
    }],
    ['a stored value that is not a boolean shows Off', function () {
      return Promise.all([open({ bindLan: 'true' }), open({ bindLan: 1 })]).then(function (pages) {
        pages.forEach(function (page) { assert.strictEqual(fake.row(page, LAN).value.textContent, 'choice.off'); });
      });
    }]
  ]);
}

function actualChecks(suite) {
  return sequence(suite, [
    ['the rows read the service flag, not the page choice: stored On but still bound to loopback', function () {
      var status = { bound: '127.0.0.1', bindChoice: { next: '0.0.0.0', restartNeeded: true } };
      return open({ bindLan: true }, { status: status }).then(function (page) {
        var lan = fake.row(page, LAN);
        assert.strictEqual(lan.value.textContent, said('settings.bind.pending', { now: 'choice.off', next: 'choice.on' }));
        assert.ok(has(lan.value, 'twk-good'));
        assert.strictEqual(fake.row(page, HOST).value.textContent, said('settings.bind.pending', { now: '127.0.0.1', next: '0.0.0.0' }));
      });
    }],
    ['without the flag a saved choice is not called pending, even when it differs from the bound address', function () {
      return open({ bindLan: true }, { status: { bound: '127.0.0.1' } }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN).value.textContent, 'choice.off');
      });
    }],
    ['bound to 0.0.0.0 while the stored choice is Off: shown On in the warning colour, restart needed for Off', function () {
      var status = { bound: '0.0.0.0', bindChoice: { next: '127.0.0.1', restartNeeded: true } };
      return open({}, { status: status }).then(function (page) {
        var lan = fake.row(page, LAN);
        assert.strictEqual(lan.value.textContent, said('settings.bind.pending', { now: 'choice.on', next: 'choice.off' }));
        assert.ok(has(lan.value, 'twk-bad'));
      });
    }],
    ['bound to 0.0.0.0 and saved On with 0.0.0.0: On, warning colour, nothing pending', function () {
      return open({ bindLan: true }, { status: { bound: '0.0.0.0', bindChoice: { next: '0.0.0.0', restartNeeded: false } } }).then(function (page) {
        var lan = fake.row(page, LAN);
        assert.strictEqual(lan.value.textContent, 'choice.on');
        assert.ok(has(lan.value, 'twk-bad'));
        assert.strictEqual(fake.row(page, HOST).value.textContent, '0.0.0.0');
      });
    }],
    ['loopback aliases count as the same address (coreUrl localhost, bound 127.0.0.1)', function () {
      return open({ coreUrl: 'http://localhost:8080/' }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN).value.textContent, 'choice.off');
      });
    }]
  ]);
}

function unknownChecks(suite) {
  return sequence(suite, [
    ['an unreachable service marks both rows as unknown and keeps the stored value visible', function () {
      return open({}, { status: null }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN).value.textContent, said('settings.bind.unknown', { value: 'choice.off' }));
        assert.strictEqual(fake.row(page, HOST).value.textContent, said('settings.bind.unknown', { value: '0.0.0.0' }));
      });
    }],
    ['a status answer without a bound address counts as unknown', function () {
      return open({}, { status: { upstream: 'x' } }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN).value.textContent, said('settings.bind.unknown', { value: 'choice.off' }));
      });
    }]
  ]);
}

function hostChecks(suite) {
  return sequence(suite, [
    ['OK cycles the address through valid literals only and saves each one', function () {
      return open().then(function (page) {
        var saved = [];
        for (var i = 0; i < 3; i++) {
          fake.press(page, HOST);
          saved.push(fake.savedOverrides(page)['servers.bindHost']);
        }
        assert.deepStrictEqual(saved, ['127.0.0.1', '0.0.0.0', '127.0.0.1']);
        saved.forEach(function (v) { assert.strictEqual(bindHost.validBindHost(v), true, v); });
        assert.strictEqual(page.sent, 3);
      });
    }],
    ['a change the service will apply after a restart says where it listens now', function () {
      var status = { bound: '0.0.0.0', bindChoice: { next: '127.0.0.1', restartNeeded: true } };
      return open({ bindLan: true }, { status: status }).then(function (page) {
        fake.press(page, HOST);
        return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
          assert.strictEqual(page.notices.length, 1);
          assert.deepStrictEqual(page.notices[0].text, said('settings.bind.saved', { host: '0.0.0.0' }));
        });
      });
    }]
  ]);
}

function hostNoticeChecks(suite) {
  return sequence(suite, [
    ['a choice the service did not keep for its next start is said plainly with what it will use', function () {
      var status = { bound: '127.0.0.1', bindChoice: { next: '127.0.0.1', restartNeeded: false } };
      return open({ bindLan: true, bindHostChoices: ['0.0.0.0', '10.0.0.5'] }, { status: status }).then(function (page) {
        fake.press(page, HOST);
        return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
          assert.strictEqual(page.notices.length, 1);
          assert.deepStrictEqual(page.notices[0].text, said('settings.bind.notstored', { next: '127.0.0.1' }));
        });
      });
    }],
    ['a change with nothing to restart stays silent', function () {
      return open().then(function (page) {
        fake.press(page, HOST);
        return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
          assert.strictEqual(page.notices.length, 0);
        });
      });
    }]
  ]);
}

function hostListChecks(suite) {
  return sequence(suite, [
    ['invalid entries of the choice list are dropped; an empty list falls back to the defaults', function () {
      var junk = ['localhost', '', 'example.com', '1.2.3', '256.1.1.1', '010.0.0.1', '::', 12, null, '10.0.0.5'];
      return open({ bindHostChoices: junk }).then(function (page) {
        assert.deepStrictEqual(JSON.parse(JSON.stringify(page.window.__twkSettingsNet.hostOptions())), ['10.0.0.5', '0.0.0.0']);
        fake.press(page, HOST);
        assert.strictEqual(fake.savedOverrides(page)['servers.bindHost'], '10.0.0.5');
        return open({ bindHostChoices: ['nope', ''] });
      }).then(function (page) {
        assert.deepStrictEqual(JSON.parse(JSON.stringify(page.window.__twkSettingsNet.hostOptions())), ['0.0.0.0', '127.0.0.1']);
      });
    }],
    ['a configured valid address stays selectable; an invalid or empty one becomes loopback', function () {
      return open({ bindHost: '192.168.1.20' }).then(function (page) {
        assert.ok(fake.row(page, HOST).value.textContent.indexOf('192.168.1.20') !== -1);
        return open({ bindHost: 'lan.example' });
      }).then(function (page) {
        assert.strictEqual(fake.row(page, HOST).value.textContent, '127.0.0.1');
        return open({ bindHost: '' });
      }).then(function (page) {
        assert.strictEqual(fake.row(page, HOST).value.textContent, '127.0.0.1');
      });
    }]
  ]);
}

function settle() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function reopenChecks(suite) {
  return sequence(suite, [
    ['closing and reopening the panel drops the armed first OK: the next OK warns again and enables nothing', function () {
      return open().then(function (page) {
        fake.press(page, LAN);
        assert.strictEqual(page.notices.length, 1);
        page.window.__stremioSettings.toggle();
        return Promise.resolve(page.window.__stremioSettings.toggle()).then(settle).then(function () {
          page.now += 1000;
          fake.press(page, LAN);
          assert.strictEqual(page.notices.length, 2, 'the warning is shown again');
          assert.strictEqual(page.notices[1].text, 'settings.servers.bindLan.warn');
          assert.deepStrictEqual(fake.savedOverrides(page), {});
          assert.strictEqual(page.sent, 0);
          fake.press(page, LAN);
          assert.strictEqual(fake.savedOverrides(page)['servers.bindLan'], true, 'a second OK in the same opening still confirms');
        });
      });
    }],
    ['a service that did not say where it listens gets a notice that says so, never a placeholder or a question mark', function () {
      var status = { bindChoice: { next: '0.0.0.0', restartNeeded: true } };
      return open({}, { status: status }).then(function (page) {
        fake.press(page, LAN);
        fake.press(page, LAN);
        return settle().then(function () {
          var last = page.notices[page.notices.length - 1].text;
          assert.strictEqual(last, 'settings.bind.savedUnknown');
          assert.ok(!/[?{]/.test(last));
        });
      });
    }]
  ]);
}

function tunableChecks(suite) {
  return sequence(suite, [
    ['the confirm window has its own row in the network group, cycles its choices and sets the window the warning uses', function () {
      return open().then(function (page) {
        var item = fake.row(page, 'settings.settings.bindConfirmMs');
        assert.ok(item, 'row exists');
        assert.strictEqual(item.value.textContent, 'choice.confirmMs.8000');
        fake.press(page, 'settings.settings.bindConfirmMs');
        assert.strictEqual(fake.savedOverrides(page)['settings.bindConfirmMs'], 15000);
        assert.strictEqual(page.window.STREMIO_TWEAKS.settings.bindConfirmMs, 15000);
        assert.strictEqual(item.value.textContent, 'choice.confirmMs.15000');
        fake.press(page, LAN);
        assert.deepStrictEqual(page.notices[0], { text: 'settings.servers.bindLan.warn', ms: 15000 });
      });
    }],
    ['without the network module the panel still opens: the bind rows are left out and the other rows work', function () {
      return open({}, { files: ['webos-settings.js'] }).then(function (page) {
        assert.strictEqual(fake.row(page, LAN), null);
        assert.strictEqual(fake.row(page, HOST), null);
        var secure = fake.row(page, 'settings.servers.secure');
        assert.ok(secure && fake.row(page, 'settings.settings.bindConfirmMs'));
        assert.strictEqual(secure.value.textContent, 'choice.on');
        fake.press(page, 'settings.servers.secure');
        assert.strictEqual(fake.savedOverrides(page)['servers.secure'], false);
        assert.strictEqual(fake.row(page, 'settings.servers.secure').value.textContent, 'choice.off');
        page.window.__stremioSettings.toggle();
        assert.deepStrictEqual(fake.savedOverrides(page), { 'servers.secure': false });
      });
    }]
  ]);
}

// The inline script of index.html: applies the saved choices over tweaks.json and posts the switches.
function runIndexScript(saved) {
  var html = fs.readFileSync(path.join(SERVICE, 'index.html'), 'utf8');
  var source = /<script>\s*(window\.STREMIO_TWEAKS = [\s\S]*?)<\/script>/.exec(html)[1];
  var posts = [];
  function Xhr() { this.status = 0; this.readyState = 0; }
  Xhr.prototype.open = function (method) { this.method = method; };
  Xhr.prototype.setRequestHeader = function () {};
  Xhr.prototype.send = function (body) {
    if (this.method === 'GET') { this.status = 200; this.responseText = fs.readFileSync(path.join(SERVICE, 'tweaks.json'), 'utf8'); } else posts.push(JSON.parse(body));
  };
  var win = {};
  vm.runInContext(source, vm.createContext({
    window: win, XMLHttpRequest: Xhr, JSON: JSON, Object: Object, location: { hostname: '127.0.0.1' }, localStorage: fake.makeStorage(saved ? { 'twk.overrides': JSON.stringify(saved) } : {})
  }));
  return { tweaks: JSON.parse(JSON.stringify(win.STREMIO_TWEAKS)), posts: JSON.parse(JSON.stringify(posts)) };
}

function overrideChecks(suite) {
  suite.ok('without a saved choice the page leaves the bind keys to the service configuration', function () {
    var run = runIndexScript(null);
    assert.strictEqual(run.tweaks.servers.bindLan, false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(run.posts[0], 'servers.bindLan'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(run.posts[0], 'servers.bindHost'), false);
  });
  suite.ok('a saved choice wins over tweaks.json and is posted to the service', function () {
    var run = runIndexScript({ 'servers.bindLan': true, 'servers.bindHost': '192.168.1.20' });
    assert.strictEqual(DEFAULTS.servers.bindLan, false);
    assert.strictEqual(run.tweaks.servers.bindLan, true);
    assert.strictEqual(run.tweaks.servers.bindHost, '192.168.1.20');
    assert.strictEqual(run.posts[0]['servers.bindLan'], true);
    assert.strictEqual(run.posts[0]['servers.bindHost'], '192.168.1.20');
  });
  suite.ok('a saved On is posted with the confirmation marker; Off and an unsaved choice carry none', function () {
    assert.strictEqual(runIndexScript({ 'servers.bindLan': true }).posts[0]['servers.bindLanConfirmed'], true);
    assert.strictEqual(runIndexScript({ 'servers.bindLan': false }).posts[0]['servers.bindLanConfirmed'], undefined);
    assert.strictEqual(runIndexScript(null).posts[0]['servers.bindLanConfirmed'], undefined);
  });
}

function fakeRequest(body) {
  var req = new events.EventEmitter();
  req.method = 'POST';
  req.url = '/__tweaks/overrides';
  req.headers = { host: '127.0.0.1:8080' };
  req.socket = { remoteAddress: '127.0.0.1' };
  req.setTimeout = function () {};
  req.pause = function () {};
  req.destroy = function () {};
  setImmediate(function () { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
  return req;
}

function runServe() {
  var control = require('../control');
  var state = require('../state');
  var res = { headersSent: false, writeHead: function () {}, end: function (text) {
    var servers = state.tweaks.servers;
    console.log(JSON.stringify({ refused: JSON.parse(text).refused, bindLan: servers.bindLan, bindHost: servers.bindHost, boundHost: state.boundHost }));
    process.exit(0);
  } };
  control.serveOverrides(fakeRequest(JSON.parse(process.argv[3])), res);
}

function runStatus() {
  var state = require('../state');
  state.boundHost = '0.0.0.0';
  var res = { writeHead: function () {}, end: function (text) {
    console.log(JSON.stringify({ bound: JSON.parse(text).bound }));
    process.exit(0);
  } };
  require('../diagnostics').serveStatus('/__tweaks/status', res);
}

function lastJson(text) {
  var lines = (text || '').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

// Every child process keeps its state files in its own temporary folder, never in the service folder
function child(args, env) {
  var data = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-rows-'));
  try {
    var out = cp.spawnSync(process.execPath, [__filename].concat(args), { env: Object.assign({}, process.env, { BOMBAFLIX_TWEAKS: '', APP_PATH: data }, env), encoding: 'utf8', timeout: 30000 });
    return { stdout: out.stdout || '', stderr: out.stderr || '' };
  } finally {
    fs.readdirSync(data).forEach(function (name) { fs.unlinkSync(path.join(data, name)); });
    fs.rmdirSync(data);
  }
}

function serve(body) {
  return lastJson(child(['serve', JSON.stringify(body)]).stdout);
}

function serviceChecks(suite) {
  suite.ok('the body the page posts is accepted by the service route and decides the listen host at start', function () {
    var answer = serve(runIndexScript({ 'servers.bindLan': true, 'servers.bindHost': '192.168.1.20' }).posts[0]);
    assert.deepStrictEqual([answer.refused, answer.bindLan, answer.bindHost], [[], true, '192.168.1.20']);
    assert.strictEqual(bindHost.listenHost(answer, '127.0.0.1'), '192.168.1.20');
  });
  suite.ok('BH-02: an accepted override never changes the address the listener reports as bound', function () {
    var answer = serve({ 'servers.bindLan': true, 'servers.bindHost': '0.0.0.0' });
    assert.deepStrictEqual(answer.refused, []);
    assert.strictEqual(answer.bindLan, true);
    assert.strictEqual(answer.boundHost, null, 'only the listen callback sets boundHost');
  });
  suite.ok('LAN chosen then reverted: the service state returns to loopback', function () {
    var on = serve({ 'servers.bindLan': true, 'servers.bindHost': '0.0.0.0' });
    assert.strictEqual(bindHost.listenHost(on, '127.0.0.1'), '0.0.0.0');
    var off = serve({ 'servers.bindLan': false });
    assert.strictEqual(bindHost.listenHost(off, '127.0.0.1'), '127.0.0.1');
  });
  suite.ok('values the page never offers are refused by the service and leave the host unchanged', function () {
    [['lan.example'], [''], [12], [null], ['010.0.0.1']].forEach(function (bad) {
      var answer = serve({ 'servers.bindHost': bad[0] });
      assert.deepStrictEqual(answer.refused, ['servers.bindHost'], JSON.stringify(bad[0]));
      assert.strictEqual(answer.bindHost, '0.0.0.0');
    });
  });
  suite.ok('a non-boolean bindLan from a tampered page never turns the listener LAN-wide', function () {
    ['true', 1, {}, null].forEach(function (bad) {
      assert.strictEqual(serve({ 'servers.bindLan': bad }).bindLan, false);
    });
  });
}

function removeTree(dir) {
  fs.readdirSync(dir).forEach(function (name) {
    var full = path.join(dir, name);
    if (fs.lstatSync(full).isDirectory()) removeTree(full);
    else fs.unlinkSync(full);
  });
  fs.rmdirSync(dir);
}

function boundChecks(suite) {
  suite.ok('/__tweaks/status carries the bound address', function () {
    assert.deepStrictEqual(lastJson(child(['status']).stdout), { bound: '0.0.0.0' });
  });
  suite.ok('the listen callback records the address the listener really took', function () {
    [[{ bindLan: true, bindHost: '192.168.1.20' }, '192.168.1.20'], [{ bindLan: false, bindHost: '0.0.0.0' }, '127.0.0.1']].forEach(function (item) {
      var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bind-rows-'));
      var file = path.join(dir, 'overlay.json');
      fs.writeFileSync(file, JSON.stringify({ servers: Object.assign({ coreUrl: 'http://127.0.0.1:18091/' }, item[0]) }));
      try {
        var stub = path.join(__dirname, 'support', 'listen-callback-stub.js');
        var out = child(['bound'], { BOMBAFLIX_TWEAKS: file, APP_PATH: dir, NODE_OPTIONS: '--require "' + stub + '"' });
        var line = out.stdout.split('\n').filter(function (l) { return l.indexOf('BOUND ') === 0; })[0];
        assert.ok(line, 'no BOUND line: ' + out.stderr.slice(0, 300));
        assert.strictEqual(JSON.parse(line.slice(6)), item[1]);
      } finally {
        removeTree(dir);
      }
    });
  });
}

function textChecks(suite) {
  suite.ok('both dictionaries carry the row labels, the warning and the restart texts', function () {
    ['webos-i18n.js', 'webos-i18n-pt.js'].forEach(function (name) {
      var text = fs.readFileSync(path.join(SERVICE, name), 'utf8');
      ['settings.servers.bindLan', 'settings.servers.bindHost', 'settings.servers.bindLan.warn', 'settings.bind.pending',
        'settings.bind.unknown', 'settings.bind.chosen', 'settings.bind.saved', 'settings.bind.savedUnknown', 'settings.bind.notstored',
        'settings.settings.bindConfirmMs', 'choice.confirmMs.4000', 'choice.confirmMs.8000', 'choice.confirmMs.15000', 'choice.confirmMs.30000'].forEach(function (key) {
        assert.ok(text.indexOf("'" + key + "'") !== -1, name + ' lacks ' + key);
      });
    });
  });
  suite.ok('the new tunables have defaults in tweaks.json and the service default stays loopback-safe', function () {
    assert.deepStrictEqual(DEFAULTS.servers.bindHostChoices, ['0.0.0.0', '127.0.0.1']);
    assert.strictEqual(DEFAULTS.settings.bindConfirmMs, 8000);
    assert.strictEqual(DEFAULTS.servers.bindLan, false);
    DEFAULTS.servers.bindHostChoices.forEach(function (v) { assert.strictEqual(bindHost.validBindHost(v), true); });
  });
  suite.ok('the page module is listed in index.html before webos-settings.js and in the Makefile', function () {
    var html = fs.readFileSync(path.join(SERVICE, 'index.html'), 'utf8');
    assert.ok(html.indexOf('webos-settings-network.js') !== -1 && html.indexOf('webos-settings-network.js') < html.indexOf('webos-settings.js'));
    assert.ok(/webos-settings-network\.js webos-settings\.js/.test(fs.readFileSync(path.join(SERVICE, '..', 'Makefile'), 'utf8')));
  });
}

function main() {
  var mode = process.argv[2];
  if (mode === 'serve') return runServe();
  if (mode === 'status') return runStatus();
  if (mode === 'bound') return require('../launch');
  var suite = harness.makeSuite('settings bind rows');
  [rowChecks, confirmChecks, confirmSaveChecks, confirmWindowChecks, actualChecks, unknownChecks, hostChecks, hostNoticeChecks, hostListChecks, reopenChecks, tunableChecks].reduce(function (chain, group) {
    return chain.then(function () { return group(suite); });
  }, Promise.resolve()).then(function () {
    overrideChecks(suite);
    serviceChecks(suite);
    boundChecks(suite);
    textChecks(suite);
    var sum = suite.summary();
    console.log(sum.passed + ' passed, ' + sum.failed + ' failed');
    process.exit(sum.failed ? 1 : 0);
  });
}

main();
