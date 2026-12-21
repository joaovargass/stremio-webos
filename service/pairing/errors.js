'use strict';

// One error type for the whole pairing service. `code` is a short stable
// string the transport maps to an HTTP status; `message` is never shown to a
// remote client (the wire only carries the code). Callers must pass a fixed
// message string; a non-string argument is dropped so input is never echoed.

function PairingError(code, message) {
  var stable = typeof code === 'string' && code ? code : 'error';
  var text = typeof message === 'string' && message ? message : stable;
  var err = new Error(text);
  err.name = 'PairingError';
  err.code = stable;
  return err;
}

function fail(code, message) {
  throw PairingError(code, message);
}

module.exports = {
  PairingError: PairingError,
  fail: fail
};
