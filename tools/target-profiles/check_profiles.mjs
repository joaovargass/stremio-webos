#!/usr/bin/env node
// Static compatibility checks for browser-side scripts and CSS against named TV/browser profiles.
// Usage: node tools/target-profiles/check_profiles.mjs --profile <id> [--json] [paths...]
// Walking skips node_modules, www, bin, test, and .git (an explicit root named www is still scanned).
// test folders run under node on the host and are left out of every package (Makefile package rsync).
// Files named server.js and mlkem.cjs are skipped. Credential-like names are refused unread.
// --help prints this usage as text even with --json. Explicit paths resolve against process.cwd().
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROFILE_IDS, PROFILES } from "./profiles.mjs";
import { CSS_EXT, HTML_EXT, JS_EXT, loadAcorn, scanFile } from "./rules.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const IGNORE_DIR_NAMES = new Set(["node_modules", "www", "bin", "test", ".git"]);
const IGNORE_FILE_BASENAMES = new Set(["server.js", "mlkem.cjs"]);
const CREDENTIAL_EXT_RE = /\.(?:pem|key|p12|pfx|crt|jks|keystore|p8)$/i;
const CREDENTIAL_NAME_RE =
  /^(?:\.env(?:\..+)?|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?|secrets?\..+|credentials.*|token|tokens|tokens?\.(?:json|ya?ml|toml|env|txt))$/i;
const TOP_FILES = 15;

function usageText() {
  const list = PROFILE_IDS.join(", ");
  return `Usage: node tools/target-profiles/check_profiles.mjs --profile <${list}> [--json] [paths...]
Walking skips node_modules, www, bin, test, .git. Files named server.js and mlkem.cjs are skipped.
Credential-like paths (.env*, *.pem/*.key/*.p12/*.pfx/*.crt, secrets.*, credentials*, id_rsa*, token/tokens.json) are refused unread and listed.
--help prints this text even when --json is set. Explicit paths resolve against the current working directory.
Exit 0 clean, 1 findings, 2 bad input. Zero scanned files is exit 2.
`;
}

function takeProfile(arg, argv, i, profile) {
  if (profile != null) return { error: "Repeated --profile", consumed: 0 };
  if (arg.startsWith("--profile=")) {
    const value = arg.slice("--profile=".length);
    if (!value || value.startsWith("-")) return { error: "Missing --profile value", consumed: 0 };
    return { profile: value, consumed: 1 };
  }
  const value = argv[i + 1];
  if (!value || value.startsWith("-")) return { error: "Missing --profile value", consumed: 0 };
  return { profile: value, consumed: 2 };
}

function parseArgs(argv) {
  let profile = null;
  let json = false;
  const paths = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true, json, paths };
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const got = takeProfile(arg, argv, i, profile);
      if (got.error) return { error: got.error, json, paths };
      profile = got.profile;
      i += got.consumed - 1;
      continue;
    }
    if (arg.startsWith("-")) return { error: `Unknown option: ${arg}`, json, paths };
    paths.push(arg);
  }
  return { profile, json, paths };
}

function emitError(json, message) {
  if (json) process.stdout.write(`${JSON.stringify({ error: message, exit: 2 }, null, 2)}\n`);
  process.stderr.write(`${message}\n`);
}

function isCredential(absPath) {
  const linkName = path.basename(absPath);
  let real = absPath;
  try {
    real = fs.realpathSync(absPath);
  } catch (_err) {
    return true;
  }
  const realName = path.basename(real);
  return (
    CREDENTIAL_EXT_RE.test(realName) ||
    CREDENTIAL_EXT_RE.test(linkName) ||
    CREDENTIAL_NAME_RE.test(realName) ||
    CREDENTIAL_NAME_RE.test(linkName)
  );
}

function shouldSkipFile(absPath, name, explicit) {
  if (isCredential(absPath)) return "credential-like path refused";
  if (IGNORE_FILE_BASENAMES.has(name)) return explicit ? `skipped ${name}` : "ignored basename";
  const ext = path.extname(name).toLowerCase();
  if (!JS_EXT.has(ext) && !CSS_EXT.has(ext) && !HTML_EXT.has(ext)) {
    return explicit ? `skipped non-js/css/html ${name}` : "wrong extension";
  }
  return null;
}

function collectFiles(rootDir, skipped) {
  const files = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    skipped.push(`${rootDir}: ${err.code || err.message}`);
    return files;
  }
  for (const ent of entries) {
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      if (IGNORE_DIR_NAMES.has(ent.name)) continue;
      files.push(...collectFiles(full, skipped));
      continue;
    }
    if (!ent.isFile()) continue;
    const why = shouldSkipFile(full, ent.name, false);
    if (why === "credential-like path refused") skipped.push(`${rel(full)}: ${why}`);
    else if (!why) files.push(full);
  }
  return files;
}

function statPath(abs, original) {
  try {
    return { st: fs.statSync(abs) };
  } catch (err) {
    return { error: `Cannot stat ${original}: ${err.code || err.message}` };
  }
}

