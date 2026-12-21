'use strict';

var assert = require('assert');
var harness = require('./support/harness');
var client = require('./support/http-client');
var fixture = require('./support/http-fixture');
var httpLib = require('../http');
var admission = require('../admission');

var withHttp = fixture.withHttp;

function noCors(res) {
  assert.strictEqual(client.hasCors(res), false);
}

function security(res) {
  assert.strictEqual(res.headers['x-frame-options'], 'DENY');
  assert(String(res.headers['content-security-policy']).indexOf("default-src 'self'") !== -1);
  assert(String(res.headers['content-security-policy']).indexOf('frame-ancestors') !== -1);
}

function getPage(suite) {
  return suite.okAsync('GET /pair serves the phone page with security headers and no CORS', function () {
    return withHttp(function (server, service, addr) {
      return client.get(addr, { path: '/pair?t=deadbeef' }).then(function (res) {
        assert.strictEqual(res.status, 200);
        assert(String(res.headers['content-type']).indexOf('text/html') !== -1);
        var html = res.body.toString('utf8');
        assert.strictEqual(html.indexOf('placeholder'), -1);
        assert(html.indexOf('Open Pair a phone on the device first.') !== -1);
        assert(html.indexOf('/pair?asset=js') !== -1);
        security(res);
        noCors(res);
        return client.get(addr, { path: '/pair?asset=js' });
      }).then(function (res) {
        assert.strictEqual(res.status, 200);
        assert(String(res.headers['content-type']).indexOf('javascript') !== -1);
        assert(res.body.toString('utf8').indexOf('PairPhoneBytes') !== -1);
        security(res);
        noCors(res);
      });
    });
  });
}

function getAdmission(suite) {
  return suite.okAsync('GET /pair refuses a foreign Host and Origin', function () {
    return withHttp(function (server, service, addr) {
      return client.get(addr, {
        headers: { Host: 'evil.example:8080', Origin: 'http://evil.example:8080' }
      }).then(function (res) {
        assert.strictEqual(res.status, 421);
        assert.strictEqual(client.errorCode(res), 'host');
        noCors(res);
        return client.get(addr, {
          headers: { Origin: 'http://evil.example' }
        });
      }).then(function (res) {
        assert.strictEqual(res.status, 403);
        assert.strictEqual(client.errorCode(res), 'origin');
      });
    });
  });
}

function optionsAndPath(suite) {
  return suite.okAsync('OPTIONS is 405, unknown paths are 404, neither sends CORS', function () {
    return withHttp(function (server, service, addr) {
      return client.exchange(addr, { method: 'OPTIONS' }).then(function (res) {
        assert.strictEqual(res.status, 405);
        assert.strictEqual(client.errorCode(res), 'method');
        security(res);
        noCors(res);
        return client.get(addr, { path: '/other' });
      }).then(function (res) {
        assert.strictEqual(res.status, 404);
        security(res);
        noCors(res);
      });
    });
  });
}

function trailingSlash(suite) {
  return suite.okAsync('/pair/ and /pair/?asset=js are 404 for GET and POST, never the page', function () {
    return withHttp(function (server, service, addr) {
      var paths = ['/pair/', '/pair/?asset=js', '/pair//', '/pair/x'];
      return paths.reduce(function (chain, urlPath) {
        return chain.then(function () {
          return client.get(addr, { path: urlPath });
        }).then(function (res) {
          assert.strictEqual(res.status, 404, 'GET ' + urlPath);
          assert.strictEqual(client.errorCode(res), 'not-found');
          assert.strictEqual(res.body.toString('utf8').indexOf('<html'), -1);
          security(res);
          noCors(res);
          return client.post(addr, { path: urlPath, body: Buffer.alloc(10) });
        }).then(function (res) {
          assert.strictEqual(res.status, 404, 'POST ' + urlPath);
        });
      }, Promise.resolve());
    });
  });
}

