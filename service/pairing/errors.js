'use strict';

// One error type for the whole pairing service. `code` is a short stable
// string the transport maps to an HTTP status; `message` is never shown to a
// remote client (the wire only carries the code).

function PairingError(code, message) {
  var err = new Error(message || code);
  err.code = code;
  return err;
}

function fail(code, message) {
  throw PairingError(code, message);
}

module.exports = {
  PairingError: PairingError,
  fail: fail
};
