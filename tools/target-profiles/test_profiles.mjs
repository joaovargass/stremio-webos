#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_FEATURES, FEATURE_IDS } from "./data/features.mjs";
import { PROFILES } from "./profiles.mjs";
import { scanFile } from "./rules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(here, "check_profiles.mjs");
const ALL_ON = { id: "all", label: "all", chromeVersion: 0 };
const ALL_OFF = { id: "none", label: "none", chromeVersion: 999 };
const m63 = PROFILES["samsung-m63"];
const lg = PROFILES["lg-chrome68"];

const REQUIRED = [
  "js/optional-chaining",
  "js/nullish-coalescing",
  "js/class-fields",
  "js/private-fields",
  "js/private-methods",
  "js/static-blocks",
  "js/bigint",
  "js/numeric-separators",
  "js/object-spread",
  "js/object-rest",
  "js/for-await",
  "js/optional-catch",
  "js/regex-lookbehind",
  "js/regex-named-groups",
  "js/regex-dotall",
  "js/regex-unicode-properties",
  "js/logical-assignment",
  "js/top-level-await",
  "js/exponent",
  "js/async-functions",
  "js/dynamic-import",
  "js/import-meta",
  "js/async-generators",
  "js/array-flat",
  "js/from-entries",
  "js/match-all",
  "js/replace-all",
  "js/array-at",
  "js/find-last",
  "js/object-has-own",
  "js/global-this",
  "js/queue-microtask",
  "js/promise-any",
  "js/weak-ref",
  "js/finalization-registry",
  "js/abort-controller",
  "js/abort-timeout",
  "js/intl-relative-time",
  "js/intl-list-format",
  "js/intl-segmenter",
  "js/structured-clone",
  "js/promise-all-settled",
  "js/promise-finally",
  "js/resize-observer",
  "js/intersection-observer",
  "js/bigint-call",
  "js/wasm-shared",
  "css/scroll-snap",
  "css/clamp",
  "css/min-max",
  "css/focus-visible",
  "css/is-where",
  "css/has",
  "css/viewport-dynamic",
  "css/aspect-ratio",
  "css/flex-gap",
  "css/inset",
  "css/backdrop-filter",
  "css/overscroll-behavior",
  "css/env",
  "css/color-mix",
  "css/container",
  "css/logical-longhand",
  "css/logical-shorthand",
  "css/content-visibility",
  "css/sticky",
  "css/conic-gradient",
  "css/layer",
];

