'use strict';

// Persistent device state transitions (design Section 8): failure counter,
// lockout ladder, token bucket, recent nonces and the paired-phones list.
// Pure functions on a plain object; state-store.js owns the file and the queue.

var STATE_VERSION = 2;
var BUCKET_CAPACITY = 5;
var BUCKET_REFILL_MS = 12000;
var FAILURES_PER_LEVEL = 5;
var MAX_LEVEL = 3;
var LOCKOUT_MS = [0, 10 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000];
var RECENT_NP_MAX = 16;
var monotonicLocks = new WeakMap();
function monotonicNow() {
  var time = process.hrtime();
  return time[0] * 1000 + Math.floor(time[1] / 1000000);
}

function initialState(dId) {
  return {
    version: STATE_VERSION,
    consecutive_failures: 0,
    lockout_level: 0,
    lockout_until: 0,
    bucket_tokens: BUCKET_CAPACITY,
    bucket_refill_at: null,
    recent_np: [],
    paired: [],
    D_id: dId.toString('hex')
  };
}

function getDId(state) {
  return Buffer.from(state.D_id, 'hex');
}

function isLocked(state, now, monotonic) {
  var deadline = monotonicLocks.get(state);
  var mono = typeof monotonic === 'function' ? monotonic : monotonicNow;
  if (deadline === undefined) {
    var wallRemaining = state.lockout_until - now;
    if (wallRemaining > 0) {
      deadline = mono() + wallRemaining;
      monotonicLocks.set(state, deadline);
    }
  }
  var remaining = deadline === undefined ? 0 : deadline - mono();
  if (remaining <= 0) return { locked: false, remainingMs: 0, level: state.lockout_level };
  return { locked: true, remainingMs: remaining, level: state.lockout_level };
}

function recordFailure(state, now, monotonic) {
  state.consecutive_failures += 1;
  if (state.consecutive_failures >= FAILURES_PER_LEVEL) {
    state.consecutive_failures = 0;
    state.lockout_level = Math.min(MAX_LEVEL, state.lockout_level + 1);
    state.lockout_until = now + LOCKOUT_MS[state.lockout_level];
    var mono = typeof monotonic === 'function' ? monotonic : monotonicNow;
    monotonicLocks.set(state, mono() + LOCKOUT_MS[state.lockout_level]);
  }
  return { level: state.lockout_level, until: state.lockout_until };
}

function recordSuccess(state) {
  state.consecutive_failures = 0;
  state.lockout_level = 0;
  state.lockout_until = 0;
  monotonicLocks.delete(state);
}

function clearLockout(state) {
  recordSuccess(state);
}

function takeToken(state, now) {
  if (state.bucket_refill_at === null || state.bucket_refill_at > now) {
    state.bucket_refill_at = now;
  }
  var elapsed = now - state.bucket_refill_at;
  var gained = Math.floor(elapsed / BUCKET_REFILL_MS);
  if (gained > 0) {
    state.bucket_tokens = Math.min(BUCKET_CAPACITY, state.bucket_tokens + gained);
    state.bucket_refill_at += gained * BUCKET_REFILL_MS;
  }
  if (state.bucket_tokens >= BUCKET_CAPACITY) state.bucket_refill_at = now;
  if (state.bucket_tokens >= 1) {
    state.bucket_tokens -= 1;
    return { ok: true, retryAfterMs: 0 };
  }
  return { ok: false, retryAfterMs: state.bucket_refill_at + BUCKET_REFILL_MS - now };
}

function hasNp(state, np) {
  var hex = np.toString('hex');
  var i;
  for (i = 0; i < state.recent_np.length; i += 1) {
    if (state.recent_np[i].np === hex) return true;
  }
  return false;
}

function addNp(state, np, now) {
  state.recent_np.push({ np: np.toString('hex'), at: now });
  while (state.recent_np.length > RECENT_NP_MAX) state.recent_np.shift();
}

function addPaired(state, pId, suite, now) {
  var hex = pId.toString('hex');
  var kept = [];
  var i;
  for (i = 0; i < state.paired.length; i += 1) {
    if (state.paired[i].P_id !== hex) kept.push(state.paired[i]);
  }
  kept.push({ P_id: hex, suite: suite, paired_at: now });
  state.paired = kept;
}

function findPaired(state, pId) {
  var hex = pId.toString('hex');
  var i;
  for (i = 0; i < state.paired.length; i += 1) {
    if (state.paired[i].P_id === hex) return state.paired[i];
  }
  return null;
}

module.exports = {
  STATE_VERSION: STATE_VERSION,
  BUCKET_CAPACITY: BUCKET_CAPACITY,
  BUCKET_REFILL_MS: BUCKET_REFILL_MS,
  FAILURES_PER_LEVEL: FAILURES_PER_LEVEL,
  MAX_LEVEL: MAX_LEVEL,
  LOCKOUT_MS: LOCKOUT_MS,
  RECENT_NP_MAX: RECENT_NP_MAX,
  initialState: initialState,
  getDId: getDId,
  isLocked: isLocked,
  recordFailure: recordFailure,
  recordSuccess: recordSuccess,
  clearLockout: clearLockout,
  takeToken: takeToken,
  hasNp: hasNp,
  addNp: addNp,
  addPaired: addPaired,
  findPaired: findPaired
};
