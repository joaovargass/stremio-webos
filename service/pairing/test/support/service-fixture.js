'use strict';

// Shared fixture for the device service tests: a real StateStore in a scratch
// directory, the toy KEM by default (pass options.kem for ML-KEM-768), a fake
// clock, and the request/flow helpers.

var path = require('path');
var StateStore = require('../../state-store').StateStore;
var PairingService = require('../../service').PairingService;
var toyKem = require('./toy-kem');
var harness = require('./harness');

var HOST = 'device.local:8080';
var ORIGIN = 'http://device.local:8080';

function makeClock(start) {
  var clock = { t: start };
  clock.now = function () { return clock.t; };
  clock.advance = function (ms) { clock.t += ms; };
  return clock;
}

function withService(fn, options) {
  options = options || {};
  var dir = harness.tmpDir('flow');
  var clock = makeClock(1000000);
  var store = new StateStore({ file: path.join(dir, 'pairing-state.json'), now: clock.now }).open();
  var service = new PairingService({
    store: store,
    kem: options.kem || toyKem,
    now: clock.now,
    allowedHosts: [HOST]
  });
  return Promise.resolve(fn(service, clock)).then(
    function (value) { store.close(); harness.removeDir(dir); return value; },
    function (err) { store.close(); harness.removeDir(dir); throw err; }
  );
}

function request(overrides) {
  var base = {
    method: 'POST',
    host: HOST,
    origin: ORIGIN,
    contentType: 'application/octet-stream',
    token: null,
    body: Buffer.alloc(0)
  };
  Object.keys(overrides).forEach(function (key) { base[key] = overrides[key]; });
  return base;
}

function start(service, phone, token) {
  var opened;
  var step = token ? Promise.resolve({ token: token }) : service.openWindow();
  return step.then(function (window) {
    opened = window;
    return service.handleM1(request({ token: window.token, body: phone.m1() }));
  }).then(function (response) {
    if (response.status === 200) phone.receiveM2(response.body);
    return {
      window: opened,
      response: response,
      sessionId: response.headers ? response.headers['X-Pair-Session'] : null
    };
  });
}

function driveToApproval(service, phone, sessionId) {
  return service.handleMessage({ sessionId: sessionId, body: phone.m3() }).then(function (m4) {
    phone.receiveM4(m4.body);
    return service.handleMessage({ sessionId: sessionId, body: phone.m5() });
  }).then(function (m6) {
    phone.receiveM6(m6.body);
    return service.handleMessage({ sessionId: sessionId, body: phone.m7() });
  }).then(function () {
    return service.handleMessage({ sessionId: sessionId, body: phone.m8() });
  });
}

function sequence(suite, steps) {
  var chain = Promise.resolve();
  steps.forEach(function (step) {
    chain = chain.then(function () { return step(suite); });
  });
  return chain;
}

module.exports = {
  HOST: HOST,
  ORIGIN: ORIGIN,
  makeClock: makeClock,
  withService: withService,
  request: request,
  start: start,
  driveToApproval: driveToApproval,
  sequence: sequence
};
