#!/usr/bin/env python3
"""Codex and Claude Code Stop hook: a delegated worker may end its turn only with a finished deliverable.

Codex ends a turn whenever the model sends a final message, so a worker that meets a
tool error, a hook denial or a failed dry run writes an "INCOMPLETE" report and stops
(observed 2026-12-18, rollouts of the round 8 repair units). This gate reads the
worker's brief from its rollout, finds the report file the brief names and refuses the
stop until that file exists and its last line is a terminal verdict: DONE, PASS, FAIL,
or BLOCKED followed by the named blocker that needs the orchestrator or the owner.
Each refusal sends the model back to work with a reason; the count is capped so a unit
that truly cannot continue still ends, and every decision is logged.

Input: the Stop event on stdin (session_id, transcript_path, cwd,
stop_hook_active, last_assistant_message). Output: ``{}`` to allow the stop, or
``{"decision": "block", "reason": ...}`` to continue.
"""

from __future__ import annotations

import json
import re
import sys
import tempfile
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
STATE_DIR = Path(tempfile.gettempdir()) / "unit-finish-gate-state"
MAX_BLOCKS = 8
MAX_BLOCKS_NO_REPORT = 3
WORKER_MARK = "ROLE: delegated worker"
VERDICT = re.compile(r"^\W*(?:verdict:?\s*)?(done|pass|fail|blocked)\b", re.IGNORECASE)
BLOCKER_KINDS = re.compile(
    r"credential|login|token|permission|access|owner|decision|limit|quota|brief|contradict|approval|hook",
    re.IGNORECASE,
)


def _is_verdict(last: str) -> bool:
    """Return True for DONE, PASS, FAIL or a BLOCKED line that names a real blocker."""
    match = VERDICT.match(last)
    if not match:
        return False
    if match.group(1).lower() != "blocked":
        return True
    # A BLOCKED line must state a blocker: a credential, an owner decision, a limit or a brief conflict
    return bool(BLOCKER_KINDS.search(last[match.end():]))
GIVE_UP = re.compile(
    r"^\W*(incomplete|i did not|i have not|not completed|unfinished)", re.IGNORECASE
)
REPORT_PATHS = (
    re.compile(r"DELIVERABLE\s*:\s*`?(/[^\n`]*?\.(?:md|txt|tsv|json))(?=[\s`(),;]|$)"),
    re.compile(r"DELIVERABLE\s*:[^\n]*?`?([^\s`]+/[^\s`]*\.(?:md|txt|tsv|json))"),
    re.compile(r"DELIVERABLE\s*:\s*`?([^\s`]+\.(?:md|txt|tsv|json))"),
    re.compile(r"REPORT(?: FILE)?(?:\s*\([^)]*\))?\s*:\s*`?([^\s`]+\.(?:md|txt|tsv))"),
)


def _log(decision: str, reason: str, session: str) -> None:
    """Append one hook log line; a failed write never changes the decision."""
    # hook_log lives in the sibling agent-hooks folder, so it is imported lazily by path
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent-hooks"))
        from hook_log import log_invocation

        log_invocation(
            "unit-finish-gate", "Stop", decision, reason[:200], session=session
        )
    except Exception:  # noqa: BLE001, S110 - logging must never change the gate decision
        pass


def _find_rollout(event: dict) -> Path | None:
    """Return the rollout file of this session, from the event or by session id."""
    given = event.get("transcript_path")
    if given and Path(given).is_file():
        return Path(given)
    session = str(event.get("session_id") or "")
    if not session:
        return None
    home = Path.home() / ".codex"
    for folder in ("sessions", "archived_sessions"):
        for path in (home / folder).rglob(f"rollout-*{session}*.jsonl"):
            return path
    # Claude Code keeps one transcript per session under its project folders
    for path in (Path.home() / ".claude" / "projects").glob(f"*/{session}.jsonl"):
        return path
    return None


def _messages(rollout: Path) -> list[tuple[str, str]]:
    """Return (role, text) of every message item in the rollout, in order."""
    found = []
    with rollout.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            payload = row.get("payload") or {}
            if row.get("type") == "response_item" and payload.get("type") == "message":
                text = "".join(
                    part.get("text", "") for part in payload.get("content", [])
                )
                found.append((payload.get("role", ""), text))
            elif row.get("type") == "user":
                # Claude Code transcript: content is a string or a list of text parts
                content = (row.get("message") or {}).get("content", "")
                if isinstance(content, list):
                    content = "".join(
                        part.get("text", "") for part in content if isinstance(part, dict)
                    )
                found.append(("user", str(content)))
    return found


