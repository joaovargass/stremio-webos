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

function depthOf(text) {
  let depth = 0;
  for (const ch of text) {
    if ("([{".includes(ch)) depth += 1;
    if (")]}".includes(ch)) depth -= 1;
  }
  return depth;
}

/** `var a = 1, Name;`: the name is a later declarator of the same statement, not a use. */
function isLaterDeclarator(body) {
  const comma = body.lastIndexOf(",");
  if (comma < 0 || body.slice(comma + 1).trim() !== "") return false;
  return depthOf(body.slice(0, comma)) === 0;
}

function isDeclaration(text, index) {
  const head = statementHead(text, index);
  if (/(?:^|\s)(?:async\s+)?function\s+$/.test(head) || /(?:^|\s)class\s+$/.test(head)) return true;
  if (!/^\s*(?:const|let|var)\b/.test(head)) return false;
  const body = head.replace(/^\s*(?:const|let|var)\b/, "");
  return !/[=;]/.test(body) || isLaterDeclarator(body);
}

/** Statement start in raw text: the nearest `;`, `{` or `}` before index (newlines do not end it). */
function rawStatementStart(raw, index) {
  let i = index;
  while (i > 0 && !";{}".includes(raw[i - 1])) i -= 1;
  return i;
}

/** Index of the unmatched `{` that encloses index, or -1. */
function enclosingOpenBrace(raw, index) {
  let depth = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (raw[i] === "}") depth += 1;
    else if (raw[i] === "{") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/** A test that is true only where `name` exists: typeof checks against undefined, or a function/object type, or `"name" in window`. */
function existenceTest(name) {
  return (
    `(?:typeof\\s+${name}\\s*(?:!==?\\s*["']undefined["']|===?\\s*["'](?:function|object)["'])` +
    `|["']${name}["']\\s+in\\s+(?:window|globalThis)\\b)`
  );
}

/**
 * True when the use at index is guarded by a test on `name` in the raw source (strings kept):
 * `typeof Name;`, a ternary or `&&` in the same statement (multi-line too), or an enclosing `if (...)`.
 */
function isGuarded(raw, index, name) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
  const from = Math.max(0, index - 8 - name.length);
  if (/typeof\s+$/.test(raw.slice(from, index))) return true;
  const test = existenceTest(name);
  const head = raw.slice(rawStatementStart(raw, index), index);
  if (new RegExp(`${test}\\s*(?:\\?|&&)\\s*(?:new\\s+)?$`).test(head)) return true;
  const open = enclosingOpenBrace(raw, index);
  if (open < 0) return false;
  const before = raw.slice(Math.max(0, open - 300), open);
  return new RegExp(`\\bif\\s*\\((?:[^(){};]*&&\\s*)?${test}(?:\\s*&&[^(){};]*)?\\)\\s*$`).test(before);
}

/** The first identifier of a hit (a property, function or at-rule name) that an @supports condition must test. */
function featureKeyword(hit) {
  const match = /[a-z][\w-]*/i.exec(hit);
  return match ? match[0] : "";
}

