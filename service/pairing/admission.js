'use strict';

// Request admission (design Section 5): Host allowlist, exact Origin, POST
// only, octet-stream bodies, a body limit, and constant-time token/session
// comparisons. Pure functions, so the HTTP layer stays thin.

var crypto = require('crypto');

var MAX_BODY = 4096;

function sameSecret(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false;
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function hostAllowed(host, allowedHosts) {
  if (typeof host !== 'string' || host.length === 0) return false;
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  var i;
  for (i = 0; i < allowedHosts.length; i += 1) {
    if (allowedHosts[i].toLowerCase() === host.toLowerCase()) return true;
  }
  return false;
}

function originAllowed(origin, host) {
  if (origin === undefined || origin === null) return true; // native clients may omit it
  return origin === 'http://' + host;
}

function checkRequest(req, options) {
  if (req.method !== 'POST') return { status: 405, error: 'method' };
  if (!hostAllowed(req.host, options.allowedHosts)) return { status: 421, error: 'host' };
  if (!originAllowed(req.origin, req.host)) return { status: 403, error: 'origin' };
  if (req.contentType !== 'application/octet-stream') {
    return { status: 415, error: 'content-type' };
  }
  if (!Buffer.isBuffer(req.body)) return { status: 400, error: 'body' };
  if (req.body.length > (options.maxBody || MAX_BODY)) {
    return { status: 413, error: 'body-too-large' };
  }
  return null;
}

function securityHeaders() {
  return {
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'"
  };
}

module.exports = {
  MAX_BODY: MAX_BODY,
  sameSecret: sameSecret,
  hostAllowed: hostAllowed,
  originAllowed: originAllowed,
  checkRequest: checkRequest,
  securityHeaders: securityHeaders
};
