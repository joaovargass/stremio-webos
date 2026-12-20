const SKIP_KEYS = new Set(["type", "start", "end", "loc", "range", "raw"]);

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

export function stripCss(text) {
  const chars = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*") {
      i = skipCssComment(text, chars, i);
      continue;
    }
    if (text[i] === "'" || text[i] === '"') {
      i = skipCssString(text, chars, i);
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
    if (text[i] === "'" || text[i] === '"' || text[i] === "`") {
      i = skipCssString(text, chars, i);
      continue;
    }
    pushKept(chars, text[i]);
    i += 1;
  }
  return chars.join("");
}

export function stripJs(text, acorn) {
  const chars = text.split("");
  const blank = (start, end) => blankRange(chars, start, end);
  try {
    const parser = acorn.tokenizer(text, {
      ecmaVersion: "latest",
      allowHashBang: true,
      onComment: (_block, _comment, start, end) => blank(start, end),
    });
    for (;;) {
      const token = parser.getToken();
      if (token.type === acorn.tokTypes.eof) break;
      const blankable =
        token.type === acorn.tokTypes.string ||
        token.type === acorn.tokTypes.regexp ||
        token.type === acorn.tokTypes.template ||
        token.type === acorn.tokTypes.invalidTemplate;
      if (blankable) blank(token.start, token.end);
    }
  } catch {
    return blankJsFallback(text);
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
