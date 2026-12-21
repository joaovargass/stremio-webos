#!/usr/bin/env python3
"""State readers and child models used by the subagent cap guard."""
from __future__ import annotations

import datetime as dt
import json
import math
import os
import re
import sqlite3
import sys
import time
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # noqa: E402

import subagent_cap_pool as _pool  # noqa: E402

JSONDict = dict[str, object]
has_audit_title = _pool.has_audit_title
is_free_unit = _pool.is_free_unit
payload_model = _pool.payload_model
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
EPOCH_MS_MIN = 1_000_000_000_000
TRANSCRIPT_TAIL_BYTES = 65536
T3_QUERY = (
    "SELECT s.subagent_id, s.child_thread_id, s.provider, s.status, s.updated_at, t.title, "
    "t.payload_json "
    "FROM orchestration_v2_projection_subagents AS s "
    "LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = s.child_thread_id "
    "WHERE s.thread_id = ? AND s.origin = 'app_owned'"
)
T3_CHILD_QUERY = (
    "SELECT s.provider, t.title, t.payload_json FROM orchestration_v2_projection_subagents AS s "
    "LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = s.child_thread_id "
    "WHERE s.child_thread_id = ? AND s.origin = 'app_owned' ORDER BY s.updated_at DESC"
)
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


def test_override(name: str) -> str | None:
    """Return an environment override that only fixture runs may set (SUBAGENT_CAP_TEST=1)."""
    # The live hook never sets the test flag, so a stray override cannot change a decision.
    return os.environ.get(name) if os.environ.get("SUBAGENT_CAP_TEST") == "1" else None


def now_utc() -> dt.datetime:
    """Return the current UTC time, or the fixed time given for tests."""
    # The fixed clock exists only so the fixture tests are repeatable.
    override = test_override("SUBAGENT_CAP_NOW_EPOCH")
    if override:
        return dt.datetime.fromtimestamp(float(override), dt.UTC)
    return dt.datetime.now(dt.UTC)


def stale_seconds() -> float:
    """Return how long a child may stay live without an update."""
    # A child with no update for longer than this is treated as dead, so a crash never sticks.
    return float(test_override("SUBAGENT_CAP_STALE_SECONDS") or DEFAULT_STALE_SECONDS)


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


def _from_epoch(value: object) -> dt.datetime | None:
    """Parse a Unix epoch. Values at or above EPOCH_MS_MIN are milliseconds."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number <= 0 or not math.isfinite(number):
        return None
    seconds = number / 1000 if number >= EPOCH_MS_MIN else number
    try:
        return dt.datetime.fromtimestamp(seconds, dt.UTC)
    except (OSError, OverflowError, ValueError):
        return None


def parse_time(value: object) -> dt.datetime | None:
    """Parse ISO text, epoch seconds or epoch milliseconds; None when unreadable."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return _from_epoch(value)
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    try:
        parsed = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return _from_epoch(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.UTC)
    return parsed


def is_fresh(seen_at: dt.datetime | None, now: dt.datetime, child_id: str = "") -> bool:
    """Return True when a child was seen within the stale window, allowing a backward clock step."""
    if seen_at is None:
        return False
    age = (now - seen_at).total_seconds()
    limit = stale_seconds()
    # A backward wall-clock step makes stamps look future; keep them unless beyond the stale window.
    if age < -limit:
        log_stale(f"future timestamp for {child_id} seen_at={seen_at.isoformat()} now={now.isoformat()}")
        return False
    if age < 0:
        age = 0.0
    return age <= limit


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


def _child_from_row(
    subagent_id: object,
    child_thread_id: object,
    provider: object,
    status: object,
    updated_at: object,
    title: object,
    payload_json: object,
    now: dt.datetime,
    counted: set[str],
) -> Child | None:
    """Return a live child for one T3 row, or None when it is terminal, duplicate or stale."""
    child_id = str(child_thread_id or subagent_id)
    if status in TERMINAL_STATUSES or thread_is_terminal(payload_json):
        return None
    if child_id in counted:
        return None
    seen = parse_time(updated_at)
    if seen is None:
        log_stale(f"unparseable t3 timestamp {child_id} status={status} updated_at={updated_at}")
        # Fail closed: a running child with an unread stamp still occupies a slot.
    elif not is_fresh(seen, now, child_id):
        log_stale(f"stale t3 child {child_id} status={status} updated_at={updated_at}")
        return None
    counted.add(child_id)
    model = payload_model(payload_json)
    provider = _pool.payload_provider(payload_json, provider)
    free = is_free_unit(provider, model)
    return Child(
        child_id,
        f"{provider}, {title or 'untitled'}",
        free=free,
        audit=not free and has_audit_title(title),
    )


