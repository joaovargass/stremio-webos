#!/usr/bin/env python3
"""Claude delete guard: deny deletions and discarding moves outside scratch roots.

Plain file writes, including inline interpreter write_text, are allowed. Deletion
inside /private/tmp, /tmp or a session scratchpad is allowed.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shlex
import sys
from pathlib import Path

DELETE_PROGRAMS = frozenset({"rm", "unlink", "rmdir"})
ALLOWED_ROOTS = tuple(os.path.realpath(root) for root in ("/private/tmp", "/tmp"))
DISCARD_TARGETS = frozenset({"/dev/null", "/dev/stdout", "/dev/stderr"})
GIT_GUARD = Path.home() / ".claude" / "hooks" / "agents-general-git-guard.py"


def _operands(words: list[str]) -> list[str]:
    """Return path operands, dropping options and honouring --."""
    found: list[str] = []
    literal = False
    for word in words[1:]:
        if literal or not word.startswith("-") or word == "-":
            found.append(word)
        elif word == "--":
            literal = True
    return found


def _allowed(raw: str, cwd: str) -> bool:
    """Return True when a path resolves inside a scratch root."""
    if "$" in raw or "`" in raw:
        return False
    resolved = os.path.realpath(os.path.join(cwd, os.path.expanduser(raw)))
    if "/scratchpad/" in resolved or resolved.endswith("/scratchpad"):
        return True
    return any(
        resolved == root or resolved.startswith(root + os.sep) for root in ALLOWED_ROOTS
    )


def _delete_reason(words: list[str], cwd: str) -> str | None:
    """Return a denial when rm, unlink or rmdir leaves the scratch roots."""
    operands = _operands(words)
    if not operands:
        return (
            f"{words[0]} without a literal path cannot be checked; use the macOS Trash"
        )
    if all(_allowed(item, cwd) for item in operands):
        return None
    return f"{words[0]} outside /private/tmp or the session scratchpad is blocked; use the macOS Trash"


def _move_reason(words: list[str], cwd: str) -> str | None:
    """Return a denial when mv discards a path outside the scratch roots."""
    operands = _operands(words)
    if len(operands) < 2:
        return None
    destination = operands[-1]
    dest_resolved = os.path.realpath(os.path.join(cwd, os.path.expanduser(destination)))
    discards = destination in DISCARD_TARGETS or dest_resolved in DISCARD_TARGETS
    if not discards:
        return None
    sources = operands[:-1]
    if all(_allowed(item, cwd) for item in sources):
        return None
    return "mv to nowhere is blocked outside /private/tmp or the session scratchpad; use the macOS Trash"


def _strip_heredocs(command: str) -> tuple[str, list[str]]:
    """Drop here-document bodies with the git guard parser, keeping shell-fed ones."""
    # The git guard already parses here-documents, so both guards read commands alike.
    spec = importlib.util.spec_from_file_location("git_guard_heredocs", GIT_GUARD)
    if spec is None or spec.loader is None:
        raise ValueError("git guard parser is not available")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.strip_heredocs(command)


def _segments(command: str) -> list[list[str]]:
    """Split a command into simple argv lists."""
    lexer = shlex.shlex(
        command.replace("\n", " ; "), posix=True, punctuation_chars=";&|()"
    )
    lexer.whitespace_split = True
    segments: list[list[str]] = [[]]
    for token in lexer:
        if token in {";", "&&", "||", "|", "&", "(", ")"}:
            segments.append([])
        else:
            segments[-1].append(token)
    return [item for item in segments if item]


def decide(command: str, cwd: str) -> str | None:
    """Return a denial for a delete or discarding move, or None."""
    bodies: list[str] = []
    if "<<" in command:
        try:
            command, bodies = _strip_heredocs(command)
        except ValueError:
            # A shift operator is not a here-document: judge the command as written.
            bodies = []
    for body in bodies:
        reason = decide(body, cwd)
        if reason:
            return reason
    for words in _segments(command):
        name = Path(words[0]).name
        if name in DELETE_PROGRAMS:
            reason = _delete_reason(words, cwd)
            if reason:
                return reason
        elif name == "find" and "-delete" in words:
            return (
                "find -delete removes files without a Trash step; use the macOS Trash"
            )
        elif name == "mv":
            reason = _move_reason(words, cwd)
            if reason:
                return reason
    return None


def _render(host: str, reason: str) -> str:
    """Format a deny decision for Claude or Cursor."""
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
    """Read a host payload from stdin and deny a delete outside scratch roots."""
    host = sys.argv[1] if len(sys.argv) > 1 else "claude"
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict):
            raise TypeError("payload is not a JSON object")
        if host == "cursor":
            command = str(event.get("command") or "")
            cwd = str(event.get("cwd") or os.getcwd())
        else:
            if event.get("tool_name") not in (None, "Bash", "Shell", "shell"):
                return 0
            command = str(
                (event.get("tool_input") or {}).get("command")
                or event.get("command")
                or ""
            )
            cwd = str(event.get("cwd") or os.getcwd())
        reason = decide(command, cwd) if command else None
    except (json.JSONDecodeError, ValueError, TypeError) as exc:
        sys.stderr.write(f"delete-guard: malformed hook input: {exc}\n")
        return 2
    if reason:
        sys.stdout.write(_render(host, reason))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
