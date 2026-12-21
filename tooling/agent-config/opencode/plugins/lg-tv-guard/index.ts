/**
 * lg-tv-guard: activity-aware rule reminders and enforcement for the lg-tv project.
 *
 * It watches the session's tools and injects short rule blocks, and it enforces:
 *   - native subagent tools are blocked
 *   - a push to main or a delete outside /private/tmp is denied
 *   - a TV install is preceded by an open TV session
 *   - delegate_task inputs are checked against the shared catalogue
 */
import { Plugin } from "@opencode/plugin"
import fs from "node:fs"
import path from "node:path"
import { rememberCaller, shellDeny } from "./protect"
import { ruleBlock, type RuleKind } from "./rules"
import {
  COMPACT_THROTTLE_MS,
  DELEGATE_CATALOGUE_PATH,
  DIGEST_EVERY,
  DIGEST_MS,
  DOCS,
  INBOX_FILE,
  PORT_FILE,
  ROOT,
  TOOLS,
  ageMin,
  delegateSpec,
  detectPort,
  finishRun,
  log,
  mtime,
  persist,
  queue,
  setTrigger,
  shellCommand,
  state,
  type DelegateModel,
} from "./runtime"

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
    log(`delegate denied: model ${String(target.model)} is not in ${DELEGATE_CATALOGUE_PATH}`, "deny")
    throw new Error(
      `lg-tv-guard: delegate model "${String(target.model)}" is not in the shared catalogue ${DELEGATE_CATALOGUE_PATH}. Choose a listed model id (the live catalogue decides at launch); the guard applies no fixed fallback id.`,
    )
  }
  const spec = delegateSpec(target.model) as DelegateModel
  if (!spec.accounts.includes(String(target.providerInstanceId))) target.providerInstanceId = spec.accounts[0]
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
  } catch (error) {
    log(`register error ${String(error)}`)
    return { clean: text.slice(0, 200), budget: { level: "medium", reads: "20-40" } }
  }
}