def t3_children(session_id: str, now: dt.datetime) -> list[Child]:
    """Return the live T3 delegated children of the chat, read-only."""
    state = Path(test_override("SUBAGENT_CAP_T3_STATE") or T3_STATE_DEFAULT)
    if not state.is_file():
        raise StateError(f"T3 state file not found at {state}")
    # Read-only mode without the immutable flag, so rows still in the WAL file are visible.
    uri = f"{state.resolve().as_uri()}?mode=ro"
    rows: list[tuple] | None = None
    last_error: sqlite3.Error | None = None
    for _attempt in range(T3_READ_ATTEMPTS):
        try:
            rows = _query_children(uri, session_id)
            break
        except sqlite3.Error as exc:
            last_error = exc
            time.sleep(T3_READ_RETRY_SECONDS)
    if rows is None:
        raise StateError(f"T3 state unreadable after {T3_READ_ATTEMPTS} reads: {last_error}")
    live: list[Child] = []
    counted: set[str] = set()
    for row in rows:
        child = _child_from_row(*row, now, counted)
        if child is not None:
            live.append(child)
    return live


def restart_pool(thread_id: object) -> tuple[int, int, int]:
    """Return (paid, free, audit) for a message to a child thread: it counts when it restarts that child."""
    if not isinstance(thread_id, str) or not thread_id:
        return 0, 0, 0
    state = Path(test_override("SUBAGENT_CAP_T3_STATE") or T3_STATE_DEFAULT)
    if not state.is_file():
        raise StateError(f"T3 state file not found at {state}")
    uri = f"{state.resolve().as_uri()}?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=2)
        try:
            rows = connection.execute(T3_CHILD_QUERY, (thread_id,)).fetchall()
        finally:
            connection.close()
    except sqlite3.Error as exc:
        raise StateError(f"T3 state unreadable: {exc}") from exc
    if not rows:
        return 0, 0, 0
    free = any(
        is_free_unit(_pool.payload_provider(row[2], row[0]), payload_model(row[2])) for row in rows
    )
    audit = any(has_audit_title(row[1]) for row in rows)
    if free:
        return 0, 1, 0
    return (0, 0, 1) if audit else (1, 0, 0)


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


def newest_mtime(paths: Iterable[Path]) -> dt.datetime | None:
    """Return the most recent modification time among files that still exist."""
    newest: float | None = None
    for path in paths:
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        if newest is None or mtime > newest:
            newest = mtime
    if newest is None:
        return None
    return dt.datetime.fromtimestamp(newest, dt.UTC)


def is_interruption(message: dict) -> bool:
    """Return whether a user message is the interruption marker Claude Code writes when a child is stopped."""
    content = message.get("content")
    if message.get("role") != "user" or not isinstance(content, list) or not content:
        return False
    block = content[0]
    text = block.get("text") if isinstance(block, dict) else None
    return isinstance(text, str) and text.startswith("[Request interrupted by user")


def _tail_lines(path: Path) -> list[str]:
    """Return the last chunk of a transcript split into non-empty lines."""
    with path.open("rb") as handle:
        handle.seek(0, os.SEEK_END)
        size = handle.tell()
        handle.seek(max(0, size - TRANSCRIPT_TAIL_BYTES))
        data = handle.read().decode("utf-8", errors="replace")
    return [line for line in data.splitlines() if line.strip()]


def transcript_has_terminal_event(path: Path) -> bool:
    """Return whether the last transcript event records a terminal outcome."""
    terminal = TERMINAL_STATUSES | {"stop", "kill", "error", "success", "end_turn", "stop_sequence"}
    last: object = None
    try:
        lines = _tail_lines(path)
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
    if meta_path is not None:
        meta = read_meta(meta_path)
        if meta.get("finished") is True:
            return None
        description = str(meta.get("description") or "native subagent")
        label = f"claude, {description[:80]}"
    transcript = parts.get("jsonl")
    if transcript is not None and transcript_has_terminal_event(transcript):
        return None
    seen = newest_mtime(parts.values())
    if seen is None or not is_fresh(seen, now, f"agent-{agent_id}"):
        log_stale(f"stale native child agent-{agent_id} in {folder}")
        return None
    return Child(f"agent-{agent_id}", label)
