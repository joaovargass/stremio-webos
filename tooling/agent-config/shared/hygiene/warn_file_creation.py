"""Warn (never block) when an agent creates a file or folder in a place the owner objected to.

Claude Code PreToolUse hook for Write and Bash. Reads the hook JSON from stdin and, when a rule
matches, prints a JSON answer that adds a heads-up to the agent context. Always exits 0.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
ROOT_ALLOWED = {
    ".claude",
    ".codex",
    ".cursor",
    ".opencode",
    "AGENTS.md",
    "stremio-webos",
    "tmp",
    "wt",
}
REMINDER = (
    "Creation heads-up: record what, where, when, how and why in the creation register "
    "(tmp/stremio-webos25/harness/creation-register.md), or with "
    "tmp/stremio-webos25/tools/hygiene/register_path.py; scratch work belongs in the session "
    "scratchpad; edit an existing script instead of adding a variant; a folder must hold a file, "
    "never stay empty; delete what you no longer use."
)
SCRATCH_SUFFIXES = {".py", ".sh", ".mjs", ".js", ".cjs", ".md", ".tsv", ".json"}
VARIANT = re.compile(r"(_v\d+|_fix\d*|_new|_old|_tmp|_copy|_final)$")
MKDIR = re.compile(r"\bmkdir\b")
FOLDER_ONLY = re.compile(r"\bmkdir\b(?:(?!&&|;|\||\btouch\b|>).)*$")


def _scratch_warning(path: Path) -> str | None:
    """Return a warning for a new script or document in system temp, skipping the session scratchpad."""
    text = str(path)
    if "/scratchpad/" in text:
        return None
    if path.suffix not in SCRATCH_SUFFIXES or not text.startswith("/private/tmp/"):
        return None
    if VARIANT.search(path.stem):
        return f"{path.name} looks like a variant of an earlier file; edit that file in place"
    return (
        f"{path.name} is a new scratch file; register a project-relative path with "
        "tmp/stremio-webos25/tools/hygiene/register_path.py --scratch"
    )


def _path_warning(raw: str) -> str | None:
    """Return a warning for a file path about to be created, or None."""
    path = Path(raw)
    if not path.is_absolute() or path.exists():
        return None
    if PROJECT not in path.parents:
        return _scratch_warning(path)
    parts = path.relative_to(PROJECT).parts
    first = parts[0]
    # Anything whose top-level name is not on the fixed root list is a stray
    if first not in ROOT_ALLOWED:
        return f"{first} is created in the project root, which has a fixed layout"
    if first == "tmp" and parts[1:2] != ("stremio-webos25",):
        return "tmp holds only the stremio-webos25 folder; use its fixed layout"
    if first == "wt":
        return "wt holds git worktrees only, purged after merge and validation; no loose files"
    return None


def _bash_warning(command: str) -> str | None:
    """Return a warning when a command creates a folder with nothing in it."""
    if MKDIR.search(command) and FOLDER_ONLY.search(command):
        return "mkdir without a file in the same step leaves an empty folder"
    return None


def main() -> int:
    """Read the hook input and print an additional-context answer when a rule matches."""
    try:
        event = json.load(sys.stdin)
    except json.JSONDecodeError:
        return 0
    if not isinstance(event, dict):
        return 0
    tool_input = event.get("tool_input", {})
    if not isinstance(tool_input, dict):
        return 0
    # Write carries file_path, Bash carries command; non-strings are ignored so the hook stays exit 0
    file_path = tool_input.get("file_path")
    command = tool_input.get("command")
    found = None
    if isinstance(file_path, str):
        found = _path_warning(file_path)
    if not found and isinstance(command, str):
        found = _bash_warning(command)
    if found:
        context = f"{found}. {REMINDER}"
        answer = {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "additionalContext": context,
            }
        }
        sys.stdout.write(json.dumps(answer))
    return 0


if __name__ == "__main__":
    sys.exit(main())
