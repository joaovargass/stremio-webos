'use strict';

// Checks the hardened AI recommendation service: the strict reply validator, redaction and bounds of provider
// error text, one model call for identical concurrent requests, and the named limits (retries, byte caps,
// timeout, fallback budget) with their tweaks.json defaults. mac/airecs.js is loaded in a vm sandbox with a
// stubbed listener and a stubbed fetch, so nothing opens a socket. Node 12 compatible syntax.

var assert = require('assert');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var routes = require('../ai-routes');
var harness = require('../pairing/test/support/harness');

var MAC = path.join(__dirname, '..', '..', 'mac');
var TWEAKS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tweaks.json'), 'utf8')).recommendations;
var POOL = [];
for (var n = 1; n <= 40; n++) POOL.push('tt' + ('0000000' + n).slice(-7));
var CANDIDATES = POOL.map(function (id, i) { return { id: id, name: 'Title ' + (i + 1), type: 'movie', year: 2020, genres: ['Drama'], rating: 7.1 }; });
var KEY_TEXT = 'sk-' + 'Zq9'.repeat(8);

function reply(rows) { return JSON.stringify({ rows: rows }); }
function row(extra) { return Object.assign({ title: 'Quiet Space Nights', reason: 'You finished two slow space dramas.', ids: POOL.slice(0, 6) }, extra); }
var VALID = reply([row()]);

function load(env, fetchImpl) {
  var calls = { fetch: 0, bodies: [], listen: 0 };
  var logs = [];
  var sandbox = {
    console: { log: function () { logs.push(Array.prototype.join.call(arguments, ' ')); } },
    process: { env: Object.assign({}, env), exit: function () {} },
    Buffer: Buffer, setTimeout: setTimeout, clearTimeout: clearTimeout, setImmediate: setImmediate, AbortController: AbortController, URL: URL,
    fetch: function (url, opts) { calls.fetch++; calls.bodies.push(JSON.parse(opts.body)); return fetchImpl(url, opts); },
    require: function (name) {
      if (name === 'crypto') return crypto;
      if (name === 'http') return { createServer: function () { return { on: function () {}, listen: function () { calls.listen++; } }; } };
      return require(path.join(MAC, name));
    }
  };
  var source = fs.readFileSync(path.join(MAC, 'airecs.js'), 'utf8') + '\n;this.__api = { checked, prompt, recommend, DEFAULT_LIMITS, limitsFrom };';
  var context = vm.createContext(sandbox);
  vm.runInContext(source, context);
  return { api: context.__api, calls: calls, logs: logs };
}

function answer(content, status) {
  var ok = !status || status === 200;
  return Promise.resolve({ ok: ok, status: status || 200, text: function () { return Promise.resolve(ok ? JSON.stringify({ message: { content: content } }) : content); } });
}

function body(extra) { return Object.assign({ period: 'daily', history: [], candidates: CANDIDATES }, extra); }
function settle(promise) { return promise.then(function (value) { return { ok: true, value: value }; }, function (err) { return { ok: false, err: err }; }); }

