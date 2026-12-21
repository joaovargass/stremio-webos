/** Deny a push to main or a delete outside scratch roots, using the shared Python guards. */
import { spawnSync } from "node:child_process"
import path from "node:path"
import { TOOLS } from "./runtime"

const GIT_GUARD = path.join(TOOLS, "tools/guards/git_guard_host.py")
const DELETE_GUARD = path.join(TOOLS, "tools/guards/claude_delete_guard.py")

let firstUserText = ""
let sessionId = ""

export const rememberCaller = (session: string, text: string) => {
  if (session) sessionId = session
  if (!firstUserText && text.trim()) firstUserText = text
}

const denyReason = (stdout: string, stderr: string, status: number | null): string | null => {
  if (status === 2) return (stderr || stdout || "shell guard blocked the command").trim()
  const text = stdout.trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    return (
      parsed?.hookSpecificOutput?.permissionDecisionReason ||
      parsed?.agent_message ||
      parsed?.user_message ||
      null
    )
  } catch {
    return null
  }
}

const runGuard = (script: string, host: string, payload: string): string | null => {
  const result = spawnSync("python3", ["-B", "-I", script, host], {
    input: payload,
    encoding: "utf8",
    timeout: 10_000,
  })
  return denyReason(result.stdout || "", result.stderr || "", result.status)
}

export const shellDeny = (command: string, cwd: string): string | null => {
  if (!command.trim()) return null
  const payload = JSON.stringify({
    tool_name: "Bash",
    tool_input: { command },
    command,
    cwd,
    session_id: sessionId,
    first_user_text: firstUserText,
  })
  return runGuard(GIT_GUARD, "opencode", payload) || runGuard(DELETE_GUARD, "claude", payload)
}
