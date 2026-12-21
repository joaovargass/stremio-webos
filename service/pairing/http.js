'use strict';

// HTTP/1.1 transport for SAS-HYBRID-8 (design Section 5). One message per
// POST /pair. GET /pair is a placeholder page. Default bind is loopback.

var http = require('http');
var admission = require('./admission');
var io = require('./http-io');

var SOCKET_IDLE_MS = 190000;
var HOLD_MS = 60000;
var OFFER_BYTES = 32;
var SESSION_BYTES = 16;

var PLACEHOLDER = [
  '<!DOCTYPE html>',
  '<html lang="en">',
  '<head><meta charset="utf-8"><title>Pair a phone</title></head>',
  '<body><p>Pairing page placeholder. The phone crypto page is not served here.</p></body>',
  '</html>',
  ''
].join('\n');

function PairingHttp(options) {
  if (!options || !options.service) throw new Error('PairingHttp needs a service');
  this.service = options.service;
  this.bindHost = options.host || '127.0.0.1';
  this.bindPort = options.port === undefined ? 0 : options.port;
  this.holdMs = options.holdMs === undefined ? HOLD_MS : options.holdMs;
  this.idleMs = options.idleMs === undefined ? SOCKET_IDLE_MS : options.idleMs;
  this.held = {};
  this.server = http.createServer(this.onRequest.bind(this));
  this.server.timeout = this.idleMs;
  this.hookService();
}

function wrapForFlush(service, name, layer) {
  var orig = service[name];
  service[name] = function () {
    var result = orig.apply(service, arguments);
    return Promise.resolve(result).then(function (value) {
      layer.flushHeld();
      return value;
    });
  };
}

PairingHttp.prototype.hookService = function () {
  wrapForFlush(this.service, 'allow', this);
  wrapForFlush(this.service, 'deny', this);
  wrapForFlush(this.service, 'endSession', this);
  wrapForFlush(this.service, 'checkDeadlines', this);
  wrapForFlush(this.service, 'connectionClosed', this);
  wrapForFlush(this.service, 'closeWindow', this);
};

PairingHttp.prototype.listen = function () {
  var self = this;
  return new Promise(function (resolve, reject) {
    function onError(err) {
      self.server.removeListener('listening', onListening);
      reject(err);
    }
    function onListening() {
      self.server.removeListener('error', onError);
      resolve(self.server.address());
    }
    self.server.once('error', onError);
    self.server.once('listening', onListening);
    self.server.listen(self.bindPort, self.bindHost);
  });
};

PairingHttp.prototype.close = function () {
  var self = this;
  Object.keys(this.held).forEach(function (id) {
    self.finishHold(id, { status: 409, error: 'closed' });
  });
  return new Promise(function (resolve, reject) {
    if (!self.server.listening) {
      resolve();
      return;
    }
    self.server.close(function (err) {
      if (err) reject(err);
      else resolve();
    });
  });
};

PairingHttp.prototype.onRequest = function (req, res) {
  var self = this;
  if (io.pathnameOf(req.url) !== '/pair') {
    io.sendError(res, 404, 'not-found');
    return;
  }
  if (req.method === 'GET') {
    this.handleGet(req, res);
    return;
  }
  if (req.method !== 'POST') {
    io.sendError(res, 405, 'method');
    return;
  }
  this.handlePost(req, res).catch(function () {
    if (!res.headersSent) io.sendError(res, 500, 'internal');
  });
};

PairingHttp.prototype.handleGet = function (req, res) {
  var host = req.headers.host;
  var allowed = this.service.allowedHosts;
  if (!admission.hostAllowed(host, allowed)) {
    io.sendError(res, 421, 'host');
    return;
  }
  if (!admission.originAllowed(req.headers.origin, host)) {
    io.sendError(res, 403, 'origin');
    return;
  }
  io.sendHtml(res, PLACEHOLDER);
};

PairingHttp.prototype.handlePost = function (req, res) {
  var self = this;
  var early = this.admitHeaders(req);
  if (early) {
    req.resume();
    io.sendError(res, early.status, early.error);
    return Promise.resolve();
  }
  return io.readBody(req, admission.MAX_BODY).then(function (body) {
    return self.dispatchPost(req, res, body);
  }, function (err) {
    var oversized = err && err.code === 'body-too-large';
    io.sendError(res, oversized ? 413 : 400, oversized ? 'body-too-large' : 'body');
  });
};

PairingHttp.prototype.admitHeaders = function (req) {
  return admission.checkRequest({
    method: req.method,
    host: req.headers.host,
    origin: req.headers.origin,
    contentType: req.headers['content-type'],
    body: Buffer.alloc(0)
  }, { allowedHosts: this.service.allowedHosts });
};