var MALFORMED = {
  'empty': '', 'null root': 'null', 'array root': '[]', 'number root': '42', 'no rows key': '{}', 'rows null': '{"rows":null}', 'rows object': '{"rows":{}}',
  'prose': 'Here are some picks for you.', 'fenced': '```json\n' + VALID + '\n```', 'trailing data': VALID + ' extra', 'single quotes': "{'rows': []}",
  'trailing comma': '{"rows":[],}', 'comment': '{"rows":[] /* x */}', 'BOM': '\ufeff' + VALID, 'truncated': VALID.slice(0, 40),
  'missing reason': reply([{ title: 'A', ids: POOL.slice(0, 6) }]), 'missing title': reply([{ reason: 'B', ids: POOL.slice(0, 6) }]),
  'missing ids': reply([{ title: 'A', reason: 'B' }]), 'extra row key': reply([row({ extra: 1 })]), 'extra root key': '{"rows":[],"tool_calls":[]}',
  'title object': reply([row({ title: { text: 'x' } })]), 'title number': reply([row({ title: 7 })]), 'reason number': reply([row({ reason: 5 })]),
  'ids string': reply([row({ ids: POOL.slice(0, 6).join(',') })]), 'ids numbers': reply([row({ ids: [1, 2, 3, 4, 5, 6] })]),
  'empty title': reply([row({ title: '' })]), 'long title': reply([row({ title: 'T'.repeat(61) })]), 'long reason': reply([row({ reason: 'R'.repeat(201) })]),
  'five ids': reply([row({ ids: POOL.slice(0, 5) })]), 'sixteen ids': reply([row({ ids: POOL.slice(0, 16) })]), 'three rows': reply([row(), row(), row()]),
  'foreign id': reply([row({ ids: POOL.slice(0, 5).concat(['tt9999999']) })]), 'duplicate ids': reply([row({ ids: POOL.slice(0, 5).concat([POOL[0]]) })]),
  'zero width': reply([row({ title: 'Quiet\u200bSpace' })]), 'newline': reply([row({ title: 'Quiet\nSpace' })]), 'bidi': reply([row({ title: 'Quiet\u202eSpace' })]),
  'tag char': reply([row({ title: 'Quiet\u{e0049}Space' })]), 'lone surrogate': '{"rows":[{"title":"\\ud800","reason":"r","ids":' + JSON.stringify(POOL.slice(0, 6)) + '}]}',
  'duplicate key': '{"rows":[{"title":"A","title":"B","reason":"r","ids":' + JSON.stringify(POOL.slice(0, 6)) + '}]}', 'duplicate root key': '{"rows":[],"rows":[]}',
  'escaped duplicate key': '{"rows":[{"title":"A","\\u0074itle":"B","reason":"r","ids":' + JSON.stringify(POOL.slice(0, 6)) + '}]}',
  'Infinity': '{"rows":[],"x":Infinity}', 'nesting bomb': '['.repeat(5000) + ']'.repeat(5000), 'deep object': '{"rows":[],"x":' + '['.repeat(40) + ']'.repeat(40) + '}',
  'oversize': '{"rows":[],"pad":"' + 'A'.repeat(70000) + '"}'
};

var chain = Promise.resolve();

function later(label, fn) {
  chain = chain.then(function () { return suite.okAsync(label, fn); });
}

function validatorChecks(suite) {
  suite.ok('checked rejects every malformed reply with an empty list and never throws', function () {
    var api = load({}, function () { return answer(''); }).api;
    var accepted = [];
    Object.keys(MALFORMED).forEach(function (name) {
      var rows = api.checked({ message: { content: MALFORMED[name] } }, CANDIDATES);
      if (rows.length) accepted.push(name);
    });
    assert.deepStrictEqual(accepted, []);
    [null, undefined, {}, { message: null }, { message: { content: null } }, { message: { content: 5 } }].forEach(function (r) {
      assert.deepStrictEqual(api.checked(r, CANDIDATES), []);
    });
    assert.deepStrictEqual(api.checked({ message: { content: VALID } }, null), []);
  });
  suite.ok('checked accepts valid replies, accents and an empty row list', function () {
    var api = load({}, function () { return answer(''); }).api;
    var rows = api.checked({ message: { content: reply([row({ title: 'Noites tranquilas', reason: 'Você viu dois dramas espaciais.' }), row({ ids: POOL.slice(6, 12) })]) } }, CANDIDATES);
    assert.strictEqual(rows.length, 2);
    assert.strictEqual(rows[0].title, 'Noites tranquilas');
    assert.deepStrictEqual(api.checked({ message: { content: reply([]) } }, CANDIDATES), []);
    assert.strictEqual(api.checked({ message: { content: reply([row({ title: 'T'.repeat(60), ids: POOL.slice(0, 15) })]) } }, CANDIDATES).length, 1);
  });
  later('a refused reply answers 200 data with no rows and a fallback marker, not an error', function () {
    var api = load({}, function () { return answer(MALFORMED['foreign id']); }).api;
    return api.recommend(body()).then(function (out) {
      assert.deepStrictEqual(out.rows, []);
      assert.strictEqual(out.fallback, 'rejected');
    });
  });
}