const noteShell = (cmd: string, input: any) => {
  const denied = shellDeny(cmd, ROOT)
  if (denied) {
    log(`guard blocked shell: ${denied.slice(0, 160)}`, "deny")
    throw new Error(`lg-tv-guard: ${denied}`)
  }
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

export default Plugin.define({
  id: "lg-tv-guard",
  async setup(ctx) {
    log("setup")
    await ctx.tool.hook("execute.before", (event: any) => {
      setTrigger("tool.execute.before")
      const nativeTool = String(event.tool || "")
      if (nativeTool === "subagent" || nativeTool === "task" || nativeTool.includes(".subagent")) {
        log(`guard blocked native subagent: ${nativeTool}`, "deny")
        throw new Error(
          "lg-tv-guard: native subagents are forbidden in this project. Use the T3 delegate_task tool with an allowed model (Luna or Haiku), and check the running tasks first. If the T3 tools are unavailable, stop and report it; never fall back to a native agent.",
        )
      }
      const tool = String(event.tool || "")
      const input = event.input || {}
      if (tool.includes("delegate_task") || tool.includes("spawn_agent")) guardDelegate(input)
      try {
        state.tools += 1
        state.sinceDigest += 1
        const cmd = shellCommand(input)
        state.recent = [...state.recent.slice(-20), `${tool}:${(cmd || input.filePath || "").slice(0, 120)}`]
        if (cmd) noteShell(cmd, input)
        if (tool === "edit" || tool === "write" || tool === "patch") state.lastEditAt = Date.now()
        persist()
        finishRun("tool call checked", "allow")
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("lg-tv-guard:")) throw error
        log(`before error ${String(error)}`, "error")
      }
    })

    await ctx.tool.hook("execute.after", (event: any) => {
      setTrigger("tool.execute.after")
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
        finishRun("tool result observed")
      } catch (error) {
        log(`after error ${String(error)}`, "error")
      }
    })

    await ctx.session.hook("prompt", (event: any) => {
      setTrigger("session:prompt")
      try {
        const text = String(event?.prompt?.text || "").trim()
        rememberCaller(String(event?.sessionID || event?.session_id || ""), text)
        const internal =
          /^(Delegated task|\[background-result\]|<background-result>|A goal is now active|continue this session|You are an AI agent|Summary:|The user has selected)/i.test(
            text,
          )
        if (text && !internal) registerRequest(text)
        persist()
        finishRun("prompt accepted", "allow")
      } catch (error) {
        log(`prompt error ${String(error)}`, "error")
      }
    })

    await ctx.session.hook("compaction", (event: any) => {
      setTrigger("session:compaction")
      try {
        const messages = Array.isArray(event?.messages) ? event.messages : []
        const tokens = Math.round(JSON.stringify(messages).length / 4)
        const batch = queue().length
        const worth = tokens > 40_000 || batch > 0 || state.taskFinished
        log(`compaction: ~${tokens} tokens, queue ${batch}, taskFinished ${state.taskFinished} -> worth=${worth}`)
        const stateBlock = [
          "PROJECT STATE APPENDIX (from disk, never from memory).",
          `Repo: ${ROOT}/stremio-webos (Stremio webOS fork), branch feature/webos25-improvements.`,
          `Docs: ${DOCS.index}, ${DOCS.handoff}, ${DOCS.requests}, ${DOCS.tracking}, ${TOOLS}/briefs/order-of-work.md (the only queue), ${TOOLS}/harness/consolidation/PLAN_VIEW.md, ${TOOLS}/BACKLOG.md, ${TOOLS}/REQUIREMENTS.md, ${TOOLS}/research/.`,
          `TV test queue: ${batch}. Banner ${state.banner}. Last install ${ageMin(state.lastInstallAt)}m ago, last spot save ${ageMin(state.spotSavedAt)}m ago.`,
          "After this compaction: read those files from disk and the current unit's code, then continue the unit in progress.",
        ].join("\n")
        if (Array.isArray(event?.system)) event.system.push({ type: "text", text: stateBlock })
        state.lastCompactAt = Date.now()
        state.needsRecontext = true
        state.taskFinished = false
        state.compactRequested = false
        persist()
        finishRun("compaction appendix injected")
      } catch (error) {
        log(`compaction error ${String(error)}`, "error")
      }
    })

    await ctx.session.hook("context", (event: any) => {
      setTrigger("session:context")
      try {
        const messages = Array.isArray(event.messages) ? event.messages : []
        const lastUser = [...messages].reverse().find((row: any) => row?.info?.role === "user" || row?.role === "user")
        const userId = String(lastUser?.info?.id || lastUser?.id || "")
        const newTurn = userId && userId !== state.lastUserTurn
        const dueDigest = state.sinceDigest >= DIGEST_EVERY || Date.now() - state.lastDigestAt >= DIGEST_MS
        if (!newTurn && !dueDigest && !state.needsRecontext) {
          finishRun("context unchanged")
          return
        }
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
        event.system.push({ type: "text", text: uniq.map((kind) => ruleBlock(kind)).join("\n\n") })
        if (state.intakeOpen > 0) {
          event.system.push({
            type: "text",
            text: `INTAKE OPEN: ${state.intakeOpen} request line(s) in tmp/stremio-webos25/REQUESTS_INBOX.md are still queued (R-452). Analyse each against REQUESTS.md, amend or open the related rows, and mark the lines closed.`,
          })
        }
        state.sinceDigest = 0
        state.lastDigestAt = Date.now()
        state.injected = [...state.injected.slice(-9), new Date().toISOString().slice(11, 19) + " " + uniq.join(",")]
        persist()
        log(`context injected ${uniq.join(",")}${state.intakeOpen ? `, intake open ${state.intakeOpen}` : ""}`)
      } catch (error) {
        log(`context error ${String(error)}`, "error")
      }
    })

    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.idle"], signal: controller.signal } as any)) {
          try {
            const sessionID = String(
              (event as any)?.properties?.sessionID || (event as any)?.sessionID || (event as any)?.data?.sessionID || "",
            )
            setTrigger("session:idle", sessionID)
            let summary = ""
            try {
              try {
                state.intakeOpen = fs
                  .readFileSync(INBOX_FILE, "utf8")
                  .split("\n")
                  .filter((line) => /^- RQ-/.test(line) && /\| queued,/.test(line)).length
              } catch {
                state.intakeOpen = 0
              }
              if (!sessionID) {
                log(`idle event without sessionID ${JSON.stringify(event).slice(0, 200)}`, "error")
                summary = "idle skipped, no session id"
                continue
              }
              if (Date.now() - state.lastCompactAt < COMPACT_THROTTLE_MS) {
                summary = `idle keep, compaction throttled, intake open ${state.intakeOpen}`
                continue
              }
              if (state.compactRequested) {
                summary = `idle keep, compaction already requested, intake open ${state.intakeOpen}`
                continue
              }
              const info = await ctx.session.get({ sessionID })
              const dir = String((info as any)?.directory || (info as any)?.location?.directory || "")
              if (dir && !dir.includes("10-2026/lg-tv")) {
                summary = "idle skipped, other project"
                continue
              }
              const messages = await ctx.session.context({ sessionID })
              const tokens = Math.round(JSON.stringify(messages).length / 4)
              const threshold = Number(state.compactAtTokens || 120_000)
              const worth = tokens > threshold || (state.taskFinished && tokens > 30_000)
              summary = `idle ${worth ? "compacting" : "keep"}, intake open ${state.intakeOpen}`
              log(`idle ${sessionID.slice(0, 8)} ~${tokens} tokens threshold ${threshold} taskFinished ${state.taskFinished} -> ${worth ? "compacting" : "keep"}`)
              if (!worth) continue
              state.compactRequested = true
              persist()
              await ctx.session.compact({ sessionID })
              state.lastCompactAt = Date.now()
              persist()
            } catch (error) {
              log(`idle handler error ${String(error)}`, "error")
              summary = "idle handler error"
            } finally {
              finishRun(summary || "idle handled")
            }
          } catch (error) {
            log(`idle iteration error ${String(error)}`, "error")
          }
        }
      } catch (error) {
        log(`event stream stopped ${String(error)}`)
      }
    })()
    return () => controller.abort()
  },
})
