const SKIP_KEYS = new Set(["type", "start", "end", "loc", "range", "raw"]);
const REGEX_PREV = "([{,;:=!?&|~^+*%<>";
const REGEX_KW = /^(?:return|throw|case|in|of|new|void|typeof|delete|await|yield)$/;

export function buildLineTable(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

export function indexToLineCol(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: index - starts[lo] + 1 };
}

export function blankRange(chars, start, end) {
  const last = Math.min(end, chars.length);
  for (let i = start; i < last; i += 1) {
    if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
  }
}

function pushKept(chars, ch) {
  chars.push(ch);
}

function blankChar(chars, ch) {
  chars.push(ch === "\n" || ch === "\r" ? ch : " ");
}

function skipCssComment(text, chars, start) {
  let i = start + 2;
  blankChar(chars, "/");
  blankChar(chars, "*");
  while (i < text.length) {
    const ch = text[i];
    if (ch === "*" && text[i + 1] === "/") {
      blankChar(chars, "*");
      blankChar(chars, "/");
      return i + 2;
    }
    blankChar(chars, ch);
    i += 1;
  }
  return i;
}

function skipEscape(text, chars, i) {
  blankChar(chars, text[i]);
  if (i + 1 >= text.length) return i + 1;
  blankChar(chars, text[i + 1]);
  return i + 2;
}

function skipCssString(text, chars, start) {
  const q = text[start];
  blankChar(chars, q);
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i = skipEscape(text, chars, i);
      continue;
    }
    blankChar(chars, ch);
    i += 1;
    if (ch === q || ch === "\n") return i;
  }
  return i;
}

const CSS_UNQUOTED_URL = /url\s*\(\s*(?!["'])[^)]*\)/iy;

/** An unquoted url(...) token, kept verbatim so a slash-star inside it is not a comment. */
function cssUrlAt(text, i) {
  if (text[i] !== "u" && text[i] !== "U") return "";
  if (i > 0 && /[\w-]/.test(text[i - 1])) return "";
  CSS_UNQUOTED_URL.lastIndex = i;
  const match = CSS_UNQUOTED_URL.exec(text);
  return match ? match[0] : "";
}

export function stripCss(text) {
  const chars = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, chars, i);
      continue;
    }
    if (text[i] === "\\") {
      i = skipEscape(text, chars, i);
      continue;
    }
    if (text[i] === "'" || text[i] === '"') {
      i = skipCssString(text, chars, i);
      continue;
    }
    const url = cssUrlAt(text, i);
    if (url) {
      for (const ch of url) pushKept(chars, ch);
      i += url.length;
      continue;
    }
    pushKept(chars, text[i]);
    i += 1;
  }
  return chars.join("");
}

function skipLineComment(text, chars, start) {
  let i = start;
  while (i < text.length && text[i] !== "\n") {
    blankChar(chars, text[i]);
    i += 1;
  }
  return i;
}

function identBack(text, end) {
  let i = end;
  while (i >= 0 && /[\w$]/.test(text[i])) i -= 1;
  return text.slice(i + 1, end + 1);
}

function isRegexStart(text, i) {
  let j = i - 1;
  while (j >= 0 && (text[j] === " " || text[j] === "\t")) j -= 1;
  if (j < 0 || text[j] === "\n") return true;
  if (REGEX_PREV.includes(text[j])) return true;
  return REGEX_KW.test(identBack(text, j));
}

function skipJsRegex(text, chars, start) {
  blankChar(chars, "/");
  let i = start + 1;
  let cls = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i = skipEscape(text, chars, i);
      continue;
    }
    blankChar(chars, ch);
    i += 1;
    if (ch === "[" && !cls) cls = true;
    else if (ch === "]" && cls) cls = false;
    else if (ch === "/" && !cls) break;
    else if (ch === "\n") return i;
  }
  while (i < text.length && /[a-z]/i.test(text[i])) {
    blankChar(chars, text[i]);
    i += 1;
  }
  return i;
}

function blankTemplateExpr(text, chars, start) {
  let i = start;
  let depth = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      i = blankTemplate(text, chars, i);
      continue;
    }
    if (text[i] === "'" || text[i] === '"') {
      i = skipCssString(text, chars, i);
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, chars, i);
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, chars, i);
      continue;
    }
    if (text[i] === "/" && isRegexStart(text, i)) {
      i = skipJsRegex(text, chars, i);
      continue;
    }
    if (text[i] === "{") depth += 1;
    if (text[i] === "}") {
      if (depth === 0) {
        blankChar(chars, "}");
        return i + 1;
      }
      depth -= 1;
    }
    pushKept(chars, text[i]);
    i += 1;
  }
  return i;
}

