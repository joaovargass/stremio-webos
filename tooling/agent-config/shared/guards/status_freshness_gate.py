#!/usr/bin/env python3
"""Keep the orchestrator from running a long turn without an owner-facing status.

Reset the last-reached time on UserPromptSubmit, on PostToolUse of the status
send tool, and on Stop. PreToolUse denies other tools while that time is older
than the named limit, at most twice per stale window. Delegated workers and
native sub-agents are never gated. Every error fails open.
"""

from __future__ import annotations

import fcntl
import importlib.util
import json
import os
import re
import sys
import time
from pathlib import Path

HOOK_NAME = "status-freshness"
SEND_TOOL = "mcp__t3-code__send_to_user"
SEARCH_TOOL = "ToolSearch"
WORKER_MARK = "ROLE: delegated worker"
MAX_STDIN = 2_000_000
MAX_TRANSCRIPT_LINES = 400
SESSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
ALLOW_TOOLS = frozenset({SEND_TOOL, SEARCH_TOOL})
AUTOMATED_PREFIXES = ("Delegated task ", "<task-notification", "[T3 Code")
RESET_EVENTS = frozenset({"UserPromptSubmit", "Stop"})
HERE = Path(__file__).resolve().parent
CONFIG_NAME = "status_freshness.json"
LOCK_NAME = ".status-freshness.lock"
DENY_REASON = (
    "Status freshness: the last owner-facing status is older than the limit. "
    "Send a short status with mcp__t3-code__send_to_user covering what is running, "
    "what finished, what is blocked, and pending owner actions, then retry this tool call."
)


def _project_root() -> Path:
    """Return the lg-tv project from CLAUDE_PROJECT_DIR or an AGENTS.md marker."""
    env = os.environ.get("CLAUDE_PROJECT_DIR", "").strip()
    if env:
        return Path(env)
    here = Path(__file__).resolve()
    for folder in here.parents:
        if (folder / "AGENTS.md").is_file() and (folder / "tmp" / "stremio-webos25").is_dir():
            return folder
    return here.parents[4]


PROJECT = _project_root()
DEFAULT_STATE_DIR = PROJECT / "tmp" / "stremio-webos25" / "logs" / "agent-hooks" / HOOK_NAME


def _now() -> float:
    """Return the wall clock, or the proof override when it is a number."""
    raw = os.environ.get("STATUS_FRESHNESS_NOW", "").strip()
    if not raw:
        return time.time()
    return float(raw)


def _state_dir() -> Path:
    """Return the folder that holds per-session state files."""
    override = os.environ.get("STATUS_FRESHNESS_STATE_DIR", "").strip()
    return Path(override) if override else DEFAULT_STATE_DIR


def _config_path() -> Path:
    """Return the JSON file that names the freshness limit."""
    override = os.environ.get("STATUS_FRESHNESS_CONFIG", "").strip()
    return Path(override) if override else HERE / CONFIG_NAME