function redactionChecks(suite) {
  later('provider error text is redacted before the thrown message and the log', function () {
    var loaded = load({}, function () { return answer('invalid api key ' + KEY_TEXT + ' and Bearer abc.DEF-123 token=hunter2hunter2', 401); });
    return settle(loaded.api.recommend(body())).then(function (r) {
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.err.status, 502);
      assert.strictEqual(r.err.message.indexOf(KEY_TEXT), -1);
      ['Zq9Zq9', 'abc.DEF-123', 'hunter2'].forEach(function (text) { assert.strictEqual(r.err.message.indexOf(text), -1, text); });
      assert.ok(r.err.message.indexOf('[redacted]') !== -1);
      assert.strictEqual(loaded.calls.fetch, 1, 'a 401 is not retried');
      assert.strictEqual(loaded.logs.join('\n').indexOf('Zq9Zq9'), -1);
    });
  });
  later('provider error text is bounded and stripped of control characters', function () {
    var loaded = load({}, function () { return answer('x\u0000\n'.repeat(20000), 400); });
    return settle(loaded.api.recommend(body())).then(function (r) {
      assert.ok(r.err.message.length <= 'provider HTTP 400: '.length + 200, String(r.err.message.length));
      assert.ok(!/[\u0000-\u001f]/.test(r.err.message));
    });
  });
  later('an answer over the output cap is refused while it streams', function () {
    var cancelled = 0;
    var chunks = 0;
    var loaded = load({}, function () {
      return Promise.resolve({ ok: true, status: 200, body: { getReader: function () {
        return { read: function () { chunks++; return Promise.resolve({ done: false, value: Buffer.alloc(1000, 65) }); }, cancel: function () { cancelled++; return Promise.resolve(); } };
      } } });
    });
    return settle(loaded.api.recommend(body({ limits: { outputMaxBytes: 4096 } }))).then(function (r) {
      assert.strictEqual(r.err.message, 'provider answer too large');
      assert.strictEqual(cancelled, 1);
      assert.ok(chunks <= 6, 'read ' + chunks + ' chunks');
    });
  });
}

function burstChecks(suite) {
  later('100 identical concurrent requests make one model call and none is answered busy', function () {
    var loaded = load({}, function () { return new Promise(function (resolve) { setTimeout(function () { resolve(answer(VALID)); }, 30); }); });
    var all = [];
    for (var i = 0; i < 100; i++) all.push(settle(loaded.api.recommend(body())));
    return Promise.all(all).then(function (results) {
      assert.strictEqual(loaded.calls.fetch, 1);
      assert.strictEqual(results.filter(function (r) { return r.ok; }).length, 100);
      assert.strictEqual(results.filter(function (r) { return !r.ok && r.err.status === 429; }).length, 0);
      return loaded.api.recommend(body());
    }).then(function () { assert.strictEqual(loaded.calls.fetch, 1, 'the next request is served from the kept answer'); });
  });
  later('different requests beyond the queue limit are still answered busy', function () {
    var loaded = load({ AI_QUEUE_MAX: '2' }, function () { return new Promise(function (resolve) { setTimeout(function () { resolve(answer(VALID)); }, 30); }); });
    var all = [1, 2, 3, 4].map(function (i) { return settle(loaded.api.recommend(body({ language: 'l' + i }))); });
    return Promise.all(all).then(function (results) {
      assert.strictEqual(results.filter(function (r) { return !r.ok && r.err.status === 429; }).length, 2);
    });
  });
  later('concurrent identical requests that fail all get the same failure with one attempt chain', function () {
    var loaded = load({}, function () { return answer('upstream', 500); });
    var all = [];
    for (var i = 0; i < 20; i++) all.push(settle(loaded.api.recommend(body({ limits: { retryBackoffMs: 0 } }))));
    return Promise.all(all).then(function (results) {
      assert.strictEqual(loaded.calls.fetch, 3);
      assert.ok(results.every(function (r) { return !r.ok && r.err.status === 502; }));
    });
  });
}

