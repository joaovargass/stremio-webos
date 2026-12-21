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
const safari = PROFILES["mac-safari"];
const modern = PROFILES["web-modern"];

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
  "js/private-in",
  "js/regex-indices",
  "js/regex-unicode-sets",
  "js/import-attributes",
  "js/export-ns-from",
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
  "js/intl-plural-rules",
  "js/fetch-signal",
  "js/string-trim-start",
  "js/clipboard",
  "js/intl-format-to-parts",
  "js/toggle-attribute",
  "js/intl-locale",
  "js/intl-display-names",
  "js/array-to-sorted",
  "js/object-group-by",
  "js/promise-with-resolvers",
  "js/array-from-async",
  "css/scroll-snap",
  "css/clamp",
  "css/min-max",
  "css/focus-visible",
  "css/is-where",
  "css/has",
  "css/viewport-dynamic",
  "css/aspect-ratio",
  "css/flex-gap",
  "css/grid-gap",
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
  "css/display-contents",
  "css/color-scheme",
  "css/property",
  "css/accent-color",
  "css/scrollbar-gutter",
  "css/prefers-color-scheme",
  "css/popover-open",
  "css/subgrid",
  "css/starting-style",
  "css/view-transitions",
  "css/anchor-positioning",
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
  "js/private-in": ["a.js", "class A { m(o) { return \"x\" in o; } }\n", "class A { #x; m(o) { return #x in o; } }\n"],
  "js/regex-indices": ["a.js", "const r = /x/;\n", "const r = /x/d;\n"],
  "js/regex-unicode-sets": ["a.js", "const r = /[a]/u;\n", "const r = /[a]/v;\n"],
  "js/import-attributes": ["a.js", "import x from \"./x.js\";\n", "import x from \"./x.js\" with { type: \"json\" };\n"],
  "js/export-ns-from": ["a.js", "export * from \"./x.js\";\n", "export * as ns from \"./x.js\";\n"],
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
  "js/intl-plural-rules": ["a.js", "const x = Intl;\n", "new Intl.PluralRules(\"pt-BR\");\n"],
  "js/fetch-signal": ["a.js", "fetch(url);\n", "fetch(url, { signal: ac.signal });\n"],
  "js/string-trim-start": ["a.js", "s.trim();\n", "s.trimStart();\n"],
  "js/clipboard": ["a.js", "navigator.language;\n", "navigator.clipboard.writeText(t);\n"],
  "js/intl-format-to-parts": ["a.js", "new Intl.NumberFormat().format(1);\n", "new Intl.NumberFormat().formatToParts(1);\n"],
  "js/toggle-attribute": ["a.js", "el.setAttribute(n, v);\n", "el.toggleAttribute(n);\n"],
  "js/intl-locale": ["a.js", "const x = Intl;\n", "new Intl.Locale(\"pt-BR\");\n"],
  "js/intl-display-names": ["a.js", "const x = Intl;\n", "new Intl.DisplayNames([\"en\"], { type: \"region\" });\n"],
  "js/array-to-sorted": ["a.js", "a.sort();\n", "a.toSorted();\n"],
  "js/object-group-by": ["a.js", "Object.keys(o);\n", "Object.groupBy(xs, f);\n"],
  "js/promise-with-resolvers": ["a.js", "new Promise(f);\n", "Promise.withResolvers();\n"],
  "js/array-from-async": ["a.js", "Array.from(xs);\n", "Array.fromAsync(xs);\n"],
  "css/scroll-snap": ["a.css", ".x { display: block; }\n", ".x { scroll-snap-type: x mandatory; }\n"],
  "css/clamp": ["a.css", ".x { width: 1px; }\n", ".x { width: clamp(1px, 2px, 3px); }\n"],
  "css/min-max": ["a.css", ".x { width: 1px; }\n", ".x { width: min(1px, 2px); }\n"],
  "css/focus-visible": ["a.css", ".x:focus { color: red; }\n", ".x:focus-visible { color: red; }\n"],
  "css/is-where": ["a.css", ".a, .b { color: red; }\n", ":is(.a, .b) { color: red; }\n"],
  "css/has": ["a.css", ".x .y { color: red; }\n", ".x:has(.y) { color: red; }\n"],
  "css/viewport-dynamic": ["a.css", ".x { height: 100vh; }\n", ".x { height: 100dvh; }\n"],
  "css/aspect-ratio": ["a.css", "@media (min-aspect-ratio: 16/9) { .x { color: red; } }\n", ".x { aspect-ratio: 16/9; }\n"],
  "css/flex-gap": ["a.css", ".x { display: grid; gap: 8px; }\n", ".x { display: flex; gap: 8px; }\n"],
  "css/grid-gap": ["a.css", ".x { display: grid; grid-gap: 8px; }\n", ".x { display: grid; gap: 8px; }\n"],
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
  "css/display-contents": ["a.css", ".x { display: block; }\n", ".x { display: contents; }\n"],
  "css/color-scheme": ["a.css", ".x { color: red; }\n", ".x { color-scheme: dark; }\n"],
  "css/property": ["a.css", ".x { color: red; }\n", "@property --x { syntax: \"<color>\"; inherits: false; initial-value: red; }\n"],
  "css/accent-color": ["a.css", ".x { color: red; }\n", ".x { accent-color: red; }\n"],
  "css/scrollbar-gutter": ["a.css", ".x { overflow: auto; }\n", ".x { scrollbar-gutter: stable; }\n"],
  "css/prefers-color-scheme": ["a.css", "@media (min-width: 1px) { .x { color: red; } }\n", "@media (prefers-color-scheme: dark) { .x { color: red; } }\n"],
  "css/popover-open": ["a.css", ".x:open { color: red; }\n", ".x:popover-open { color: red; }\n"],
  "css/subgrid": ["a.css", ".x { display: grid; }\n", ".x { grid-template-columns: subgrid; }\n"],
  "css/starting-style": ["a.css", ".x { color: red; }\n", "@starting-style { .x { color: red; } }\n"],
  "css/view-transitions": ["a.css", ".x { color: red; }\n", ".x { view-transition-name: card; }\n"],
  "css/anchor-positioning": ["a.css", ".x { position: absolute; }\n", ".x { anchor-name: --a; }\n"],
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
assert.ok(rulesOf(scanFile("a.js", "`${a?.b}`;\n", m63)).has("js/optional-chaining"));
assert.equal(scanFile("a.js", "const r = /a?.b/;\n", m63).filter((f) => f.rule === "js/optional-chaining").length, 0);
assert.equal(scanFile("a.js", "typeof WeakRef;\n", m63).filter((f) => f.rule === "js/weak-ref").length, 0);
assert.ok(rulesOf(scanFile("a.js", "log(typeof WeakRef, new WeakRef(o));\n", m63)).has("js/weak-ref"));
assert.equal(scanFile("a.js", "let a, WeakRef = 1;\n", m63).filter((f) => f.rule === "js/weak-ref").length, 0);
assert.equal(scanFile("a.js", "const c = typeof WeakRef !== 'undefined' ? new WeakRef(o) : null;\n", m63).filter((f) => f.rule === "js/weak-ref").length, 0);
assert.ok(rulesOf(scanFile("a.js", "const c = typeof Other !== 'undefined' ? new WeakRef(o) : null;\n", m63)).has("js/weak-ref"));

