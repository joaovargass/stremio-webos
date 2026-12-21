import path from "node:path";
import { loadAcorn, scanSyntax } from "./scan-syntax.mjs";
import { scanApis, scanCss } from "./scan-tokens.mjs";
import { baseLine, extractHtmlBlocks, shiftFindings } from "./scan-html.mjs";
import { buildLineTable, jsStringRegions, stripCss, stripJs } from "./strip-text.mjs";

/** @typedef {{ file: string, line: number, column?: number, rule: string, profile: string, detail?: string }} Finding */

export const JS_EXT = new Set([".js", ".mjs", ".cjs"]);
export const CSS_EXT = new Set([".css"]);
export const HTML_EXT = new Set([".html", ".htm"]);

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

function scanJsBlock(filePath, text, profile, findings, lineDelta = 0) {
  const acorn = loadAcorn();
  const lines = buildLineTable(text);
  const blockFindings = [];
  scanSyntax(filePath, text, profile, blockFindings, acorn);
  scanApis(filePath, stripJs(text, acorn), profile, blockFindings, lines, text);
  for (const region of jsStringRegions(text, acorn)) {
    scanCss(filePath, stripCss(region.content), profile, blockFindings, lines, region.start);
  }
  shiftFindings(blockFindings, lineDelta);
  findings.push(...blockFindings);
}

export function scanFile(filePath, text, profile) {
  const findings = [];
  const ext = path.extname(filePath).toLowerCase();
  const lines = buildLineTable(text);
  if (JS_EXT.has(ext)) {
    scanJsBlock(filePath, text, profile, findings, 0);
  } else if (CSS_EXT.has(ext)) {
    scanCss(filePath, stripCss(text), profile, findings, lines);
  } else if (HTML_EXT.has(ext)) {
    for (const block of extractHtmlBlocks(text)) {
      const lineDelta = baseLine(text, block.baseIndex) - 1;
      if (block.kind === "js") scanJsBlock(filePath, block.content, profile, findings, lineDelta);
      else scanCss(filePath, stripCss(block.content), profile, findings, lines, block.baseIndex);
    }
  }
  return dedupe(findings);
}

export { loadAcorn };