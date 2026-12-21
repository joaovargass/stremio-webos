#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const BRAND = "BombaFlix";
const LEGACY_NAME = /(?<![\w./@:#=$-])(?:Cinder|Stremio)(?![\w@-]|\.(?:com|io|rocks|org|net|tv|dev|app)\b|\/)/;
const TRANSLATION_BRAND = /(?<![A-Za-z0-9_./@:#=$-])(?:Cinder|Stremio)(?![A-Za-z0-9_@-]|\.(?:com|io|rocks|org|net|tv|dev|app)\b|\/)/gi;
const UI_CHUNKS = [
  "details.chunk.js",
  "home.chunk.js",
  "library.chunk.js",
  "player.chunk.js",
  "discover.chunk.js",
  "addons.chunk.js",
  "login.chunk.js",
  "search.chunk.js",
  "main.js",
];

const failures = [];

function readText(root, relativePath, required = true) {
  const target = path.join(root, relativePath);
  if (!fs.existsSync(target)) {
    if (required) failures.push(`Missing ${relativePath}`);
    return null;
  }
  return fs.readFileSync(target, "utf8");
}

function readJson(root, relativePath, required = true) {
  const content = readText(root, relativePath, required);
  if (content === null) return null;
  try {
    return JSON.parse(content);
  } catch (error) {
    failures.push(`Invalid JSON in ${relativePath}: ${error.message}`);
    return null;
  }
}

function expectValue(label, actual, expected) {
  if (actual !== expected) {
    failures.push(`${label} must be ${JSON.stringify(expected)}, found ${JSON.stringify(actual)}`);
  }
}

function checkNoLegacy(label, value) {
  if (LEGACY_NAME.test(value)) failures.push(`Legacy visible brand in ${label}`);
}

function hasLegacyTranslationText(value) {
  for (const match of value.matchAll(TRANSLATION_BRAND)) {
    const name = match[0];
    if (name === "stremio" && value[match.index + name.length] === ":") continue;
    return true;
  }
  return false;
}

function decodeSingleQuoted(value) {
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const current = value[index];
    if (current !== "\\") {
      output += current;
      continue;
    }

    const escaped = value[++index];
    if (escaped === undefined) throw new Error("incomplete string escape");
    if (escaped === "n") output += "\n";
    else if (escaped === "r") output += "\r";
    else if (escaped === "t") output += "\t";
    else if (escaped === "b") output += "\b";
    else if (escaped === "f") output += "\f";
    else if (escaped === "v") output += "\v";
    else if (escaped === "0") output += "\0";
    else if (escaped === "x") {
      output += String.fromCharCode(parseInt(value.slice(index + 1, index + 3), 16));
      index += 2;
    } else if (escaped === "u") {
      const code = value.slice(index + 1, index + 5);
      output += String.fromCharCode(parseInt(code, 16));
      index += 4;
    } else if (escaped === "\n") {
      continue;
    } else if (escaped === "\r") {
      if (value[index + 1] === "\n") index += 1;
    } else {
      output += escaped;
    }
  }
  return output;
}

function checkHtmlTitle(label, html) {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) {
    failures.push(`Missing <title> in ${label}`);
    return;
  }
  const title = match[1].trim();
  expectValue(`${label} title`, title, BRAND);
  checkNoLegacy(`${label} title`, title);
}

function checkAppMetadata(root) {
  const appInfo = readJson(root, "app/appinfo.json");
  if (appInfo) expectValue("app/appinfo.json title", appInfo.title, BRAND);

  const serviceInfo = readJson(root, "app/services.json");
  if (serviceInfo) {
    const services = Array.isArray(serviceInfo) ? serviceInfo : serviceInfo.services;
    const descriptions = Array.isArray(services)
      ? services.map((service) => service && service.description).filter(Boolean)
      : [];
    if (!descriptions.includes(`${BRAND} Server`)) {
      failures.push("app/services.json has no BombaFlix server description");
    }
  }

  const brew = readJson(root, "webosbrew/apps.json");
  if (brew && appInfo) {
    const packages = Array.isArray(brew.packages) ? brew.packages : [];
    const app = packages.find((item) => item && item.id === appInfo.id);
    if (!app) {
      failures.push("webosbrew/apps.json has no entry for the webOS app id");
    } else {
      expectValue("webosbrew title", app.title, BRAND);
      checkNoLegacy("webosbrew description", app.shortDescription || "");
    }
  }
}

function checkViewerSources(root) {
  const appHtml = readText(root, "app/index.html");
  if (appHtml !== null) {
    checkHtmlTitle("app/index.html", appHtml);
    const textBlock = appHtml.match(/var TEXTS\s*=\s*\{([\s\S]*?)\n\};/);
    if (!textBlock) {
      failures.push("Missing startup text dictionary in app/index.html");
    } else {
      checkNoLegacy("app/index.html startup copy", textBlock[1]);
      if (!textBlock[1].includes(BRAND)) failures.push("BombaFlix is missing from startup copy");
    }
  }

  const serviceHtml = readText(root, "service/index.html");
  if (serviceHtml !== null) checkHtmlTitle("service/index.html", serviceHtml);
}

function checkDocsAndMacBuild(root) {
  const docs = readText(root, "CLAUDE.md");
  if (docs !== null) {
    if (/\bCinder\b/.test(docs)) failures.push("Legacy visible brand in CLAUDE.md");
    if (!/^# BombaFlix for webOS$/m.test(docs)) {
      failures.push("CLAUDE.md must use the BombaFlix product heading");
    }
    if (!docs.includes(BRAND)) failures.push("BombaFlix is missing from CLAUDE.md");
  }

  const makefile = readText(root, "Makefile");
  if (makefile !== null) {
    const start = makefile.indexOf("macapp-build:");
    const end = makefile.indexOf("\ndeploy:", start);
    const target = start >= 0
      ? makefile.slice(start, end >= 0 ? end : undefined)
      : "";
    if (!target.includes(`${BRAND}.app`)) {
      failures.push("Makefile macapp-build does not use BombaFlix.app");
    }
    checkNoLegacy("Makefile macapp-build", target);
  }

  const macConfig = readJson(root, "macapp/src-tauri/tauri.conf.json", false);
  if (macConfig) {
    expectValue("macOS product name", macConfig.productName, BRAND);
    const windows = Array.isArray(macConfig.app && macConfig.app.windows)
      ? macConfig.app.windows
      : [];
    for (const [index, window] of windows.entries()) {
      expectValue(`macOS window ${index + 1} title`, window.title, BRAND);
    }
    const icons = macConfig.bundle && Array.isArray(macConfig.bundle.icon)
      ? macConfig.bundle.icon
      : [];
    for (const icon of icons) {
      const iconPath = path.join(root, "macapp", "src-tauri", icon);
      if (!fs.existsSync(iconPath) || fs.statSync(iconPath).size === 0) {
        failures.push(`Missing generated macOS icon ${icon}`);
      }
    }
  }

  const macHtml = readText(root, "macapp/dist/index.html", false);
  if (macHtml !== null) checkHtmlTitle("macapp/dist/index.html", macHtml);
  const retryScript = readText(root, "macapp/dist/retry.js", false);
  if (retryScript !== null) checkJavaScriptStrings("macapp/dist/retry.js", retryScript);
  const plist = readText(root, "macapp/src-tauri/Info.plist", false);
  if (plist !== null) checkNoLegacy("macOS app display strings", plist);
}

function visibleHtmlText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|lt|gt|quot);|&#39;/gi, " ");
}

