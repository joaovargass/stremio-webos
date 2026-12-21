#!/usr/bin/env node
"use strict";

// Build gate for the old-engine support of the page: the compat script ships in service/www, runs before every other
// script, and no stylesheet uses CSS cascade layers (Chromium 63 drops a whole @layer block, so its rules would be lost).

const fs = require("node:fs");
const path = require("node:path");

const COMPAT = "webos-compat.js";
const SCRIPT_TAG = /<script\b[^>]*>/gi;
const LAYER_RULE = /@layer\b/;
// css-loader builds the wrapper at run time, only for a stylesheet that declares a layer: not an @layer rule in the output
const LAYER_RUNTIME = /@layer"\.concat\(/;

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

function listAssets(dir) {
  return fs.readdirSync(dir).filter((name) => /\.(css|js|html)$/.test(name)).map((name) => path.join(dir, name));
}

function checkNoLayerRules(root) {
  const wwwDir = path.join(root, "service", "www");
  if (!fs.existsSync(wwwDir)) {
    failures.push("Missing service/www");
    return;
  }
  for (const file of listAssets(wwwDir)) {
    const text = String(fs.readFileSync(file)).replace(new RegExp(LAYER_RUNTIME.source, "g"), "");
    if (LAYER_RULE.test(text)) failures.push(`${path.relative(root, file)} contains an @layer rule`);
  }
}

function main() {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  checkCompatShipped(root);
  checkCompatFirst(root, "service/index.html");
  checkCompatFirst(root, "service/www/index.html");
  checkNoLayerRules(root);

  if (failures.length > 0) {
    for (const failure of failures) console.error(`ERROR: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("compat check passed: compat script first, no @layer rules in the bundle");
}

main();
