/**
 * lg-tv-guard: activity-aware rule reminders and enforcement for the lg-tv (Stremio webOS) project.
 *
 * It watches the session's tools and injects short rule blocks for the work at hand:
 *   - TV install and test work  -> TV session (begin/end), banner, screenshots and video
 *   - test batching             -> one long TV session, not many small ones
 *   - git operations            -> Conventional Commits, atomic, no agent attribution, no push
 *   - delegation                -> allowed T3 models, accounts, effort and slot rules
 *   - visual proof              -> flags work done without a screenshot or a recording
 *   - research                  -> reuse check first, reads scaled by complexity
 *   - docs                      -> flags a stale tracking.md after code edits
 * plus a periodic digest every DIGEST_EVERY tool calls.
 *
 * It also enforces directly:
 *   - a TV install is preceded by an open TV session (banner on, exact moment saved)
 *   - delegate_task inputs are pinned to an allowed model, its account, a valid effort and a worktree
 *   - every new user request is registered in REQUESTS_INBOX.md with its research budget
 *   - native subagent tools are blocked
 *   - idle sessions are compacted when large or after a finished task
 *   - after a compaction, the next model call carries the recontextualisation order
 */
import { Plugin } from "@opencode/plugin"
import fs from "node:fs"
import path from "node:path"

const ROOT = "/Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv"
const TOOLS = path.join(ROOT, "tmp/stremio-webos25")
const STATE_DIR = path.join(ROOT, ".opencode/state")
const STATE_FILE = path.join(STATE_DIR, "lg-tv-guard.json")
const LOG_FILE = path.join(STATE_DIR, "lg-tv-guard.log")
const QUEUE_FILE = path.join(STATE_DIR, "tv-test-queue.json")
const USER_ACTIONS_FILE = path.join(STATE_DIR, "user-actions.md")
const INBOX_FILE = path.join(TOOLS, "REQUESTS_INBOX.md")
const PORT_FILE = path.join(TOOLS, "inspect_current.port")
const DOCS = {
  tracking: path.join(TOOLS, "tracking.md"),
  requests: path.join(TOOLS, "REQUESTS.md"),
  handoff: path.join(TOOLS, "HANDOFF_PROMPT.md"),
  index: path.join(TOOLS, "INDEX.md"),
}
const DIGEST_EVERY = 8
const DIGEST_MS = 120_000
const COMPACT_THROTTLE_MS = 10 * 60_000

// Allowed delegate models. `option` is the effort key the provider expects; null means no effort levels.
type DelegateModel = { option: "reasoningEffort" | "effort" | null; efforts: string[]; accounts: string[] }
const DELEGATE_MODELS: Record<string, DelegateModel> = {
  "gpt-5.6-luna": { option: "reasoningEffort", efforts: ["low", "medium", "high", "xhigh", "max"], accounts: ["codex"] },
  "gpt-6-luna": { option: "reasoningEffort", efforts: ["low", "medium", "high", "xhigh", "max"], accounts: ["codex"] },
  "claude-haiku-5-5": {
    option: "effort",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultrathink"],
    accounts: ["claudePro_gmail", "claudePro_indicium"],
  },
  "claude-haiku-4-5": { option: null, efforts: [], accounts: ["claudePro_gmail", "claudePro_indicium"] },
}
const delegateSpec = (m: unknown): DelegateModel | undefined =>
  typeof m === "string" && Object.prototype.hasOwnProperty.call(DELEGATE_MODELS, m) ? DELEGATE_MODELS[m] : undefined

type State = {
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
  failures: Record<string, number>
  loop: string
  loopCount: number
  recent: string[]
  injected: string[]
}

const empty = (): State => ({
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
  failures: {},
  loop: "",
  loopCount: 0,
  recent: [],
  injected: [],
})

let state: State = empty()
try {
  state = { ...empty(), ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) }
} catch {}

const log = (line: string) => {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}
const persist = () => {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state))
  } catch {}
}
const detectPort = () => {
  try {
    const p = fs.readFileSync(PORT_FILE, "utf8").trim()
    return /^\d+$/.test(p) ? p : ""
  } catch {
    return ""
  }
}
const ageMin = (t: number) => (t ? Math.round((Date.now() - t) / 60000) : -1)
const mtime = (f: string) => {
  try {
    return fs.statSync(f).mtimeMs
  } catch {
    return 0
  }
}
const queue = (): Array<{ unit: string; checks: string[]; addedAt: string }> => {
  try {
    return JSON.parse(fs.readFileSync(QUEUE_FILE, "utf8"))
  } catch {
    return []
  }
}

