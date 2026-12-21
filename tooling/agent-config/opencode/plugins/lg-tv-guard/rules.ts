/** Rule reminder blocks injected into the OpenCode session context. */
import fs from "node:fs"
import path from "node:path"
import {
  TOOLS,
  QUEUE_FILE,
  USER_ACTIONS_FILE,
  ageMin,
  detectPort,
  log,
  queue,
  state,
} from "./runtime"

export type RuleKind = "digest" | "tv" | "git" | "delegate" | "proof" | "gate" | "docs" | "recontext"

const standingContext = () => {
  try {
    const file = path.join(TOOLS, "tools/agent-hooks/provider-agnostic-standing-context.md")
    return fs.readFileSync(file, "utf8").split("{DOCS}").join("tmp/stremio-webos25").trim()
  } catch (error) {
    log(`standing context error ${String(error)}`)
    return "STANDING CONTEXT UNAVAILABLE: read AGENTS.md and tmp/stremio-webos25/tools/agent-hooks/provider-agnostic-standing-context.md before acting."
  }
}

export const ruleBlock = (kind: RuleKind) => {
  const port = detectPort() || "PORT"
  const lines: string[] = []
  const batch = queue()
  if (kind === "gate") lines.push(standingContext())
  if (kind === "tv" || kind === "digest") {
    lines.push(
      `TV WORK: open the TV session before any test or install with node tools/tv-session/tv_session.mjs ${port} begin. It saves the exact route, title, millisecond position and play/pause state, and turns the banner on. Close it with node tools/tv-session/tv_session.mjs ${port} end: it restores that moment and play/pause state, removes the test HUD (twk.testHud), verifies the result and only then turns the banner off; if verification fails the banner stays on. An install resets the page: reopen the inspector, turn the banner on again and keep the same session open. Screenshot AND video of every visual test, the full interaction with a timestamped change log, under tmp/stremio-webos25/shots and videos/. Keep the TV awake: webOS only suspends the screensaver while a fullscreen video plays; keep playback between checks, or run tools/tv-session/keepawake.mjs for long idle periods and stop it before the restore.`,
      `TEST BATCHING (user preference): do not install or interrupt the TV for one small check. Accumulate checks for several units in ${QUEUE_FILE}, then run ONE longer TV session with a single open/close cycle and capture every check. Queue now: ${batch.length ? batch.map((item) => `${item.unit} [${item.checks.length}]`).join(", ") : "empty"}.`,
    )
  }
  if (kind === "git" || kind === "digest") {
    lines.push(
      "GIT: Conventional Commits, title only (at most 50 characters), imperative, atomic. No agent names, Co-Authored-By or AI attribution. Git is the orchestrator's responsibility with no per-action approval; main changes only by pull request with squash; workers do not commit or push. Merge delegate worktrees as git manager.",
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
      "AFTER COMPACTION: do not trust your internal memory. Before the next action, read from disk: tmp/stremio-webos25/INDEX.md, HANDOFF_PROMPT.md, REQUESTS.md, briefs/order-of-work.md (the only queue), harness/consolidation/PLAN_VIEW.md (the plan view, re-read at every tick, every 3 units and after compaction), BACKLOG.md (sections Q and R), the last 3 tracking.md entries, REQUIREMENTS.md 19 and later, the research/ files, the repo CLAUDE.md, git status, the last commits and the current unit's real code files. Then state the exact unit in progress and continue.",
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
