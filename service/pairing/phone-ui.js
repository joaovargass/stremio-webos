(function (root, factory) {
  'use strict';
  var bytes;
  var flow;
  if (typeof module === 'object' && module.exports) {
    bytes = require('./phone-bytes');
    flow = require('./phone-flow');
    module.exports = factory(bytes, flow);
  } else {
    root.PairPhoneUi = factory(root.PairPhoneBytes, root.PairPhoneFlow);
  }
}(typeof self !== 'undefined' ? self : this, function (bytes, flow) {
  'use strict';

  var TEXTS = {
    noOffer: 'Open Pair a phone on the device first.',
    connecting: 'Connecting...',
    waiting: 'Waiting for you to allow it on the device.',
    waitingCode: 'Check the code on your device: ',
    paired: 'Paired with this device.',
    denied: 'The device denied the pairing.',
    locked: 'The device is locked. Try again later.',
    busy: 'A pairing is already in progress. If you did not start it, choose Deny on the device.',
    failed: 'Pairing failed. Move closer to the device and try again.',
    cancel: 'Cancel',
    retry: 'Try again',
    trust: 'This page arrived over HTTP. An attacker on this network can change it.'
  };

  function queryValue(search, name) {
    var q = String(search || '');
    var i;
    var parts;
    var eq;
    var key;
    if (q.charAt(0) === '?') q = q.slice(1);
    parts = q.split('&');
    for (i = 0; i < parts.length; i += 1) {
      eq = parts[i].indexOf('=');
      key = eq === -1 ? parts[i] : parts[i].slice(0, eq);
      if (decodeURIComponent(key) === name) {
        return decodeURIComponent(eq === -1 ? '' : parts[i].slice(eq + 1));
      }
    }
    return null;
  }

  function offerFromSearch(search) {
    var raw = queryValue(search, 't');
    var token = raw ? bytes.hexToBytes(raw) : null;
    if (!token || token.length !== 32) return null;
    return token;
  }

  function formatSas(sas) {
    var digits = String(sas || '');
    if (digits.length !== 8) return digits;
    return digits.slice(0, 4) + ' ' + digits.slice(4);
  }

  function mapError(code) {
    if (code === 'locked') return 'locked';
    if (code === 'busy') return 'busy';
    if (code === 'denied' || code === 'approval_timeout' || code === 'hold-timeout') {
      return 'denied';
    }
    return 'failed';
  }

  function bytesToText(buf) {
    var out = '';
    var i;
    for (i = 0; i < buf.length; i += 1) out += String.fromCharCode(buf[i]);
    return out;
  }

  function parseJsonError(buf) {
    try {
      return JSON.parse(bytesToText(buf)).error;
    } catch (err) {
      return null;
    }
  }

  function Screen(doc) {
    this.doc = doc;
    this.root = doc.getElementById('pair-root');
    this.status = doc.getElementById('pair-status');
    this.code = doc.getElementById('pair-code');
    this.hint = doc.getElementById('pair-hint');
    this.trust = doc.getElementById('pair-trust');
    this.cancel = doc.getElementById('pair-cancel');
    this.retry = doc.getElementById('pair-retry');
  }

  function setHidden(el, hidden) {
    if (!el) return;
    if (hidden) el.setAttribute('hidden', 'hidden');
    else el.removeAttribute('hidden');
  }

  Screen.prototype.show = function (name, sas) {
    var status = TEXTS.noOffer;
    if (name === 'connecting') status = TEXTS.connecting;
    else if (name === 'waiting') status = TEXTS.waitingCode + formatSas(sas);
    else if (name === 'paired') status = TEXTS.paired;
    else if (name === 'denied') status = TEXTS.denied;
    else if (name === 'locked') status = TEXTS.locked;
    else if (name === 'busy') status = TEXTS.busy;
    else if (name === 'failed') status = TEXTS.failed;
    if (this.status) this.status.textContent = status;
    if (this.hint) {
      this.hint.textContent = name === 'waiting' ? TEXTS.waiting : '';
      setHidden(this.hint, name !== 'waiting');
    }
    setHidden(this.code, true);
    if (this.trust) this.trust.textContent = TEXTS.trust;
    setHidden(this.trust, false);
    if (this.cancel) this.cancel.textContent = TEXTS.cancel;
    if (this.retry) this.retry.textContent = TEXTS.retry;
    setHidden(this.cancel, name !== 'waiting' && name !== 'connecting');
    setHidden(this.retry, name !== 'denied' && name !== 'failed' && name !== 'busy');
  };

  function postPair(body, headers) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/pair');
      xhr.responseType = 'arraybuffer';
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      Object.keys(headers).forEach(function (key) {
        if (headers[key]) xhr.setRequestHeader(key, headers[key]);
      });
      xhr.onload = function () {
        resolve({
          status: xhr.status,
          body: new Uint8Array(xhr.response || new ArrayBuffer(0)),
          session: xhr.getResponseHeader('X-Pair-Session'),
          error: xhr.status >= 400 ? parseJsonError(new Uint8Array(xhr.response || new ArrayBuffer(0))) : null,
          xhr: xhr
        });
      };
      xhr.onerror = function () { reject(new Error('network')); };
      xhr.onabort = function () { reject(new Error('abort')); };
      xhr.send(body);
      postPair._xhr = xhr;
    });
  }

  function abortPost() {
    if (postPair._xhr) postPair._xhr.abort();
  }

  function Session(screen, token, storage) {
    this.screen = screen;
    this.token = token;
    this.storage = storage;
    this.phone = null;
    this.sessionId = null;
    this.started = false;
  }

  Session.prototype.fail = function (code) {
    this.screen.show(mapError(code));
  };

  Session.prototype.start = function () {
    var self = this;
    if (this.started) return;
    this.started = true;
    if (!this.token) {
      this.screen.show('no-offer');
      return;
    }
    if (!flow.ready()) {
      this.screen.show('failed');
      return;
    }
    this.screen.show('connecting');
    try {
      this.phone = new flow.Phone({ pId: flow.loadPId(this.storage) });
    } catch (err) {
      this.screen.show('failed');
      return;
    }
    this.exchange().then(function () {
      self.screen.show('paired');
    }, function (err) {
      if (err && err.message === 'abort') {
        self.screen.show('no-offer');
        return;
      }
      self.fail(err && err.code ? err.code : 'failed');
    });
  };

  Session.prototype.exchange = function () {
    var self = this;
    var phone = this.phone;
    return postPair(phone.m1(), {
      'X-Pair-Offer': bytes.bytesToHex(this.token)
    }).then(function (res) {
      if (res.status !== 200) {
        var err = new Error(res.error || 'failed');
        err.code = res.error || 'failed';
        throw err;
      }
      self.sessionId = res.session;
      phone.receiveM2(res.body);
      return postPair(phone.m3(), { 'X-Pair-Session': self.sessionId });
    }).then(function (res) {
      self.expectOk(res);
      phone.receiveM4(res.body);
      return postPair(phone.m5(), { 'X-Pair-Session': self.sessionId });
    }).then(function (res) {
      self.expectOk(res);
      phone.receiveM6(res.body);
      return postPair(phone.m7(), { 'X-Pair-Session': self.sessionId });
    }).then(function (res) {
      if (res.status !== 202 && res.status !== 200) self.expectOk(res);
      self.screen.show('waiting', phone.derive().sas);
      return postPair(phone.m8(), { 'X-Pair-Session': self.sessionId });
    }).then(function (res) {
      self.expectOk(res);
      phone.receiveM9(res.body);
    });
  };

  Session.prototype.expectOk = function (res) {
    var err;
    if (res.status === 200) return;
    err = new Error(res.error || 'failed');
    err.code = res.error || 'failed';
    throw err;
  };

  function bind(doc, loc, storage) {
    var screen = new Screen(doc);
    var token = offerFromSearch(loc.search);
    var session = new Session(screen, token, storage);
    if (screen.cancel) {
      screen.cancel.addEventListener('click', function () {
        abortPost();
      });
    }
    if (screen.retry) {
      screen.retry.addEventListener('click', function () {
        loc.reload();
      });
    }
    session.start();
    return session;
  }

  if (typeof document !== 'undefined' && document.getElementById('pair-root')) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        bind(document, window.location, window.localStorage);
      });
    } else {
      bind(document, window.location, window.localStorage);
    }
  }

  return {
    TEXTS: TEXTS,
    queryValue: queryValue,
    offerFromSearch: offerFromSearch,
    formatSas: formatSas,
    mapError: mapError,
    Screen: Screen,
    Session: Session,
    bind: bind,
    abortPost: abortPost
  };
}));
