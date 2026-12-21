'use strict';

// Pairing runtime floor and singleton (PW-08b).
// Design 12.2 still names Node 12.17 as the crypto floor. Product ML-KEM is
// service/mlkem.cjs, which does not parse below Node 16, so a real-KEM
// pairing service is not constructed below Node 16. Both floors log an
// honest message and return without a store, service, or handler.
//
// Settled paired record: {P_id, D_id, suite, paired_at}. This unit opens
// the empty singleton file; it does not write a paired row.
//
// Lazy-load ./mlkem768 so launch.js and this file parse on Node 12.
// Use hosts.pairingOptions for allowedHosts. Do not dispatch /pair, do not
// open a window, and do not call listen.

var fs = require('fs');
var path = require('path');
var StateStore = require('./state-store').StateStore;
var PairingService = require('./service').PairingService;

var NODE_FLOOR_MESSAGE = 'Pairing needs Node 12.17 or newer.';
var KEM_FLOOR_MESSAGE = 'Pairing needs Node 16 or newer for ML-KEM.';
var STATE_FILE_MESSAGE = 'Pairing state file must stay inside the service data folder.';
var DEFAULT_STATE_FILE = 'pairing-state.json';

function parseVersion(version) {
  var match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!match) return { major: 0, minor: 0, patch: 0 };
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3])
  };
}

function versionAtLeast(parsed, major, minor, patch) {
  if (parsed.major !== major) return parsed.major > major;
  if (parsed.minor !== minor) return parsed.minor > minor;
  return parsed.patch >= patch;
}

function defaultLog(message) {
  console.error('[service] ' + message);
}

function refuse(log, message) {
  log(message);
  return {
    constructed: false,
    reason: message,
    store: null,
    service: null,
    handler: null,
    file: null
  };
}

function phonePairOf(options) {
  var servers = ((options.state || {}).tweaks || {}).servers || {};
  return servers.phonePair || {};
}

function serversOf(options) {
  return ((options.state || {}).tweaks || {}).servers || {};
}

function strictlyInside(dir, target) {
  var rel = path.relative(dir, target);
  return rel !== '' && rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel);
}

function configuredStateFile(options) {
  var name = phonePairOf(options).stateFile;
  if (name === undefined || name === null) return DEFAULT_STATE_FILE;
  if (typeof name !== 'string' || name === '' || name.indexOf('\0') !== -1) {
    throw new Error(STATE_FILE_MESSAGE);
  }
  return name;
}

// The state file must resolve inside the data folder: no traversal, no
// absolute path outside it, no symlinked parent leaving it, no symlink file.
function stateFilePath(options) {
  var root = path.resolve(options.appPath || process.env.APP_PATH);
  var target = path.resolve(root, configuredStateFile(options));
  if (!strictlyInside(root, target)) throw new Error(STATE_FILE_MESSAGE);
  var realRoot = fs.realpathSync(root);
  var realParent = fs.realpathSync(path.dirname(target));
  if (realParent !== realRoot && !strictlyInside(realRoot, realParent)) {
    throw new Error(STATE_FILE_MESSAGE);
  }
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error(STATE_FILE_MESSAGE);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return target;
}

function listenPort(options) {
  if (options.port != null) return options.port;
  var proxy = (options.state || {}).proxyUrl || {};
  return proxy.port;
}

function loadKem(options) {
  if (options.kem) return options.kem;
  return require('./mlkem768');
}

function loadHttp(options) {
  if (options.Http) return options.Http;
  try {
    return require('./http').PairingHttp;
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function serviceOptions(options, store, kem) {
  var hosts = require('./hosts');
  var tweaks = phonePairOf(options);
  return hosts.pairingOptions({
    store: store,
    kem: kem,
    port: listenPort(options),
    bindLan: !!serversOf(options).bindLan,
    windowMs: tweaks.windowMs,
    sessionTtlMs: tweaks.sessionTtlMs,
    approvalMs: tweaks.approvalMs
  });
}

function constructHandler(options, service) {
  var Handler = loadHttp(options);
  var tweaks = phonePairOf(options);
  if (!Handler) return null;
  return new Handler({
    service: service,
    holdMs: tweaks.holdMs,
    idleMs: tweaks.idleMs
  });
}

function construct(options, file) {
  var kem = loadKem(options);
  var store = new StateStore({ file: file }).open();
  var service;
  var handler;
  try {
    service = new PairingService(serviceOptions(options, store, kem));
    handler = constructHandler(options, service);
  } catch (err) {
    store.close();
    throw err;
  }
  return {
    constructed: true,
    reason: null,
    store: store,
    service: service,
    handler: handler,
    file: file
  };
}

function start(options) {
  options = options || {};
  var log = options.log || defaultLog;
  var version = options.version != null ? options.version : process.version;
  var parsed = parseVersion(version);
  if (!versionAtLeast(parsed, 12, 17, 0)) {
    return refuse(log, NODE_FLOOR_MESSAGE);
  }
  if (!options.kem && !versionAtLeast(parsed, 16, 0, 0)) {
    return refuse(log, KEM_FLOOR_MESSAGE);
  }
  var file;
  try {
    file = stateFilePath(options);
  } catch (err) {
    return refuse(log, STATE_FILE_MESSAGE);
  }
  return construct(options, file);
}

module.exports = {
  start: start,
  NODE_FLOOR_MESSAGE: NODE_FLOOR_MESSAGE,
  KEM_FLOOR_MESSAGE: KEM_FLOOR_MESSAGE,
  STATE_FILE_MESSAGE: STATE_FILE_MESSAGE
};
