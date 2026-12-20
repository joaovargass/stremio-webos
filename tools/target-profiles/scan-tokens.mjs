import { API_FEATURES, CSS_FEATURES } from "./data/features.mjs";
import { featureApplies } from "./profiles.mjs";
import { indexToLineCol } from "./strip-text.mjs";

function pushHit(file, lines, index, feature, profile, findings) {
  const { line, column } = indexToLineCol(lines, index);
  findings.push({
    file,
    line,
    column,
    rule: feature.id,
    profile: profile.id,
    detail: `Chrome ${feature.minChrome}+`,
  });
}

function isDeclaration(text, index) {
  const from = Math.max(0, index - 48);
  const before = text.slice(from, index);
  return /(?:\b(?:async\s+)?function|\bclass|\b(?:const|let|var))\s+$/.test(before);
}

function isTypeofGuarded(text, index, name) {
  // A use on a line that also tests `typeof Name` is a feature-detected fallback, not a hard dependency
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  const line = text.slice(start, end === -1 ? text.length : end);
  return new RegExp(`typeof\\s+${name}\\b`).test(line);
}

export function scanApis(file, stripped, profile, findings, lines) {
  for (const feature of API_FEATURES) {
    if (!featureApplies(feature, profile)) continue;
    const re = new RegExp(feature.pattern, "g");
    let match;
    while ((match = re.exec(stripped)) !== null) {
      if (isDeclaration(stripped, match.index)) continue;
      if (isTypeofGuarded(stripped, match.index, match[0])) continue;
      pushHit(file, lines, match.index, feature, profile, findings);
    }
  }
}

function noteAtRule(state, text, i) {
  if (state.depth !== 0) return;
  const m = /^@([A-Za-z-]+)/.exec(text.slice(i));
  state.atName = m ? m[1].toLowerCase() : "";
  state.atStart = i;
}

function closeBlock(state, i) {
  state.depth -= 1;
  if (state.depth !== 0) return;
  state.blocks.push({ start: state.blockStart, end: i + 1 });
  if (state.atName === "supports") state.supports.push({ start: state.atStart, end: i + 1 });
  state.atName = "";
}

function openBlock(state, i) {
  if (state.depth === 0) state.blockStart = i;
  state.depth += 1;
}

function indexCss(text) {
  const state = { supports: [], blocks: [], depth: 0, blockStart: 0, atName: "", atStart: 0 };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "@") noteAtRule(state, text, i);
    else if (ch === "{") openBlock(state, i);
    else if (ch === "}") closeBlock(state, i);
    i += 1;
  }
  return { supports: state.supports, blocks: state.blocks };
}

function innermost(ranges, index) {
  let found = null;
  for (const range of ranges) {
    if (index > range.start && index < range.end) found = range;
  }
  return found;
}

function inAny(ranges, index) {
  for (const range of ranges) {
    if (index >= range.start && index < range.end) return true;
  }
  return false;
}

function inPrelude(text, index) {
  let i = index;
  while (i >= 0 && text[i] !== "{" && text[i] !== ";" && text[i] !== "}") {
    if (text[i] === "(") return true;
    i -= 1;
  }
  return false;
}

function skipCssHit(feature, stripped, index, supports, blocks) {
  if (inAny(supports, index) || inPrelude(stripped, index)) return true;
  if (!feature.flexOnly) return false;
  const block = innermost(blocks, index);
  if (!block) return true;
  return !/display\s*:\s*(?:inline-)?flex\b/i.test(stripped.slice(block.start, block.end));
}

export function scanCss(file, stripped, profile, findings, lines) {
  const { supports, blocks } = indexCss(stripped);
  for (const feature of CSS_FEATURES) {
    if (!featureApplies(feature, profile)) continue;
    const re = new RegExp(feature.pattern, "gi");
    let match;
    while ((match = re.exec(stripped)) !== null) {
      if (skipCssHit(feature, stripped, match.index, supports, blocks)) continue;
      pushHit(file, lines, match.index, feature, profile, findings);
    }
  }
}
