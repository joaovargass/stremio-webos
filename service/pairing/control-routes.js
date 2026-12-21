'use strict';

function send(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(value));
}

function controlRoutes(service) {

  function result(res, value) {
    var body = {};
    Object.keys(value || {}).forEach(function(key) {
      if (key !== 'prompt' && key !== 'token' && key !== 'sessionId') body[key] = value[key];
    });
    send(res, value && value.status || 500, body);
  }

  function serve(req, res, action) {
    // Pairing is absent below its Node floor and after a startup error.
    if (!service) return Promise.resolve(send(res, 503, { error: 'pairing unavailable' }));
    if (req.method !== 'POST' && action !== 'status') return Promise.resolve(send(res, 405, { error: 'method not allowed' }));
    if (action === 'status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return Promise.resolve(send(res, 405, { error: 'method not allowed' }));
      var approval = service.getApproval();
      var opened = !!(service.window && !service.window.used && Date.now() < service.window.expiresAt);
      return Promise.resolve(service.store.snapshot()).then(function(state) {
        return send(res, 200, {
          windowOpen: opened,
          locked: state.lockout_until > Date.now(),
          approval: approval ? { sas: approval.sas, createdAt: approval.createdAt } : null
        });
      }, function() { return send(res, 500, { error: 'internal error' }); });
    }
    var operation;
    try {
      if (action === 'open') operation = service.openWindow();
      else if (action === 'allow') {
        var current = service.getApproval();
        operation = current ? service.allow(current.prompt) : Promise.resolve({ status: 409, error: 'stale' });
      } else if (action === 'deny') {
        var pending = service.getApproval();
        operation = pending ? service.deny(pending.prompt) : Promise.resolve({ status: 409, error: 'stale' });
      } else if (action === 'end') operation = service.endSession();
      else if (action === 'clear') operation = service.clearLockout();
      else return Promise.resolve(send(res, 404, { error: 'not found' }));
    } catch (_) {
      return send(res, 500, { error: 'internal error' });
    }
    return Promise.resolve(operation).then(function(value) {
      result(res, value);
    }, function() {
      send(res, 500, { error: 'internal error' });
    });
  }

  return { serve: serve };
}

module.exports = { controlRoutes: controlRoutes };
