'use strict';

// Host allowlist for pairing admission. Entries are Host:port names, not a
// credential. bindLan false keeps loopback names only. No port yields [] so
// admission denies. Bootstrap passes the list as PairingService options.

var hostNames = require('../lan-pair-host');
var net = require('../network-addresses');

function validPort(port) {
  if (typeof port === 'number') {
    return port > 0 && port < 65536 && port === Math.floor(port);
  }
  if (typeof port === 'string' && /^[0-9]+$/.test(port)) {
    return validPort(Number(port));
  }
  return false;
}

function pushHost(list, value) {
  var host = String(value || '').toLowerCase();
  if (!host) return;
  if (list.indexOf(host) !== -1) return;
  list.push(host);
}

function loopbackHosts(port) {
  var suffix = ':' + String(port);
  return ['127.0.0.1' + suffix, 'localhost' + suffix, '[::1]' + suffix];
}

function extraNameHosts(port, extraNames) {
  var list = [];
  var names = extraNames || hostNames.localHostNames();
  var req = { socket: { remoteAddress: '192.168.0.2' } };
  var i;
  for (i = 0; i < names.length; i += 1) {
    var host = String(names[i] || '').toLowerCase() + ':' + port;
    if (extraNames) {
      pushHost(list, host);
    } else if (hostNames.extraHostOk(req, host, true)) {
      pushHost(list, host);
    }
  }
  return list;
}

function lanAddressHosts(port, addresses) {
  var list = [];
  var items = addresses || [];
  var i;
  for (i = 0; i < items.length; i += 1) {
    var address = items[i] && items[i].address;
    if (!address) continue;
    pushHost(list, net.urlHost(net.normalizeHost(address)) + ':' + port);
  }
  return list;
}

function buildAllowedHosts(options) {
  options = options || {};
  if (!validPort(options.port)) return [];
  var port = String(options.port);
  var list = loopbackHosts(port);
  if (!options.bindLan) return list;
  extraNameHosts(port, options.extraNames).forEach(function (host) {
    pushHost(list, host);
  });
  lanAddressHosts(port, options.addresses || net.tvAddresses()).forEach(function (host) {
    pushHost(list, host);
  });
  return list;
}

function pairingOptions(base) {
  var options = {};
  var key;
  base = base || {};
  for (key in base) {
    if (Object.prototype.hasOwnProperty.call(base, key)) options[key] = base[key];
  }
  options.allowedHosts = buildAllowedHosts(base);
  return options;
}

function applyToService(service, options) {
  if (!service) return service;
  service.allowedHosts = buildAllowedHosts(options);
  return service;
}

module.exports = {
  buildAllowedHosts: buildAllowedHosts,
  pairingOptions: pairingOptions,
  applyToService: applyToService,
  loopbackHosts: loopbackHosts
};