function limitChecks(suite) {
  suite.ok('the defaults in the service and in tweaks.json are the documented ones', function () {
    var api = load({}, function () { return answer(''); }).api;
    var expected = { providerTimeoutMs: 240000, retryMax: 2, retryBackoffMs: 250, inputMaxBytes: 65536, outputMaxBytes: 65536, fallbackBudgetMs: 200, answerMaxTokens: 900, temperature: 0.4 };
    assert.deepStrictEqual(JSON.parse(JSON.stringify(api.DEFAULT_LIMITS)), expected);
    var map = { providerTimeoutMs: 'aiProviderTimeoutMs', retryMax: 'aiRetryMax', retryBackoffMs: 'aiRetryBackoffMs', inputMaxBytes: 'aiInputMaxBytes', outputMaxBytes: 'aiOutputMaxBytes', fallbackBudgetMs: 'aiFallbackBudgetMs', answerMaxTokens: 'aiAnswerMaxTokens', temperature: 'aiTemperature' };
    Object.keys(map).forEach(function (name) { assert.strictEqual(TWEAKS[map[name]], expected[name], map[name]); });
    assert.ok(TWEAKS.aiProviderTimeoutMs < TWEAKS.aiTimeoutMs && TWEAKS.aiTimeoutMs < TWEAKS.aiDeadlineMs, 'provider < TV request < TV deadline');
  });
  suite.ok('env sets the default and request values are clamped to the allowed range', function () {
    var api = load({ AI_RETRY_MAX: '1', AI_TIMEOUT_MS: '300' }, function () { return answer(''); }).api;
    assert.strictEqual(api.DEFAULT_LIMITS.retryMax, 1);
    assert.strictEqual(api.DEFAULT_LIMITS.providerTimeoutMs, 300);
    var lim = api.limitsFrom({ limits: { retryMax: 99, inputMaxBytes: 1, outputMaxBytes: 'x', providerTimeoutMs: 1e12, fallbackBudgetMs: 2.5 } });
    assert.strictEqual(lim.retryMax, 5);
    assert.strictEqual(lim.inputMaxBytes, 1024);
    assert.strictEqual(lim.outputMaxBytes, 65536);
    assert.strictEqual(lim.providerTimeoutMs, 600000);
    assert.strictEqual(lim.fallbackBudgetMs, 200);
    var sampling = api.limitsFrom({ limits: { temperature: 9, answerMaxTokens: 1 } });
    assert.strictEqual(sampling.temperature, 2);
    assert.strictEqual(sampling.answerMaxTokens, 16);
    assert.strictEqual(api.limitsFrom({ limits: { temperature: 0.7 } }).temperature, 0.7);
    assert.strictEqual(api.limitsFrom({ limits: { temperature: '0.7' } }).temperature, 0.4);
    [null, 'x', [], 7].forEach(function (value) { assert.strictEqual(api.limitsFrom({ limits: value }).retryMax, 1); });
  });
  suite.ok('the TV job body carries the tweaks limits and drops limits sent by the page', function () {
    var text = JSON.stringify({ period: 'daily', limits: { retryMax: 99, evil: 1 }, candidates: [] });
    var sent = JSON.parse(routes.withLimits(text, TWEAKS));
    assert.deepStrictEqual(sent.limits, { providerTimeoutMs: 240000, retryMax: 2, retryBackoffMs: 250, inputMaxBytes: 65536, outputMaxBytes: 65536, fallbackBudgetMs: 200, answerMaxTokens: 900, temperature: 0.4 });
    assert.strictEqual(sent.period, 'daily');
    assert.deepStrictEqual(JSON.parse(routes.withLimits(text, {})).limits, {});
    assert.strictEqual(routes.withLimits('not json', TWEAKS), 'not json');
    assert.strictEqual(routes.withLimits('[1]', TWEAKS), '[1]');
  });
}

function timingChecks(suite) {
  later('retryMax bounds the attempts on server errors and a refusal is never retried', function () {
    var run = function (retryMax, status) {
      var loaded = load({}, function () { return answer('boom', status); });
      return settle(loaded.api.recommend(body({ limits: { retryMax: retryMax, retryBackoffMs: 0 } }))).then(function () { return loaded.calls.fetch; });
    };
    return Promise.all([run(0, 500), run(2, 500), run(1, 429), run(2, 400)]).then(function (counts) {
      assert.deepStrictEqual(counts, [1, 3, 2, 1]);
    });
  });
  later('a hanging provider is cut at the provider timeout without a retry', function () {
    var loaded = load({}, function (url, opts) {
      return new Promise(function (resolve, reject) { opts.signal.addEventListener('abort', function () { reject(new Error('aborted')); }); });
    });
    var started = Date.now();
    return settle(loaded.api.recommend(body({ limits: { providerTimeoutMs: 150, retryBackoffMs: 0 } }))).then(function (r) {
      var took = Date.now() - started;
      assert.strictEqual(r.err.status, 504);
      assert.strictEqual(loaded.calls.fetch, 1);
      assert.ok(took >= 140 && took < 1500, String(took));
    });
  });
  later('the fallback is answered inside the fallback budget and the log says so', function () {
    var loaded = load({}, function () { return answer('prose, not json'); });
    var started = Date.now();
    return loaded.api.recommend(body({ limits: { fallbackBudgetMs: 200 } })).then(function (out) {
      assert.ok(Date.now() - started < 200);
      assert.deepStrictEqual(out.rows, []);
      assert.ok(loaded.logs.some(function (line) { return /answered in \d+ of 200 ms/.test(line); }));
    });
  });
}

