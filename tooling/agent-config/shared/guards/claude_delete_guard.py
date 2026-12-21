#!/usr/bin/env python3
"""Claude delete guard: deny deletions and discarding moves outside scratch roots.

Plain file writes are allowed. Deletion inside /private/tmp, /tmp or a session scratchpad is
allowed, provided the path is a proper descendant and provable (see delete_guard_paths).
Commands are read by git_guard_shell, so `bash -c`, eval, substitutions, wrappers (command, env,
sudo, xargs), find -exec, here-documents, here-strings and echo-to-shell are followed. Interpreter
code that calls a deleting API is denied. Open: script files and downloaded code (`bash x.sh`,
`curl | bash`), code assembled at run time, and tools this guard does not list.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path.home() / ".claude" / "hooks"))
try:
    import delete_guard_paths as paths
    import git_guard_shell as shell
except ImportError as exc:
    sys.stderr.write(f"delete-guard: parser module is not available: {exc}\n")
    raise SystemExit(2)

DELETE_PROGRAMS = frozenset({"rm", "unlink", "rmdir"})
DISCARD_TARGETS = frozenset({"/dev/null", "/dev/stdout", "/dev/stderr"})
INFO_FLAGS = frozenset({"--help", "--version"})
TRASH = "; use the macOS Trash"
CODE_DELETE = re.compile(
    r"rmtree|rmSync|rmdirSync|unlinkSync|rimraf|removedirs|rm_rf"
    r"|\bos\.(?:remove|unlink|rmdir)|\.(?:rm|rmdir|unlink)\(|\bunlink\s*[(\"'$@]|\brmdir\s*[(\"'$@]"
    r"|File\.delete|FileUtils\.(?:rm|remove)|Dir\.(?:rmdir|delete)"
)
CODE_SHELL_OUT = re.compile(
    r"\b(?:system|popen|subprocess|child_process|spawn\w*|exec\w*|check_call|check_output)\b"
)
CODE_RM_WORD = re.compile(r"\b(?:rm|rmdir|unlink|shred)\b")


def _split(
    words: list[str], short_values: str = "", long_values: frozenset = frozenset()
) -> tuple:
    """Return (operands, option values) of a command, honouring -- and options that take a value."""
    operands: list[str] = []
    values: dict = {}
    literal, pending = False, ""
    for word in words[1:]:
        if pending:
            values[pending], pending = word, ""
        elif literal or not word.startswith("-") or word == "-":
            operands.append(word)
        elif word == "--":
            literal = True
        elif word.startswith("--"):
            name, equals, value = word.partition("=")
            if name in long_values:
                values[name] = value
                pending = "" if equals else name
        elif word[-1] in short_values:
            pending = "-" + word[-1]
    return operands, values


def _problem(raw: str, cwd: str | None, assigns: dict) -> str | None:
    """Return why a path operand may not be deleted, or None."""
    return paths.path_problem(raw, cwd, assigns)


def _first_problem(operands: list[str], cwd: str | None, assigns: dict) -> str | None:
    """Return the first reason any operand may not be deleted."""
    for item in operands:
        problem = _problem(item, cwd, assigns)
        if problem:
            return f"{item!r} {problem}"
    return None


def _delete_reason(
    name: str, words: list[str], run: shell.Run, cwd: str | None, assigns: dict
) -> str | None:
    """Return a denial when rm, unlink or rmdir leaves the scratch roots."""
    operands, _ = _split(words)
    if INFO_FLAGS.intersection(words[1:]):
        return None
    if run.dynamic:
        return (
            f"{name} receives its paths from stdin (xargs) and cannot be checked{TRASH}"
        )
    if not operands:
        return f"{name} without a literal path cannot be checked{TRASH}"
    problem = _first_problem(operands, cwd, assigns)
    return f"{name}: {problem}{TRASH}" if problem else None


def _move_reason(words: list[str], cwd: str | None, assigns: dict) -> str | None:
    """Return a denial when mv discards a path outside the scratch roots."""
    operands, values = _split(words, "t", frozenset({"--target-directory"}))
    target = values.get("-t") or values.get("--target-directory")
    destination = target or (operands[-1] if len(operands) >= 2 else "")
    sources = operands if target else operands[:-1]
    resolved = (
        os.path.realpath(os.path.join(cwd or "/", os.path.expanduser(destination)))
        if destination
        else ""
    )
    if destination not in DISCARD_TARGETS and resolved not in DISCARD_TARGETS:
        return None
    problem = _first_problem(sources, cwd, assigns)
    return f"mv to nowhere: {problem}{TRASH}" if problem else None


def _find_reason(words: list[str], cwd: str | None, assigns: dict) -> str | None:
    """Return a denial for find -delete outside the scratch roots."""
    if "-delete" not in words:
        return None
    problem = _first_problem(shell.find_roots(words), cwd, assigns)
    return f"find -delete: {problem}{TRASH}" if problem else None


def _tool_reason(
    name: str, words: list[str], cwd: str | None, assigns: dict
) -> str | None:
    """Return a denial for rsync --delete, shred and dd of= outside the scratch roots."""
    operands, _ = _split(words)
    if name == "rsync":
        if not any(
            word.startswith("--delete")
            or word in {"--del", "--remove-source-files", "--remove-sent-files"}
            for word in words
        ):
            return None
        remote = [item for item in operands if ":" in item.split("/", 1)[0]]
        problem = (
            f"{remote[0]!r} is remote"
            if remote
            else _first_problem(operands, cwd, assigns)
        )
        return f"rsync --delete: {problem}{TRASH}" if problem else None
    if name == "shred":
        problem = _first_problem(operands, cwd, assigns)
        return f"shred: {problem}{TRASH}" if problem else None
    targets = [
        word[3:]
        for word in words[1:]
        if word.startswith("of=") and word[3:] not in DISCARD_TARGETS
    ]
    problem = _first_problem(targets, cwd, assigns)
    return f"dd: {problem}{TRASH}" if problem else None


def _git_clean_reason(
    call: shell.GitCall, cwd: str | None, assigns: dict
) -> str | None:
    """Return a denial for git clean outside the scratch roots."""
    dry = any(
        arg in {"-n", "--dry-run"}
        or (arg.startswith("-") and not arg.startswith("--") and "n" in arg)
        for arg in call.args
    )
    if call.sub != "clean" or dry:
        return None
    directory = (
        os.path.join(cwd, call.directory)
        if cwd and call.directory
        else call.directory or cwd
    )
    problem = (
        paths.path_problem(directory, cwd, assigns)
        if directory
        else "runs in an unknown directory"
    )
    return f"git clean in {directory!r} {problem}{TRASH}" if problem else None


def _run_reason(run: shell.Run, cwd: str | None, assigns: dict) -> str | None:
    """Return a denial for one executed command, or None."""
    words, name = run.argv, shell.basename(run.argv[0])
    if name in DELETE_PROGRAMS:
        return _delete_reason(name, words, run, cwd, assigns)
    if name == "find":
        return _find_reason(words, cwd, assigns)
    if name == "mv":
        return _move_reason(words, cwd, assigns)
    if name in {"rsync", "shred", "dd"}:
        return _tool_reason(name, words, cwd, assigns)
    call = shell.git_call(words, run.env)
    return _git_clean_reason(call, cwd, assigns) if call else None


def _code_reason(code: str) -> str | None:
    """Return a denial for interpreter code that deletes files."""
    shells_out = CODE_SHELL_OUT.search(code) and CODE_RM_WORD.search(code)
    if CODE_DELETE.search(code) or shells_out:
        return "interpreter code that deletes files cannot be checked; run rm with a literal path under /private/tmp, or use the macOS Trash"
    return None


def _next_cwd(words: list[str], cwd: str | None) -> str | None:
    """Return the working directory after a cd or pushd, or None when it cannot be known."""
    if len(words) < 2 or words[0] not in {"cd", "pushd"}:
        return None if words and words[0] == "popd" else cwd
    target = words[1]
    if cwd is None or target == "-" or "$" in target or "`" in target:
        return None
    return os.path.realpath(os.path.join(cwd, os.path.expanduser(target)))


def _record_assignments(words: list[str], assigns: dict) -> bool:
    """Record standalone NAME=value or export NAME=value words; return True when the command was one."""
    peeled = shell.peel(words)
    if peeled.argv and shell.basename(peeled.argv[0]) in {
        "export",
        "declare",
        "local",
        "readonly",
    }:
        for word in peeled.argv[1:]:
            key, equals, value = word.partition("=")
            if equals:
                assigns[key] = value
        return True
    if not peeled.argv and peeled.env:
        assigns.update(peeled.env)
        return True
    return False


def decide(command: str, cwd: str | None, depth: int = 0) -> str | None:
    """Return a denial for a delete or discarding move, or None."""
    if depth > shell.MAX_DEPTH:
        return "command nested too deeply to check" + TRASH
    try:
        stripped, shell_bodies, code_bodies = shell.split_heredocs(command)
    except ValueError:
        # A shift operator is not a here-document: judge the command as written.
        stripped, shell_bodies, code_bodies = command, [], []
    for text in [*shell.substitutions(stripped), *shell_bodies]:
        reason = decide(text, cwd, depth + 1)
        if reason:
            return reason
    for code in code_bodies:
        reason = _code_reason(code)
        if reason:
            return reason
    return _decide_segments(stripped, cwd, depth)


def _decide_segments(command: str, cwd: str | None, depth: int) -> str | None:
    """Judge each simple command of a command with its here-document bodies already removed."""
    assigns: dict = {}
    for simple in shell.segments(command):
        if _record_assignments(simple.words, assigns):
            continue
        cwd = _next_cwd(simple.words, cwd)
        found = shell.expand(simple)
        if found.opaque:
            return (
                "the command text comes from an expansion the guard cannot read" + TRASH
            )
        reasons = [decide(text, cwd, depth + 1) for text in found.commands]
        reasons += [_code_reason(code) for code in found.code]
        reasons += [_run_reason(run, cwd, assigns) for run in found.argvs]
        reason = next((item for item in reasons if item), None)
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
