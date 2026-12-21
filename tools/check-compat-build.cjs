#!/usr/bin/env node
"use strict";

// Build gate for Chromium 63: the compat script ships first, the video worker carries the same fill,
// no stylesheet uses cascade layers, and every samsung-m63 finding in the built tree is polyfilled
// or on the allowlist below.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const COMPAT = "webos-compat.js";
const WORKER = "v5-worker.js";
const SCRIPT_TAG = /<script\b[^>]*>/gi;
const LAYER_RULE = /@layer\b/;
const LAYER_RUNTIME = /@layer"\.concat\(/;
const ASSET = /\.(css|js|html)$/;

// Findings the page or worker fill covers after this gate's other checks pass.
const POLYFILLED = {
  "js/global-this": "webos-compat.js defines globalThis on the page and at the top of v5-worker.js",
  "js/promise-all-settled": "webos-compat.js defines Promise.allSettled before the bundle",
};

// Remaining scanner hits that Chromium 63 boot proved safe. Keep this list small and named.
const ALLOWLIST = {
  "js/array-flat": "core-js Array.flat/flatMap is required in the same webpack module before each call; Chromium 63 boot shows both methods",
  "js/from-entries": "core-js Object.fromEntries is required before the router calls; the persisted-store call is inside try/catch",
  "js/replace-all": "core-js String.prototype.replaceAll is required in the same module before the catalog key call",
  "js/queue-microtask": "core-js queueMicrotask is required in the same module before the query-library calls",
  "js/abort-controller": "hls.js uses AbortController only after canUseFetch sees the constructor; otherwise it keeps the XHR loader",
  "js/fetch-signal": "the tracks request builds a signal only when AbortController exists",
  "css/layer": "css-loader emits the @layer wrapper only for a stylesheet that declares a layer; no built stylesheet does",
};

const failures = [];

function read(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function checkCompatShipped(root) {
  const source = read(path.join(root, "service", COMPAT));
  const output = read(path.join(root, "service", "www", COMPAT));
  if (!source) failures.push(`Missing service/${COMPAT}`);
  else if (!output) failures.push(`Missing service/www/${COMPAT}`);
  else if (!source.equals(output)) failures.push(`service/www/${COMPAT} does not match service/${COMPAT}`);
}

function checkCompatFirst(root, relativePath) {
  const html = read(path.join(root, relativePath));
  if (!html) {
    failures.push(`Missing ${relativePath}`);
    return;
  }
  const scripts = String(html).match(SCRIPT_TAG) || [];
  const first = scripts[0] || "";
  if (!first.includes(`src="${COMPAT}"`)) failures.push(`${relativePath}: ${COMPAT} must be the first script`);
  if (/\b(defer|async|type=)/i.test(first)) failures.push(`${relativePath}: ${COMPAT} must load synchronously`);
}

function checkWorkerFill(root) {
  const source = read(path.join(root, "service", COMPAT));
  const worker = read(path.join(root, "service", "www", WORKER));
  if (!worker) {
    failures.push(`Missing service/www/${WORKER}`);
    return;
  }
  if (!source) return;
  if (!worker.subarray(0, source.length).equals(source)) {
    failures.push(`service/www/${WORKER} must start with service/${COMPAT}`);
  }
}

function listAssets(dir, files) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) listAssets(full, files);
    else if (ent.isFile() && ASSET.test(ent.name)) files.push(full);
  }
  return files;
}

function checkNoLayerRules(root) {
  const wwwDir = path.join(root, "service", "www");
  if (!fs.existsSync(wwwDir)) {
    failures.push("Missing service/www");
    return;
  }
  for (const file of listAssets(wwwDir, [])) {
    const text = String(fs.readFileSync(file)).replace(new RegExp(LAYER_RUNTIME.source, "g"), "");
    if (LAYER_RULE.test(text)) failures.push(`${path.relative(root, file)} contains an @layer rule`);
  }
}

function scanBuiltTree(root) {
  const scanner = path.join(__dirname, "target-profiles", "check_profiles.mjs");
  const wwwDir = path.join(root, "service", "www");
  const ran = spawnSync(process.execPath, [scanner, "--profile", "samsung-m63", "--json", wwwDir], {
    encoding: "utf8",
  });
  if (ran.error) {
    failures.push(`profile scan failed: ${ran.error.message}`);
    return;
  }
  let report;
  try {
    report = JSON.parse(ran.stdout);
  } catch (_err) {
    failures.push("profile scan did not return JSON");
    return;
  }
  if (report.error) {
    failures.push(`profile scan: ${report.error}`);
    return;
  }
  for (const finding of report.findings || []) {
    if (POLYFILLED[finding.rule] || ALLOWLIST[finding.rule]) continue;
    const col = finding.column != null ? `:${finding.column}` : "";
    failures.push(`${finding.file}:${finding.line}${col} ${finding.rule} is neither polyfilled nor allowlisted`);
  }
}

// Luna exists only where the PalmServiceBridge does: the start-up toast, the service start and the
// subtitle switch must test for it, or webOSTV.js logs "PalmServiceBridge is not found." on Samsung.
const LUNA_GUARDS = [
  ["service/www/main.js", /window\.PalmServiceBridge\s*&&\s*globalThis\.webOS\.service\.request\("luna:\/\/com\.webos\.notification"/],
  ["service/www/service.js", /globalThis\.webOS\s*&&\s*window\.PalmServiceBridge\)/],
  ["service/webos-embedsubs.js", /window\.PalmServiceBridge\)\s*return/],
];

function checkLunaGuards(root) {
  for (const [relativePath, pattern] of LUNA_GUARDS) {
    const text = read(path.join(root, relativePath));
    if (!text) failures.push(`Missing ${relativePath}`);
    else if (!pattern.test(String(text))) failures.push(`${relativePath}: the Luna call must test window.PalmServiceBridge`);
  }
}

function main() {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  checkCompatShipped(root);
  checkCompatFirst(root, "service/index.html");
  checkCompatFirst(root, "service/www/index.html");
  checkWorkerFill(root);
  checkNoLayerRules(root);
  checkLunaGuards(root);
  scanBuiltTree(root);

  if (failures.length > 0) {
    for (const failure of failures) console.error(`ERROR: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("compat check passed: fills shipped, worker covered, samsung-m63 findings polyfilled or allowlisted");
}

main();