def _hook_log():
    """Load the shared invocation logger by path so python -I can find it."""
    path = HERE.parent / "agent-hooks" / "hook_log.py"
    spec = importlib.util.spec_from_file_location("hook_log", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _log(decision: str, reason: str, trigger: str, session: str, started: float) -> None:
    """Write one invocation record; a log failure never changes the decision."""
    # Fixture runs set a test flag or a scratch state folder and must not touch the production log.
    if os.environ.get("STATUS_FRESHNESS_TEST") == "1":
        return
    if os.environ.get("STATUS_FRESHNESS_STATE_DIR", "").strip():
        return
    try:
        _hook_log().log_invocation(
            HOOK_NAME,
            trigger,
            decision,
            reason,
            duration_ms=round((time.monotonic() - started) * 1000),
            session=session or None,
        )
    except Exception:
        # Logging must never change the gate outcome.
        pass


def _session_token(session: str) -> str:
    """Return a filesystem-safe session token, or empty when the id is unusable."""
    if not SESSION_RE.match(session):
        return ""
    return session


def _state_path(session: str) -> Path | None:
    """Return the state file for one session, or None when the id is unusable."""
    token = _session_token(session)
    if not token:
        return None
    return _state_dir() / f"session-{token}.json"


def _limit_seconds() -> float | None:
    """Read the named limit from the JSON file; return None when it cannot be used."""
    try:
        payload = json.loads(_config_path().read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    minutes = payload.get("limitMinutes")
    if not isinstance(minutes, (int, float)) or isinstance(minutes, bool) or minutes <= 0:
        return None
    return float(minutes) * 60.0


def _user_text(row: dict) -> str | None:
    """Return the text of a user transcript row, or None when the row is not a user message."""
    if row.get("type") == "user":
        message = row.get("message")
        if isinstance(message, dict):
            return _content_text(message.get("content"))
        return _content_text(row.get("content"))
    payload = row.get("payload")
    if row.get("type") == "response_item" and isinstance(payload, dict):
        if payload.get("type") == "message" and payload.get("role") == "user":
            return _content_text(payload.get("content"))
    return None


def _content_text(content: object) -> str:
    """Flatten a transcript content field to text without keeping it after the check."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    return ""


def _first_user_carries_worker_mark(transcript_path: object) -> bool | None:
    """Return True for a delegated worker, False for another session, None when unknown.

    Reads only ``transcript_path`` from the hook input, and only until the first user message.
    """
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        return None
    path = Path(transcript_path)
    try:
        if not path.is_file():
            return None
        with path.open(encoding="utf-8", errors="replace") as handle:
            for index, line in enumerate(handle):
                if index >= MAX_TRANSCRIPT_LINES:
                    return None
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                text = _user_text(row)
                if text is None:
                    continue
                return WORKER_MARK in text
    except OSError:
        return None
    return None


def _read_state(path: Path) -> dict | None:
    """Return parsed session state, or None when the file is missing or corrupt."""
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None
    reached = payload.get("lastReachedOwnerAt")
    denies = payload.get("consecutiveDenies")
    if not isinstance(reached, (int, float)) or isinstance(reached, bool):
        return None
    if not isinstance(denies, int) or isinstance(denies, bool) or denies < 0:
        return None
    return {"lastReachedOwnerAt": float(reached), "consecutiveDenies": denies}


def _write_state(path: Path, reached: float, denies: int) -> bool:
    """Replace one session state file atomically; return False when the write fails."""
    folder = path.parent
    record = {"lastReachedOwnerAt": reached, "consecutiveDenies": denies}
    staging = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        folder.mkdir(parents=True, exist_ok=True)
        with (folder / LOCK_NAME).open("a+", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                staging.write_text(json.dumps(record) + "\n", encoding="utf-8")
                os.replace(staging, path)
            finally:
                staging.unlink(missing_ok=True)
                fcntl.flock(lock, fcntl.LOCK_UN)
        return True
    except OSError:
        try:
            staging.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _reset_state(session: str) -> bool:
    """Record that a message just reached the owner and clear the deny count."""
    path = _state_path(session)
    if path is None:
        return False
    return _write_state(path, _now(), 0)


def _deny_payload() -> dict:
    """Return the PreToolUse JSON that blocks the tool and tells the agent what to send."""
    return {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": DENY_REASON,
        }
    }


def _skip_session(event: dict) -> str | None:
    """Return a skip reason when this session or call must never be gated."""
    agent_id = event.get("agent_id")
    if isinstance(agent_id, str) and agent_id.strip():
        return "native sub-agent call"
    worker = _first_user_carries_worker_mark(event.get("transcript_path"))
    if worker is True:
        return "delegated worker session"
    if worker is None:
        return "session role unknown"
    return None


def _handle_reset(event: dict, session: str, trigger: str, started: float) -> None:
    """Refresh the owner-facing time for an ungated reset event."""
    skip = _skip_session(event)
    if skip:
        _log("skip", skip, trigger, session, started)
        return
    # A notification from a task or a schedule reaches the agent, not the owner
    prompt = event.get("prompt")
    if isinstance(prompt, str) and prompt.lstrip().startswith(AUTOMATED_PREFIXES):
        _log("skip", "automated prompt", trigger, session, started)
        return
    if not _reset_state(session):
        _log("error", "could not write session state", trigger, session, started)
        return
    _log("allow", "owner-facing time reset", trigger, session, started)


def _handle_post(event: dict, session: str, started: float) -> None:
    """Reset the owner-facing time after a successful status send."""
    trigger = "PostToolUse"
    tool_name = event.get("tool_name")
    if tool_name != SEND_TOOL:
        _log("skip", "post tool is not the status send tool", trigger, session, started)
        return
    _handle_reset(event, session, f"{trigger}:{SEND_TOOL}", started)


def _handle_pre(event: dict, session: str, started: float) -> dict:
    """Allow or deny one PreToolUse call for the orchestrator session."""
    trigger_tool = event.get("tool_name") if isinstance(event.get("tool_name"), str) else ""
    trigger = f"PreToolUse:{trigger_tool or 'unknown'}"
    skip = _skip_session(event)
    if skip:
        _log("skip", skip, trigger, session, started)
        return {}
    if trigger_tool in ALLOW_TOOLS:
        _log("allow", "status send or tool search is never denied", trigger, session, started)
        return {}
    limit = _limit_seconds()
    if limit is None:
        _log("error", "freshness limit unreadable", trigger, session, started)
        return {}
    path = _state_path(session)
    if path is None:
        _log("error", "session id unusable", trigger, session, started)
        return {}
    state = _read_state(path)
    if state is None:
        _log("error", "session state missing or corrupt", trigger, session, started)
        return {}
    age = _now() - state["lastReachedOwnerAt"]
    if age <= limit:
        _log("allow", "owner-facing status is fresh", trigger, session, started)
        return {}
    if state["consecutiveDenies"] >= 2:
        _log("allow", "deny cap reached for this stale window", trigger, session, started)
        return {}
    if not _write_state(path, state["lastReachedOwnerAt"], state["consecutiveDenies"] + 1):
        _log("error", "could not persist deny count", trigger, session, started)
        return {}
    _log("deny", DENY_REASON, trigger, session, started)
    return _deny_payload()


def handle(event: dict, started: float) -> dict:
    """Dispatch one hook event and return a stdout payload, or empty to stay silent."""
    session = str(event.get("session_id") or "")
    name = event.get("hook_event_name")
    if not isinstance(name, str) or not name:
        _log("error", "hook event name missing", "unknown", session, started)
        return {}
    if name in RESET_EVENTS:
        _handle_reset(event, session, name, started)
        return {}
    if name == "PostToolUse":
        _handle_post(event, session, started)
        return {}
    if name == "PreToolUse":
        return _handle_pre(event, session, started)
    _log("skip", "event is outside this gate", name, session, started)
    return {}


def main() -> int:
    """Read the hook event from stdin and print a deny payload only when gating."""
    started = time.monotonic()
    try:
        raw = sys.stdin.read(MAX_STDIN)
        event = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError, MemoryError, ValueError):
        return 0
    if not isinstance(event, dict):
        return 0
    try:
        answer = handle(event, started)
    except Exception:
        # Fail open: a crashed gate must not stall the session.
        try:
            session = str(event.get("session_id") or "")
            name = event.get("hook_event_name")
            trigger = name if isinstance(name, str) else "unknown"
            _log("error", "gate failed open", trigger, session, started)
        except Exception:
            pass
        return 0
    if answer:
        sys.stdout.write(json.dumps(answer))
    return 0


if __name__ == "__main__":
    sys.exit(main())
