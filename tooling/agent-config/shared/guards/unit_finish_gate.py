#!/usr/bin/env python3
"""Stop hook for Codex, Claude Code and Cursor: a delegated worker may stop only with a finished deliverable.

The gate reads the launch brief from the host transcript and refuses the stop until the named
report's last line is DONE, PASS, FAIL, or BLOCKED with a named blocker. Continuations are capped.
Claude and Codex receive decision/reason; Cursor receives followup_message. The finish rules are
the same for every host.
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
# Host wrappers come before the T3 header; a header further down than this is a quoted brief.
# Only blocks that open the message are wrappers; the same tags quoted later are content.
HOST_WRAPPERS = re.compile(r"\A(?:\s*(?:<user_(?:query|request)>|<([\w-]+)[^>]*>.*?</\1>))+", re.DOTALL)
HEADER_LINES = 3
BLOCKER_KINDS = re.compile(
    r"credential|login|token|permission|access|owner|decision|limit|quota|brief|contradict|approval|offline|unreachable|network|does not answer|absent|time[sd]? ?out|reserved",
    re.IGNORECASE,
)
EARLY_STOP = re.compile(
    r"^\W*BLOCKED:.*(context[ -]budget|orçamento de contexto|out of context|incomplet|não conclu"
    r"|nao conclu|not (?:yet )?(?:complete|finished|done)|unfinished|pendente|context (?:limit|window)"
    r"|token budget|limite de contexto)",
    re.IGNORECASE,
)
CONTEXT_STOP_FLOOR = 0.5
CONTEXT_CLAIM = re.compile(r"context|contexto|budget|orçamento", re.IGNORECASE)
OWNER_SIDE = re.compile(
    r"owner|credential|login|permission|approval|dono|senha|credencial|aprovação", re.IGNORECASE
)
UNFINISHED = re.compile(
    r"não conclu|não (?:foi|foram) conclu|não executei|ainda não|ainda faltam|continuam pendentes|vou retomar|remains? outstanding"
    r"|did not (?:complete|finish|run)|have not (?:completed|finished)|not yet (?:complete|finished|done)|will resume"
    r"|i (?:could not|was unable to) (?:complete|finish)|não terminei|não finalizei|não implementei|^\W*unfinished:(?!\s*\S+\.(?:md|txt|tsv))",
    re.IGNORECASE | re.MULTILINE,
)
EXTERNAL_BLOCKER = re.compile(
    r"credential|login|token|permission|quota|limit|approval|owner|credencial|senha|permissão|aprovação|limite|\bdono\b",
    re.IGNORECASE,
)
GIVE_UP = re.compile(
    r"^\W*(incomplete|i did not|i have not|not completed|unfinished)", re.IGNORECASE
)
REPORT_PATHS = (
    re.compile(r"DELIVERABLE\s*:\s*`?(/[^\n`]*?\.(?:md|txt|tsv|json))(?=[\s`(),;]|$)"),
    re.compile(r"DELIVERABLE\s*:[^\n]*?`?([^\s`]+/[^\s`]*\.(?:md|txt|tsv|json))"),
    re.compile(r"DELIVERABLE\s*:\s*`?([^/`\s]+\.(?:md|txt|tsv|json))"),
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
TASK_ROOT = Path(
    os.environ.get("UNIT_FINISH_GATE_TASK_ROOT") or (PROJECT / "tmp" / "stremio-webos25")
)
STATE_DIR = Path(
    (
        os.environ.get("UNIT_FINISH_GATE_STATE")
        if os.environ.get("UNIT_FINISH_GATE_TEST") == "1"
        else None
    )
    or (Path(tempfile.gettempdir()) / "unit-finish-gate-state")
)


def _is_verdict(last: str) -> bool:
    """Return True for DONE, PASS, FAIL or a BLOCKED line that names a real blocker."""
    match = VERDICT.match(last)
    if not match:
        return False
    if match.group(1).lower() != "blocked":
        return True
    return bool(BLOCKER_KINDS.search(last[match.end() :]))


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
        _hook_log().log_invocation(
            "unit-finish-gate", "Stop", decision, reason[:200], session=session
        )
    except Exception:  # noqa: BLE001, S110 - logging must never change the gate decision
        pass


def _skip(session: str, reason: str) -> dict:
    """Record a skip and allow the stop."""
    _log("skip", reason, session)
    return {}


def _cursor_event(event: dict) -> bool:
    """Return True when stdin is a Cursor stop payload."""
    # Official Cursor fields: cursor_version on every hook, stop-specific loop_count.
    if event.get("cursor_version"):
        return True
    if event.get("hook_event_name") == "stop":
        return True
    return "conversation_id" in event and "loop_count" in event


def _session(event: dict) -> str:
    """Return the host session id (Claude/Codex session_id, Cursor conversation_id)."""
    # Cursor sessionStart documents session_id as the same value as conversation_id.
    return str(event.get("session_id") or event.get("conversation_id") or "unknown")


def _event_cwd(event: dict) -> Path:
    """Return the working folder from cwd, Cursor workspace_roots, or the project."""
    # Cursor stop stdin has workspace_roots, not cwd; CURSOR_PROJECT_DIR is the env fallback.
    cwd = event.get("cwd")
    if isinstance(cwd, str) and cwd:
        return Path(cwd)
    roots = event.get("workspace_roots")
    if isinstance(roots, list) and roots and isinstance(roots[0], str) and roots[0]:
        return Path(roots[0])
    env = os.environ.get("CURSOR_PROJECT_DIR")
    return Path(env) if env else PROJECT


def _refuse(event: dict, reason: str) -> dict:
    """Return the host Stop/stop answer that continues an unfinished unit."""
    # Cursor consumes followup_message; Claude and Codex consume decision/reason.
    if _cursor_event(event):
        return {"followup_message": reason}
    return {"decision": "block", "reason": reason}


def _content_text(content: object) -> str:
    """Flatten a transcript content field to text."""
    # Cursor parts are {type: text, text}; tool_use parts have no text and are skipped.
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "".join(part.get("text", "") for part in content if isinstance(part, dict))


def _row_message(row: dict) -> tuple[str, str] | None:
    """Return (role, text) from one Codex, Claude or Cursor transcript row."""
    # Cursor rows are {role, message.content}; they have no type field.
    payload = row.get("payload")
    payload = payload if isinstance(payload, dict) else {}
    if row.get("type") == "response_item" and payload.get("type") == "message":
        return str(payload.get("role") or ""), _content_text(payload.get("content", []))
    role = row.get("type") if row.get("type") in ("user", "assistant") else row.get("role")
    if role not in ("user", "assistant"):
        return None
    message = row.get("message")
    message = message if isinstance(message, dict) else row
    return str(role), _content_text(message.get("content", ""))


def _inside(path: Path, root: Path) -> bool:
    """Return whether path resolves inside root."""
    try:
        path.resolve().relative_to(root.resolve())
    except (OSError, ValueError):
        return False
    return True


def _transcript_given(event: dict) -> Path | None:
    """Return a transcript path from the event or CURSOR_TRANSCRIPT_PATH, if it exists."""
    # Official Cursor common schema includes transcript_path; the env var is the documented fallback.
    for raw in (event.get("transcript_path"), os.environ.get("CURSOR_TRANSCRIPT_PATH")):
        if isinstance(raw, str) and raw and Path(raw).is_file():
            return Path(raw)
    return None


def _cursor_transcript(session: str) -> Path | None:
    """Return the newest Cursor agent transcript named by conversation id."""
    # Live files are ~/.cursor/projects/<id>/agent-transcripts/agent-<uuid>/agent-<uuid>.jsonl.
    cursor = Path.home() / ".cursor" / "projects"
    name = session if session.startswith("agent-") else f"agent-{session}"
    matches = [
        path
        for path in cursor.glob(f"*/agent-transcripts/{name}/{name}.jsonl")
        if _inside(path, cursor)
    ]
    return max(matches, key=lambda path: path.stat().st_mtime) if matches else None


def _find_rollout(event: dict) -> Path | None:
    """Return the rollout file of this session, from the event or by session id."""
    given = _transcript_given(event)
    if given is not None:
        return given
    session = str(event.get("session_id") or event.get("conversation_id") or "")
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
    if matches:
        return max(matches, key=lambda path: path.stat().st_mtime)
    return _cursor_transcript(session)


def _messages(rollout: Path) -> list[tuple[str, str]]:
    """Return (role, text) of every message item in the rollout, in order."""
    # One parser covers Codex response_item rows, Claude type rows and Cursor role rows.
    found = []
    with rollout.open(encoding="utf-8") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(row, dict):
                continue
            item = _row_message(row)
            if item is not None:
                found.append(item)
    return found


def _deliverable(brief: str, cwd: Path) -> tuple[Path | None, str]:
    """Return (path, '') or (None, reason) when named but rejected, or (None, '') if unnamed."""
    # A named path that fails containment is a rejection; later patterns must not pick a sibling file.
    for pattern in REPORT_PATHS:
        match = pattern.search(brief)
        if not match:
            continue
        raw = Path(match.group(1))
        # Briefs define T as the task folder.
        if raw.parts[:1] == ("T",):
            raw = TASK_ROOT.joinpath(*raw.parts[1:])
        candidates = [raw] if raw.is_absolute() else [TASK_ROOT / raw, cwd / raw, PROJECT / raw]
        contained = []
        for path in candidates:
            try:
                resolved = path.resolve()
            except OSError:
                continue
            if _inside(resolved, PROJECT) or _inside(resolved, TASK_ROOT):
                contained.append(resolved)
        if not contained:
            return None, "the deliverable path is outside the project"
        existing = [item for item in contained if item.is_file()]
        with_parent = [item for item in contained if item.parent.is_dir()]
        return (existing or with_parent or contained)[0], ""
    return None, ""


def _launch_briefs(messages: list[tuple[str, str]]) -> list[str]:
    """Return T3 user messages whose launch body carries the worker role marker."""
    found = []
    for role, text in messages:
        if role != "user":
            continue
        unwrapped = HOST_WRAPPERS.sub("", text.lstrip("\ufeff"))
        body = [ln.strip() for ln in unwrapped.splitlines() if ln.strip()]
        # Only the three lines after the header may carry the role.
        for index, line in enumerate(body[:HEADER_LINES]):
            if not line.startswith("[T3 Code"):
                continue
            if any(item.startswith(WORKER_MARK) for item in body[index + 1 : index + 4]):
                found.append(text)
                break
    return found


def _select_brief(briefs: list[str], cwd: Path) -> tuple[str, Path | None, str]:
    """Return the latest launch brief with a contained report, else the latest rejection."""
    # A later steering brief without a contained report must not turn the finish gate off.
    brief, rejected = briefs[-1], ""
    for text in reversed(briefs):
        path, error = _deliverable(text, cwd)
        if path is not None:
            return text, path, ""
        if error and not rejected:
            brief, rejected = text, error
    return brief, None, rejected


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
    cause = early_line.partition(":")[2]
    outside_cause = OWNER_SIDE.search(cause) or (
        BLOCKER_KINDS.search(cause) and not CONTEXT_CLAIM.search(cause)
    )
    if _is_verdict(early_line) and outside_cause:
        early_line = ""
    # A unit that says its own work is not done, with no outside blocker, has not earned a verdict.
    verdict = VERDICT.match(final_last) or VERDICT.match(final)
    # Only the closing lines and the report verdict can name the blocker; a word deep in the text cannot.
    closing = [ln for ln in final.splitlines() if ln.strip()][-3:]
    named_lines = [ln for ln in final.splitlines() if ln.lstrip().upper().startswith("BLOCKED:")]
    outside = EXTERNAL_BLOCKER.search("\n".join(closing + named_lines + [last]))
    gave_up = bool(UNFINISHED.search(final)) and not outside
    # A bare blocked verdict names nothing, whatever words the rest of the report uses.
    bare = not final_last.partition(":")[2].strip()
    unnamed = bool(verdict) and verdict.group(1).lower() == "blocked" and not outside and bare
    if not (
        early_line
        or unnamed
        or (gave_up and (verdict is None or verdict.group(1).lower() in ("fail", "blocked")))
    ):
        return ""
    share = _context_use(rollout)
    if share is None and unnamed and not early_line:
        return "your final line says BLOCKED but names no blocker; name it or continue the task"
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


def _pick_problem(
    final: str, last: str, named: tuple[Path | None, str], rollout: Path
) -> tuple[str, int] | None:
    """Return the refusal reason and its continuation cap, or None when the stop is allowed."""
    report, rejected = named
    # A rejected deliverable keeps the gate closed instead of treating the report as unnamed.
    early = _early_context_stop(final, last, rollout)
    if early:
        return early, MAX_BLOCKS
    if rejected:
        return rejected, MAX_BLOCKS
    if report is None:
        return (
            ("your final message reports the task as not done", MAX_BLOCKS_NO_REPORT)
            if GIVE_UP.match(final)
            else None
        )
    if _is_verdict(last):
        return None
    if not report.is_file():
        return f"the report file {report} does not exist yet", MAX_BLOCKS
    return (
        f"the last line of {report} is not DONE, PASS, FAIL or BLOCKED: <blocker> (it is: {last[:80]!r})",
        MAX_BLOCKS,
    )


def decide(event: dict) -> dict:
    """Return the hook answer for one Stop event."""
    session = _session(event)
    if _cursor_event(event) and event.get("status") == "aborted":
        return _skip(session, "cursor stop aborted")
    rollout = _find_rollout(event)
    if rollout is None:
        return _skip(session, "no rollout for this session")
    messages = _messages(rollout)
    briefs = _launch_briefs(messages)
    if not briefs:
        return _skip(session, "no delegated brief in this session")
    brief, report, rejected = _select_brief(briefs, _event_cwd(event))
    final = (event.get("last_assistant_message") or "").strip()
    if not final:
        assistant = [text for role, text in messages if role == "assistant" and text.strip()]
        final = assistant[-1].strip() if assistant else ""
    count = _blocks_so_far(session, brief)
    loop = event.get("loop_count")
    if isinstance(loop, int) and loop > count:
        count = loop
    last = _last_line(report) if report is not None and report.is_file() else ""
    picked = _pick_problem(final, last, (report, rejected), rollout)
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
    return _refuse(event, reason)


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
