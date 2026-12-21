'use strict';

var assert = require('assert');
var admission = require('../admission');
var harness = require('./support/harness');

function makeReq(overrides) {
  var base = {
    method: 'POST',
    host: 'device.local:8080',
    origin: 'http://device.local:8080',
    contentType: 'application/octet-stream',
    body: Buffer.alloc(10)
  };
  Object.keys(overrides || {}).forEach(function (key) { base[key] = overrides[key]; });
  return base;
}

function check(overrides, hosts) {
  return admission.checkRequest(makeReq(overrides), { allowedHosts: hosts });
}

function honestChecks(suite, hosts) {
  suite.ok('the honest page is admitted', function () {
    assert.strictEqual(check({}, hosts), null);
  });

  suite.ok('a native client may omit Origin', function () {
    assert.strictEqual(check({ origin: undefined }, hosts), null);
  });
}

function hostOriginChecks(suite, hosts) {
  suite.ok('a foreign Host is refused with 421 (rebinding)', function () {
    var result = check({ host: 'evil.example:8080', origin: 'http://evil.example:8080' }, hosts);
    assert.strictEqual(result.status, 421);
    assert.strictEqual(result.error, 'host');
  });

  suite.ok('an empty Host allowlist is refused with 421', function () {
    var empty = admission.checkRequest(makeReq({}), { allowedHosts: [] });
    assert.strictEqual(empty.status, 421);
    assert.strictEqual(empty.error, 'host');
    var missing = admission.checkRequest(makeReq({}), {});
    assert.strictEqual(missing.status, 421);
    assert.strictEqual(missing.error, 'host');
  });

  suite.ok('a foreign Origin is refused with 403', function () {
    var result = check({ origin: 'http://evil.example' }, hosts);
    assert.strictEqual(result.status, 403);
    assert.strictEqual(result.error, 'origin');
  });
}

function methodBodyChecks(suite, hosts) {
  suite.ok('OPTIONS is 405 (no CORS preflight)', function () {
    assert.strictEqual(check({ method: 'OPTIONS' }, hosts).status, 405);
  });

  suite.ok('a non-octet-stream body is refused with 415', function () {
    assert.strictEqual(check({ contentType: 'text/plain' }, hosts).status, 415);
  });

  suite.ok('bodies over 4096 bytes are refused with 413', function () {
    assert.strictEqual(check({ body: Buffer.alloc(4097) }, hosts).status, 413);
    assert.strictEqual(check({ body: Buffer.alloc(4096) }, hosts), null);
  });
}

function headerSecretChecks(suite) {
  suite.ok('responses never carry CORS headers', function () {
    var headers = admission.securityHeaders();
    assert.strictEqual(headers['Access-Control-Allow-Origin'], undefined);
    assert.strictEqual(headers['X-Frame-Options'], 'DENY');
    assert(headers['Content-Security-Policy'].indexOf('frame-ancestors') !== -1);
  });

  suite.ok('secret comparison is length safe', function () {
    assert.strictEqual(admission.sameSecret(Buffer.from('abcd'), Buffer.from('abcd')), true);
    assert.strictEqual(admission.sameSecret(Buffer.from('abcd'), Buffer.from('abce')), false);
    assert.strictEqual(admission.sameSecret(Buffer.from('abcd'), Buffer.from('abc')), false);
    assert.strictEqual(admission.sameSecret(null, Buffer.from('abc')), false);
  });
}

function run() {
  var suite = harness.makeSuite('request admission');
  var hosts = ['device.local:8080', '192.168.1.20:8080'];
  honestChecks(suite, hosts);
  hostOriginChecks(suite, hosts);
  methodBodyChecks(suite, hosts);
  headerSecretChecks(suite);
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
