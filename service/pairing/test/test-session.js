'use strict';

var assert = require('assert');
var crypto = require('crypto');
var enc = require('../encoding');
var transcript = require('../transcript');
var hybrid = require('../hybrid');
var sessionModule = require('../session');
var Session = sessionModule.Session;
var PHASE = sessionModule.PHASE;
var toyKem = require('./support/toy-kem');
var Phone = require('./support/phone').Phone;
var harness = require('./support/harness');

function makeClock(start) {
  var clock = { t: start };
  clock.now = function () { return clock.t; };
  clock.advance = function (ms) { clock.t += ms; };
  return clock;
}

function build(options) {
  options = options || {};
  var clock = options.clock || makeClock(100000);
  var phone = options.phone || new Phone({ kem: toyKem });
  var xPair = hybrid.generateKeyPair();
  var kemPair = toyKem.keygen();
  var offer = {
    nd: crypto.randomBytes(16),
    xd: xPair.publicKey,
    xdPrivate: xPair.privateKey,
    md: kemPair.ek,
    mdSecret: kemPair.dk
  };
  var dId = options.dId || crypto.randomBytes(16);
  var session = new Session({
    id: crypto.randomBytes(16),
    pId: phone.pId,
    np: phone.np,
    dId: dId,
    offer: offer,
    kem: toyKem,
    now: clock.now,
    ttlMs: 120000,
    approvalMs: 60000
  });
  return { clock: clock, phone: phone, session: session, offer: offer, dId: dId };
}

function toM7(env) {
  env.phone.receiveM2(env.session.m2);
  env.phone.receiveM4(env.session.handleMessage(env.phone.m3()).body);
  env.phone.receiveM6(env.session.handleMessage(env.phone.m5()).body);
  return env.session.handleMessage(env.phone.m7());
}

function toApproval(env) {
  toM7(env);
  return env.session.handleMessage(env.phone.m8());
}

function honestChecks(suite) {
  suite.ok('honest flow: phases, equal SAS, Allow sends M9', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    assert.strictEqual(env.session.phase, PHASE.WAIT_M3);
    env.phone.receiveM4(env.session.handleMessage(env.phone.m3()).body);
    assert.strictEqual(env.session.phase, PHASE.WAIT_M5);
    env.phone.receiveM6(env.session.handleMessage(env.phone.m5()).body);
    assert.strictEqual(env.session.phase, PHASE.WAIT_M7);
    env.session.handleMessage(env.phone.m7());
    assert.strictEqual(env.session.phase, PHASE.WAIT_M8);
    var phoneKeys = env.phone.derive();
    assert.strictEqual(env.session.sas(), phoneKeys.sas);
    env.session.handleMessage(env.phone.m8());
    assert.strictEqual(env.session.phase, PHASE.AWAITING_APPROVAL);
    assert.strictEqual(env.session.prompt.allow(), true);
    assert.strictEqual(env.session.phase, PHASE.TERMINAL);
    assert.strictEqual(env.session.outcome.paired, true);
    env.phone.receiveM9(env.session.outcome.response);
  });

  suite.ok('no device action: no M9, no pairing, prompt pending', function () {
    var env = build();
    toApproval(env);
    assert.strictEqual(env.session.phase, PHASE.AWAITING_APPROVAL);
    assert.strictEqual(env.session.outcome, null);
    assert.strictEqual(env.session.prompt.isCurrent(), true);
  });

  suite.ok('Deny ends the session as a counted failure with no M9', function () {
    var env = build();
    toApproval(env);
    assert.strictEqual(env.session.prompt.deny(), true);
    assert.strictEqual(env.session.phase, PHASE.TERMINAL);
    assert.strictEqual(env.session.outcome.reason, 'denied');
    assert.strictEqual(env.session.outcome.countsFailure, true);
    assert.strictEqual(env.session.outcome.response, undefined);
  });

  suite.ok('terminal transitions are idempotent', function () {
    var env = build();
    toApproval(env);
    env.session.prompt.deny();
    var outcome = env.session.outcome;
    assert.strictEqual(env.session.fail('timeout'), false);
    assert.strictEqual(env.session.outcome, outcome);
  });
}