function checkSamsung(root) {
  const config = readText(root, "samsung/config.xml", false);
  if (config !== null) {
    const match = config.match(/<name\b[^>]*>([\s\S]*?)<\/name>/i);
    if (!match) {
      failures.push("Missing Samsung display name in samsung/config.xml");
    } else {
      expectValue("Samsung display name", match[1].trim(), BRAND);
      checkNoLegacy("Samsung display name", match[1]);
    }
  }

  const launcher = readText(root, "samsung/index.html", false);
  if (launcher !== null) {
    checkHtmlTitle("samsung/index.html", launcher);
    checkNoLegacy("Samsung launcher copy", visibleHtmlText(launcher));
  }
  for (const name of ["samsung/shell.js", "samsung/shell-keys.js"]) {
    const content = readText(root, name, false);
    if (content !== null) checkJavaScriptStrings(name, content);
  }
}

function checkJavaScriptStrings(label, content) {
  const strings = content.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g);
  for (const [index, match] of [...strings].entries()) {
    checkNoLegacy(`${label} string ${index + 1}`, match[0]);
  }
}

function checkWebManifest(root) {
  const manifestPath = "service/www/manifest.json";
  const manifest = readJson(root, manifestPath);
  if (!manifest) return;
  checkBrandAsset(root, "service/manifest.json", manifestPath);
  expectValue("Web app name", manifest.name, BRAND);
  expectValue("Web app short name", manifest.short_name, BRAND);
  for (const field of ["id", "start_url", "scope"]) {
    expectValue(`Web app ${field}`, manifest[field], "/");
  }
  const icons = Array.isArray(manifest.icons) ? manifest.icons : [];
  if (!icons.some(icon => icon.src === "/icon512.png")) failures.push("Missing 512px web icon");
  for (const icon of icons) {
    const match = /^\/icon(\d+)\.png$/.exec(icon.src);
    if (!match) {
      failures.push("Unexpected web icon path");
      continue;
    }
    const size = Number(match[1]);
    expectValue("Web icon size", icon.sizes, `${size}x${size}`);
    checkPngDimensions(root, `service/www${icon.src}`, size, size);
  }
}

