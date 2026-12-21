/** Shared paths, session state and hook logging for the lg-tv OpenCode guard. */
import fs from "node:fs"
import path from "node:path"

export const ROOT = "__LG_TV_HOME__/Desktop/Agents General/10-2026/lg-tv"
export const TOOLS = path.join(ROOT, "tmp/stremio-webos25")
export const STATE_DIR = path.join(ROOT, ".opencode/state")
export const STATE_FILE = path.join(STATE_DIR, "lg-tv-guard.json")
export const HOOK_LOG_DIR = path.join(TOOLS, "logs/agent-hooks/lg-tv-guard")
export const HOOK_LOG_FILE = path.join(HOOK_LOG_DIR, "current.jsonl")
export const QUEUE_FILE = path.join(STATE_DIR, "tv-test-queue.json")
export const USER_ACTIONS_FILE = path.join(STATE_DIR, "user-actions.md")
export const INBOX_FILE = path.join(TOOLS, "REQUESTS_INBOX.md")
export const PORT_FILE = path.join(TOOLS, "inspect_current.port")
export const DOCS = {
  tracking: path.join(TOOLS, "tracking.md"),
  requests: path.join(TOOLS, "REQUESTS.md"),
  handoff: path.join(TOOLS, "HANDOFF_PROMPT.md"),
  index: path.join(TOOLS, "INDEX.md"),
}
export const DIGEST_EVERY = 8
export const DIGEST_MS = 120_000
export const COMPACT_THROTTLE_MS = 10 * 60_000

export type DelegateModel = {
  option: "reasoningEffort" | "effort" | null
  efforts: string[]
  accounts: string[]
}
export const DELEGATE_CATALOGUE_PATH = path.join(TOOLS, "tools/guards/delegate-models.json")

export const loadDelegateModels = (): Record<string, DelegateModel> => {
  try {
    return JSON.parse(fs.readFileSync(DELEGATE_CATALOGUE_PATH, "utf8"))
  } catch {
    return {}
  }
}

export const delegateSpec = (model: unknown): DelegateModel | undefined => {
  const table = loadDelegateModels()
  return typeof model === "string" && Object.prototype.hasOwnProperty.call(table, model)
    ? table[model]
    : undefined
}

export type State = {
  tools: number
  sinceDigest: number
  lastDigestAt: number
  lastUserTurn: string
  banner: "on" | "off" | "unknown"
  spotSavedAt: number
  restoredAt: number
  lastInstallAt: number
  lastShotAt: number
  lastVideoAt: number
  lastEditAt: number
  lastDelegateAt: number
  delegateModels: string[]
  gitCommitAt: number
  pushAttemptAt: number
  tvTouchedAt: number
  taskFinished: boolean
  lastCompactAt: number
  compactAtTokens: number
  compactRequested: boolean
  needsRecontext: boolean
  requests: number
  intakeOpen: number
  failures: Record<string, number>
  loop: string
  loopCount: number
  recent: string[]
  injected: string[]
}

export const empty = (): State => ({
  tools: 0,
  sinceDigest: 0,
  lastDigestAt: 0,
  lastUserTurn: "",
  banner: "unknown",
  spotSavedAt: 0,
  restoredAt: 0,
  lastInstallAt: 0,
  lastShotAt: 0,
  lastVideoAt: 0,
  lastEditAt: 0,
  lastDelegateAt: 0,
  delegateModels: [],
  gitCommitAt: 0,
  pushAttemptAt: 0,
  tvTouchedAt: 0,
  taskFinished: false,
  lastCompactAt: 0,
  compactAtTokens: 120_000,
  compactRequested: false,
  needsRecontext: false,
  requests: 0,
  intakeOpen: 0,
  failures: {},
  loop: "",
  loopCount: 0,
  recent: [],
  injected: [],
})

export let state: State = empty()
try {
  state = { ...empty(), ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }
} catch {}

export type RunDecision = "allow" | "deny" | "observe" | "error" | "skip"
let currentTrigger = "plugin:setup"
let currentSession = ""
let runStartedAt = Date.now()
let loggedThisRun = false
let lastQuiet = ""

export const setTrigger = (trigger: string, sessionID = "") => {
  currentTrigger = trigger
  if (sessionID) currentSession = sessionID
  runStartedAt = Date.now()
  loggedThisRun = false
}

const rotateHookLog = () => {
  const shards = fs.readdirSync(HOOK_LOG_DIR).filter((name) => /^shard-\d+$/.test(name))
  const next = path.join(HOOK_LOG_DIR, `shard-${String(shards.length + 1).padStart(2, "0")}`)
  fs.mkdirSync(next, { recursive: true })
  fs.renameSync(HOOK_LOG_FILE, path.join(next, "part.jsonl"))
}

export const log = (line: string, decision: RunDecision = "observe") => {
  loggedThisRun = true
  const quiet = decision === "allow" || decision === "observe"
  const key = `${decision}:${line}`
  // Repeated allow and observe lines carry no new information, so they are written only on change.
  if (quiet && key === lastQuiet) return
  if (quiet) lastQuiet = key
  try {
    fs.mkdirSync(HOOK_LOG_DIR, { recursive: true })
    try {
      if (fs.statSync(HOOK_LOG_FILE).size >= 5_000_000) rotateHookLog()
    } catch {}
    const record: Record<string, unknown> = {
      schema_version: 1,
      name: "lg-tv-guard",
      trigger: currentTrigger,
      time: new Date().toISOString(),
      duration_ms: Math.max(0, Date.now() - runStartedAt),
      decision,
      reason: line.replace(/\s+/g, " ").trim().slice(0, 200),
    }
    if (currentSession) record.session = currentSession
    fs.appendFileSync(HOOK_LOG_FILE, JSON.stringify(record) + "\n")
  } catch {}
}

export const finishRun = (summary: string, decision: RunDecision = "observe") => {
  if (!loggedThisRun) log(summary, decision)
}

export const persist = () => {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state))
  } catch {}
}

export const detectPort = () => {
  try {
    const port = fs.readFileSync(PORT_FILE, "utf8").trim()
    return /^\d+$/.test(port) ? port : ""
  } catch {
    return ""
  }
}

export const ageMin = (stamp: number) => (stamp ? Math.round((Date.now() - stamp) / 60000) : -1)

export const mtime = (file: string) => {
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return 0
  }
}

export const queue = (): Array<{ unit: string; checks: string[]; addedAt: string }> => {
  try {
    return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"))
  } catch {
    return []
  }
}

export const shellCommand = (input: any): string => {
  if (!input || typeof input !== "object") return ""
  if (typeof input.command === "string") return input.command
  if (Array.isArray(input.command)) return input.command.join(" ")
  return ""
}