PairingHttp.prototype.dispatchPost = function (req, res, body) {
  var parsed = {
    method: req.method,
    host: req.headers.host,
    origin: req.headers.origin,
    contentType: req.headers['content-type'],
    body: body
  };
  var refused = admission.checkRequest(parsed, {
    allowedHosts: this.service.allowedHosts
  });
  if (refused) {
    io.sendError(res, refused.status, refused.error);
    return;
  }
  var offer = io.parseHex(req.headers['x-pair-offer'], OFFER_BYTES);
  var sessionRaw = req.headers['x-pair-session'];
  if (offer && !sessionRaw) return this.postM1(res, parsed, offer);
  if (sessionRaw) return this.postLater(req, res, parsed, sessionRaw);
  io.sendError(res, 403, 'token');
};

PairingHttp.prototype.postM1 = function (res, parsed, offer) {
  var self = this;
  parsed.token = offer;
  return this.service.handleM1(parsed).then(function (result) {
    self.sendServiceResult(res, result);
  });
};

PairingHttp.prototype.postLater = function (req, res, parsed, sessionRaw) {
  var sessionId = String(sessionRaw).toLowerCase();
  if (!io.parseHex(sessionId, SESSION_BYTES)) {
    io.sendError(res, 403, 'session');
    return Promise.resolve();
  }
  parsed.sessionId = sessionId;
  var self = this;
  return this.service.handleMessage(parsed).then(function (result) {
    if (self.shouldHold(result, sessionId)) {
      self.holdOrFlush(sessionId, req, res);
      return;
    }
    self.sendServiceResult(res, result);
  });
};

PairingHttp.prototype.shouldHold = function (result, sessionId) {
  if (!result || result.status !== 202) return false;
  var active = this.service.getStatus().active;
  return !!(active && active.id === sessionId && active.phase === 'awaiting_approval');
};

PairingHttp.prototype.holdOrFlush = function (sessionId, req, res) {
  var ready = this.takePending(sessionId);
  if (ready) {
    this.sendServiceResult(res, ready);
    return;
  }
  var active = this.service.getStatus().active;
  if (!active || active.id !== sessionId) {
    this.sendServiceResult(res, { status: 409, error: 'closed' });
    return;
  }
  this.startHold(sessionId, req, res);
};

PairingHttp.prototype.takePending = function (sessionId) {
  var pending = this.service.pending;
  if (!pending || pending.sessionId !== sessionId) return null;
  return this.service.poll(sessionId);
};

PairingHttp.prototype.startHold = function (sessionId, req, res) {
  var self = this;
  this.held[sessionId] = {
    req: req,
    res: res,
    timer: setTimeout(function () {
      self.onHoldTimeout(sessionId);
    }, this.holdMs)
  };
  req.on('aborted', function () {
    self.onClientAbort(sessionId);
  });
};

PairingHttp.prototype.onHoldTimeout = function (sessionId) {
  var self = this;
  this.service.checkDeadlines().then(function () {
    if (!self.held[sessionId]) return;
    var ready = self.takePending(sessionId);
    self.finishHold(sessionId, ready || { status: 409, error: 'hold-timeout' });
  });
};

PairingHttp.prototype.onClientAbort = function (sessionId) {
  if (!this.held[sessionId]) return;
  this.dropHold(sessionId);
  this.service.connectionClosed(sessionId);
};

PairingHttp.prototype.dropHold = function (sessionId) {
  var wait = this.held[sessionId];
  if (!wait) return;
  clearTimeout(wait.timer);
  delete this.held[sessionId];
};

PairingHttp.prototype.finishHold = function (sessionId, result) {
  var wait = this.held[sessionId];
  if (!wait) return;
  this.dropHold(sessionId);
  this.sendServiceResult(wait.res, result);
};

PairingHttp.prototype.flushHeld = function () {
  var self = this;
  Object.keys(this.held).forEach(function (id) {
    var ready = self.takePending(id);
    if (ready) {
      self.finishHold(id, ready);
      return;
    }
    var active = self.service.getStatus().active;
    if (active && active.id === id) return;
    self.finishHold(id, { status: 409, error: 'closed' });
  });
};

PairingHttp.prototype.sendServiceResult = function (res, result) {
  if (res.headersSent || res.finished) return;
  if (!result) {
    io.sendError(res, 500, 'internal');
    return;
  }
  if (result.body) {
    io.send(res, result.status, result.body, result.headers);
    return;
  }
  if (result.status === 202) {
    io.send(res, 202, Buffer.alloc(0));
    return;
  }
  io.sendError(res, result.status, result.error || 'error');
};

module.exports = {
  PairingHttp: PairingHttp,
  SOCKET_IDLE_MS: SOCKET_IDLE_MS,
  HOLD_MS: HOLD_MS,
  PLACEHOLDER: PLACEHOLDER
};