function checkBuiltOutput(root) {
  checkWebManifest(root);
  const www = path.join(root, "service", "www");
  const index = readText(root, "service/www/index.html");
  if (index !== null) checkHtmlTitle("service/www/index.html", index);

  const translations = fs.existsSync(www)
    ? fs.readdirSync(www).filter((name) => /^translations.*\.chunk\.js$/.test(name))
    : [];
  if (translations.length === 0) failures.push("No translation chunks found in service/www");
  for (const name of translations) {
    const content = readText(root, path.join("service", "www", name));
    const payload = content && content.match(/JSON\.parse\('((?:\\.|[^'\\])*)'\)/);
    if (!payload) {
      failures.push(`Missing translation payload in service/www/${name}`);
    } else {
      try {
        const values = JSON.parse(decodeSingleQuoted(payload[1]));
        if (!values || typeof values !== "object" || Array.isArray(values)) {
          failures.push(`Invalid translation object in service/www/${name}`);
        } else {
          for (const [key, value] of Object.entries(values)) {
            if (typeof value === "string" && hasLegacyTranslationText(value)) {
              failures.push(`Legacy display brand in service/www/${name}:${key}`);
            }
          }
        }
      } catch (error) {
        failures.push(`Invalid translation payload in service/www/${name}: ${error.message}`);
      }
    }
  }

  for (const name of UI_CHUNKS) {
    const relativePath = path.join("service", "www", name);
    const content = readText(root, relativePath, name === "main.js");
    if (content === null) continue;
    checkJavaScriptStrings(relativePath, content);
  }

  checkBrandAsset(root, "brand/icon80.png", "app/icon.png");
  checkBrandAsset(root, "brand/icon130.png", "app/largeIcon.png");
  checkBrandAsset(root, "brand/icon80.png", "samsung/icon.png");
  checkBrandAsset(root, "brand/splash.png", "app/splash.png");
  checkBrandAsset(root, "brand/wordmark.png", "service/www/logo.png");
  checkBrandAsset(root, "brand/icon256.png", "service/www/icon.png");
  checkPngDimensions(root, "brand/icon512.png", 512, 512);
}

function checkPngDimensions(root, relativePath, width, height) {
  const target = path.join(root, relativePath);
  if (!fs.existsSync(target)) {
    failures.push(`Missing brand input ${relativePath}`);
    return;
  }
  const data = fs.readFileSync(target);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (data.length < 24 || !data.subarray(0, 8).equals(signature)) {
    failures.push(`Invalid PNG brand input ${relativePath}`);
    return;
  }
  const actualWidth = data.readUInt32BE(16);
  const actualHeight = data.readUInt32BE(20);
  if (actualWidth !== width || actualHeight !== height) {
    failures.push(`${relativePath} must be ${width}x${height}, found ${actualWidth}x${actualHeight}`);
  }
}

function checkBrandAsset(root, sourcePath, outputPath) {
  const source = path.join(root, sourcePath);
  const output = path.join(root, outputPath);
  if (!fs.existsSync(source)) {
    failures.push(`Missing source brand asset ${sourcePath}`);
    return;
  }
  if (!fs.existsSync(output)) {
    failures.push(`Missing generated brand asset ${outputPath}`);
    return;
  }
  if (!fs.readFileSync(source).equals(fs.readFileSync(output))) {
    failures.push(`${outputPath} does not match ${sourcePath}`);
  }
}

function main() {
  const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));
  checkAppMetadata(root);
  checkViewerSources(root);
  checkDocsAndMacBuild(root);
  checkSamsung(root);
  checkBuiltOutput(root);

  if (failures.length > 0) {
    for (const failure of failures) console.error(`ERROR: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log("brand check passed: metadata, viewer copy, launchers, translations and artwork");
}

main();
