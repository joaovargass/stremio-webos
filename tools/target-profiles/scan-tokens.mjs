import { API_FEATURES, CSS_FEATURES } from "./data/features.mjs";
import { featureApplies, featureDetail } from "./profiles.mjs";
import { indexToLineCol } from "./strip-text.mjs";

function pushHit(file, lines, index, feature, profile, findings) {
  const { line, column } = indexToLineCol(lines, index);
  findings.push({
    file,
    line,
    column,
    rule: feature.id,
    profile: profile.id,
    detail: featureDetail(feature, profile),
  });
}

function statementHead(text, index) {
  let i = index;
  while (i > 0 && text[i - 1] !== ";" && text[i - 1] !== "{" && text[i - 1] !== "}" && text[i - 1] !== "\n") {
    i -= 1;
  }
  return text.slice(i, index);
}

function isDeclaration(text, index) {
  const head = statementHead(text, index);
  if (/(?:^|\s)(?:async\s+)?function\s+$/.test(head) || /(?:^|\s)class\s+$/.test(head)) return true;
  if (!/^\s*(?:const|let|var)\b/.test(head)) return false;
  return !/[=;]/.test(head.replace(/^\s*(?:const|let|var)\b/, ""));
}

function isTypeofGuarded(text, index, name) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  const from = Math.max(0, index - 8 - name.length);
  if (/typeof\s+$/.test(text.slice(from, index))) return true;
  // `typeof Name !== "undefined" ? new Name() : null`: the use sits in the branch that runs only when Name exists
  // The stripped text blanks string contents, so the quoted "undefined" is only whitespace here
  const ternary = new RegExp(`typeof\\s+${name}\\s*!==?\\s*(?:"[^"]*"|'[^']*')?\\s*\\?\\s*(?:new\\s+)?$`);
  return ternary.test(statementHead(text, index));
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

function skipIndexEscape(text, i) {
  return Math.min(text.length, i + 2);
}

function skipIndexQuoted(text, i) {
  const q = text[i];
  let j = i + 1;
  while (j < text.length && text[j] !== q) {
    if (text[j] === "\\") j += 1;
    j += 1;
  }
  return j + 1;
}

function skipIndexUrl(text, openParen) {
  let j = openParen + 1;
  while (j < text.length) {
    if (text[j] === "\\") {
      j = skipIndexEscape(text, j);
      continue;
    }
    if (text[j] === "'" || text[j] === '"') {
      j = skipIndexQuoted(text, j);
      continue;
    }
    if (text[j] === ")") return j + 1;
    j += 1;
  }
  return j;
}

function jumpCss(text, i) {
  if (text[i] === "\\") return skipIndexEscape(text, i);
  const url = /^url\s*\(/i.exec(text.slice(i));
  if (url) return skipIndexUrl(text, i + url[0].length - 1);
  return i;
}

function noteAtRule(state, text, i) {
  const m = /^@([A-Za-z-]+)/.exec(text.slice(i));
  state.pendingAt = m ? m[1].toLowerCase() : "";
  state.atStart = i;
}

function openBlock(state, i, text) {
  const name = state.pendingAt;
  const head = name === "supports" ? text.slice(state.atStart, i) : "";
  state.atStack.push({ name, start: i, negate: /^@supports\s+not\b/i.test(head) });
  state.pendingAt = "";
  state.depth += 1;
}

function closeBlock(state, i) {
  if (state.depth === 0) {
    state.unbalanced = true;
    return;
  }
  const at = state.atStack.pop();
  state.depth -= 1;
  state.blocks.push({ start: at.start, end: i + 1 });
  if (at.name === "supports" && !at.negate) state.supports.push({ start: at.start, end: i + 1 });
}

function indexCss(text) {
  const state = {
    supports: [],
    blocks: [],
    depth: 0,
    pendingAt: "",
    atStart: 0,
    atStack: [],
    unbalanced: false,
  };
  let i = 0;
  while (i < text.length) {
    const jumped = jumpCss(text, i);
    if (jumped !== i) {
      i = jumped;
      continue;
    }
    const ch = text[i];
    if (ch === "@") noteAtRule(state, text, i);
    else if (ch === ";") state.pendingAt = "";
    else if (ch === "{") openBlock(state, i, text);
    else if (ch === "}") closeBlock(state, i);
    i += 1;
  }
  if (state.depth !== 0) state.unbalanced = true;
  return state;
}

function innermost(ranges, index) {
  let found = null;
  let width = Infinity;
  for (const range of ranges) {
    if (index <= range.start || index >= range.end) continue;
    const size = range.end - range.start;
    if (size < width) {
      found = range;
      width = size;
    }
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
  let i = index - 1;
  while (i >= 0 && text[i] !== "{" && text[i] !== ";" && text[i] !== "}") i -= 1;
  return /^\s*@[\w-]+\b/.test(text.slice(i + 1, index));
}

function skipCssHit(feature, stripped, index, supports, blocks) {
  if (inAny(supports, index)) return true;
  if (!feature.preludeOk && inPrelude(stripped, index)) return true;
  if (!feature.flexOnly && !feature.gridOnly) return false;
  const block = innermost(blocks, index);
  if (!block) return true;
  const body = stripped.slice(block.start, block.end);
  if (feature.flexOnly) return !/display\s*:\s*(?:inline-)?flex\b/i.test(body);
  return !/display\s*:\s*(?:inline-)?grid\b/i.test(body);
}

export function scanCss(file, stripped, profile, findings, lines) {
  const indexed = indexCss(stripped);
  if (indexed.unbalanced) {
    findings.push({
      file,
      line: 1,
      column: 1,
      rule: "css/unbalanced-braces",
      profile: profile.id,
      detail: "unbalanced CSS braces",
    });
  }
  for (const feature of CSS_FEATURES) {
    if (!featureApplies(feature, profile)) continue;
    const re = new RegExp(feature.pattern, "gi");
    let match;
    while ((match = re.exec(stripped)) !== null) {
      if (skipCssHit(feature, stripped, match.index, indexed.supports, indexed.blocks)) continue;
      pushHit(file, lines, match.index, feature, profile, findings);
    }
  }
}
