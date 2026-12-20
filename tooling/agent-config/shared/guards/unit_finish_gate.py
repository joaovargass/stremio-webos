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

import hashlib
import importlib.util
import json
import os
import re
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))  # noqa: E402
sys.path.insert(0, str(_HERE.parent / "agent-hooks"))  # noqa: E402

SESSION_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
MAX_BLOCKS = 8
MAX_BLOCKS_NO_REPORT = 3
WORKER_MARK = "ROLE: delegated worker"
VERDICT = re.compile(
    r"^\W*(?:verdict:?\s*)?(done|pass|fail|blocked)\b(?!\?|\s+(?:but|except|although|however)\b)",
    re.IGNORECASE,
)
BLOCKER_KINDS = re.compile(
    r"credential|login|token|permission|access|owner|decision|limit|quota|brief|contradict|approval",
    re.IGNORECASE,
)
EARLY_STOP = re.compile(
    r"^\W*BLOCKED:.*(context[ -]budget|orçamento de contexto|out of context|incomplet|não conclu"
    r"|nao conclu|not (?:yet )?(?:complete|finished|done)|unfinished|pendente)",
    re.IGNORECASE,
)
CONTEXT_STOP_FLOOR = 0.5
GIVE_UP = re.compile(
    r"^\W*(incomplete|i did not|i have not|not completed|unfinished)", re.IGNORECASE
)
REPORT_PATHS = (
    re.compile(r"DELIVERABLE\s*:\s*`?(/[^\n`]*?\.(?:md|txt|tsv|json))(?=[\s`(),;]|$)"),
    re.compile(r"DELIVERABLE\s*:[^\n]*?`?([^\s`]+/[^\s`]*\.(?:md|txt|tsv|json))"),
    re.compile(r"DELIVERABLE\s*:\s*`?([^\s`]+\.(?:md|txt|tsv|json))"),
    re.compile(r"REPORT(?: FILE)?(?:\s*\([^)]*\))?\s*:\s*`?([^\s`]+\.(?:md|txt|tsv))"),
)
REPORT_TAIL_BYTES = 65536
_HOOK_LOG = None


def _resolve_project() -> Path:
    """Return the lg-tv root from an override, AGENTS.md, or the install depth."""
    override = os.environ.get("UNIT_FINISH_GATE_PROJECT")
    if override:
        return Path(override)
    for parent in Path(__file__).resolve().parents:
        if (parent / "AGENTS.md").is_file() and (parent / "tmp" / "stremio-webos25").is_dir():
            return parent
    return Path(__file__).resolve().parents[4]


PROJECT = _resolve_project()
TASK_ROOT = Path(os.environ.get("UNIT_FINISH_GATE_TASK_ROOT") or (PROJECT / "tmp" / "stremio-webos25"))
STATE_DIR = Path(
    os.environ["UNIT_FINISH_GATE_STATE"]
    if os.environ.get("UNIT_FINISH_GATE_TEST") == "1" and os.environ.get("UNIT_FINISH_GATE_STATE")
    else str(Path(tempfile.gettempdir()) / "unit-finish-gate-state")
)


def _is_verdict(last: str) -> bool:
    """Return True for DONE, PASS, FAIL or a BLOCKED line that names a real blocker."""
    match = VERDICT.match(last)
    if not match:
        return False
    if match.group(1).lower() != "blocked":
        return True
    return bool(BLOCKER_KINDS.search(last[match.end():]))


