"""Exception of the git guard: the principal chat of the lg-tv project may push to its main.

Owner order 2026-12-21. Only a plain push to origin from a repository inside the project is
allowed. Delegated units and native subagents, other projects, the upstream remote, forced
pushes and branch deletion stay denied.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

PROJECT = Path("__LG_TV_HOME__/Desktop/Agents General/10-2026/lg-tv")
WORKER_LINE = re.compile(r"^ROLE: delegated worker", re.MULTILINE)
HEAD_CHARS = 600
MAX_LINES = 200
_state = {"principal": False}


def _text_of(content: object) -> str:
    """Return the text of one transcript message content."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(part.get("text", "") for part in content if isinstance(part, dict))


def first_user_text(transcript: Path) -> str | None:
    """Return the first user message of a transcript, or None when it cannot be read."""
    try:
        with transcript.open(encoding="utf-8") as handle:
            for _ in range(MAX_LINES):
                line = handle.readline()
                if not line:
                    return None
                row = json.loads(line)
                if row.get("type") == "user":
                    text = _text_of((row.get("message") or {}).get("content"))
                    if text:
                        return text
    except (OSError, ValueError, AttributeError):
        return None
    return None


def bind(event: dict) -> None:
    """Record whether this hook event comes from a principal chat; unknown means no."""
    path = event.get("transcript_path")
    text = first_user_text(Path(path)) if isinstance(path, str) and path else None
    _state["principal"] = (
        not event.get("agent_id") and text is not None and not WORKER_LINE.search(text[:HEAD_CHARS])
    )


def direct_reason(where: Path | None, args: list[str], reason: str) -> str | None:
    """Return None when the owner order allows this direct push, else the denial reason."""
    if not _state["principal"] or where is None:
        return reason
    positional = [word for word in args if not word.startswith("-")]
    deletes = any(word.startswith(":") or word in ("--delete", "-d") for word in args)
    if deletes or not positional or positional[0] != "origin":
        return reason
    return None if where.resolve().is_relative_to(PROJECT) else reason