const FIXTURES = {
  "js/optional-chaining": ["a.js", "const x = a.b;\n", "const x = a?.b;\n"],
  "js/nullish-coalescing": ["a.js", "const x = a || b;\n", "const x = a ?? b;\n"],
  "js/class-fields": ["a.js", "class A { m() { this.x = 1; } }\n", "class A { x = 1; }\n"],
  "js/private-fields": ["a.js", "class A { m() { this.x = 1; } }\n", "class A { #x = 1; }\n"],
  "js/private-methods": ["a.js", "class A { m() {} }\n", "class A { #m() {} }\n"],
  "js/static-blocks": ["a.js", "class A { static m() {} }\n", "class A { static { this.x = 1; } }\n"],
  "js/bigint": ["a.js", "const n = 1;\n", "const n = 1n;\n"],
  "js/numeric-separators": ["a.js", "const n = 1000;\n", "const n = 1_000;\n"],
  "js/object-spread": ["a.js", "const o = Object.assign({}, a);\n", "const o = { ...a };\n"],
  "js/object-rest": ["a.js", "const id = user.id;\n", "const { id, ...rest } = user;\n"],
  "js/for-await": ["a.js", "async function f(s) { for (const c of s) {} }\n", "async function f(s) { for await (const c of s) {} }\n"],
  "js/optional-catch": ["a.js", "try { a(); } catch (e) {}\n", "try { a(); } catch {}\n"],
  "js/regex-lookbehind": ["a.js", "const r = /x/;\n", "const r = /(?<=x)y/;\n"],
  "js/regex-named-groups": ["a.js", "const r = /(x)/;\n", "const r = /(?<n>x)/;\n"],
  "js/regex-dotall": ["a.js", "const r = /./;\n", "const r = /./s;\n"],
  "js/regex-unicode-properties": ["a.js", "const r = /\\w/u;\n", "const r = /\\p{Letter}/u;\n"],
  "js/logical-assignment": ["a.js", "a = a || b;\n", "a ||= b;\n"],
  "js/top-level-await": ["a.js", "async function f() { await p; }\n", "await p;\n"],
  "js/exponent": ["a.js", "const n = Math.pow(2, 3);\n", "const n = 2 ** 3;\n"],
  "js/async-functions": ["a.js", "function f() {}\n", "async function f() {}\n"],
  "js/dynamic-import": ["a.js", "const m = x;\n", "const m = import(\"./x.js\");\n"],
  "js/import-meta": ["a.js", "const u = \"\";\n", "const u = import.meta.url;\n"],
  "js/async-generators": ["a.js", "function* g() {}\n", "async function* g() {}\n"],
  "js/array-flat": ["a.js", "const x = [1].map((n) => n);\n", "const x = [1].flatMap((n) => [n]);\n"],
  "js/from-entries": ["a.js", "const x = Object.keys(o);\n", "const x = Object.fromEntries(e);\n"],
  "js/match-all": ["a.js", "const x = s.match(/x/g);\n", "const x = s.matchAll(/x/g);\n"],
  "js/replace-all": ["a.js", "const x = s.replace(/x/g, y);\n", "const x = s.replaceAll(\"x\", y);\n"],
  "js/array-at": ["a.js", "const x = a[0];\n", "const x = a.at(-1);\n"],
  "js/find-last": ["a.js", "const x = a.find((n) => n);\n", "const x = a.findLast((n) => n);\n"],
  "js/object-has-own": ["a.js", "const x = Object.keys(o);\n", "const x = Object.hasOwn(o, k);\n"],
  "js/global-this": ["a.js", "const x = window;\n", "const x = globalThis;\n"],
  "js/queue-microtask": ["a.js", "Promise.resolve().then(f);\n", "queueMicrotask(f);\n"],
  "js/promise-any": ["a.js", "Promise.race(xs);\n", "Promise.any(xs);\n"],
  "js/weak-ref": ["a.js", "const x = obj;\n", "const x = new WeakRef(obj);\n"],
  "js/finalization-registry": ["a.js", "const x = 1;\n", "const x = new FinalizationRegistry(() => {});\n"],
  "js/abort-controller": ["a.js", "const x = 1;\n", "const x = new AbortController();\n"],
  "js/abort-timeout": ["a.js", "const x = 1;\n", "AbortSignal.timeout(1);\n"],
  "js/intl-relative-time": ["a.js", "const x = Intl;\n", "new Intl.RelativeTimeFormat();\n"],
  "js/intl-list-format": ["a.js", "const x = Intl;\n", "new Intl.ListFormat();\n"],
  "js/intl-segmenter": ["a.js", "const x = Intl;\n", "new Intl.Segmenter();\n"],
  "js/structured-clone": ["a.js", "const x = 1;\n", "structuredClone(x);\n"],
  "js/promise-all-settled": ["a.js", "Promise.all(xs);\n", "Promise.allSettled(xs);\n"],
  "js/promise-finally": ["a.js", "Promise.all(xs);\n", "p.finally(() => {});\n"],
  "js/resize-observer": ["a.js", "const x = 1;\n", "new ResizeObserver(() => {});\n"],
  "js/intersection-observer": ["a.js", "const x = 1;\n", "new IntersectionObserver(() => {});\n"],
  "js/bigint-call": ["a.js", "const n = 1;\n", "const n = BigInt(1);\n"],
  "js/wasm-shared": ["a.js", "new WebAssembly.Memory({ initial: 1 });\n", "new WebAssembly.Memory({ initial: 1, shared: true });\n"],
  "css/scroll-snap": ["a.css", ".x { display: block; }\n", ".x { scroll-snap-type: x mandatory; }\n"],
  "css/clamp": ["a.css", ".x { width: 1px; }\n", ".x { width: clamp(1px, 2px, 3px); }\n"],
  "css/min-max": ["a.css", ".x { width: 1px; }\n", ".x { width: min(1px, 2px); }\n"],
  "css/focus-visible": ["a.css", ".x:focus { color: red; }\n", ".x:focus-visible { color: red; }\n"],
  "css/is-where": ["a.css", ".a, .b { color: red; }\n", ":is(.a, .b) { color: red; }\n"],
  "css/has": ["a.css", ".x .y { color: red; }\n", ".x:has(.y) { color: red; }\n"],
  "css/viewport-dynamic": ["a.css", ".x { height: 100vh; }\n", ".x { height: 100dvh; }\n"],
  "css/aspect-ratio": ["a.css", "@media (min-aspect-ratio: 16/9) { .x { color: red; } }\n", ".x { aspect-ratio: 16/9; }\n"],
  "css/flex-gap": ["a.css", ".x { display: grid; gap: 8px; }\n", ".x { display: flex; gap: 8px; }\n"],
  "css/inset": ["a.css", ".x { top: 0; }\n", ".x { inset: 0; }\n"],
  "css/backdrop-filter": ["a.css", ".x { filter: blur(1px); }\n", ".x { backdrop-filter: blur(1px); }\n"],
  "css/overscroll-behavior": ["a.css", ".x { overflow: auto; }\n", ".x { overscroll-behavior: contain; }\n"],
  "css/env": ["a.css", ".x { padding: 0; }\n", ".x { padding: env(safe-area-inset-top); }\n"],
  "css/color-mix": ["a.css", ".x { color: red; }\n", ".x { color: color-mix(in srgb, red, blue); }\n"],
  "css/container": ["a.css", ".x { color: red; }\n", "@container (min-width: 1px) { .x { color: red; } }\n"],
  "css/logical-longhand": ["a.css", ".x { padding-left: 8px; }\n", ".x { padding-inline-start: 8px; }\n"],
  "css/logical-shorthand": ["a.css", ".x { padding: 8px; }\n", ".x { padding-inline: 8px; }\n"],
  "css/content-visibility": ["a.css", ".x { visibility: hidden; }\n", ".x { content-visibility: auto; }\n"],
  "css/sticky": ["a.css", ".x { position: relative; }\n", ".x { position: sticky; }\n"],
  "css/conic-gradient": ["a.css", ".x { background: red; }\n", ".x { background: conic-gradient(red, blue); }\n"],
  "css/layer": ["a.css", ".x { color: red; }\n", "@layer base { .x { color: red; } }\n"],
};