def _hook_log():
    """Load hook_log once by explicit path so python -I keeps the sibling module."""
    global _HOOK_LOG
    if _HOOK_LOG is not None:
        return _HOOK_LOG
    path = _HERE.parent / "agent-hooks" / "hook_log.py"
    spec = importlib.util.spec_from_file_location("hook_log", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _HOOK_LOG = module
    return module


def _log(decision: str, reason: str, session: str) -> None:
    """Append one hook log line; a failed write never changes the decision."""
    try:
        _hook_log().log_invocation("unit-finish-gate", "Stop", decision, reason[:200], session=session)
    except Exception:  # noqa: BLE001, S110 - logging must never change the gate decision
        pass


def _inside(path: Path, root: Path) -> bool:
    """Return whether path resolves inside root."""
    try:
        path.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return False
    return True


def _find_rollout(event: dict) -> Path | None:
    """Return the rollout file of this session, from the event or by session id."""
    given = event.get("transcript_path")
    if given and Path(given).is_file():
        return Path(given)
    session = str(event.get("session_id") or "")
    if not SESSION_RE.match(session):
        return None
    home = Path.home() / ".codex"
    matches = [
        path
        for folder in ("sessions", "archived_sessions")
        for path in (home / folder).rglob(f"rollout-*{session}*.jsonl")
        if _inside(path, home)
    ]
    if matches:
        return max(matches, key=lambda path: path.stat().st_mtime)
    claude = Path.home() / ".claude" / "projects"
    matches = [path for path in claude.glob(f"*/{session}.jsonl") if _inside(path, claude)]
    return max(matches, key=lambda path: path.stat().st_mtime) if matches else None


def _messages(rollout: Path) -> list[tuple[str, str]]:
    """Return (role, text) of every message item in the rollout, in order."""
    found = []
    with rollout.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict):
                continue
            payload = row.get("payload")
            if not isinstance(payload, dict):
                continue
            if row.get("type") == "response_item" and payload.get("type") == "message":
                content = payload.get("content", [])
                if not isinstance(content, list):
                    continue
                text = "".join(part.get("text", "") for part in content if isinstance(part, dict))
                found.append((payload.get("role", ""), text))
            elif row.get("type") == "user":
                message = row.get("message")
                if not isinstance(message, dict):
                    continue
                content = message.get("content", "")
                if isinstance(content, list):
                    content = "".join(
                        part.get("text", "") for part in content if isinstance(part, dict)
                    )
                found.append(("user", str(content)))
    return found


def _contained_path(path: Path) -> Path | None:
    """Return the resolved path when it stays inside PROJECT or TASK_ROOT."""
    # Resolve first so a symlink inside the project cannot point at a credentials file.
    try:
        resolved = path.resolve()
    except OSError:
        return None
    if _inside(resolved, PROJECT) or _inside(resolved, TASK_ROOT):
        return resolved
    return None


def _report_path(brief: str, cwd: Path) -> Path | None:
    """Return the deliverable path the brief names, when it stays in the project."""
    for pattern in REPORT_PATHS:
        match = pattern.search(brief)
        if not match:
            continue
        raw = Path(match.group(1))
        candidates = [raw] if raw.is_absolute() else [TASK_ROOT / raw, cwd / raw, PROJECT / raw]
        contained = [item for item in (_contained_path(path) for path in candidates) if item]
        existing = [item for item in contained if item.is_file()]
        with_parent = [item for item in contained if item.parent.is_dir()]
        picked = existing or with_parent or contained
        if picked:
            return picked[0]
    return None


def _last_line(path: Path) -> str:
    """Return the last non-empty line of a text file, reading at most the tail."""
    # Only the tail is needed for the verdict line; a huge file must not be loaded whole.
    try:
        with path.open("rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - REPORT_TAIL_BYTES))
            data = handle.read().decode("utf-8", errors="replace")
    except (OSError, UnicodeDecodeError):
        return ""
    lines = [line.strip() for line in data.splitlines() if line.strip()]
    return lines[-1] if lines else ""


def _context_use(rollout: Path) -> float | None:
    """Return the share of the context window the last turn used, or None when unknown."""
    share = None
    with rollout.open(encoding="utf-8") as stream:
        for line in stream:
            if "token_count" not in line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict):
                continue
            payload = row.get("payload")
            info = payload.get("info") if isinstance(payload, dict) else None
            if not isinstance(info, dict):
                continue
            usage = info.get("last_token_usage")
            if not isinstance(usage, dict):
                continue
            used = usage.get("total_tokens")
            window = info.get("model_context_window")
            if used and window:
                share = used / window
    return share


def _early_context_stop(final: str, last: str, rollout: Path) -> str:
    """Return a refusal reason when a worker stops as blocked far below its context limit."""
    final_last = next((ln for ln in reversed(final.splitlines()) if ln.strip()), "")
    early_line = next((line for line in (last, final_last) if EARLY_STOP.search(line)), "")
    if _is_verdict(early_line) and BLOCKER_KINDS.search(early_line.partition(":")[2]):
        early_line = ""
    if not early_line:
        return ""
    share = _context_use(rollout)
    if share is None or share >= CONTEXT_STOP_FLOOR:
        return ""
    return (
        f"you stopped early (context budget or unfinished work) but your context is only {share:.0%} used "
        f"(the stop is allowed from {CONTEXT_STOP_FLOOR:.0%}); the budget in the brief is a ceiling, "
        "not a target. Save your notes and continue with the next unfinished step now"
    )


