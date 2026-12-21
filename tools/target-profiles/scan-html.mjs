/** Inline `<script>` and `<style>` bodies extracted from HTML for the same scanners used on .js/.css files. */

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const STYLE_RE = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;

function scriptTypeJs(attrs) {
  const m = /\btype\s*=\s*(["']?)([^\s"'>]+)\1/i.exec(attrs || "");
  if (!m) return true;
  const type = m[2].toLowerCase();
  return type === "text/javascript" || type === "application/javascript" || type === "module";
}

/**
 * @param {string} text
 * @returns {{ kind: "js" | "css", content: string, baseIndex: number }[]}
 */
export function extractHtmlBlocks(text) {
  const blocks = [];
  let match;
  SCRIPT_RE.lastIndex = 0;
  while ((match = SCRIPT_RE.exec(text)) !== null) {
    if (!scriptTypeJs(match[1])) continue;
    const content = match[2];
    if (!content.trim()) continue;
    const baseIndex = match.index + match[0].indexOf(content);
    blocks.push({ kind: "js", content, baseIndex });
  }
  STYLE_RE.lastIndex = 0;
  while ((match = STYLE_RE.exec(text)) !== null) {
    const content = match[2];
    if (!content.trim()) continue;
    const baseIndex = match.index + match[0].indexOf(content);
    blocks.push({ kind: "css", content, baseIndex });
  }
  return blocks;
}

/** Lines before baseIndex in the parent file (1-based line number of baseIndex). */
export function baseLine(text, baseIndex) {
  let line = 1;
  for (let i = 0; i < baseIndex && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/** Shift finding line numbers from a fragment scan into the parent HTML file. */
export function shiftFindings(findings, lineDelta) {
  if (lineDelta === 0) return findings;
  for (const f of findings) {
    f.line += lineDelta;
  }
  return findings;
}