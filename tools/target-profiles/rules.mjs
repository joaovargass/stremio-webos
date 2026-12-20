import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const requireFromRoot = createRequire(path.join(repoRoot, "service/package.json"));
const acorn = requireFromRoot("acorn");

/** @typedef {{ file: string, line: number, column?: number, rule: string, profile: string, detail?: string }} Finding */

const JS_EXT = new Set([".js", ".mjs", ".cjs"]);
const CSS_EXT = new Set([".css"]);

/** @type {Array<{ id: string, kind: "js" | "css", test: (text: string) => Iterable<{ index: number, detail?: string }> }>} */
const PATTERN_RULES = [
  {
    id: "js/optional-chaining",
    kind: "js",
    *test(text) {
      const re = /\?\.(?!\s*\/)/g;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/nullish-coalescing",
    kind: "js",
    *test(text) {
      const re = /(?<![?:])\?\?(?!=)/g;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/class-fields",
    kind: "js",
    *test(text) {
      const re = /^\s*(?:static\s+)?(?:async\s+)?[\w$]+\s*=(?!=)/gm;
      let m;
      while ((m = re.exec(text)) !== null) {
        if (isInsideClassBody(text, m.index)) yield { index: m.index };
      }
    },
  },
  {
    id: "js/bigint",
    kind: "js",
    *test(text) {
      const re = /\b\d+n\b/gi;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/resize-observer",
    kind: "js",
    *test(text) {
      const re = /\bResizeObserver\b/g;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/structured-clone",
    kind: "js",
    *test(text) {
      const re = /\bstructuredClone\s*\(/g;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/promise-all-settled",
    kind: "js",
    *test(text) {
      const re = /\bPromise\.allSettled\s*\(/g;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "js/wasm-post-mvp",
    kind: "js",
    *test(text) {
      const re = /\bWebAssembly\.(?:Memory|Module|Instance|Table|compile|instantiate|validate)\s*\(/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const snippet = text.slice(m.index, m.index + 120);
        if (/shared\s*:\s*true|bulkMemory|simd/i.test(snippet)) {
          yield { index: m.index, detail: "post-MVP WebAssembly feature" };
        }
      }
      const imm = /\bWebAssembly\.(?:compileStreaming|instantiateStreaming)\s*\(/g;
      while ((m = imm.exec(text)) !== null) yield { index: m.index, detail: "streaming WebAssembly" };
    },
  },
  {
    id: "css/flex-gap",
    kind: "css",
    *test(text) {
      const re = /(^|[\s{;])(?:row-gap|column-gap|gap)\s*:/gim;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "css/aspect-ratio",
    kind: "css",
    *test(text) {
      const re = /\baspect-ratio\s*:/gi;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "css/inset",
    kind: "css",
    *test(text) {
      const re = /(^|[\s{;])inset\s*:/gim;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "css/is-where",
    kind: "css",
    *test(text) {
      const re = /:(?:is|where)\s*\(/gi;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
  {
    id: "css/backdrop-filter",
    kind: "css",
    *test(text) {
      const re = /\bbackdrop-filter\s*:/gi;
      let m;
      while ((m = re.exec(text)) !== null) yield { index: m.index };
    },
  },
];

const RULE_BY_ID = new Map(PATTERN_RULES.map((r) => [r.id, r]));

function isInsideClassBody(source, index) {
  let depth = 0;
  let inClass = false;
  let brace = 0;
  for (let i = 0; i < index; i += 1) {
    const ch = source[i];
    if (ch === "{") {
      if (inClass) brace += 1;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (inClass && brace > 0) brace -= 1;
      if (inClass && brace === 0 && depth < 1) inClass = false;
    }
  }
  const before = source.slice(0, index);
  const classMatch = /\bclass\s+[\w$]+\s*(?:extends\s+[\w$.]+\s*)?\{/g;
  let last = null;
  let m;
  while ((m = classMatch.exec(before)) !== null) last = m;
  if (!last) return false;
  inClass = last.index >= 0;
  brace = 0;
  for (let i = last.index + last[0].length - 1; i < index; i += 1) {
    const ch = source[i];
    if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
  }
  return brace > 0;
}

export function indexToLineCol(text, index) {
  const before = text.slice(0, index);
  const lines = before.split("\n");
  const line = lines.length;
  const column = lines[lines.length - 1].length + 1;
  return { line, column };
}

function stripCommentsAndStrings(text, kind) {
  let out = "";
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];
    if (kind === "js" && ch === "/" && next === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len - 1 && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (kind === "js" && (ch === "'" || ch === '"' || ch === "`")) {
      const q = ch;
      out += " ";
      i += 1;
      while (i < len) {
        if (text[i] === "\\") {
          out += "  ";
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i += 1;
          break;
        }
        if (text[i] === "\n") out += "\n";
        else out += " ";
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function guessSourceType(filePath, text) {
  if (filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) return filePath.endsWith(".cjs") ? "script" : "module";
  if (/\bimport\s+[\w${]|\bexport\s+(?:default|{|class|function)/.test(text.slice(0, 800))) return "module";
  return "script";
}

/**
 * @param {string} filePath
 * @param {string} text
 * @param {import("./profiles.mjs").TargetProfile} profile
 * @returns {Finding[]}
 */
export function scanFile(filePath, text, profile) {
  /** @type {Finding[]} */
  const findings = [];
  const ext = path.extname(filePath).toLowerCase();
  const isJs = JS_EXT.has(ext);
  const isCss = CSS_EXT.has(ext);
  if (!isJs && !isCss) return findings;

  const enabled = new Set(profile.rules);
  if (isJs && enabled.has("syntax/ecma-ceiling") && profile.ecmaVersion != null) {
    try {
      acorn.parse(text, {
        ecmaVersion: profile.ecmaVersion,
        sourceType: guessSourceType(filePath, text),
        allowReturnOutsideFunction: true,
      });
    } catch (err) {
      const loc = err.loc ?? { line: 1, column: 0 };
      findings.push({
        file: filePath,
        line: loc.line,
        column: loc.column + 1,
        rule: "syntax/ecma-ceiling",
        profile: profile.id,
        detail: err.message,
      });
    }
  }

  const kind = isCss ? "css" : "js";
  const scanText = stripCommentsAndStrings(text, isCss ? "css" : "js");

  for (const ruleId of profile.rules) {
    if (ruleId === "syntax/ecma-ceiling") continue;
    const rule = RULE_BY_ID.get(ruleId);
    if (!rule || rule.kind !== kind) continue;
    for (const hit of rule.test(scanText)) {
      const { line, column } = indexToLineCol(text, hit.index);
      findings.push({
        file: filePath,
        line,
        column,
        rule: ruleId,
        profile: profile.id,
        detail: hit.detail,
      });
    }
  }

  return findings;
}

export { JS_EXT, CSS_EXT, PATTERN_RULES };