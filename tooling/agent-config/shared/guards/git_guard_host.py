#!/usr/bin/env python3
"""Run the Agents General git guard on Claude, Codex, Cursor or OpenCode shell payloads.

Each host payload is mapped onto a Claude-shaped event so the shared git guard and
git_guard_owner_push.bind can tell a principal chat from a delegated unit. Unknown
caller means deny. The owner-push module is reused, not rewritten.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
from pathlib import Path
from types import ModuleType

HOSTS = frozenset({"claude", "codex", "cursor", "opencode"})
HOOKS = Path.home() / ".claude" / "hooks"
GIT_GUARD = HOOKS / "agents-general-git-guard.py"
CODEX_HOME = Path.home() / ".codex"
CURSOR_PROJECTS = Path.home() / ".cursor" / "projects"
MAX_LINES = 200


def _load(name: str, path: Path) -> ModuleType:
    """Load a hook module from an absolute path."""
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"missing hook module at {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _command_and_cwd(host: str, event: dict) -> tuple[str, str]:
    """Return the shell command and working directory from a host payload."""
    if host == "cursor":
        command = event.get("command")
        roots = event.get("workspace_roots") or []
        cwd = event.get("cwd") or (roots[0] if roots else "")
    else:
        tool_input = event.get("tool_input") or {}
        command = tool_input.get("command") if isinstance(tool_input, dict) else ""
        if not command:
            command = event.get("command")
        cwd = event.get("cwd") or ""
    if isinstance(command, list) and all(isinstance(word, str) for word in command):
        command = " ".join(command)
    if not isinstance(command, str):
        raise TypeError("command is not a string")
    return command, cwd if isinstance(cwd, str) else ""


def _text_of(content: object) -> str:
    """Flatten one transcript content field to text."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for item in content:
        if isinstance(item, dict) and isinstance(item.get("text"), str):
            parts.append(item["text"])
        elif isinstance(item, str):
            parts.append(item)
    return "\n".join(parts)


def _first_user_from_rows(path: Path) -> str | None:
    """Return the first user text from Claude, Cursor or Codex JSONL."""
    try:
        with path.open(encoding="utf-8") as handle:
            for index, line in enumerate(handle):
                if index >= MAX_LINES:
                    return None
                try:
                    row = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(row, dict):
                    continue
                text = _row_user_text(row)
                if text:
                    return text
    except OSError:
        return None
    return None


def _row_user_text(row: dict) -> str | None:
    """Return user text from one transcript row, or None."""
    if row.get("type") == "user" or row.get("role") == "user":
        message = row.get("message") if isinstance(row.get("message"), dict) else row
        text = _text_of(message.get("content") if isinstance(message, dict) else None)
        return text or None
    payload = row.get("payload")
    if (
        row.get("type") == "response_item"
        and isinstance(payload, dict)
        and payload.get("type") == "message"
        and payload.get("role") == "user"
    ):
        return _text_of(payload.get("content")) or None
    return None


def _codex_rollout(event: dict) -> Path | None:
    """Return the Codex rollout for this event, from transcript_path or session_id."""
    given = event.get("transcript_path")
    if isinstance(given, str) and given and Path(given).is_file():
        return Path(given)
    session = str(event.get("session_id") or "")
    if not session:
        return None
    matches = list(CODEX_HOME.glob(f"sessions/**/rollout-*{session}*.jsonl"))
    matches += list(CODEX_HOME.glob(f"archived_sessions/**/rollout-*{session}*.jsonl"))
    return max(matches, key=lambda path: path.stat().st_mtime) if matches else None


def _cursor_transcript(event: dict) -> Path | None:
    """Return the Cursor agent transcript named by conversation or session id."""
    given = event.get("transcript_path")
    if isinstance(given, str) and given and Path(given).is_file():
        return Path(given)
    token = str(event.get("conversation_id") or event.get("session_id") or "")
    if not token:
        return None
    name = token if token.startswith("agent-") else f"agent-{token}"
    matches = list(CURSOR_PROJECTS.glob(f"*/agent-transcripts/{name}/{name}.jsonl"))
    return matches[0] if matches else None


def _transcript_for(host: str, event: dict) -> Path | None:
    """Return a readable transcript path for this host, or None."""
    given = event.get("transcript_path")
    if host == "claude" and isinstance(given, str) and given:
        return Path(given)
    if host == "codex":
        return _codex_rollout(event)
    if host == "cursor":
        return _cursor_transcript(event)
    if isinstance(given, str) and given and Path(given).is_file():
        return Path(given)
    return None


def _bind_owner_push(host: str, event: dict, owner_push: ModuleType) -> None:
    """Feed a Claude-shaped transcript into the shared owner-push bind."""
    text = event.get("first_user_text")
    if not isinstance(text, str) or not text.strip():
        path = _transcript_for(host, event)
        text = _first_user_from_rows(path) if path is not None else None
    agent_id = event.get("agent_id")
    if host == "codex" and _codex_is_subagent(event):
        agent_id = agent_id or "codex-subagent"
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        suffix=".jsonl",
        prefix="git-guard-bind-",
        delete=False,
    ) as handle:
        if isinstance(text, str) and text.strip():
            handle.write(json.dumps({"type": "user", "message": {"content": text}}) + "\n")
        path = handle.name
    try:
        owner_push.bind({"transcript_path": path, "agent_id": agent_id})
    finally:
        Path(path).unlink(missing_ok=True)


def _codex_is_subagent(event: dict) -> bool:
    """Return True when the Codex rollout marks this session as a subagent."""
    path = _codex_rollout(event)
    if path is None:
        return False
    try:
        first = path.open(encoding="utf-8").readline()
        row = json.loads(first)
    except (OSError, json.JSONDecodeError):
        return False
    payload = row.get("payload") if isinstance(row, dict) else None
    return isinstance(payload, dict) and payload.get("thread_source") == "subagent"


def _render(host: str, reason: str) -> str:
    """Format a deny decision in the host response format."""
    if host == "cursor":
        payload = {
            "permission": "deny",
            "user_message": reason,
            "agent_message": reason,
        }
    else:
        payload = {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": reason,
            }
        }
    return json.dumps(payload, ensure_ascii=False) + "\n"


def main() -> int:
    """Read one host payload from stdin and deny a protected git command."""
    host = sys.argv[1] if len(sys.argv) > 1 else "claude"
    if host not in HOSTS:
        sys.stderr.write(f"git-guard: unknown host: {host}\n")
        return 2
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict):
            raise TypeError("payload is not a JSON object")
        tool_name = event.get("tool_name")
        if host != "cursor" and tool_name not in (None, "Bash", "Shell", "shell"):
            return 0
        command, raw_cwd = _command_and_cwd(host, event)
        cwd = Path(raw_cwd) if raw_cwd else None
        sys.path.insert(0, str(HOOKS))
        git_guard = _load("agents_general_git_guard", GIT_GUARD)
        # Bind the same module instance the git guard imported, so the principal flag is shared.
        _bind_owner_push(host, event, git_guard.owner_push)
        reason = git_guard.decide(command, cwd)
    except (
        json.JSONDecodeError,
        ValueError,
        TypeError,
        AttributeError,
        ImportError,
        OSError,
    ) as exc:
        sys.stderr.write(f"git-guard: malformed hook input: {exc}\n")
        return 2
    if reason:
        sys.stdout.write(_render(host, reason))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