function blankTemplate(text, chars, start) {
  blankChar(chars, "`");
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i = skipEscape(text, chars, i);
      continue;
    }
    if (text[i] === "`") {
      blankChar(chars, "`");
      return i + 1;
    }
    if (text[i] === "$" && text[i + 1] === "{") {
      blankChar(chars, "$");
      blankChar(chars, "{");
      i = blankTemplateExpr(text, chars, i + 2);
      continue;
    }
    blankChar(chars, text[i]);
    i += 1;
  }
  return i;
}

function blankJsFallback(text) {
  const chars = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, chars, i);
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, chars, i);
      continue;
    }
    if (text[i] === "/" && isRegexStart(text, i)) {
      i = skipJsRegex(text, chars, i);
      continue;
    }
    if (text[i] === "'" || text[i] === '"') {
      i = skipCssString(text, chars, i);
      continue;
    }
    if (text[i] === "`") {
      i = blankTemplate(text, chars, i);
      continue;
    }
    pushKept(chars, text[i]);
    i += 1;
  }
  return chars.join("");
}

/** String and template literal bodies with their start index in the source (for CSS scans inside JS). */
export function jsStringRegions(text, acorn) {
  const regions = [];
  try {
    const parser = acorn.tokenizer(text, { ecmaVersion: "latest", allowHashBang: true });
    for (;;) {
      const token = parser.getToken();
      if (token.type === acorn.tokTypes.eof) break;
      if (token.type === acorn.tokTypes.string) {
        const raw = text.slice(token.start + 1, Math.max(token.start + 1, token.end - 1));
        if (raw.length > 0) regions.push({ start: token.start + 1, content: raw });
        continue;
      }
      if (token.type === acorn.tokTypes.template || token.type === acorn.tokTypes.invalidTemplate) {
        const raw = text.slice(token.start, token.end);
        const body = raw.startsWith("`") && raw.endsWith("`") ? raw.slice(1, -1) : raw;
        const cooked = templateCssSurface(body);
        if (cooked.length > 0) regions.push({ start: raw.startsWith("`") ? token.start + 1 : token.start, content: cooked });
      }
    }
  } catch (_err) {
    /* malformed JS falls back to syntax findings elsewhere */
  }
  return regions;
}

function templateCssSurface(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\\") {
      out += "  ";
      i += 2;
      continue;
    }
    if (raw[i] === "$" && raw[i + 1] === "{") {
      const from = i;
      i += 2;
      let depth = 1;
      while (i < raw.length && depth > 0) {
        if (raw[i] === "{") depth += 1;
        else if (raw[i] === "}") depth -= 1;
        i += 1;
      }
      out += " ".repeat(i - from);
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

export function stripJs(text, acorn) {
  const chars = text.split("");
  const blank = (start, end) => blankRange(chars, start, end);
  let pos = 0;
  try {
    const parser = acorn.tokenizer(text, {
      ecmaVersion: "latest",
      allowHashBang: true,
      onComment: (_block, _comment, start, end) => blank(start, end),
    });
    for (;;) {
      const token = parser.getToken();
      pos = token.end;
      if (token.type === acorn.tokTypes.eof) break;
      const blankable =
        token.type === acorn.tokTypes.string ||
        token.type === acorn.tokTypes.regexp ||
        token.type === acorn.tokTypes.template ||
        token.type === acorn.tokTypes.invalidTemplate;
      if (blankable) blank(token.start, token.end);
    }
  } catch (err) {
    const at = Number.isInteger(err.pos) ? err.pos : pos;
    return chars.slice(0, at).join("") + blankJsFallback(text.slice(at));
  }
  return chars.join("");
}

function walkValue(value, parent, visit) {
  if (Array.isArray(value)) {
    for (const child of value) walkAst(child, parent, visit);
    return;
  }
  if (value && typeof value.type === "string") walkAst(value, parent, visit);
}

export function walkAst(node, parent, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent, true);
  for (const key of Object.keys(node)) {
    if (!SKIP_KEYS.has(key)) walkValue(node[key], node, visit);
  }
  visit(node, parent, false);
}