function resolveScanPaths(pathsArg, skipped) {
  if (pathsArg.length > 0) return resolveExplicit(pathsArg, skipped);
  for (const name of ["app", "service", "samsung"]) {
    const abs = path.join(repoRoot, name);
    if (!fs.existsSync(abs)) return { error: `Default root missing: ${name}` };
  }
  const files = [
    ...collectFiles(path.join(repoRoot, "app"), skipped),
    ...collectFiles(path.join(repoRoot, "service"), skipped),
    ...collectFiles(path.join(repoRoot, "samsung"), skipped),
  ];
  return { files: [...new Set(files)].sort() };
}

function resolveExplicit(pathsArg, skipped) {
  const resolved = [];
  for (const p of pathsArg) {
    const abs = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
    if (!fs.existsSync(abs)) return { error: `Path not found: ${p}` };
    const stRes = statPath(abs, p);
    if (stRes.error) return { error: stRes.error };
    if (stRes.st.isDirectory()) {
      resolved.push(...collectFiles(abs, skipped));
      continue;
    }
    const why = shouldSkipFile(abs, path.basename(abs), true);
    if (why) skipped.push(`${p}: ${why}`);
    else resolved.push(abs);
  }
  return { files: [...new Set(resolved)].sort() };
}

function rel(file) {
  return path.relative(repoRoot, file) || file;
}

function summarize(findings) {
  const byRule = new Map();
  const byFile = new Map();
  for (const f of findings) {
    byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
    byFile.set(f.file, (byFile.get(f.file) ?? 0) + 1);
  }
  const ranked = [...byFile.entries()].sort((a, b) => b[1] - a[1]);
  return {
    total: findings.length,
    byRule: Object.fromEntries([...byRule.entries()].sort((a, b) => b[1] - a[1])),
    topFiles: ranked.slice(0, TOP_FILES).map(([file, count]) => ({ file: rel(file), count })),
    truncated: ranked.length > TOP_FILES,
    rankedFiles: ranked.length,
  };
}

function formatSkipped(skipped) {
  if (skipped.length === 0) return "";
  let out = `Skipped ${skipped.length} file(s):\n`;
  for (const line of skipped) out += `  ${line}\n`;
  return out;
}

function formatJson(profile, files, findings, summary, skipped) {
  return `${JSON.stringify(
    {
      profile: profile.id,
      label: profile.label,
      filesScanned: files.length,
      skippedCount: skipped.length,
      skipped,
      summary,
      findings: findings.map((f) => ({
        file: rel(f.file),
        line: f.line,
        column: f.column,
        rule: f.rule,
        profile: f.profile,
        detail: f.detail,
      })),
    },
    null,
    2
  )}\n`;
}

function formatText(profile, files, findings, summary, skipped) {
  let out = `Profile ${profile.id} (${profile.label}): ${files.length} files, ${summary.total} finding(s), ${skipped.length} skipped\n`;
  out += formatSkipped(skipped);
  if (summary.total === 0) return out;
  out += "Counts by rule:\n";
  for (const [rule, count] of Object.entries(summary.byRule)) out += `  ${rule}: ${count}\n`;
  out += "Top files:\n";
  for (const { file, count } of summary.topFiles) out += `  ${count}\t${file}\n`;
  if (summary.truncated) out += `  (truncated; ${summary.rankedFiles} files)\n`;
  for (const f of findings) {
    const col = f.column != null ? `:${f.column}` : "";
    const extra = f.detail ? ` (${f.detail})` : "";
    out += `${rel(f.file)}:${f.line}${col}\t${f.rule}\t${f.profile}${extra}\n`;
  }
  return out;
}

function scanAll(files, profile) {
  const findings = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`Could not read ${rel(file)}: ${err.message}`);
    }
    findings.push(...scanFile(file, text, profile));
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return findings;
}

function run(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(usageText());
    return 0;
  }
  if (args.error) {
    emitError(args.json, args.error);
    process.stderr.write(usageText());
    return 2;
  }
  if (!args.profile) {
    emitError(args.json, "Missing --profile");
    process.stderr.write(usageText());
    return 2;
  }
  const profile = PROFILES[args.profile];
  if (!profile) {
    emitError(args.json, `Unknown profile: ${args.profile}`);
    return 2;
  }
  loadAcorn();
  const skipped = [];
  const resolved = resolveScanPaths(args.paths, skipped);
  for (const line of skipped) process.stderr.write(`${line}\n`);
  if (resolved.error) {
    emitError(args.json, resolved.error);
    return 2;
  }
  if (resolved.files.length === 0) {
    emitError(args.json, "No files scanned");
    return 2;
  }
  const findings = scanAll(resolved.files, profile);
  const summary = summarize(findings);
  const body = args.json
    ? formatJson(profile, resolved.files, findings, summary, skipped)
    : formatText(profile, resolved.files, findings, summary, skipped);
  process.stdout.write(body);
  return findings.length > 0 ? 1 : 0;
}

function main() {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 2;
  }
}

main();