def _count_path(session: str) -> Path:
    """Return the continuation-count file for one session inside the state directory."""
    key = re.sub(r"[^A-Za-z0-9_-]", "", session)[:100] or "unknown"
    return STATE_DIR / f"{key}.count"


def _brief_key(brief: str) -> str:
    """Return a short fingerprint of the current worker brief."""
    return hashlib.sha256(brief.encode("utf-8")).hexdigest()[:16]


def _blocks_so_far(session: str, brief: str) -> int:
    """Return the continuation count for this session and brief; a new brief starts at 0."""
    path = _count_path(session)
    expected = _brief_key(brief)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0
    if isinstance(raw, int):
        return 0
    if not isinstance(raw, dict) or raw.get("brief") != expected:
        return 0
    count = raw.get("count")
    return count if isinstance(count, int) and count >= 0 else 0


def _write_blocks(session: str, brief: str, count: int) -> bool:
    """Persist the continuation count atomically; False when the state folder cannot be written."""
    path = _count_path(session)
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"count": count, "brief": _brief_key(brief)})
        fd, tmp = tempfile.mkstemp(prefix=path.name, dir=str(STATE_DIR))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.replace(tmp, path)
        except OSError:
            Path(tmp).unlink(missing_ok=True)
            raise
    except OSError:
        return False
    return True


def _pick_problem(final: str, last: str, report: Path | None, rollout: Path) -> tuple[str, int] | None:
    """Return the refusal reason and its continuation cap, or None when the stop is allowed."""
    early = _early_context_stop(final, last, rollout)
    if early:
        return early, MAX_BLOCKS
    if report is None:
        return ("your final message reports the task as not done", MAX_BLOCKS_NO_REPORT) if GIVE_UP.match(final) else None
    if _is_verdict(last):
        return None
    if not report.is_file():
        return f"the report file {report} does not exist yet", MAX_BLOCKS
    return f"the last line of {report} is not DONE, PASS, FAIL or BLOCKED: <blocker> (it is: {last[:80]!r})", MAX_BLOCKS


def decide(event: dict) -> dict:
    """Return the hook answer for one Stop event."""
    session = str(event.get("session_id") or "unknown")
    rollout = _find_rollout(event)
    if rollout is None:
        return {}
    messages = _messages(rollout)
    briefs = [
        text
        for role, text in messages
        if role == "user" and text.lstrip().startswith("[T3 Code") and WORKER_MARK in text
    ]
    if not briefs:
        return {}
    brief = briefs[-1]
    final = (event.get("last_assistant_message") or "").strip()
    if not final:
        assistant = [text for role, text in messages if role == "assistant"]
        final = assistant[-1].strip() if assistant else ""
    report = _report_path(brief, Path(event.get("cwd") or PROJECT))
    count = _blocks_so_far(session, brief)
    last = _last_line(report) if report is not None and report.is_file() else ""
    picked = _pick_problem(final, last, report, rollout)
    if picked is None:
        _write_blocks(session, brief, 0)
        _log("allow", f"stop allowed: {last[:80] or final[-80:]}", session)
        return {}
    problem, limit = picked
    if count >= limit or not _write_blocks(session, brief, count + 1):
        _write_blocks(session, brief, 0)
        _log("allow", f"cap of {limit} continuations reached or not countable: {problem}", session)
        return {}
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
    """Return 0 for a finished report and 1 when its last line is unfinished."""
    last = _last_line(Path(path))
    verdict = _is_verdict(last)
    sys.stdout.write(f"{'FINISHED' if verdict else 'UNFINISHED'}: {path} last line: {last!r}\n")
    return 0 if verdict else 1


def main() -> int:
    """Read a Stop event; --check-report exits 1 for an unfinished report."""
    if len(sys.argv) == 3 and sys.argv[1] == "--check-report":
        return check_report(sys.argv[2])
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
