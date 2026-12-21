'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var hosts = require('../hosts');
var admission = require('../admission');
var hostNames = require('../../lan-pair-host');
var harness = require('./support/harness');

var HOSTS_PATH = path.join(__dirname, '..', 'hosts.js');
var PORT = 8080;
var LOOPBACK = '127.0.0.1:' + PORT;

function postReq(host) {
  return {
    method: 'POST',
    host: host,
    origin: 'http://' + host,
    contentType: 'application/octet-stream',
    body: Buffer.alloc(10)
  };
}

function admit(host, allowed) {
  return admission.checkRequest(postReq(host), { allowedHosts: allowed });
}

function loopbackChecks(suite) {
  suite.ok('bindLan false is loopback Host:port only', function () {
    var list = hosts.buildAllowedHosts({
      port: PORT,
      bindLan: false,
      extraNames: ['tv.local'],
      addresses: [{ address: '192.168.1.20' }]
    });
    assert.deepStrictEqual(list, hosts.loopbackHosts(PORT));
    assert.strictEqual(list.indexOf('tv.local:' + PORT), -1);
    assert.strictEqual(list.indexOf('192.168.1.20:' + PORT), -1);
  });

  suite.ok('a loopback Host is admitted', function () {
    var list = hosts.buildAllowedHosts({ port: PORT, bindLan: false });
    assert.strictEqual(admit(LOOPBACK, list), null);
    assert.strictEqual(admit('localhost:' + PORT, list), null);
    assert.strictEqual(admit('[::1]:' + PORT, list), null);
  });
}

function denyChecks(suite) {
  suite.ok('an unknown Host is refused with 421', function () {
    var list = hosts.buildAllowedHosts({ port: PORT, bindLan: false });
    var result = admit('evil.example:' + PORT, list);
    assert.strictEqual(result.status, 421);
    assert.strictEqual(result.error, 'host');
  });

  suite.ok('an empty Host allowlist is refused with 421', function () {
    var empty = admit(LOOPBACK, []);
    assert.strictEqual(empty.status, 421);
    assert.strictEqual(empty.error, 'host');
    var missingPort = hosts.buildAllowedHosts({});
    assert.deepStrictEqual(missingPort, []);
    var denied = admit(LOOPBACK, missingPort);
    assert.strictEqual(denied.status, 421);
    assert.strictEqual(denied.error, 'host');
  });
}

function bindLanChecks(suite) {
  suite.ok('bindLan true adds extra names and LAN addresses', function () {
    var list = hosts.buildAllowedHosts({
      port: PORT,
      bindLan: true,
      extraNames: ['tv.local'],
      addresses: [{ address: '192.168.1.20' }, { address: 'fd12:3456::1' }]
    });
    assert.notStrictEqual(list.indexOf(LOOPBACK), -1);
    assert.notStrictEqual(list.indexOf('tv.local:' + PORT), -1);
    assert.notStrictEqual(list.indexOf('192.168.1.20:' + PORT), -1);
    assert.notStrictEqual(list.indexOf('[fd12:3456::1]:' + PORT), -1);
    assert.strictEqual(admit('tv.local:' + PORT, list), null);
  });

  suite.ok('live extra names come from lan-pair-host when bindLan is on', function () {
    var names = hostNames.localHostNames();
    var list = hosts.buildAllowedHosts({ port: PORT, bindLan: true, addresses: [] });
    names.forEach(function (name) {
      var host = String(name).toLowerCase() + ':' + PORT;
      var req = { socket: { remoteAddress: '192.168.0.2' } };
      if (hostNames.extraHostOk(req, host, true)) {
        assert.notStrictEqual(list.indexOf(host), -1, host);
      }
    });
  });
}

function wiringChecks(suite) {
  suite.ok('pairingOptions and applyToService set PairingService allowedHosts', function () {
    var options = hosts.pairingOptions({ port: PORT, bindLan: false, store: true, kem: true });
    assert.deepStrictEqual(options.allowedHosts, hosts.loopbackHosts(PORT));
    assert.strictEqual(options.store, true);
    var service = { allowedHosts: [] };
    hosts.applyToService(service, { port: PORT, bindLan: false });
    assert.deepStrictEqual(service.allowedHosts, hosts.loopbackHosts(PORT));
  });

  suite.ok('extraHostOk for /__tweaks is unchanged', function () {
    var loopbackReq = { socket: { remoteAddress: '127.0.0.1' } };
    assert.strictEqual(hostNames.extraHostOk(loopbackReq, LOOPBACK, false), true);
    var lanReq = { socket: { remoteAddress: '192.168.0.2' } };
    assert.strictEqual(hostNames.extraHostOk(lanReq, LOOPBACK, false), false);
  });
}

function guardChecks(suite) {
  suite.ok('hosts.js opens no HTTP listener', function () {
    var code = fs.readFileSync(HOSTS_PATH, 'utf8');
    assert.strictEqual(code.indexOf('createServer'), -1);
    assert.strictEqual(code.indexOf('.listen('), -1);
  });

  suite.ok('Node 12 syntax: no optional chaining or Object.hasOwn', function () {
    var code = fs.readFileSync(HOSTS_PATH, 'utf8');
    assert.strictEqual(code.indexOf('?.'), -1);
    assert.strictEqual(code.indexOf('??'), -1);
    assert.strictEqual(code.indexOf('Object.hasOwn'), -1);
    assert.strictEqual(code.indexOf('123n'), -1);
    assert.strictEqual(/BigInt/.test(code), false);
  });
}

function run() {
  var suite = harness.makeSuite('pairing host allowlist');
  loopbackChecks(suite);
  denyChecks(suite);
  bindLanChecks(suite);
  wiringChecks(suite);
  guardChecks(suite);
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
