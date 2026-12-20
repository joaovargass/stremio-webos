import path from "node:path";
import { loadAcorn, scanSyntax } from "./scan-syntax.mjs";
import { scanApis, scanCss } from "./scan-tokens.mjs";
import { buildLineTable, stripCss, stripJs } from "./strip-text.mjs";

/** @typedef {{ file: string, line: number, column?: number, rule: string, profile: string, detail?: string }} Finding */

export const JS_EXT = new Set([".js", ".mjs", ".cjs"]);
export const CSS_EXT = new Set([".css"]);

/**
 * @param {string} filePath
 * @param {string} text
 * @param {import("./profiles.mjs").TargetProfile} profile
 * @returns {Finding[]}
 */
function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const f of findings) {
    const key = `${f.file}:${f.line}:${f.column}:${f.rule}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

export function scanFile(filePath, text, profile) {
  const findings = [];
  const ext = path.extname(filePath).toLowerCase();
  const lines = buildLineTable(text);
  if (JS_EXT.has(ext)) {
    const acorn = loadAcorn();
    const parsed = scanSyntax(filePath, text, profile, findings, acorn);
    if (parsed) scanApis(filePath, stripJs(text, acorn), profile, findings, lines);
  } else if (CSS_EXT.has(ext)) {
    scanCss(filePath, stripCss(text), profile, findings, lines);
  }
  return dedupe(findings);
}

export { loadAcorn };