function postAdmission(suite) {
  return suite.okAsync('POST reuses admission: Host, Origin, type, 4096 cap', function () {
    return withHttp(function (server, service, addr) {
      var ten = Buffer.alloc(10);
      return client.post(addr, {
        headers: { Host: 'evil.example:8080', Origin: 'http://evil.example:8080' },
        body: ten
      }).then(function (res) {
        assert.strictEqual(res.status, 421);
        return client.post(addr, {
          headers: { Origin: 'http://evil.example' },
          body: ten
        });
      }).then(function (res) {
        assert.strictEqual(res.status, 403);
        return client.post(addr, {
          headers: { 'Content-Type': 'text/plain' },
          body: ten
        });
      }).then(function (res) {
        assert.strictEqual(res.status, 415);
        return client.post(addr, { body: Buffer.alloc(admission.MAX_BODY + 1) });
      }).then(function (res) {
        assert.strictEqual(res.status, 413);
        assert.strictEqual(client.errorCode(res), 'body-too-large');
        return client.post(addr, { body: Buffer.alloc(admission.MAX_BODY) });
      }).then(function (res) {
        assert.notStrictEqual(res.status, 413);
        noCors(res);
      });
    });
  });
}

function offerAndSession(suite) {
  return suite.okAsync('X-Pair-Offer on M1 and X-Pair-Session after M1', function () {
    return withHttp(function (server, service, addr) {
      var phone = fixture.newPhone();
      return client.post(addr, { body: phone.m1() }).then(function (res) {
        assert.strictEqual(res.status, 403);
        assert.strictEqual(client.errorCode(res), 'token');
        return fixture.startHttp(service, addr, phone);
      }).then(function (started) {
        assert.strictEqual(started.response.status, 200);
        assert(started.sessionId);
        assert.strictEqual(started.sessionId.length, 32);
        return client.post(addr, { body: phone.m3() });
      }).then(function (res) {
        assert.strictEqual(res.status, 403);
        assert.strictEqual(client.errorCode(res), 'token');
      });
    });
  });
}

function honestHeld(suite) {
  return suite.okAsync('honest POST flow: M7 is 202, held M8 returns M9', function () {
    return withHttp(function (server, service, addr) {
      var phone = fixture.newPhone();
      var sessionId;
      var held;
      return fixture.driveToM7(service, addr, phone).then(function (flow) {
        sessionId = flow.sessionId;
        assert.strictEqual(flow.m7.status, 202);
        held = fixture.postSession(addr, sessionId, phone.m8());
        return client.waitUntil(function () { return !!service.getApproval(); }, 1000);
      }).then(function () {
        return service.allow(service.getApproval().prompt);
      }).then(function () {
        return held;
      }).then(function (m9) {
        assert.strictEqual(m9.status, 200);
        phone.receiveM9(m9.body);
        return service.store.snapshot();
      }).then(function (state) {
        assert.strictEqual(state.paired.length, 1);
      });
    });
  });
}

function holdTimeout(suite) {
  return suite.okAsync('a held M8 is released within the hold cap', function () {
    return withHttp(function (server, service, addr) {
      var phone = fixture.newPhone();
      return fixture.driveToM7(service, addr, phone).then(function (flow) {
        return fixture.postSession(addr, flow.sessionId, phone.m8());
      }).then(function (res) {
        assert.strictEqual(res.status, 409);
        assert.strictEqual(client.errorCode(res), 'approval_timeout');
      });
    }, { holdMs: 120, approvalMs: 30 });
  });
}

function bindAndIdle(suite) {
  return suite.okAsync('the server binds 127.0.0.1 and sets a 190 s idle timeout', function () {
    return withHttp(function (server, service, addr) {
      assert.strictEqual(addr.address, '127.0.0.1');
      assert(addr.family === 'IPv4' || addr.family === 4);
      assert.strictEqual(server.server.timeout, httpLib.SOCKET_IDLE_MS);
      assert.strictEqual(httpLib.SOCKET_IDLE_MS, 190000);
      assert.strictEqual(httpLib.HOLD_MS, 60000);
    });
  });
}

function sequence(suite, steps) {
  var chain = Promise.resolve();
  steps.forEach(function (step) {
    chain = chain.then(function () { return step(suite); });
  });
  return chain;
}

function run() {
  var suite = harness.makeSuite('HTTP transport');
  return sequence(suite, [
    getPage,
    getAdmission,
    optionsAndPath,
    trailingSlash,
    postAdmission,
    offerAndSession,
    honestHeld,
    holdTimeout,
    bindAndIdle
  ]).then(function () {
    return suite.summary();
  });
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