function rulesOf(findings) {
  return new Set(findings.map((f) => f.rule));
}

function runChecker(args, extra = {}) {
  return spawnSync(process.execPath, [checker, ...args], {
    encoding: "utf8",
    cwd: path.join(here, "../.."),
    ...extra,
  });
}

assert.deepEqual([...FEATURE_IDS].sort(), [...REQUIRED].sort());
assert.equal(ALL_FEATURES.length, REQUIRED.length);

for (const id of REQUIRED) {
  const fx = FIXTURES[id];
  assert.ok(fx, `missing fixture ${id}`);
  const [file, pass, fail] = fx;
  const failHits = scanFile(file, fail, ALL_ON).filter((f) => f.rule === id);
  assert.ok(failHits.length > 0, `expected ${id} on fail fixture`);
  const passHits = scanFile(file, pass, ALL_ON).filter((f) => f.rule === id);
  assert.equal(passHits.length, 0, `${id} false positive on pass fixture`);
  assert.equal(scanFile(file, fail, ALL_OFF).filter((f) => f.rule === id).length, 0);
}

assert.equal(scanFile("a.js", "const x = 1;\n", m63).length, 0);
assert.ok(rulesOf(scanFile("a.js", "const x = a?.b;\n", m63)).has("js/optional-chaining"));
assert.equal(scanFile("a.js", "const s = \"a?.b\";\n// a?.b\nconst x = 1;\n", m63).length, 0);
assert.equal(scanFile("a.js", "const s = \"1_000\";\n", ALL_ON).filter((f) => f.rule === "js/numeric-separators").length, 0);

assert.equal(scanFile("a.js", "const x = [1].map((n) => n);\n", m63).length, 0);
assert.ok(rulesOf(scanFile("a.js", "const x = [1].flatMap((n) => [n]);\n", m63)).has("js/array-flat"));
assert.equal(scanFile("a.js", "const s = \"flatMap\";\n// Object.fromEntries\nconst x = 1;\n", m63).length, 0);

assert.equal(scanFile("a.css", ".x { display: block; }\n", m63).length, 0);
assert.ok(rulesOf(scanFile("a.css", ".x { width: clamp(1px, 2px, 3px); }\n", m63)).has("css/clamp"));
assert.equal(scanFile("a.css", ".x::before { content: \"clamp(1px, 2px, 3px)\"; }\n", m63).length, 0);

const commentShift = scanFile("a.js", "// this comment shifts indexes\nconst x = a?.b;\n", m63);
assert.equal(commentShift.length, 1);
assert.equal(commentShift[0].line, 2);

assert.ok(rulesOf(scanFile("a.js", "const n = 1n;\n", m63)).has("js/bigint"));
assert.equal(scanFile("a.js", "const n = 1n;\n", lg).filter((f) => f.rule === "js/bigint").length, 0);
assert.ok(rulesOf(scanFile("a.js", "new ResizeObserver(() => {});\n", m63)).has("js/resize-observer"));
assert.equal(scanFile("a.js", "new ResizeObserver(() => {});\n", lg).filter((f) => f.rule === "js/resize-observer").length, 0);
assert.equal(scanFile("a.js", "const { id, ...rest } = user;\n", m63).filter((f) => f.rule === "js/object-rest").length, 0);
assert.equal(scanFile("a.js", "try { a(); } catch {}\n", lg).filter((f) => f.rule === "js/optional-catch").length, 0);

const safari = PROFILES["mac-safari"];
assert.ok(rulesOf(scanFile("a.css", ".x { backdrop-filter: blur(1px); }\n", safari)).has("css/backdrop-filter"));
assert.equal(scanFile("a.css", ".x:has(.y) { color: red; }\n", safari).filter((f) => f.rule === "css/has").length, 0);
assert.equal(scanFile("a.js", "const x = a?.b;\n", PROFILES["web-modern"]).length, 0);

const help = runChecker(["--help"]);
assert.equal(help.status, 0);
assert.match(help.stdout, /Usage:/);

const eq = runChecker(["--profile=samsung-m63", path.join(here, "profiles.mjs")]);
assert.notEqual(eq.status, 2);

const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-checker-empty-"));
const zero = runChecker(["--profile", "samsung-m63", emptyDir]);
assert.equal(zero.status, 2);
assert.match(zero.stderr, /No files scanned/);

const jsonErr = runChecker(["--json", "--profile", "no-such"]);
assert.equal(jsonErr.status, 2);
assert.match(jsonErr.stdout, /"error"/);

process.stdout.write("ok\n");
