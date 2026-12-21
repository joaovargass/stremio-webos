'use strict';

// Test preload: records the host and port of the first listen call and exits without binding.
var net = require('net');

net.Server.prototype.listen = function (port, host) {
  process.stdout.write('LISTEN ' + JSON.stringify({ host: host, port: port }) + '\n');
  process.exit(0);
};
