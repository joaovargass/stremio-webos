'use strict';

// Loopback HTTP client for the pairing transport tests. Connects to the
// address the server bound; Host/Origin default to that loopback name.

var http = require('http');

function defaultHeaders(addr, extra, body) {
  var headers = {
    Host: addr.address + ':' + addr.port,
    Origin: 'http://' + addr.address + ':' + addr.port
  };
  extra = extra || {};
  Object.keys(extra).forEach(function (key) {
    if (extra[key] === undefined) delete headers[key];
    else headers[key] = extra[key];
  });
  if (body) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
    if (headers['Content-Length'] === undefined) headers['Content-Length'] = body.length;
  }
  return headers;
}

function exchange(addr, options) {
  options = options || {};
  var body = options.body;
  var timeoutMs = options.timeoutMs || 5000;
  return new Promise(function (resolve, reject) {
    var req = http.request({
      host: addr.address,
      port: addr.port,
      path: options.path || '/pair',
      method: options.method || 'GET',
      headers: defaultHeaders(addr, options.headers, body)
    }, function (res) {
      var chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () {
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    var timer = setTimeout(function () {
      req.abort();
      reject(new Error('client timeout'));
    }, timeoutMs);
    req.on('error', function (err) {
      clearTimeout(timer);
      reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

function get(addr, options) {
  options = options || {};
  options.method = 'GET';
  return exchange(addr, options);
}

function post(addr, options) {
  options = options || {};
  options.method = 'POST';
  if (!options.body) options.body = Buffer.alloc(0);
  return exchange(addr, options);
}

function errorCode(res) {
  try {
    return JSON.parse(res.body.toString('utf8')).error;
  } catch (err) {
    return null;
  }
}

function hasCors(res) {
  return res.headers['access-control-allow-origin'] !== undefined ||
    res.headers['access-control-allow-methods'] !== undefined ||
    res.headers['access-control-allow-headers'] !== undefined;
}

function waitUntil(fn, ms) {
  var start = Date.now();
  var limit = ms || 1000;
  return new Promise(function (resolve, reject) {
    function tick() {
      var ok;
      try {
        ok = fn();
      } catch (err) {
        reject(err);
        return;
      }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() - start > limit) {
        reject(new Error('waitUntil timeout'));
        return;
      }
      setTimeout(tick, 5);
    }
    tick();
  });
}

module.exports = {
  exchange: exchange,
  get: get,
  post: post,
  errorCode: errorCode,
  hasCors: hasCors,
  waitUntil: waitUntil
};
