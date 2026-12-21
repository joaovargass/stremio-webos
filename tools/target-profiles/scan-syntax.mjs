import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { SYNTAX_FEATURES } from "./data/features.mjs";
import { featureApplies, featureDetail } from "./profiles.mjs";
import { walkAst } from "./strip-text.mjs";

const FN_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const MIN_ACORN = [8, 11];

let acornModule = null;

function acornTooOld(version) {
  const parts = String(version || "0").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  return major < MIN_ACORN[0] || (major === MIN_ACORN[0] && minor < MIN_ACORN[1]);
}

export function loadAcorn() {
  if (acornModule) return acornModule;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const require = createRequire(import.meta.url);
  try {
    acornModule = require("acorn");
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") {
      throw new Error(`Cannot resolve acorn from ${here}. Install acorn in the product repository node_modules.`);
    }
    throw err;
  }
  if (acornTooOld(acornModule.version)) {
    throw new Error(`acorn ${acornModule.version} is too old; need ${MIN_ACORN.join(".")}+ (static blocks 8.8, import attributes 8.11).`);
  }
  return acornModule;
}

function tryParse(text, acorn, sourceType) {
  return acorn.parse(text, {
    ecmaVersion: "latest",
    locations: true,
    allowHashBang: true,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    sourceType,
  });
}

function parseJs(text, acorn) {
  try {
    return { ast: tryParse(text, acorn, "module") };
  } catch (moduleErr) {
    try {
      return { ast: tryParse(text, acorn, "script") };
    } catch {
      return { parseError: moduleErr };
    }
  }
}

function add(ctx, id, node) {
  if (!ctx.enabled.has(id)) return;
  ctx.findings.push({
    file: ctx.file,
    line: node.loc.start.line,
    column: node.loc.start.column + 1,
    rule: id,
    profile: ctx.profile.id,
    detail: featureDetail(ctx.byId.get(id), ctx.profile),
  });
}

