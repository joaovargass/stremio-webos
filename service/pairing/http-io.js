'use strict';

// Body cap, hex headers, and response writes for the pairing HTTP layer.
// Security headers come from admission.js; nothing here adds CORS.

var admission = require('./admission');

function pathnameOf(raw) {
  var path = String(raw || '/');
  var query = path.indexOf('?');
  if (query !== -1) path = path.slice(0, query);
  var hash = path.indexOf('#');
  if (hash !== -1) path = path.slice(0, hash);
  return path;
}

function queryValue(raw, name) {
  var text = String(raw || '');
  var q = text.indexOf('?');
  var search;
  var hash;
  var parts;
  var i;
  var eq;
  var key;
  if (q === -1) return null;
  search = text.slice(q + 1);
  hash = search.indexOf('#');
  if (hash !== -1) search = search.slice(0, hash);
  parts = search.split('&');
  for (i = 0; i < parts.length; i += 1) {
    eq = parts[i].indexOf('=');
    key = eq === -1 ? parts[i] : parts[i].slice(0, eq);
    try {
      if (decodeURIComponent(key) === name) {
        return decodeURIComponent(eq === -1 ? '' : parts[i].slice(eq + 1));
      }
    } catch (err) {
      return null;
    }
  }
  return null;
}

function parseHex(value, byteLength) {
  if (typeof value !== 'string') return null;
  if (!/^[0-9a-fA-F]+$/.test(value)) return null;
  if (value.length !== byteLength * 2) return null;
  return Buffer.from(value, 'hex');
}

function mergeHeaders(extra) {
  var headers = admission.securityHeaders();
  if (!extra) return headers;
  Object.keys(extra).forEach(function (key) {
    if (extra[key] !== undefined && extra[key] !== null) {
      headers[key] = extra[key];
    }
  });
  return headers;
}

function send(res, status, body, extra) {
  if (res.headersSent || res.finished) return;
  var headers = mergeHeaders(extra);
  var buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');
  if (!headers['Content-Type'] && !headers['content-type']) {
    headers['Content-Type'] = 'application/octet-stream';
  }
  headers['Content-Length'] = buf.length;
  res.writeHead(status, headers);
  res.end(buf);
}

function sendError(res, status, error) {
  send(res, status, JSON.stringify({ error: error }), {
    'Content-Type': 'application/json'
  });
}

function sendHtml(res, html) {
  send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8' });
}

function readBody(req, maxBody) {
  return new Promise(function (resolve, reject) {
    var raw = req.headers['content-length'];
    if (raw !== undefined && Number(raw) > maxBody) {
      req.resume();
      reject({ code: 'body-too-large' });
      return;
    }
    collectChunks(req, maxBody, resolve, reject);
  });
}

function collectChunks(req, maxBody, resolve, reject) {
  var chunks = [];
  var total = 0;
  var settled = false;
  function done(err, body) {
    if (settled) return;
    settled = true;
    req.removeAllListeners('data');
    req.removeAllListeners('end');
    req.removeAllListeners('error');
    if (err) reject(err);
    else resolve(body);
  }
  req.on('data', function (chunk) {
    total += chunk.length;
    if (total > maxBody) {
      done({ code: 'body-too-large' });
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', function () {
    done(null, Buffer.concat(chunks));
  });
  req.on('error', function (err) {
    done(err);
  });
}

module.exports = {
  pathnameOf: pathnameOf,
  queryValue: queryValue,
  parseHex: parseHex,
  mergeHeaders: mergeHeaders,
  send: send,
  sendError: sendError,
  sendHtml: sendHtml,
  readBody: readBody
};