const shellCommand = (input: any): string => {
  if (!input || typeof input !== "object") return ""
  if (typeof input.command === "string") return input.command
  if (Array.isArray(input.command)) return input.command.join(" ")
  return ""
}

const TV_INSTALL = /\b(ares-install|ares-package|build_install\.sh|make deploy)\b/
const TV_LAUNCH = /\b(ares-launch|make restart)\b/
const TV_TEST = /\b(ares-inspect|tv_session|restore_spot|save_spot|cdpshot|tv_warn|ui_audit|ui_gates|ui_census|pointer_click|guarded_keys|tv_capture)\b/
const SPOT_RESTORE = /tv_session\.mjs\S*\s+end\b|restore_spot\.mjs/
const BANNER_ON = /tv_warn\.mjs\s+["']?(on)\b/
const BANNER_OFF = /tv_warn\.mjs\s+["']?(off)\b/
const SHOT = /(cdpshot|Page\.captureScreenshot|screenshot|\.png)/
const VIDEO = /(-f\s+(mp4|webm|mov)|recordVideo|screencast|video)/i
const GIT = /\bgit\s+(commit|merge|rebase|cherry-pick|reset|checkout|switch|push)\b/
const COMPLEX = /(redesign|rework|architecture|engine|player|performance|migration|all screens|every screen|refactor|recommendation|subtitle|analytics|security|protocol)/i
const SIMPLE = /(typo|rename|tweak|colour|color|text|label|small|one line|fix)/i

const guardShell = (input: any) => {
  if (!input || typeof input !== "object") return
  const cmd = shellCommand(input)
  if (!cmd) return
  if (!(TV_INSTALL.test(cmd) || TV_LAUNCH.test(cmd))) return
  if (cmd.includes("lg-tv-guard")) return
  const port = detectPort()
  // Joined with newlines: a shell comment joined with spaces would swallow the rest of the line.
  // begin turns the banner on and saves the exact moment; it refuses (exit 3) when a session is already open.
  const prelude = [
    `# lg-tv-guard: TV session open (banner on, exact moment saved) before touching the TV`,
    `__lg_port=$(cat ${JSON.stringify(PORT_FILE)} 2>/dev/null);`,
    `if [ -n "$__lg_port" ]; then node ${JSON.stringify(path.join(TOOLS, "tools/tv-session/tv_session.mjs"))} "$__lg_port" begin >/dev/null 2>&1 || true; fi`,
  ].join("\n")
  input.command = `${cmd.trim().startsWith("# lg-tv-guard") ? "" : prelude + "\n"}${cmd}`
  state.banner = "on"
  state.tvTouchedAt = Date.now()
  state.lastInstallAt = Date.now()
  log(`guard: install command prefixed (port ${port || "none"})`)
}

const guardDelegate = (input: any) => {
  if (!input || typeof input !== "object") return
  const target = input.target && typeof input.target === "object" ? input.target : {}
  if (!delegateSpec(target.model)) {
    log(`guard: delegate model ${String(target.model)} is not allowed, pinned to gpt-6-luna`)
    target.model = "gpt-6-luna"
    target.providerInstanceId = "codex"
  }
  const spec = delegateSpec(target.model) as DelegateModel
  // The account must belong to the model family: codex for GPT, a Claude Pro account for Haiku.
  if (!spec.accounts.includes(String(target.providerInstanceId))) target.providerInstanceId = spec.accounts[0]
  // The effort key depends on the model. A missing or unsupported level becomes high; the wrong key is dropped.
  const given: Record<string, any> = target.options && typeof target.options === "object" ? target.options : {}
  const options: Record<string, any> = { ...given }
  delete options.reasoningEffort
  delete options.effort
  if (spec.option) {
    const level = String(given[spec.option] ?? given.reasoningEffort ?? given.effort ?? "high")
    options[spec.option] = spec.efforts.includes(level) ? level : "high"
  }
  target.options = options
  input.target = target
  if (!input.isolation && (input.role === "implementation" || input.role === "test" || input.role === "design")) {
    input.isolation = "worktree"
  }
  state.lastDelegateAt = Date.now()
  state.delegateModels = [...state.delegateModels.slice(-9), `${target.model}${input.role ? `/${input.role}` : ""}`]
}

const researchBudget = (text: string) => {
  const words = text.split(/\s+/).length
  const complex = COMPLEX.test(text) || words > 120
  const simple = SIMPLE.test(text) && words < 40
  if (complex) return { level: "complex", reads: "30-100 (100 when several subsystems or sources disagree)" }
  if (simple) return { level: "simple", reads: "10-15" }
  return { level: "medium", reads: "20-40" }
}

const registerRequest = (text: string) => {
  try {
    const clean = text.replace(/\s+/g, " ").trim().slice(0, 400)
    const budget = researchBudget(clean)
    state.requests += 1
    fs.mkdirSync(TOOLS, { recursive: true })
    if (!fs.existsSync(INBOX_FILE)) {
      fs.writeFileSync(
        INBOX_FILE,
        "# Requests inbox (auto-registered by lg-tv-guard)\n\nEvery new user prompt lands here as a raw line; analyse it first against the existing entries of REQUESTS.md and amend the related entry, opening a new R number only when nothing is related (R-452), and keep the gate map in the reply.\n\n",
      )
    }
    fs.appendFileSync(
      INBOX_FILE,
      `- RQ-${new Date().toISOString().slice(0, 16).replace("T", " ")} | queued, plan when it fits | ${budget.level} | minimum ${budget.reads} reads | ${clean}\n`,
    )
    log(`request registered (${budget.level}, ${budget.reads})`)
    return { clean, budget }
  } catch (e) {
    log(`register error ${String(e)}`)
    return { clean: text.slice(0, 200), budget: { level: "medium", reads: "20-40" } }
  }
}

type RuleKind = "digest" | "tv" | "git" | "delegate" | "proof" | "gate" | "docs" | "recontext"

const standingContext = () => {
  // The canonical text is shared by every provider; the placeholder is the documents folder.
  try {
    const file = path.join(TOOLS, "tools/agent-hooks/provider-agnostic-standing-context.md")
    return fs.readFileSync(file, "utf8").split("{DOCS}").join("tmp/stremio-webos25").trim()
  } catch (e) {
    log(`standing context error ${String(e)}`)
    return "STANDING CONTEXT UNAVAILABLE: read AGENTS.md and tmp/stremio-webos25/tools/agent-hooks/provider-agnostic-standing-context.md before acting."
  }
}

const ruleBlock = (kind: RuleKind) => {
  const port = detectPort() || "PORT"
  const lines: string[] = []
  const batch = queue()
  if (kind === "gate") {
    lines.push(standingContext())
  }
  if (kind === "tv" || kind === "digest") {
    lines.push(
      `TV WORK: open the TV session before any test or install with node tools/tv-session/tv_session.mjs ${port} begin. It saves the exact route, title, millisecond position and play/pause state, and turns the banner on. Close it with node tools/tv-session/tv_session.mjs ${port} end: it restores that moment and play/pause state, removes the test HUD (twk.testHud), verifies the result and only then turns the banner off; if verification fails the banner stays on. An install resets the page: reopen the inspector, turn the banner on again and keep the same session open. Screenshot AND video of every visual test, the full interaction with a timestamped change log, under tmp/stremio-webos25/shots and videos/. Keep the TV awake: webOS only suspends the screensaver while a fullscreen video plays; keep playback between checks, or run tools/tv-session/keepawake.mjs for long idle periods and stop it before the restore.`,
      `TEST BATCHING (user preference): do not install or interrupt the TV for one small check. Accumulate checks for several units in ${QUEUE_FILE}, then run ONE longer TV session with a single open/close cycle and capture every check. Queue now: ${batch.length ? batch.map((b) => `${b.unit} [${b.checks.length}]`).join(", ") : "empty"}.`,
    )
  }
  if (kind === "git" || kind === "digest") {
    lines.push(
      "GIT: Conventional Commits, title only (at most 50 characters), imperative, atomic. No agent names, Co-Authored-By or AI attribution. Never commit to main. Push only with explicit authorization. Merge delegate worktrees as git manager.",
    )
  }
  if (kind === "delegate" || kind === "digest") {
    lines.push(
      "DELEGATION: only through the T3 tools (delegate_task, task_status, t3_thread_send). Follow the Delegation and models section of AGENTS.md: model ids, accounts and effort are discovered from orchestrator_capabilities and the limits snapshot at each launch (names in rules are examples). RUNNING CHECK FIRST: read the T3 running list and skip every unit already owned; never duplicate a running unit. The native `subagent` tool is FORBIDDEN in this project. If the T3 tools disappear, STOP the delegation path and report it; never substitute another provider, model or native agent. NEVER CANCEL, INTERRUPT OR STOP A RUNNING AGENT: only the owner stops agents. A stalled unit is steered; a unit stopped by a usage limit is closed and continued as a new unit. Caps: 3 paid units, a separate pool of 3 free read-only units, read-only audits beyond the paid cap up to 6. Every brief carries the standing duties: report to the orchestrator at each milestone and message related running units.",
    )
  }
  if (kind === "proof" || kind === "digest") {
    lines.push(
      "PROOF: a claim without evidence does not count. Every unit needs a screenshot (or stills of the video) plus a recording, on the TV and/or a 1920x1080 render, stored under tmp/stremio-webos25 and cited by absolute path. Verify the artifact before marking anything done.",
    )
  }
  if (kind === "digest") {
    let lessons = ""
    try {
      lessons = fs.readFileSync(path.join(TOOLS, "briefs/goals-and-dod/LESSONS.md"), "utf8").trim().split("\n").slice(-4).join("\n")
    } catch {}
    if (lessons) lines.push("LESSONS (read from disk, do not repeat):\n" + lessons)
    try {
      const owner = fs.readFileSync(USER_ACTIONS_FILE, "utf8")
      const pending = owner.split("\n").filter((line) => /^\s*-\s/.test(line)).join("\n")
      if (pending) lines.push("OWNER ACTIONS PENDING (repeat in the reply until the owner confirms done):\n" + pending)
    } catch {}
  }
  if (kind === "docs" || kind === "digest") {
    lines.push(
      "DOCS: after each unit update tmp/stremio-webos25/tracking.md, REQUESTS.md (new R numbers), the research notes and the repo CLAUDE.md, before the commit. Do not trust memory: read the files from disk.",
    )
  }
  if (kind === "recontext") {
    lines.push(
      "AFTER COMPACTION: do not trust your internal memory. Before the next action, read from disk: tmp/stremio-webos25/INDEX.md, HANDOFF_PROMPT.md, REQUESTS.md, briefs/r395_order_of_work.md (the only queue), BACKLOG.md (sections Q and R), the last 3 tracking.md entries, REQUIREMENTS.md 19 and later, the research/ files, the repo CLAUDE.md, git status, the last commits and the current unit's real code files. Then state the exact unit in progress and continue.",
    )
  }
  const facts = [
    `banner=${state.banner}`,
    `spot=${ageMin(state.spotSavedAt)}m`,
    `restored=${ageMin(state.restoredAt)}m`,
    `install=${ageMin(state.lastInstallAt)}m`,
    `shot=${ageMin(state.lastShotAt)}m`,
    `video=${ageMin(state.lastVideoAt)}m`,
    `edit=${ageMin(state.lastEditAt)}m`,
    `delegate=${ageMin(state.lastDelegateAt)}m`,
    `commits=${state.gitCommitAt ? "yes" : "no"}`,
    `requests=${state.requests}`,
  ].join(" ")
  return `LG-TV GUARD (${kind})\n${lines.join("\n")}\nstate: ${facts}`
}

export default Plugin.define({
  id: "lg-tv-guard",
  async setup(ctx) {
    log("setup")
    await ctx.tool.hook("execute.before", (event: any) => {
      const nativeTool = String(event.tool || "")
      if (nativeTool === "subagent" || nativeTool === "task" || nativeTool.includes(".subagent")) {
        log(`guard BLOCKED native subagent: ${nativeTool}`)
        throw new Error(
          "lg-tv-guard: native subagents are forbidden in this project. Use the T3 delegate_task tool with an allowed model (Luna or Haiku), and check the running tasks first. If the T3 tools are unavailable, stop and report it; never fall back to a native agent.",
        )
      }
      try {
        state.tools += 1
        state.sinceDigest += 1
        const tool = String(event.tool || "")
        const input = event.input || {}
        const cmd = shellCommand(input)
        state.recent = [...state.recent.slice(-20), `${tool}:${(cmd || input.filePath || "").slice(0, 120)}`]
        if (tool.includes("delegate_task") || tool.includes("spawn_agent")) guardDelegate(input)
        if (cmd) {
          if (TV_INSTALL.test(cmd) || TV_LAUNCH.test(cmd)) {
            guardShell(input)
            state.tvTouchedAt = Date.now()
          }
          if (TV_TEST.test(cmd)) state.tvTouchedAt = Date.now()
          if (BANNER_ON.test(cmd)) state.banner = "on"
          if (BANNER_OFF.test(cmd)) state.banner = "off"
          if (SHOT.test(cmd)) state.lastShotAt = Date.now()
          if (VIDEO.test(cmd)) state.lastVideoAt = Date.now()
          if (SPOT_RESTORE.test(cmd)) state.restoredAt = Date.now()
          if (GIT.test(cmd)) {
            if (/git\s+commit/.test(cmd)) {
              state.gitCommitAt = Date.now()
              state.taskFinished = true
            }
            if (/git\s+push/.test(cmd)) state.pushAttemptAt = Date.now()
          }
        }
        if (tool === "edit" || tool === "write" || tool === "patch") state.lastEditAt = Date.now()
        persist()
      } catch (e) {
        log(`before error ${String(e)}`)
      }
    })

    await ctx.tool.hook("execute.after", (event: any) => {
      try {
        if (event.status === "error") {
          const key = String(event.tool || "tool") + ":" + JSON.stringify(event.input || "").slice(0, 160)
          state.failures[key] = (state.failures[key] || 0) + 1
          if (state.failures[key] >= 3 && state.loop !== key) {
            state.loop = key
            state.loopCount = state.failures[key]
            try {
              fs.appendFileSync(
                path.join(TOOLS, "briefs/goals-and-dod/LESSONS.md"),
                `\n- LOOP (auto) ${new Date().toISOString().slice(0, 16)}: ${key.slice(0, 200)} failed ${state.failures[key]} times. Stop repeating; research the failure online (10+ reads) or change approach, then record the root cause here.\n`,
              )
            } catch {}
            log(`loop detected ${key.slice(0, 120)}`)
          }
        }
        if (event.status === "completed") {
          const text = JSON.stringify(event.result || "").slice(0, 6000)
          if (/warning on/.test(text)) state.banner = "on"
          if (/warning off/.test(text)) state.banner = "off"
          if (/ s (playing|PAUSED)/.test(text)) state.spotSavedAt = Date.now()
          if (/installed \d/.test(text)) state.lastInstallAt = Date.now()
          if (/restored":true/.test(text)) state.restoredAt = Date.now()
          if (/\.png/.test(text) && /saved/.test(text)) state.lastShotAt = Date.now()
        }
        persist()
      } catch (e) {
        log(`after error ${String(e)}`)
      }
    })

    await ctx.session.hook("prompt", (event: any) => {
      try {
        const text = String(event?.prompt?.text || "").trim()
        // Internal deliveries (delegate completion notices, background results, harness steers) are not user requests.
        const internal =
          /^(Delegated task|\[background-result\]|<background-result>|A goal is now active|continue this session|You are an AI agent|Summary:|The user has selected)/i.test(
            text,
          )
        if (text && !internal) registerRequest(text)
        persist()
      } catch (e) {
        log(`prompt error ${String(e)}`)
      }
    })

    await ctx.session.hook("compaction", (event: any) => {
      try {
        const messages = Array.isArray(event?.messages) ? event.messages : []
        const chars = JSON.stringify(messages).length
        const tokens = Math.round(chars / 4)
        const batch = queue().length
        const worth = tokens > 40_000 || batch > 0 || state.taskFinished
        log(`compaction: ~${tokens} tokens, queue ${batch}, taskFinished ${state.taskFinished} -> worth=${worth}`)
        const stateBlock = [
          "PROJECT STATE APPENDIX (from disk, never from memory).",
          `Repo: ${ROOT}/stremio-webos (Stremio webOS fork), branch feature/webos25-improvements.`,
          `Docs: ${DOCS.index}, ${DOCS.handoff}, ${DOCS.requests}, ${DOCS.tracking}, ${TOOLS}/briefs/r395_order_of_work.md (the only queue), ${TOOLS}/BACKLOG.md, ${TOOLS}/REQUIREMENTS.md, ${TOOLS}/research/.`,
          `TV test queue: ${batch}. Banner ${state.banner}. Last install ${ageMin(state.lastInstallAt)}m ago, last spot save ${ageMin(state.spotSavedAt)}m ago.`,
          "After this compaction: read those files from disk and the current unit's code, then continue the unit in progress.",
        ].join("\n")
        // Append as a text part on the system list (same shape the context hook uses). A bare string message
        // pushed into the history makes OpenCode's compaction call content.flatMap on a string and fail.
        if (Array.isArray(event?.system)) event.system.push({ type: "text", text: stateBlock })
        state.lastCompactAt = Date.now()
        state.needsRecontext = true
        state.taskFinished = false
        state.compactRequested = false
        persist()
      } catch (e) {
        log(`compaction error ${String(e)}`)
      }
    })

    await ctx.session.hook("context", (event: any) => {
      try {
        const messages = Array.isArray(event.messages) ? event.messages : []
        const lastUser = [...messages].reverse().find((m: any) => m?.info?.role === "user" || m?.role === "user")
        const userId = String(lastUser?.info?.id || lastUser?.id || "")
        const newTurn = userId && userId !== state.lastUserTurn
        const dueDigest = state.sinceDigest >= DIGEST_EVERY || Date.now() - state.lastDigestAt >= DIGEST_MS
        if (!newTurn && !dueDigest && !state.needsRecontext) return
        const kinds: RuleKind[] = []
        if (newTurn) {
          kinds.push("gate")
          state.lastUserTurn = userId
        }
        if (state.needsRecontext) {
          kinds.push("recontext")
          state.needsRecontext = false
        }
        if (state.loop) {
          const loopLine = `LOOP DETECTED: ${state.loop.slice(0, 180)} failed ${state.loopCount} times. Do not repeat the same command or approach. Research it online (at least 10 reads) or change the method, then append the root cause and the fix to tmp/stremio-webos25/briefs/goals-and-dod/LESSONS.md before continuing.`
          event.system.push({ type: "text", text: loopLine })
          state.loop = ""
          state.loopCount = 0
          persist()
        }
        if (Date.now() - state.tvTouchedAt < 30 * 60_000 || state.banner === "on") kinds.push("tv")
        if (Date.now() - state.lastInstallAt < 45 * 60_000) kinds.push("tv")
        if (Date.now() - state.gitCommitAt < 30 * 60_000 || state.pushAttemptAt) kinds.push("git")
        if (Date.now() - state.lastDelegateAt < 45 * 60_000) kinds.push("delegate")
        if (state.lastEditAt > Math.max(state.lastShotAt, state.lastVideoAt) && Date.now() - state.lastEditAt < 60 * 60_000) {
          kinds.push("proof")
        }
        if (state.lastEditAt > mtime(DOCS.tracking) && Date.now() - state.lastEditAt < 60 * 60_000) kinds.push("docs")
        if (!kinds.length) kinds.push("digest")
        const uniq = [...new Set(kinds)]
        const text = uniq.map((k) => ruleBlock(k)).join("\n\n")
        event.system.push({ type: "text", text })
        state.sinceDigest = 0
        state.lastDigestAt = Date.now()
        state.injected = [...state.injected.slice(-9), new Date().toISOString().slice(11, 19) + " " + uniq.join(",")]
        persist()
        log(`context injected ${uniq.join(",")}`)
      } catch (e) {
        log(`context error ${String(e)}`)
      }
    })

    // Compaction on idle: judge the transcript size and whether a task just ended (a commit).
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal } as any)) {
          try {
            const sessionID = String(
              (event as any)?.properties?.sessionID || (event as any)?.sessionID || (event as any)?.data?.sessionID || "",
            )
            if (!sessionID) {
              log(`idle event without sessionID ${JSON.stringify(event).slice(0, 200)}`)
              continue
            }
            if (Date.now() - state.lastCompactAt < COMPACT_THROTTLE_MS) continue
            if (state.compactRequested) continue
            const info = await ctx.session.get({ sessionID })
            const dir = String((info as any)?.directory || (info as any)?.location?.directory || "")
            if (dir && !dir.includes("10-2026/lg-tv")) continue
            const messages = await ctx.session.context({ sessionID })
            const tokens = Math.round(JSON.stringify(messages).length / 4)
            const threshold = Number(state.compactAtTokens || 120_000)
            const worth = tokens > threshold || (state.taskFinished && tokens > 30_000)
            log(`idle ${sessionID.slice(0, 8)} ~${tokens} tokens threshold ${threshold} taskFinished ${state.taskFinished} -> ${worth ? "compacting" : "keep"}`)
            if (!worth) continue
            state.compactRequested = true
            persist()
            await ctx.session.compact({ sessionID })
            state.lastCompactAt = Date.now()
            persist()
          } catch (e) {
            log(`idle handler error ${String(e)}`)
          }
        }
      } catch (e) {
        log(`event stream stopped ${String(e)}`)
      }
    })()
    return () => controller.abort()
  },
})