function regexFeatures(pattern, flags, node, ctx) {
  if (flags.includes("s")) add(ctx, "js/regex-dotall", node);
  if (flags.includes("d")) add(ctx, "js/regex-indices", node);
  if (flags.includes("v")) add(ctx, "js/regex-unicode-sets", node);
  if (/\\p\{/.test(pattern) && (flags.includes("u") || flags.includes("v"))) {
    add(ctx, "js/regex-unicode-properties", node);
  }
  if (/\(\?<[=!]/.test(pattern)) add(ctx, "js/regex-lookbehind", node);
  if (/\(\?<[^!=]/.test(pattern)) add(ctx, "js/regex-named-groups", node);
}

function onLiteral(node, ctx) {
  if (node.bigint != null) add(ctx, "js/bigint", node);
  const numeric = typeof node.value === "number" || node.bigint != null;
  if (numeric && typeof node.raw === "string" && node.raw.includes("_")) add(ctx, "js/numeric-separators", node);
  if (!node.regex) return;
  regexFeatures(node.regex.pattern, node.regex.flags || "", node, ctx);
}

function regExpCallee(callee) {
  if (callee.type === "Identifier" && callee.name === "RegExp") return true;
  return callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" && callee.property.name === "RegExp";
}

function onRegExpCtor(node, ctx) {
  if (node.type !== "NewExpression" && node.type !== "CallExpression") return;
  if (!regExpCallee(node.callee)) return;
  const patternNode = node.arguments[0];
  const flagsNode = node.arguments[1];
  if (!patternNode || patternNode.type !== "Literal" || typeof patternNode.value !== "string") return;
  const flags = flagsNode && flagsNode.type === "Literal" && typeof flagsNode.value === "string" ? flagsNode.value : "";
  regexFeatures(patternNode.value, flags, node, ctx);
}

function onClass(node, ctx) {
  if (node.type === "PropertyDefinition") {
    const id = node.key && node.key.type === "PrivateIdentifier" ? "js/private-fields" : "js/class-fields";
    add(ctx, id, node);
    return;
  }
  if (node.type === "MethodDefinition" && node.key && node.key.type === "PrivateIdentifier") {
    add(ctx, "js/private-methods", node);
    return;
  }
  if (node.type === "StaticBlock") add(ctx, "js/static-blocks", node);
}

function onOperator(node, parent, ctx) {
  if (node.type === "ChainExpression") add(ctx, "js/optional-chaining", node);
  if (node.type === "LogicalExpression" && node.operator === "??") add(ctx, "js/nullish-coalescing", node);
  if (node.type === "AssignmentExpression" && (node.operator === "||=" || node.operator === "&&=" || node.operator === "??=")) {
    add(ctx, "js/logical-assignment", node);
  }
  if ((node.type === "BinaryExpression" || node.type === "AssignmentExpression") && (node.operator === "**" || node.operator === "**=")) {
    add(ctx, "js/exponent", node);
  }
  if (node.type === "BinaryExpression" && node.operator === "in" && node.left && node.left.type === "PrivateIdentifier") {
    add(ctx, "js/private-in", node);
  }
  if (node.type === "SpreadElement" && parent && parent.type === "ObjectExpression") add(ctx, "js/object-spread", node);
  if (node.type === "RestElement" && parent && parent.type === "ObjectPattern") add(ctx, "js/object-rest", node);
}

function importAttrs(node) {
  return (node.attributes && node.attributes.length) || (node.assertions && node.assertions.length);
}

function onMisc(node, ctx) {
  if (node.type === "ForOfStatement" && node.await) add(ctx, "js/for-await", node);
  if (node.type === "CatchClause" && node.param == null) add(ctx, "js/optional-catch", node);
  if (node.type === "AwaitExpression" && ctx.fnDepth === 0) add(ctx, "js/top-level-await", node);
  if (FN_TYPES.has(node.type) && node.async) add(ctx, "js/async-functions", node);
  if (FN_TYPES.has(node.type) && node.async && node.generator) add(ctx, "js/async-generators", node);
  if (node.type === "ImportExpression") add(ctx, "js/dynamic-import", node);
  if (node.type === "MetaProperty" && node.meta.name === "import" && node.property.name === "meta") {
    add(ctx, "js/import-meta", node);
  }
  if (node.type === "ExportAllDeclaration" && node.exported) add(ctx, "js/export-ns-from", node);
  if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && importAttrs(node)) {
    add(ctx, "js/import-attributes", node);
  }
}

function onEnter(node, parent, ctx) {
  if (FN_TYPES.has(node.type) || node.type === "StaticBlock") ctx.fnDepth += 1;
  onOperator(node, parent, ctx);
  onClass(node, ctx);
  if (node.type === "Literal") onLiteral(node, ctx);
  onRegExpCtor(node, ctx);
  onMisc(node, ctx);
}

export function scanSyntax(file, text, profile, findings, acorn) {
  const parsed = parseJs(text, acorn);
  if (parsed.parseError) {
    const loc = parsed.parseError.loc ?? { line: 1, column: 0 };
    findings.push({
      file,
      line: loc.line,
      column: loc.column + 1,
      rule: "syntax/parse-error",
      profile: profile.id,
      detail: parsed.parseError.message,
    });
    return;
  }
  const enabled = new Set(SYNTAX_FEATURES.filter((f) => featureApplies(f, profile)).map((f) => f.id));
  if (enabled.size === 0) return;
  const ctx = {
    file,
    profile,
    findings,
    enabled,
    byId: new Map(SYNTAX_FEATURES.map((f) => [f.id, f])),
    fnDepth: 0,
  };
  walkAst(parsed.ast, null, (node, parent, entering) => {
    if (!entering) {
      if (FN_TYPES.has(node.type) || node.type === "StaticBlock") ctx.fnDepth -= 1;
      return;
    }
    onEnter(node, parent, ctx);
  });
}
