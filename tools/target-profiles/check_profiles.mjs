#!/usr/bin/env node
// Static compatibility checks for browser-side scripts and CSS against named TV/browser profiles.
// Usage: node tools/target-profiles/check_profiles.mjs --profile samsung-m63 [--json] [paths...]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROFILE_IDS, PROFILES } from "./profiles.mjs";
import { CSS_EXT, JS_EXT, scanFile } from "./rules.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const IGNORE_DIR_NAMES = new Set(["node_modules", "www", "bin", ".git"]);
const IGNORE_FILE_BASENAMES = new Set(["server.js", "mlkem.cjs"]);
const CREDENTIAL_RE = /(?:^|\/)\.env|secrets?\.|\.pem$|credentials/i;

function usage() {
  const list = PROFILE_IDS.join(", ");
  process.stderr.write(
    `Usage: node tools/target-profiles/check_profiles.mjs --profile <${list}> [--json] [paths...]\n`
  );
}

function parseArgs(argv) {
  let profile = null;
  let json = false;
  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--profile" && argv[i + 1]) {
      profile = argv[i + 1];
      i += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
      process.exit(2);
    } else if (arg.startsWith("-")) {
      process.stderr.write(`Unknown option: ${arg}\n`);
      usage();
      process.exit(2);
    } else {
      paths.push(arg);
    }
  }
  return { profile, json, paths };
}

function shouldSkipFile(absPath, name) {
  if (CREDENTIAL_RE.test(absPath)) return true;
  if (IGNORE_FILE_BASENAMES.has(name)) return true;
  const ext = path.extname(name).toLowerCase();
  return !JS_EXT.has(ext) && !CSS_EXT.has(ext);
}

function collectFiles(rootDir) {
  /** @type {string[]} */
  const files = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (IGNORE_DIR_NAMES.has(ent.name)) continue;
        walk(full);
      } else if (ent.isFile() && !shouldSkipFile(full, ent.name)) {
        files.push(full);
      }
    }
  }
  walk(rootDir);
  return files.sort();
}

function resolveScanPaths(pathsArg) {
  if (pathsArg.length > 0) {
    /** @type {string[]} */
    const resolved = [];
    for (const p of pathsArg) {
      const abs = path.isAbsolute(p) ? p : path.join(repoRoot, p);
      if (!fs.existsSync(abs)) {
        process.stderr.write(`Path not found: ${p}\n`);
        process.exit(2);
      }
      const st = fs.statSync(abs);
      if (st.isDirectory()) resolved.push(...collectFiles(abs));
      else if (!shouldSkipFile(abs, path.basename(abs))) resolved.push(abs);
    }
    return [...new Set(resolved)].sort();
  }
  const appDir = path.join(repoRoot, "app");
  const serviceDir = path.join(repoRoot, "service");
  return [...collectFiles(appDir), ...collectFiles(serviceDir)].sort();
}

function rel(file) {
  return path.relative(repoRoot, file) || file;
}

function summarize(findings) {
  const byRule = new Map();
  const byFile = new Map();
  for (const f of findings) {
    byRule.set(f.rule, (byRule.get(f.rule) ?? 0) + 1);
    const key = f.file;
    byFile.set(key, (byFile.get(key) ?? 0) + 1);
  }
  const topFiles = [...byFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([file, count]) => ({ file: rel(file), count }));
  return {
    total: findings.length,
    byRule: Object.fromEntries([...byRule.entries()].sort((a, b) => b[1] - a[1])),
    topFiles,
  };
}

function main() {
  const { profile: profileId, json, paths: pathsArg } = parseArgs(process.argv.slice(2));
  if (!profileId) {
    usage();
    process.exit(2);
  }
  const profile = PROFILES[profileId];
  if (!profile) {
    process.stderr.write(`Unknown profile: ${profileId}\n`);
    process.exit(2);
  }

  const files = resolveScanPaths(pathsArg);
  /** @type {import("./rules.mjs").Finding[]} */
  const findings = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      process.stderr.write(`Could not read ${rel(file)}: ${err.message}\n`);
      process.exit(2);
    }
    findings.push(...scanFile(file, text, profile));
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));

  const summary = summarize(findings);

  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          profile: profile.id,
          label: profile.label,
          filesScanned: files.length,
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
      )}\n`
    );
  } else {
    process.stdout.write(
      `Profile ${profile.id} (${profile.label}): ${files.length} files, ${summary.total} finding(s)\n`
    );
    if (summary.total > 0) {
      process.stdout.write("Counts by rule:\n");
      for (const [rule, count] of Object.entries(summary.byRule)) {
        process.stdout.write(`  ${rule}: ${count}\n`);
      }
      process.stdout.write("Top files:\n");
      for (const { file, count } of summary.topFiles) {
        process.stdout.write(`  ${count}\t${file}\n`);
      }
      for (const f of findings) {
        const col = f.column != null ? `:${f.column}` : "";
        const extra = f.detail ? ` (${f.detail})` : "";
        process.stdout.write(`${rel(f.file)}:${f.line}${col}\t${f.rule}\t${f.profile}${extra}\n`);
      }
    }
  }

  process.exit(findings.length > 0 ? 1 : 0);
}

main();