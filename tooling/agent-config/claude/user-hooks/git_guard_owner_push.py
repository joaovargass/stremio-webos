"""Exception of the git guard: the principal chat of the lg-tv project may push to its main.

Owner order 2026-12-21. Only a plain push to origin from a repository inside the project is
allowed. Delegated units and native subagents, other projects, the upstream remote, forced
pushes and branch deletion stay denied.

The caller counts as the principal chat only on positive evidence, and anything unclear is a
worker: the hook event names no subagent (agent_id), the transcript is readable, its user
turns are not sidechain turns, and no user turn among the first ones carries a delegation
marker anywhere in its text (the ROLE line of a brief or the T3 header of a message sent by
another agent). A missing or unreadable transcript is never the principal.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

PROJECT = Path("__LG_TV_HOME__/Desktop/Agents General/10-2026/lg-tv")
WORKER_MARKERS = re.compile(
    r"^[ \t>*_`-]*ROLE: delegated worker\b|\[T3 Code:[^\]\n]*sent this message, not the user",
    re.MULTILINE | re.IGNORECASE,
)
SUBAGENT_FIELDS = ("agent_id", "agent_type", "subagent_type", "parent_session_id")
USER_TURNS = 40
MAX_LINES = 2000
VALUE_OPTIONS = ("--repo", "--receive-pack", "--exec", "-o", "--push-option")
_state = {"principal": False}


def _text_of(content: object) -> str:
    """Return the text of one transcript message content."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(part.get("text", "") for part in content if isinstance(part, dict))


def user_turns(transcript: Path) -> list | None:
    """Return the first user rows of a transcript as (row, text) pairs, or None when unreadable."""
    turns: list = []
    try:
        with transcript.open(encoding="utf-8") as handle:
            for _ in range(MAX_LINES):
                line = handle.readline()
                if not line or len(turns) >= USER_TURNS:
                    break
                row = json.loads(line)
                if isinstance(row, dict) and row.get("type") == "user":
                    message = row.get("message")
                    turns.append(
                        (
                            row,
                            _text_of(
                                message.get("content")
                                if isinstance(message, dict)
                                else None
                            ),
                        )
                    )
    except (OSError, ValueError, AttributeError):
        return None
    return turns


def is_principal(event: dict) -> bool:
    """Return True only on positive evidence that the hook event comes from a principal chat."""
    if any(event.get(field) for field in SUBAGENT_FIELDS):
        return False
    path = event.get("transcript_path")
    turns = user_turns(Path(path)) if isinstance(path, str) and path else None
    if not turns or not turns[0][1].strip():
        return False
    return all(
        row.get("isSidechain") is not True and not WORKER_MARKERS.search(text)
        for row, text in turns
    )


def bind(event: dict) -> None:
    """Record whether this hook event comes from a principal chat; unknown means no."""
    _state["principal"] = is_principal(event)


def direct_reason(where: Path | None, args: list[str], reason: str) -> str | None:
    """Return None when the owner order allows this direct push, else the denial reason."""
    if not _state["principal"] or where is None:
        return reason
    if any(word.split("=", 1)[0] in VALUE_OPTIONS for word in args):
        return reason
    positional = [word for word in args if not word.startswith("-")]
    deletes = any(word.startswith(":") or word in ("--delete", "-d") for word in args)
    if deletes or not positional or positional[0] != "origin":
        return reason
    return None if where.resolve().is_relative_to(PROJECT) else reason