assert.ok(rulesOf(scanFile("a.js", "new Intl.PluralRules(\"pt-BR\");\n", ALL_ON)).has("js/intl-plural-rules"));
assert.equal(scanFile("a.js", "new Intl.PluralRules(\"pt-BR\");\n", m63).filter((f) => f.rule === "js/intl-plural-rules").length, 0);
assert.ok(rulesOf(scanFile("a.css", ".card { display: contents; }\n", m63)).has("css/display-contents"));
assert.ok(rulesOf(scanFile("a.css", ".x { display: grid; gap: 8px; }\n", m63)).has("css/grid-gap"));
assert.equal(scanFile("a.css", ".x { display: grid; gap: 8px; }\n", m63).filter((f) => f.rule === "css/flex-gap").length, 0);
assert.equal(
  scanFile("a.css", "@media (max-width: 600px) { .l { display: grid; gap: 8px; } .r { display: flex; } }\n", m63).filter(
    (f) => f.rule === "css/flex-gap"
  ).length,
  0
);
assert.ok(
  rulesOf(scanFile("a.css", "@media (max-width: 600px) { .l { display: grid; gap: 8px; } .r { display: flex; } }\n", m63)).has(
    "css/grid-gap"
  )
);
// An @supports block guards a hit only when its condition names the hit's own feature.
assert.ok(rulesOf(scanFile("a.css", "@supports (width: 1px) { .x { width: clamp(1px, 2px, 3px); } }\n", m63)).has("css/clamp"));
assert.equal(
  scanFile("a.css", "@supports (aspect-ratio: 1) { .x { aspect-ratio: 1; } }\n", m63).filter((f) => f.rule === "css/aspect-ratio").length,
  0
);
assert.ok(
  rulesOf(scanFile("a.css", "@supports (display: grid) { .x { display: flex; gap: 8px; } }\n", m63)).has("css/flex-gap")
);
assert.equal(
  scanFile("a.css", "@supports (gap: 8px) { .x { display: flex; gap: 8px; } }\n", m63).filter((f) => f.rule === "css/flex-gap")
    .length,
  0
);
assert.ok(
  rulesOf(
    scanFile("a.css", "@media (max-width: 600px) { @supports (width: 1px) { .x { width: clamp(1px, 2px, 3px); } } }\n", m63)
  ).has("css/clamp")
);
assert.ok(
  rulesOf(scanFile("a.css", "@supports not (width: 1px) { .x { width: clamp(1px, 2px, 3px); } }\n", m63)).has("css/clamp")
);
assert.ok(rulesOf(scanFile("a.css", "@media (min-width: min(1px, 2px)) { .x { color: red; } }\n", m63)).has("css/min-max"));
assert.ok(rulesOf(scanFile("a.css", ".x { background: linear-gradient(clamp(1px, 2px, 3px), red); }\n", m63)).has("css/clamp"));
assert.ok(rulesOf(scanFile("a.css", ".x { width: var(--w, clamp(1px, 2px, 3px)); }\n", m63)).has("css/clamp"));
assert.ok(rulesOf(scanFile("a.css", ".x { display: flex; row-gap: 8px; }\n", ALL_ON)).has("css/flex-gap"));
assert.equal(scanFile("a.css", ".x { -webkit-backdrop-filter: blur(1px); }\n", safari).filter((f) => f.rule === "css/backdrop-filter").length, 0);
assert.ok(rulesOf(scanFile("a.css", ".x { position: -webkit-sticky; }\n", ALL_ON)).has("css/sticky"));
assert.equal(scanFile("a.js", "class A { x = 1; }\n", { id: "s15", safariVersion: 15 }).filter((f) => f.rule === "js/class-fields").length, 0);
assert.ok(rulesOf(scanFile("a.js", "function (\n", modern)).has("syntax/parse-error"));
assert.equal(scanFile("a.js", "function (\n", modern).filter((f) => f.rule !== "syntax/parse-error").length, 0);
assert.ok(rulesOf(scanFile("a.css", ".a::before { content: \\{; }\n.b { display: flex; gap: 8px; }\n", m63)).has("css/flex-gap"));
assert.ok(rulesOf(scanFile("a.css", "} .b { display: flex; gap: 8px; }\n", m63)).has("css/flex-gap"));
// Review fixes: gap rule and display in different rules, escaped quote, slash-star in url(), -webkit-flex.
assert.ok(rulesOf(scanFile("a.css", ".x { display: flex; }\n.x { gap: 8px; }\n", m63)).has("css/flex-gap"));
assert.equal(scanFile("a.css", ".x { display: block; }\n.x { gap: 8px; }\n", m63).filter((f) => f.rule.endsWith("-gap")).length, 0);
assert.ok(rulesOf(scanFile("a.css", ".a::before { content: \\\" } .b { display: flex; gap: 8px; }\n", m63)).has("css/flex-gap"));
assert.ok(rulesOf(scanFile("a.css", "body { background: url(http://x/*.png); }\n.b { display: flex; gap: 8px; }\n", m63)).has("css/flex-gap"));
assert.ok(rulesOf(scanFile("a.css", ".x { display: -webkit-flex; gap: 8px; }\n", m63)).has("css/flex-gap"));