function deadlineChecks(suite) {
  suite.ok('approval timeout after 60 s denies', function () {
    var env = build();
    toApproval(env);
    env.clock.advance(60000);
    assert.strictEqual(env.session.checkDeadlines(), true);
    assert.strictEqual(env.session.outcome.reason, 'approval_timeout');
    assert.strictEqual(env.session.prompt.isCurrent(), false);
  });

  suite.ok('a late Allow without polling is refused', function () {
    var env = build();
    toApproval(env);
    env.clock.advance(60000);
    assert.strictEqual(env.session.prompt.allow(), false);
    assert.strictEqual(env.session.outcome.reason, 'approval_timeout');
    assert.strictEqual(env.session.outcome.paired, false);
  });

  suite.ok('resolvePrompt cannot approve before the confirmation', function () {
    var env = build();
    toM7(env);
    assert.strictEqual(env.session.resolvePrompt('allow'), false);
    assert.strictEqual(env.session.phase, PHASE.WAIT_M8);
  });

  suite.ok('a late M8 is refused by handleMessage itself', function () {
    var env = build();
    toM7(env);
    env.phone.derive();
    var m8 = env.phone.m8();
    env.clock.advance(60000);
    assert.strictEqual(env.session.handleMessage(m8).error, 'closed');
    assert.strictEqual(env.session.outcome.reason, 'no_m8');
  });

  suite.ok('a replayed M8 does not extend the approval window', function () {
    var env = build();
    toM7(env);
    var m8 = env.phone.m8();
    env.session.handleMessage(m8);
    env.clock.advance(59000);
    assert.strictEqual(env.session.handleMessage(m8).error, 'approval_pending');
    env.clock.advance(1000);
    assert.strictEqual(env.session.checkDeadlines(), true);
    assert.strictEqual(env.session.outcome.reason, 'approval_timeout');
  });

  suite.ok('session timeout after 120 s from M1', function () {
    var env = build();
    toM7(env);
    env.clock.advance(120000);
    assert.strictEqual(env.session.checkDeadlines(), true);
    assert.strictEqual(env.session.outcome.reason, 'timeout');
  });

  suite.ok('M7 without M8 for 60 s is a failure', function () {
    var env = build();
    toM7(env);
    env.clock.advance(60000);
    assert.strictEqual(env.session.checkDeadlines(), true);
    assert.strictEqual(env.session.outcome.reason, 'no_m8');
  });

  suite.ok('a stale Allow cannot approve a newer session', function () {
    var clock = makeClock(100000);
    var oldEnv = build({ clock: clock });
    toApproval(oldEnv);
    var oldPrompt = oldEnv.session.prompt;
    clock.advance(60000);
    oldEnv.session.checkDeadlines();
    assert.strictEqual(oldEnv.session.isTerminal(), true);

    var newEnv = build({ clock: clock });
    toApproval(newEnv);
    assert.strictEqual(oldPrompt.allow(), false);
    assert.strictEqual(newEnv.session.phase, PHASE.AWAITING_APPROVAL);
    assert.strictEqual(newEnv.session.prompt.isCurrent(), true);
  });
}

function keyChecks(suite) {
  suite.ok('a substituted Xp fails the Cp commitment at M5', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    env.session.handleMessage(env.phone.m3());
    var result = env.session.handleMessage(enc.encodeM5(Buffer.alloc(32, 9)));
    assert.strictEqual(result.error, 'commitment');
    assert.strictEqual(env.session.outcome.reason, 'commitment');
  });

  suite.ok('an all-zero X25519 public key is rejected at M5', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    env.session.handleMessage(env.phone.m3());
    harness.expectThrow(function () {
      env.session.handleMessage(enc.encodeM5(Buffer.alloc(32, 0)));
    }, 'x25519');
    assert.strictEqual(env.session.isTerminal(), true);
    assert.strictEqual(env.session.outcome.reason, 'x25519');
    assert.strictEqual(env.session.nextDeadline(), null);
  });

  suite.ok('a low-order X25519 key fails the zero shared secret check', function () {
    var env = build();
    var lowOrder = Buffer.alloc(32, 0);
    lowOrder[0] = 1;
    env.phone.xp = lowOrder; // the client commits to and sends a low-order key
    env.phone.receiveM2(env.session.m2);
    env.phone.receiveM4(env.session.handleMessage(env.phone.m3()).body);
    env.phone.receiveM6(env.session.handleMessage(env.phone.m5()).body);
    var result = env.session.handleMessage(env.phone.m7());
    assert.strictEqual(result.error, 'x25519');
    assert.strictEqual(env.session.outcome.reason, 'x25519');
  });
}

