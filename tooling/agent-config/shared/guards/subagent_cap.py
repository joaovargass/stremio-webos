#!/usr/bin/env python3
"""PreToolUse guard: at most 3 live paid, 3 live free and 6 live audit subagents per chat.

An audit child is a read-only review or research unit whose title starts with "Audit:"
on a paid provider. It counts only in the audit pool, so a full paid pool never blocks it
and an audit never takes a paid slot.

Counts the live children of the calling chat in two pools and denies a call that
would take a pool it adds to above its cap (a full paid pool never blocks a free call,
and the reverse). A t3_thread_send to a finished child restarts it, so it counts as a
launch into that child's pool. The free pool holds children on the free
opencode route (provider "opencode", or a target model id ending in "-free");
every other provider and model is the paid pool. Sources:

- T3 delegated children: rows of orchestration_v2_projection_subagents with
  origin app_owned whose thread_id is import:claudeAgent:<session_id>.
- Claude native children: the chat's subagents folder. An agent-<id>.meta.json
  with "finished" true is done. Without it, a transcript modified within the
  stale window counts as running.

A delegate_task brief longer than BRIEF_MIN_CHARS must state its context budget, work size,
notes file and recontextualization step (BRIEF_MARKERS), or the call is denied: units are sized
to 60 percent of the context window and about 30 minutes, never run long.

Exit 2 with a reason on stderr denies the call. Unreadable state or an unusable
payload fails closed. Any other tool is allowed without output.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sqlite3
import sys
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

# JSON values mix strings, lists, numbers and booleans, so they stay typed as object.
JSONDict = dict[str, object]

CAP = 3
FREE_CAP = 3
AUDIT_CAP = 6
AUDIT_ROLES = frozenset({"review", "research"})
AUDIT_TITLE_PREFIX = "audit:"
FREE_PROVIDERS = frozenset({"opencode"})
DELEGATE_TOOL = "mcp__t3-code__delegate_task"
BRIEF_MIN_CHARS = 800
BRIEF_MARKERS = ("CONTEXT BUDGET", "WORK SIZE", "NOTES FILE", "RECONTEXTUALIZE", "ROLE: delegated worker")
SEND_TOOL = "mcp__t3-code__t3_thread_send"
CAP_TOOLS = frozenset(
    {"Agent", "Task", "mcp__t3-code__delegate_task", "mcp__t3-code__create_threads", SEND_TOOL}
)
TERMINAL_STATUSES = frozenset(
    {"completed", "failed", "interrupted", "cancelled", "killed", "stopped", "errored"}
)
DEFAULT_STALE_SECONDS = 7200.0
SESSION_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
AGENT_FILE_RE = re.compile(r"^agent-([A-Za-z0-9_-]+)\.(meta\.json|jsonl)$")
T3_PARENT_PREFIX = "import:claudeAgent:"
T3_STATE_DEFAULT = Path.home() / ".t3" / "userdata" / "statev2.sqlite"
T3_READ_ATTEMPTS = 4
T3_READ_RETRY_SECONDS = 0.5
T3_QUERY = (
    "SELECT s.subagent_id, s.child_thread_id, s.provider, s.status, s.updated_at, t.title, "
    "t.payload_json "
    "FROM orchestration_v2_projection_subagents AS s "
    "LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = s.child_thread_id "
    "WHERE s.thread_id = ? AND s.origin = 'app_owned'"
)
# A message to a finished child restarts it, so it is a launch into that child's pool.
T3_CHILD_QUERY = (
    "SELECT s.provider, t.title FROM orchestration_v2_projection_subagents AS s "
    "LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = s.child_thread_id "
    "WHERE s.child_thread_id = ? AND s.origin = 'app_owned' LIMIT 1"
)
# After compaction or a resume the Claude session id differs from the T3 thread id;
# T3 records the live session as the provider thread's native id.
T3_THREAD_QUERY = (
    "SELECT DISTINCT thread_id FROM orchestration_v2_projection_provider_threads "
    "WHERE json_extract(payload_json, '$.nativeThreadRef.nativeId') = ?"
)


class UnusableError(Exception):
    """The hook payload cannot be judged."""


class StateError(Exception):
    """Live state cannot be read."""


@dataclass(frozen=True)
class Child:
    """A live child of the calling chat."""

    child_id: str
    label: str
    free: bool = False
    audit: bool = False


def now_utc() -> dt.datetime:
    """Return the current UTC time, or the fixed time given for tests."""
    # The fixed clock exists only so the fixture tests are repeatable.
    override = os.environ.get("SUBAGENT_CAP_NOW_EPOCH")
    if override:
        return dt.datetime.fromtimestamp(float(override), dt.UTC)
    return dt.datetime.now(dt.UTC)


def stale_seconds() -> float:
    """Return how long a child may stay live without an update."""
    # A child with no update for longer than this is treated as dead, so a crash never sticks.
    return float(os.environ.get("SUBAGENT_CAP_STALE_SECONDS", DEFAULT_STALE_SECONDS))


def log_stale(message: str) -> None:
    """Append a stale-child line to SUBAGENT_CAP_LOG when that variable is set."""
    log_path = os.environ.get("SUBAGENT_CAP_LOG")
    if not log_path:
        return
    try:
        with Path(log_path).open("a", encoding="utf-8") as handle:
            handle.write(message + "\n")
    except OSError:
        # A log that cannot be written must not change the cap decision.
        return


def parse_time(value: object) -> dt.datetime | None:
    """Parse an ISO 8601 timestamp, returning None when it cannot be read."""
    if not isinstance(value, str):
        return None
    try:
        # Python reads the UTC designator only in the +00:00 form.
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.UTC)
    return parsed


def is_fresh(seen_at: dt.datetime | None, now: dt.datetime) -> bool:
    """Return True when a child was seen within the stale window; unknown counts as fresh."""
    # An unreadable timestamp keeps the child counted, so the cap fails closed.
    if seen_at is None:
        return True
    return (now - seen_at).total_seconds() <= stale_seconds()


def thread_is_terminal(payload_json: object) -> bool:
    """Return whether the projected thread has been settled."""
    if not isinstance(payload_json, str):
        return False
    try:
        payload = json.loads(payload_json)
    except ValueError:
        return False
    if not isinstance(payload, dict):
        return False
    return payload.get("settledAt") is not None or payload.get("settledOverride") == "settled"


def _query_children(uri: str, session_id: str) -> list[tuple]:
    """Return the T3 child rows of the chat from one read-only connection."""
    connection = sqlite3.connect(uri, uri=True, timeout=2)
    try:
        # The chat is its imported thread id plus every T3 thread that runs this session now.
        parents = {T3_PARENT_PREFIX + session_id}
        parents.update(row[0] for row in connection.execute(T3_THREAD_QUERY, (session_id,)))
        return [
            row
            for parent in sorted(parents)
            for row in connection.execute(T3_QUERY, (parent,)).fetchall()
        ]
    finally:
        connection.close()


def t3_children(session_id: str, now: dt.datetime) -> list[Child]:
    """Return the live T3 delegated children of the chat, read-only."""
    state = Path(os.environ.get("SUBAGENT_CAP_T3_STATE") or T3_STATE_DEFAULT)
    if not state.is_file():
        raise StateError(f"T3 state file not found at {state}")
    # Read-only URI mode leaves the live WAL database untouched.
    uri = f"{state.resolve().as_uri()}?mode=ro&immutable=1"
    rows: list[tuple] | None = None
    last_error: sqlite3.Error | None = None
    for _attempt in range(T3_READ_ATTEMPTS):
        try:
            rows = _query_children(uri, session_id)
            break
        except sqlite3.Error as exc:
            # A live writer can leave the immutable snapshot torn for a moment, so read again.
            last_error = exc
            time.sleep(T3_READ_RETRY_SECONDS)
    if rows is None:
        raise StateError(f"T3 state unreadable after {T3_READ_ATTEMPTS} reads: {last_error}")
    live: list[Child] = []
    counted: set[str] = set()
    for subagent_id, child_thread_id, provider, status, updated_at, title, payload_json in rows:
        child_id = child_thread_id or subagent_id
        # Terminal statuses end a child at once, whatever its delivery state.
        if status in TERMINAL_STATUSES or thread_is_terminal(payload_json):
            continue
        if child_id in counted:
            continue
        if not is_fresh(parse_time(updated_at), now):
            log_stale(f"stale t3 child {child_id} status={status} updated_at={updated_at}")
            continue
        counted.add(child_id)
        free = provider in FREE_PROVIDERS
        live.append(
            Child(
                child_id,
                f"{provider}, {title or 'untitled'}",
                free=free,
                audit=not free and has_audit_title(title),
            )
        )
    return live


def has_audit_title(title: object) -> bool:
    """Return whether a thread title marks an audit unit."""
    return isinstance(title, str) and title.strip().lower().startswith(AUDIT_TITLE_PREFIX)


def restart_pool(thread_id: object) -> tuple[int, int, int]:
    """Return (paid, free, audit) for a message to a child thread: it counts when it restarts that child."""
    if not isinstance(thread_id, str) or not thread_id:
        return 0, 0, 0
    state = Path(os.environ.get("SUBAGENT_CAP_T3_STATE") or T3_STATE_DEFAULT)
    if not state.is_file():
        raise StateError(f"T3 state file not found at {state}")
    uri = f"{state.resolve().as_uri()}?mode=ro&immutable=1"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=2)
        try:
            row = connection.execute(T3_CHILD_QUERY, (thread_id,)).fetchone()
        finally:
            connection.close()
    except sqlite3.Error as exc:
        raise StateError(f"T3 state unreadable: {exc}") from exc
    # A thread that is not an app-owned child (this chat, a top-level thread) never counts.
    if row is None:
        return 0, 0, 0
    if row[0] in FREE_PROVIDERS:
        return 0, 1, 0
    return (0, 0, 1) if has_audit_title(row[1]) else (1, 0, 0)


def claude_projects_default() -> Path:
    """Return the Claude projects folder of the active config directory."""
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    # Built from parts so tracked source never carries the home folder literal.
    base = Path(config_dir) if config_dir else Path.home() / ("." + "claude")
    return base / "projects"


def read_meta(path: Path) -> JSONDict:
    """Parse one native subagent meta file, failing closed when it is damaged."""
    try:
        meta = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise StateError(f"unreadable subagent meta {path.name}: {exc}") from exc
    if not isinstance(meta, dict):
        raise StateError(f"subagent meta {path.name} is not an object")
    return meta


def newest_mtime(paths: Iterable[Path]) -> dt.datetime:
    """Return the most recent modification time among the given files."""
    # The newest file of a child decides whether that child is still working.
    newest = max(path.stat().st_mtime for path in paths)
    return dt.datetime.fromtimestamp(newest, dt.UTC)


def is_interruption(message: dict) -> bool:
    """Return whether a user message is the interruption marker Claude Code writes when a child is stopped."""
    # The marker is the whole text of the message's first block, with an optional tool-use suffix.
    content = message.get("content")
    if message.get("role") != "user" or not isinstance(content, list) or not content:
        return False
    block = content[0]
    text = block.get("text") if isinstance(block, dict) else None
    return isinstance(text, str) and text.startswith("[Request interrupted by user")


def transcript_has_terminal_event(path: Path) -> bool:
    """Return whether the last transcript event records a terminal outcome."""
    terminal = TERMINAL_STATUSES | {"stop", "kill", "error", "success", "end_turn", "stop_sequence"}
    last: object = None
    try:
        with path.open(encoding="utf-8", errors="replace") as handle:
            lines = [line for line in handle if line.strip()]
    except OSError as exc:
        raise StateError(f"unreadable subagent transcript {path.name}: {exc}") from exc
    # A child that is still writing can leave a partial last line, so the newest whole event decides.
    for line in reversed(lines):
        try:
            last = json.loads(line)
        except ValueError:
            continue
        break
    if not isinstance(last, dict):
        return False
    values = [last.get(key) for key in ("type", "subtype", "status")]
    message = last.get("message")
    if isinstance(message, dict):
        values.append(message.get("stop_reason"))
        # TaskStop ends a native child with a user message that only carries the interruption marker.
        if is_interruption(message):
            return True
    return (
        last.get("finished") is True
        or last.get("is_error") is True
        or any(isinstance(value, str) and value.lower() in terminal for value in values)
    )


def native_children(session_id: str, now: dt.datetime) -> list[Child]:
    """Return the live Claude native children of the chat."""
    root = Path(os.environ.get("SUBAGENT_CAP_CLAUDE_PROJECTS") or claude_projects_default())
    if not root.is_dir():
        raise StateError(f"Claude projects folder not found at {root}")
    live: list[Child] = []
    for folder in sorted(root.glob(f"*/{session_id}/subagents")):
        files: dict[str, dict[str, Path]] = {}
        for entry in folder.iterdir():
            match = AGENT_FILE_RE.match(entry.name)
            if match:
                files.setdefault(match.group(1), {})[match.group(2)] = entry
        for agent_id, parts in sorted(files.items()):
            child = live_native_child(agent_id, parts, folder, now)
            if child is not None:
                live.append(child)
    return live


def live_native_child(
    agent_id: str, parts: dict[str, Path], folder: Path, now: dt.datetime
) -> Child | None:
    """Return the native child when it is still live, or None when it ended or went stale."""
    label = "claude native subagent"
    meta_path = parts.get("meta.json")
    # A finished flag in the meta file is the authoritative end of a native child.
    if meta_path is not None:
        meta = read_meta(meta_path)
        if meta.get("finished") is True:
            return None
        description = str(meta.get("description") or "native subagent")
        label = f"claude, {description[:80]}"
    transcript = parts.get("jsonl")
    if transcript is not None and transcript_has_terminal_event(transcript):
        return None
    if not is_fresh(newest_mtime(parts.values()), now):
        log_stale(f"stale native child agent-{agent_id} in {folder}")
        return None
    return Child(f"agent-{agent_id}", label)


def target_is_free(target: object) -> bool:
    """Return whether a delegate_task target runs on the free opencode route."""
    if not isinstance(target, dict):
        return False
    return target.get("providerInstanceId") in FREE_PROVIDERS


def is_audit_call(entry: JSONDict, defaults: JSONDict) -> bool:
    """Return whether a delegate_task entry is a read-only audit on a paid provider."""
    target = entry.get("target") or defaults.get("target")
    role = entry.get("role") or defaults.get("role")
    title = entry.get("title") or defaults.get("title")
    return role in AUDIT_ROLES and has_audit_title(title) and not target_is_free(target)


def count_new(tool_name: str, tool_input: JSONDict) -> tuple[int, int, int]:
    """Return how many (paid, free, audit) children the call would start."""
    if tool_name in ("Agent", "Task"):
        return 1, 0, 0
    if tool_name == "mcp__t3-code__delegate_task":
        # One task per call is the documented shape; a tasks list counts each entry.
        if "tasks" in tool_input:
            tasks = tool_input["tasks"]
            if not isinstance(tasks, list) or not tasks:
                raise UnusableError("tasks must be a non-empty list")
            entries = [entry if isinstance(entry, dict) else {} for entry in tasks]
            free = sum(
                1 for entry in entries if target_is_free(entry.get("target") or tool_input.get("target"))
            )
            audit = sum(1 for entry in entries if is_audit_call(entry, tool_input))
            return len(tasks) - free - audit, free, audit
        if not isinstance(tool_input.get("task"), str):
            raise UnusableError("delegate_task needs a task string")
        if target_is_free(tool_input.get("target")):
            return 0, 1, 0
        return (0, 0, 1) if is_audit_call(tool_input, {}) else (1, 0, 0)
    if tool_name == SEND_TOOL:
        return restart_pool(tool_input.get("threadId"))
    # Every new thread of create_threads counts as a paid child of this chat.
    threads = tool_input.get("threads")
    if not isinstance(threads, list) or not threads:
        raise UnusableError("create_threads needs a non-empty threads list")
    return len(threads), 0, 0


def pool_name(child: Child) -> str:
    """Return the pool label of a live child."""
    if child.free:
        return "free"
    return "audit" if child.audit else "paid"


def deny_message(tool_name: str, requested: tuple[int, int, int], live: list[Child]) -> str:
    """Build the reason shown to the model when a call is denied."""
    paid_live = [child for child in live if not child.free and not child.audit]
    free_live = [child for child in live if child.free]
    audit_live = [child for child in live if child.audit]
    lines = [
        f"Subagent cap: {tool_name} denied. This chat has {len(paid_live)} live paid and "
        f"{len(free_live)} live free and {len(audit_live)} live audit subagent(s); the caps are "
        f"{CAP} paid, {FREE_CAP} free and {AUDIT_CAP} audit, "
        f"and this call adds {requested[0]} paid and {requested[1]} free and {requested[2]} audit."
    ]
    lines.extend(
        f"- {child.child_id} ({pool_name(child)}: {child.label})" for child in live
    )
    lines.append("Wait for a live subagent of that pool to finish, or do this work in this chat.")
    return "\n".join(lines)


def log_denial(payload: object, message: str) -> None:
    """Append a redacted denial record without changing the denial on failure."""
    event = payload if isinstance(payload, dict) else {}
    tool_name = event.get("tool_name")
    match = re.search(r"has (\d+) live paid and (\d+) live free.*adds (\d+) paid and (\d+) free", message)
    if match:
        rule = "subagent cap"
        target = (
            f"{match.group(1)} paid + {match.group(2)} free live, "
            f"{match.group(3)} paid + {match.group(4)} free requested"
        )
    else:
        rule = "fail closed on empty, invalid or unverified input"
        target = "invalid or unverified input"
    log_path = Path(
        os.environ.get("AGENTS_GENERAL_GUARD_LOG")
        or Path.home() / ".config/agents-general/guard-log/denials.jsonl"
    )
    record = {
        "ts": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "host": "claude",
        "tool": tool_name if isinstance(tool_name, str) else "",
        "rule": rule,
        "target": target[:120],
        "program": "",
        "cwd": event.get("cwd") if isinstance(event.get("cwd"), str) else "",
        "session": event.get("session_id") if isinstance(event.get("session_id"), str) else "",
    }
    # Probe records are marked only when the probe variable is present.
    if os.environ.get("AGENTS_GENERAL_GUARD_PROBE"):
        record["probe"] = True
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        # Logging errors must leave the guard decision unchanged.
        return


def over_cap(live_counts: tuple[int, int, int], requested: tuple[int, int, int]) -> bool:
    """Return whether the call adds to a pool that it would take above its cap."""
    # A pool the call does not add to never blocks it, so a full paid pool cannot stop a free read or an audit.
    caps = (CAP, FREE_CAP, AUDIT_CAP)
    return any(
        added > 0 and live + added > cap
        for live, added, cap in zip(live_counts, requested, caps, strict=True)
    )


def judge(payload: object) -> tuple[int, str]:
    """Return the exit code and stderr message for one PreToolUse payload."""
    if not isinstance(payload, dict):
        raise UnusableError("payload is not a JSON object")
    tool_name = payload.get("tool_name")
    if not isinstance(tool_name, str):
        raise UnusableError("missing tool_name")
    # Every other tool passes untouched, so the guard adds no latency to normal work.
    if tool_name not in CAP_TOOLS:
        return 0, ""
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not SESSION_RE.match(session_id):
        raise UnusableError("missing or invalid session_id")
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        raise UnusableError("tool_input is not an object")
    # A long brief without the sizing markers means an unbounded unit, so it is denied before any counting.
    task = tool_input.get("task")
    if tool_name == DELEGATE_TOOL and isinstance(task, str) and len(task) > BRIEF_MIN_CHARS:
        missing = [marker for marker in BRIEF_MARKERS if marker not in task]
        if missing:
            return 2, (
                "Unit size: delegate_task denied. The brief lacks: " + ", ".join(missing) + ". "
                "State CONTEXT BUDGET (stop at 60 percent of the context window, 80 at most with notes), "
                "WORK SIZE (items and chunk size, about 30 minutes), a NOTES FILE path and RECONTEXTUALIZE "
                "(after compaction re-read the brief, the notes file and AGENTS.md), or split the task. "
                "The brief must start with the line ROLE: delegated worker, followed by one sentence saying "
                "the unit is a worker started by the orchestrator, not the orchestrator."
            )
    requested = count_new(tool_name, tool_input)
    now = now_utc()
    live = t3_children(session_id, now) + native_children(session_id, now)
    free_live = sum(1 for child in live if child.free)
    audit_live = sum(1 for child in live if child.audit)
    paid_live = len(live) - free_live - audit_live
    # A message to a child that is already live adds nothing.
    if tool_name == SEND_TOOL and any(c.child_id == tool_input.get("threadId") for c in live):
        return 0, ""
    if not over_cap((paid_live, free_live, audit_live), requested):
        return 0, ""
    return 2, deny_message(tool_name, requested, live)


def _hook_log():
    """Load the shared invocation logger by path (the hook runs under python -I)."""
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "hook_log", Path(__file__).resolve().parents[1] / "agent-hooks" / "hook_log.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def main() -> int:
    """Read the payload from stdin and return the hook exit code."""
    started = time.monotonic()
    payload: object = None
    try:
        payload = json.loads(sys.stdin.read())
        code, message = judge(payload)
    except json.JSONDecodeError as exc:
        code, message = 2, f"Subagent cap: denied, the hook payload is not JSON ({exc.msg})."
    except UnusableError as exc:
        code, message = 2, f"Subagent cap: denied, the hook payload is unusable ({exc})."
    # The hook must deny when any unexpected state-reading error occurs.
    except Exception as exc:  # noqa: BLE001
        code, message = 2, f"Subagent cap: denied, live state could not be checked ({exc})."
    if code:
        log_denial(payload, message)
        sys.stderr.write(message + "\n")
    decision = "allow"
    if code:
        decision = (
            "error"
            if "not JSON" in message or "unusable" in message or "could not be checked" in message
            else "deny"
        )
    reason = message or "allowed within the live caps"
    event = payload if isinstance(payload, dict) else {}
    tool_name = event.get("tool_name") if isinstance(event.get("tool_name"), str) else "unread-payload"
    try:
        _hook_log().log_invocation(
            "subagent-cap",
            f"PreToolUse:{tool_name}",
            decision,
            reason,
            duration_ms=round((time.monotonic() - started) * 1000),
            session=event.get("session_id") if isinstance(event.get("session_id"), str) else None,
        )
    except Exception:
        # The logging failure must leave the cap decision and exit code unchanged.
        pass
    return code


if __name__ == "__main__":
    sys.exit(main())