assert.equal(scanFile("a.js", "const x = [1].map((n) => n);\n", m63).length, 0);
assert.ok(rulesOf(scanFile("a.js", "const x = [1].flatMap((n) => [n]);\n", m63)).has("js/array-flat"));
assert.equal(scanFile("a.css", ".x { display: block; }\n", m63).length, 0);
assert.ok(rulesOf(scanFile("a.css", ".x { width: clamp(1px, 2px, 3px); }\n", m63)).has("css/clamp"));
const commentShift = scanFile("a.js", "// this comment shifts indexes\nconst x = a?.b;\n", m63);
assert.equal(commentShift.length, 1);
assert.equal(commentShift[0].line, 2);
assert.ok(rulesOf(scanFile("a.js", "const n = 1n;\n", m63)).has("js/bigint"));
// Review fixes: typeof and `in window` guards (also multi-line), shorthand signal, statics, refs, declarators, parse errors.
assert.ok(rulesOf(scanFile("a.js", "fetch(url, { signal });\n", m63)).has("js/fetch-signal"));
assert.ok(rulesOf(scanFile("a.js", "BigInt.asIntN(64, n);\n", m63)).has("js/bigint-call"));
assert.ok(rulesOf(scanFile("a.js", "const f = a.flat; f(2);\n", m63)).has("js/array-flat"));
for (const guarded of [
  "if (typeof ResizeObserver !== 'undefined') { new ResizeObserver(() => {}); }\n",
  "typeof ResizeObserver !== 'undefined' && new ResizeObserver(() => {});\n",
  "const c = typeof ResizeObserver !== 'undefined'\n  ? new ResizeObserver(() => {})\n  : null;\n",
  "if ('ResizeObserver' in window) { new ResizeObserver(() => {}); }\n",
  "const c = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {}) : null;\n",
]) {
  assert.equal(scanFile("a.js", guarded, m63).filter((f) => f.rule === "js/resize-observer").length, 0, guarded);
}
assert.ok(rulesOf(scanFile("a.js", "const c = f(typeof ResizeObserver, new ResizeObserver(() => {}));\n", m63)).has("js/resize-observer"));
assert.equal(scanFile("a.js", "var a = 1, ResizeObserver;\n", m63).filter((f) => f.rule === "js/resize-observer").length, 0);
assert.ok(rulesOf(scanFile("a.js", "var a = f(1, ResizeObserver);\n", m63)).has("js/resize-observer"));
assert.ok(rulesOf(scanFile("a.js", "#x;\nnew ResizeObserver(() => {});\n", m63)).has("syntax/parse-error"));
assert.ok(rulesOf(scanFile("a.js", "#x;\nnew ResizeObserver(() => {});\n", m63)).has("js/resize-observer"));
assert.equal(scanFile("a.js", "const n = 1n;\n", lg).filter((f) => f.rule === "js/bigint").length, 0);
assert.ok(rulesOf(scanFile("a.css", ".x { backdrop-filter: blur(1px); }\n", safari)).has("css/backdrop-filter"));
assert.match(scanFile("a.css", ".x { backdrop-filter: blur(1px); }\n", safari)[0].detail, /Safari/);
assert.equal(scanFile("a.js", "const x = a?.b;\n", modern).length, 0);