function promptChecks(suite) {
  suite.ok('the prompt is trimmed to the input cap and an impossible cap is refused', function () {
    var api = load({}, function () { return answer(''); }).api;
    var big = []; for (var i = 0; i < 150; i++) big.push(Object.assign({}, CANDIDATES[0], { id: 'tt' + (1000000 + i), name: 'N'.repeat(80) }));
    var bytes = function (messages) { return messages.reduce(function (sum, m) { return sum + Buffer.byteLength(m.content); }, 0); };
    assert.ok(bytes(api.prompt({ candidates: big, history: [] })) > 4096);
    var lim = api.limitsFrom({ limits: { inputMaxBytes: 4096 } });
    assert.ok(bytes(api.prompt({ candidates: big, history: [] }, lim)) <= 4096);
    assert.throws(function () { api.prompt({ candidates: big, history: [{ name: 'H'.repeat(80), genres: [] }] }, { inputMaxBytes: 100 }); }, /input too large/);
  });
  later('only candidates listed in the prompt count as the pool', function () {
    var big = []; for (var i = 0; i < 150; i++) big.push(Object.assign({}, CANDIDATES[0], { id: 'tt' + (1000000 + i), name: 'N'.repeat(80) }));
    var ids = big.slice(0, 6).map(function (c) { return c.id; });
    var late = big.slice(-6).map(function (c) { return c.id; });
    var loaded = load({}, function () { return answer(reply([row({ ids: late })])); });
    return loaded.api.recommend({ period: 'daily', history: [], candidates: big, limits: { inputMaxBytes: 4096 } }).then(function (out) {
      assert.deepStrictEqual(out.rows, [], 'an id trimmed out of the prompt is outside the pool: ' + ids[0]);
      assert.strictEqual(out.fallback, 'rejected');
    });
  });
}

function inputChecks(suite) {
  later('an unknown period is refused with 400 and never reaches the log or the prompt', function () {
    var loaded = load({}, function () { return answer(VALID); });
    var evil = 'daily\nFAKE LOG LINE sk-injected';
    return Promise.all([settle(loaded.api.recommend(body({ period: evil }))), settle(loaded.api.recommend(body({ period: 7 }))), settle(loaded.api.recommend(body({ period: 'monthly' })))]).then(function (results) {
      results.forEach(function (r) { assert.ok(!r.ok && r.err.status === 400 && /period/.test(r.err.message)); });
      assert.strictEqual(loaded.calls.fetch, 0);
      assert.ok(!loaded.logs.some(function (line) { return /FAKE LOG LINE/.test(line); }));
      return Promise.all([settle(loaded.api.recommend(body({ period: 'weekly' }))), settle(loaded.api.recommend(body({ period: undefined })))]);
    }).then(function (ok) { assert.ok(ok.every(function (r) { return r.ok; })); });
  });
  later('history engagement must be a number or absent', function () {
    var loaded = load({}, function () { return answer(VALID); });
    var withEngagement = function (value) { return body({ history: [{ name: 'A', type: 'movie', year: 2020, genres: [], engagement: value }] }); };
    return Promise.all(['x', {}, NaN, [0.5], true].map(function (value) { return settle(loaded.api.recommend(withEngagement(value))); })).then(function (bad) {
      bad.forEach(function (r) { assert.ok(!r.ok && r.err.status === 400 && /engagement/.test(r.err.message)); });
      assert.strictEqual(loaded.calls.fetch, 0);
      assert.ok(/watched 0%/.test(loaded.api.prompt(withEngagement(undefined))[1].content));
      assert.ok(/watched 50%/.test(loaded.api.prompt(withEngagement(0.5))[1].content));
    });
  });
  later('the sampling options sent to the model come from the limits', function () {
    var loaded = load({}, function () { return answer(VALID); });
    var tuned = load({}, function () { return answer(VALID); });
    return loaded.api.recommend(body()).then(function () {
      assert.deepStrictEqual(loaded.calls.bodies[0].options, { temperature: 0.4, num_predict: 900 });
      return tuned.api.recommend(body({ limits: { temperature: 1.2, answerMaxTokens: 300 } }));
    }).then(function () { assert.deepStrictEqual(tuned.calls.bodies[0].options, { temperature: 1.2, num_predict: 300 }); });
  });
}

var suite = harness.makeSuite('airecs hardening');
validatorChecks(suite);
redactionChecks(suite);
burstChecks(suite);
limitChecks(suite);
timingChecks(suite);
promptChecks(suite);
inputChecks(suite);
chain.then(function () {
  var sum = suite.summary();
  console.log(sum.passed + ' passed, ' + sum.failed + ' failed');
  process.exit(sum.failed ? 1 : 0);
});
