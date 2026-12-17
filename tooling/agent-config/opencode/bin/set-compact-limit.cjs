#!/usr/bin/env node
// set-compact-limit.cjs <"25%"|120000> : changes when automatic compaction starts.
//   A percentage is the share of each model's context window kept free (higher = compacts earlier);
//   a number is the conversation size (tokens) at which the lg-tv-guard plugin asks for compaction on idle.
// It rewrites .opencode/opencode.json (compaction.buffer) and the guard state (compactAtTokens).
const fs = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "../..")
const configFile = path.join(root, ".opencode/opencode.json")
const stateFile = path.join(root, ".opencode/state/lg-tv-guard.json")
const arg = process.argv[2]
if (!arg) {
  console.error('usage: set-compact-limit.cjs <"25%"|120000>')
  process.exit(2)
}
const config = JSON.parse(fs.readFileSync(configFile, "utf8"))
config.compaction = config.compaction || { auto: true, keep: { tokens: 15000 } }
let state = {}
try {
  state = JSON.parse(fs.readFileSync(stateFile, "utf8"))
} catch {}
if (/^\d+(\.\d+)?%$/.test(arg)) {
  config.compaction.buffer = arg
  console.log(`automatic compaction buffer = ${arg} of each model window`)
} else if (/^\d+$/.test(arg)) {
  state.compactAtTokens = Number(arg)
  fs.mkdirSync(path.dirname(stateFile), { recursive: true })
  fs.writeFileSync(stateFile, JSON.stringify(state))
  console.log(`idle compaction threshold = ${arg} estimated tokens`)
} else {
  console.error("pass a percentage such as 25% or a token count such as 120000")
  process.exit(2)
}
fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n")
console.log("wrote", configFile)
