'use strict';

var path = require('path');
var StateStore = require('../../state-store').StateStore;
var PairingService = require('../../service').PairingService;
var PairingHttp = require('../../http').PairingHttp;
var toyKem = require('./toy-kem');
var harness = require('./harness');
var client = require('./http-client');
var Phone = require('./phone').Phone;

function withHttp(fn, options) {
  options = options || {};
  var dir = harness.tmpDir('http');
  var nowFn = options.now || Date.now;
  var store = new StateStore({
    file: path.join(dir, 'pairing-state.json'),
    now: nowFn
  }).open();
  var serviceOpts = {
    store: store,
    kem: toyKem,
    now: nowFn,
    allowedHosts: []
  };
  if (options.approvalMs !== undefined) serviceOpts.approvalMs = options.approvalMs;
  var service = new PairingService(serviceOpts);
  var server = new PairingHttp({
    service: service,
    host: '127.0.0.1',
    port: 0,
    holdMs: options.holdMs
  });
  function cleanup() {
    return server.close().then(function () {
      store.close();
      harness.removeDir(dir);
    }, function () {
      store.close();
      harness.removeDir(dir);
    });
  }
  return server.listen().then(function (addr) {
    service.allowedHosts.push(addr.address + ':' + addr.port);
    return fn(server, service, addr);
  }).then(function (value) {
    return cleanup().then(function () { return value; });
  }, function (err) {
    return cleanup().then(function () { throw err; });
  });
}

function offerHeaders(token) {
  return { 'X-Pair-Offer': token.toString('hex') };
}

function sessionHeaders(sessionId) {
  return { 'X-Pair-Session': sessionId };
}

function startHttp(service, addr, phone) {
  return service.openWindow().then(function (window) {
    return client.post(addr, {
      headers: offerHeaders(window.token),
      body: phone.m1()
    }).then(function (res) {
      if (res.status === 200) phone.receiveM2(res.body);
      return {
        window: window,
        response: res,
        sessionId: res.headers['x-pair-session']
      };
    });
  });
}

function postSession(addr, sessionId, body) {
  return client.post(addr, { headers: sessionHeaders(sessionId), body: body });
}

function driveToM7(service, addr, phone) {
  var sessionId;
  return startHttp(service, addr, phone).then(function (started) {
    sessionId = started.sessionId;
    return postSession(addr, sessionId, phone.m3());
  }).then(function (m4) {
    phone.receiveM4(m4.body);
    return postSession(addr, sessionId, phone.m5());
  }).then(function (m6) {
    phone.receiveM6(m6.body);
    return postSession(addr, sessionId, phone.m7());
  }).then(function (m7res) {
    return { sessionId: sessionId, m7: m7res };
  });
}

function newPhone() {
  return new Phone({ kem: toyKem });
}

module.exports = {
  withHttp: withHttp,
  offerHeaders: offerHeaders,
  sessionHeaders: sessionHeaders,
  startHttp: startHttp,
  postSession: postSession,
  driveToM7: driveToM7,
  newPhone: newPhone
};
