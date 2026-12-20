import { createRequire } from "node:module";
import { SYNTAX_FEATURES } from "./data/features.mjs";
import { featureApplies } from "./profiles.mjs";
import { walkAst } from "./strip-text.mjs";

const FN_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

let acornModule = null;

export function loadAcorn() {
  if (acornModule) return acornModule;
  const require = createRequire(import.meta.url);
  try {
    acornModule = require("acorn");
  } catch (err) {
    if (err.code === "MODULE_NOT_FOUND") {
      throw new Error(
        "Cannot resolve acorn from tools/target-profiles. Install acorn in the product repository node_modules."
      );
    }
    throw err;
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
    detail: `Chrome ${ctx.byId.get(id).minChrome}+`,
  });
}

function onLiteral(node, ctx) {
  if (node.bigint != null) add(ctx, "js/bigint", node);
  const numeric = typeof node.value === "number" || node.bigint != null;
  if (numeric && typeof node.raw === "string" && node.raw.includes("_")) add(ctx, "js/numeric-separators", node);
  if (!node.regex) return;
  const { pattern, flags } = node.regex;
  if (flags.includes("s")) add(ctx, "js/regex-dotall", node);
  if (/\\p\{/.test(pattern) && (flags.includes("u") || flags.includes("v"))) {
    add(ctx, "js/regex-unicode-properties", node);
  }
  if (/\(\?<[=!]/.test(pattern)) add(ctx, "js/regex-lookbehind", node);
  if (/\(\?<[^!=]/.test(pattern)) add(ctx, "js/regex-named-groups", node);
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
  if ((node.type === "BinaryExpression" || node.type === "AssignmentExpression") && node.operator === "**") {
    add(ctx, "js/exponent", node);
  }
  if (node.type === "SpreadElement" && parent && parent.type === "ObjectExpression") add(ctx, "js/object-spread", node);
  if (node.type === "RestElement" && parent && parent.type === "ObjectPattern") add(ctx, "js/object-rest", node);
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
}

function onEnter(node, parent, ctx) {
  if (FN_TYPES.has(node.type) || node.type === "StaticBlock") ctx.fnDepth += 1;
  onOperator(node, parent, ctx);
  onClass(node, ctx);
  if (node.type === "Literal") onLiteral(node, ctx);
  onMisc(node, ctx);
}

export function scanSyntax(file, text, profile, findings, acorn) {
  const enabled = new Set(SYNTAX_FEATURES.filter((f) => featureApplies(f, profile)).map((f) => f.id));
  if (enabled.size === 0) return;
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
