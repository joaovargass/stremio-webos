'use strict';

// Test preload: runs the listen callback with a fake address, prints state.boundHost and exits, so no
// socket is bound.
var net = require('net');
var path = require('path');

net.Server.prototype.address = function () { return { address: this.fakeHost, port: this.fakePort }; };
net.Server.prototype.listen = function (port, host, callback) {
  this.fakeHost = host;
  this.fakePort = port;
  callback();
  process.stdout.write('BOUND ' + JSON.stringify(require(path.join(__dirname, '..', '..', 'state')).boundHost) + '\n');
  process.exit(0);
};