export function scanApis(file, stripped, profile, findings, lines, raw = stripped) {
  for (const feature of API_FEATURES) {
    if (!featureApplies(feature, profile)) continue;
    const re = new RegExp(feature.pattern, "g");
    let match;
    while ((match = re.exec(stripped)) !== null) {
      if (isDeclaration(stripped, match.index)) continue;
      if (isGuarded(raw, match.index, match[0])) continue;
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
  state.atStack.push({ name, start: i, cond: head, negate: /^@supports\s+not\b/i.test(head) });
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
  if (at.name === "supports" && !at.negate) state.supports.push({ start: at.start, end: i + 1, cond: at.cond });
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

const DISPLAY_KIND = /display\s*:\s*(?:-webkit-)?(?:inline-)?(?:-webkit-)?(flex|grid)\b/i;

function displayKind(body) {
  const match = DISPLAY_KIND.exec(body);
  return match ? match[1].toLowerCase() : "";
}

/** The normalized selector text of the rule whose `{` is at start. */
function selectorOf(text, start) {
  let i = start;
  while (i > 0 && !";{}".includes(text[i - 1])) i -= 1;
  return text.slice(i, start).trim().replace(/\s+/g, " ");
}

/** Container kinds (flex, grid) declared per plain-rule selector, so a gap rule can use a display set in another rule. */
function selectorKinds(stripped, blocks) {
  const kinds = new Map();
  for (const block of blocks) {
    const selector = selectorOf(stripped, block.start);
    const kind = displayKind(stripped.slice(block.start, block.end));
    if (!selector || selector.startsWith("@") || !kind) continue;
    if (!kinds.has(selector)) kinds.set(selector, new Set());
    kinds.get(selector).add(kind);
  }
  return kinds;
}

function normalizeCssVal(value) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Declaration pairs inside an @supports condition head. */
function supportsDecls(cond) {
  const decls = [];
  const re = /\(\s*([^()]*(?:\([^()]*\)[^()]*)*)\s*\)/g;
  let match;
  while ((match = re.exec(cond)) !== null) {
    let inner = match[1].trim();
    if (/^not\b/i.test(inner)) continue;
    const colon = inner.indexOf(":");
    if (colon < 0) continue;
    decls.push({
      prop: inner.slice(0, colon).trim().toLowerCase(),
      val: normalizeCssVal(inner.slice(colon + 1)),
    });
  }
  return decls;
}

function hitDeclaration(hitText) {
  const colon = hitText.indexOf(":");
  if (colon < 0) return null;
  const val = normalizeCssVal(hitText.slice(colon + 1));
  if (!val) return null;
  return {
    prop: hitText.slice(0, colon).trim().toLowerCase(),
    val,
  };
}

function declarationAt(stripped, index, matchText) {
  let start = index;
  const lead = matchText && matchText.match(/([\w-]+\s*:)/);
  if (lead) start = index + matchText.indexOf(lead[1]);
  else {
    while (start > 0 && stripped[start - 1] !== ";" && stripped[start - 1] !== "{" && stripped[start - 1] !== "}") start -= 1;
  }
  let end = Math.max(start, index);
  while (end < stripped.length && stripped[end] !== ";" && stripped[end] !== "}") end += 1;
  return stripped.slice(start, end).trim();
}

function stripVendorVal(value) {
  return value.replace(/^(?:-webkit-|-moz-|-ms-)/, "");
}

function supportsValueMatches(guardVal, hitVal) {
  if (guardVal === hitVal) return true;
  const guard = stripVendorVal(guardVal);
  const hit = stripVendorVal(hitVal);
  if (guard === hit) return true;
  return hit === "inline-" + guard;
}

/** A supports block guards a hit only when its condition tests the same property and value. */
function supportsTests(ranges, index, hitText) {
  const hit = hitDeclaration(hitText);
  if (!hit) return false;
  return ranges.some((range) => {
    if (index < range.start || index >= range.end) return false;
    return supportsDecls(range.cond).some((decl) => decl.prop === hit.prop && supportsValueMatches(decl.val, hit.val));
  });
}

function inPrelude(text, index) {
  let i = index - 1;
  while (i >= 0 && text[i] !== "{" && text[i] !== ";" && text[i] !== "}") i -= 1;
  return /^\s*@[\w-]+\b/.test(text.slice(i + 1, index));
}

function skipCssHit(feature, stripped, index, hitText, ctx) {
  if (supportsTests(ctx.supports, index, hitText)) return true;
  if (!feature.preludeOk && inPrelude(stripped, index)) return true;
  if (!feature.flexOnly && !feature.gridOnly) return false;
  const block = innermost(ctx.blocks, index);
  if (!block) return true;
  const own = displayKind(stripped.slice(block.start, block.end));
  const kinds = own ? new Set([own]) : ctx.kinds.get(selectorOf(stripped, block.start)) ?? new Set();
  return !kinds.has(feature.flexOnly ? "flex" : "grid");
}

export function scanCss(file, stripped, profile, findings, lines, indexOffset = 0) {
  const indexed = indexCss(stripped);
  const ctx = { supports: indexed.supports, blocks: indexed.blocks, kinds: selectorKinds(stripped, indexed.blocks) };
  if (indexed.unbalanced && indexOffset === 0) {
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
      if (skipCssHit(feature, stripped, match.index, declarationAt(stripped, match.index, match[0]), ctx)) continue;
      pushHit(file, lines, match.index + indexOffset, feature, profile, findings);
    }
  }
}