const help = runChecker(["--help"]);
assert.equal(help.status, 0);
assert.match(help.stdout, /Usage:/);
const jsonHelp = runChecker(["--json", "--help"]);
assert.equal(jsonHelp.status, 0);
assert.match(jsonHelp.stdout, /Usage:/);

const eq = runChecker(["--profile=samsung-m63", path.join(here, "profiles.mjs")]);
assert.notEqual(eq.status, 2);

const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-checker-empty-"));
const zero = runChecker(["--profile", "samsung-m63", emptyDir]);
assert.equal(zero.status, 2);
assert.match(zero.stderr, /No files scanned/);

const jsonErr = runChecker(["--json", "--profile", "no-such"]);
assert.equal(jsonErr.status, 2);
assert.match(jsonErr.stdout, /"error"/);

const dashProfile = runChecker(["--profile", "--json"]);
assert.equal(dashProfile.status, 2);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "profile-checker-cli-"));
fs.writeFileSync(path.join(tmp, "ok.css"), ".x { color: red; }\n");
fs.writeFileSync(path.join(tmp, "bad.css"), ".x { width: clamp(1px, 2px, 3px); }\n");
fs.writeFileSync(path.join(tmp, "design-tokens.css"), ".x { color: red; }\n");
fs.writeFileSync(path.join(tmp, "tokenizer.mjs"), "const x = 1;\n");
fs.writeFileSync(path.join(tmp, "auth-token.js"), "const x = 1;\n");
fs.writeFileSync(path.join(tmp, "token.json"), "{}\n");
const clean = runChecker(["--profile", "samsung-m63", path.join(tmp, "ok.css")]);
assert.equal(clean.status, 0);
const dirty = runChecker(["--json", "--profile", "samsung-m63", path.join(tmp, "bad.css")]);
assert.equal(dirty.status, 1);
const parsed = JSON.parse(dirty.stdout);
assert.equal(parsed.findings[0].rule, "css/clamp");
const walk = runChecker(["--profile", "samsung-m63", tmp]);
assert.match(walk.stderr, /token\.json/);
assert.match(walk.stdout, /Skipped 1 file/);
assert.doesNotMatch(walk.stderr, /design-tokens|tokenizer|auth-token/);
const cwdRun = spawnSync(process.execPath, [checker, "--profile", "samsung-m63", "ok.css"], { encoding: "utf8", cwd: tmp });
assert.equal(cwdRun.status, 0);

process.stdout.write("ok\n");