def _report_path(brief: str, cwd: Path) -> Path | None:
    """Return the deliverable path the brief names, resolved against the project."""
    for pattern in REPORT_PATHS:
        match = pattern.search(brief)
        if not match:
            continue
        raw = Path(match.group(1))
        candidates = (
            [raw]
            if raw.is_absolute()
            else [cwd / raw, PROJECT / raw, PROJECT / "tmp" / raw]
        )
        for candidate in candidates:
            if candidate.parent.is_dir():
                return candidate
    return None


def _last_line(path: Path) -> str:
    """Return the last non-empty line of a text file, or an empty string."""
    try:
        lines = [
            line.strip()
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
    except OSError:
        return ""
    return lines[-1] if lines else ""


def _blocks_so_far(session: str) -> int:
    path = STATE_DIR / f"{session}.count"
    try:
        return int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return 0


def _count_block(session: str, count: int) -> None:
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        (STATE_DIR / f"{session}.count").write_text(str(count), encoding="utf-8")
    except OSError:
        pass


def decide(event: dict) -> dict:
    """Return the hook answer for one Stop event."""
    # Only delegated workers are gated; the orchestrator and plain sessions stop freely
    session = str(event.get("session_id") or "unknown")
    rollout = _find_rollout(event)
    if rollout is None:
        return {}
    messages = _messages(rollout)
    # The AGENTS.md block also quotes the mark, so only the orchestrator message counts
    briefs = [
        text
        for role, text in messages
        if role == "user"
        and text.lstrip().startswith("[T3 Code")
        and WORKER_MARK in text
    ]
    if not briefs:
        return {}
    brief = briefs[0]
    final = (event.get("last_assistant_message") or "").strip()
    if not final:
        assistant = [text for role, text in messages if role == "assistant"]
        final = assistant[-1].strip() if assistant else ""
    report = _report_path(brief, Path(event.get("cwd") or PROJECT))
    count = _blocks_so_far(session)
    if report is not None:
        last = _last_line(report) if report.is_file() else ""
        if _is_verdict(last):
            _log("allow", f"report ends with a verdict: {last[:80]}", session)
            return {}
        problem = (
            f"the report file {report} does not exist yet"
            if not report.is_file()
            else f"the last line of {report} is not DONE, PASS, FAIL or BLOCKED: <blocker> (it is: {last[:80]!r})"
        )
        limit = MAX_BLOCKS
    else:
        if not GIVE_UP.match(final):
            return {}
        problem = "your final message reports the task as not done"
        limit = MAX_BLOCKS_NO_REPORT
    if count >= limit:
        _log("allow", f"cap of {limit} continuations reached: {problem}", session)
        return {}
    _count_block(session, count + 1)
    reason = (
        f"Your task is not finished: {problem}. A tool error, hook denial, failed dry run, "
        "assertion or patch rejection is never a reason to stop: read the error, fix the "
        "command or script, retry in this turn. The brief's explicit instructions are your "
        "approval to edit the files it names; never wait for permission it already gave. "
        "Continue with the first unfinished numbered step now. End the turn only when the "
        "deliverable exists and its last line is DONE, PASS, FAIL, or BLOCKED: <named blocker "
        "that needs the orchestrator or the owner>. Anything you could not fix exactly goes "
        f"into the report as a listed item, not into an INCOMPLETE stop. Continuation {count + 1} of {limit}."
    )
    _log("deny", problem, session)
    return {"decision": "block", "reason": reason}


def check_report(path: str) -> int:
    """Orchestrator-side check for providers without a Stop hook: exit 0 on a verdict line."""
    last = _last_line(Path(path))
    verdict = _is_verdict(last)
    sys.stdout.write(f"{'FINISHED' if verdict else 'UNFINISHED'}: {path} last line: {last!r}\n")
    return 0 if verdict else 1


def main() -> int:
    """Read the Stop event, print the answer and always exit 0."""
    # `--check-report <path>` serves the orchestrator when a unit has no Stop hook (GLM agent)
    if len(sys.argv) == 3 and sys.argv[1] == "--check-report":
        return check_report(sys.argv[2])
    # A broken gate must never trap a unit, so every failure allows the stop
    try:
        event = json.load(sys.stdin)
        answer = decide(event) if isinstance(event, dict) else {}
    except Exception as error:  # noqa: BLE001 - a broken gate allows the stop
        _log("error", f"{type(error).__name__}: {error}", "unknown")
        answer = {}
    sys.stdout.write(json.dumps(answer))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