function grindChecks(suite) {
  suite.ok('m-commitment grind: a ciphertext for another m fails the Ck check', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    env.phone.receiveM4(env.session.handleMessage(env.phone.m3()).body);
    env.phone.receiveM6(env.session.handleMessage(env.phone.m5()).body);
    var other = crypto.randomBytes(32);
    var forged = toyKem.encapsulate(env.phone.md, other);
    var th7 = transcript.th7({
      ctx: env.phone.ctx, np: env.phone.np, nd: env.phone.nd, xp: env.phone.xp,
      xd: env.phone.xd, md: env.phone.md, ct: forged.ct
    });
    var mask = transcript.maskForM(forged.ss, th7);
    var result = env.session.handleMessage(enc.encodeM7(forged.ct, transcript.xor(other, mask)));
    assert.strictEqual(result.error, 'ck');
    assert.strictEqual(env.session.sas(), null);
  });

  suite.ok('masking cheat: the committed m under another ct fails step 6', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    env.phone.receiveM4(env.session.handleMessage(env.phone.m3()).body);
    env.phone.receiveM6(env.session.handleMessage(env.phone.m5()).body);
    var other = crypto.randomBytes(32);
    var forged = toyKem.encapsulate(env.phone.md, other);
    var th7 = transcript.th7({
      ctx: env.phone.ctx, np: env.phone.np, nd: env.phone.nd, xp: env.phone.xp,
      xd: env.phone.xd, md: env.phone.md, ct: forged.ct
    });
    var mask = transcript.maskForM(forged.ss, th7);
    var result = env.session.handleMessage(
      enc.encodeM7(forged.ct, transcript.xor(env.phone.m, mask))
    );
    assert.strictEqual(result.error, 'ct');
    assert.strictEqual(env.session.sas(), null);
  });
}

function confirmChecks(suite) {
  suite.ok('a wrong confirm_p is refused and no prompt appears', function () {
    var env = build();
    toM7(env);
    var result = env.session.handleMessage(enc.encodeM8(Buffer.alloc(32, 0)));
    assert.strictEqual(result.error, 'confirm');
    assert.strictEqual(env.session.outcome.reason, 'confirm');
    assert.strictEqual(env.session.prompt, null);
  });

  suite.ok('M8 out of order is a parse error', function () {
    var env = build();
    env.phone.receiveM2(env.session.m2);
    harness.expectThrow(function () {
      env.session.handleMessage(enc.encodeM8(Buffer.alloc(32, 1)));
    }, 'parse');
    assert.strictEqual(env.session.isTerminal(), true);
    assert.strictEqual(env.session.outcome.reason, 'parse');
    assert.strictEqual(env.session.nextDeadline(), null);
  });
}

function deadlineQueryChecks(suite) {
  suite.ok('nextDeadline is session start plus ttl until a tighter timer applies', function () {
    var env = build();
    assert.strictEqual(env.session.nextDeadline(), env.session.startedAt + env.session.ttlMs);
    toM7(env);
    assert.strictEqual(env.session.nextDeadline(), env.session.m7At + env.session.noM8Ms);
    env.session.handleMessage(env.phone.m8());
    assert.strictEqual(
      env.session.nextDeadline(),
      env.session.approvalStartedAt + env.session.approvalMs
    );
    env.session.prompt.allow();
    assert.strictEqual(env.session.nextDeadline(), null);
  });
}

function run() {
  var suite = harness.makeSuite('session state machine');
  honestChecks(suite);
  deadlineChecks(suite);
  deadlineQueryChecks(suite);
  keyChecks(suite);
  grindChecks(suite);
  confirmChecks(suite);
  return Promise.resolve(suite.summary());
}

module.exports = { run: run };

if (require.main === module) {
  run().then(function (result) {
    console.log(result.passed + ' passed, ' + result.failed + ' failed');
    if (result.failed) process.exitCode = 1;
  }).catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  });
}
