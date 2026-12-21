#!/usr/bin/env python3
"""Report ended delegated children that failed the shared unit finish rules."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import subagent_cap_state as state
import unit_finish_gate as finish

TAIL_LINES = 3
RESOLUTIONS = HERE / "dead-unit-resolutions.tsv"
# Cancelled, interrupted and killed children were stopped on purpose; they are relaunched, not pinged.
ENDED_STATUSES = ("completed", "errored", "failed")
NOTHING_BLOCKED = re.compile(r"blocked\W*:\s*(?:none|nothing|nada|nenhum)", re.IGNORECASE)


def classify(
    final: str | None, tool_actions: int, provider_error: bool = False, report_done: bool = False
) -> str | None:
    """Return a concise dead-unit reason, or None for a healthy completion."""
    if provider_error:
        return "provider error"
    if tool_actions == 0:
        return "no tool actions"
    if report_done:
        return None
    if not final:
        return "no final verdict"
    lines = final.splitlines()
    # Status reports end with "blocked: none" after the verdict or instead of it.
    quiet = [line for line in lines if not NOTHING_BLOCKED.search(line)]
    verdict = next((line for line in reversed(quiet) if finish.VERDICT.match(line)), "")
    if not verdict:
        return None if len(quiet) < len(lines) else "no final DONE/PASS/FAIL/BLOCKED verdict"
    # A context-budget claim is not an outside blocker, whatever other words it carries.
    early = verdict.strip(" *_`").upper().startswith("BLOCKED") and "context" in verdict.lower()
    if early or not finish._is_verdict(verdict):
        return "BLOCKED without an external blocker"
    return None


def load_resolved(path: Path) -> dict[str, str]:
    """Read resolution records and return thread id to evidence path, keeping only provable ones.

    Each data line holds thread id, resolved by, evidence path and reason, separated by tabs.
    A record counts only when its evidence path is non-empty and exists on disk.
    """
    resolved = {}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return resolved
    for line in lines:
        if not line.strip() or line.startswith("#"):
            continue
        fields = [field.strip() for field in line.split("\t")]
        if len(fields) < 4 or not fields[0] or not fields[2]:
            continue
        evidence = Path(fields[2])
        candidates = [evidence] if evidence.is_absolute() else [finish.TASK_ROOT / evidence, finish.PROJECT / evidence]
        if any(candidate.exists() for candidate in candidates):
            resolved[fields[0]] = fields[2]
    return resolved


def _report_done(conn: sqlite3.Connection, thread_id: str, since: str) -> bool:
    """Return True when this run wrote the briefed report and it ends with a verdict."""
    messages = []
    for (payload,) in conn.execute(
        "SELECT payload_json FROM orchestration_v2_projection_messages WHERE thread_id=? AND role='user' "
        "ORDER BY created_at", (thread_id,)
    ):
        messages.append(("user", _text(payload)))
    # The stored first message of a child may lack the T3 header that the live gate sees.
    first = messages[:1] if messages and finish.WORKER_MARK in messages[0][1] else []
    briefs = finish._launch_briefs(messages) or [text for _, text in first]
    if not briefs:
        return False
    try:
        report = finish._select_brief(briefs, finish.PROJECT)[1]
        if not report or not report.is_file():
            return False
        # A report left by an earlier run on the same path proves nothing about this one.
        if since and report.stat().st_mtime < dt.datetime.fromisoformat(since).timestamp():
            return False
        return finish._is_verdict(finish._last_line(report))
    except (OSError, ValueError):
        return False


def _text(payload: str | None) -> str:
    """Return the text field of a projection payload, or an empty string."""
    try:
        obj = json.loads(payload or "")
    except ValueError:
        return ""
    text = obj.get("text") if isinstance(obj, dict) else None
    return text if isinstance(text, str) else ""


def ended_children(parent: str, db: Path) -> list[tuple[str, str, str | None, int, bool, bool]]:
    """Read recent direct ended children, omitting threads already followed up or replaced."""
    uri = f"{db.resolve().as_uri()}?mode=ro"
    with sqlite3.connect(uri, uri=True, timeout=2) as conn:
        cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(hours=3)).isoformat()
        marks = ",".join("?" for _ in ENDED_STATUSES)
        rows_by_child = {}
        for row in conn.execute(
            "SELECT s.subagent_id,s.child_thread_id,s.provider,s.status,s.completed_at,t.title,t.payload_json "
            "FROM orchestration_v2_projection_subagents s LEFT JOIN orchestration_v2_projection_threads t "
            "ON t.thread_id=s.child_thread_id WHERE s.thread_id=? AND s.origin='app_owned' "
            f"AND s.status IN ({marks}) AND s.completed_at>=?",
            (parent, *ENDED_STATUSES, cutoff),
        ).fetchall():
            cid = str(row[1] or row[0])
            previous = rows_by_child.get(cid)
            if previous is None or str(row[4] or "") > str(previous[4] or ""):
                rows_by_child[cid] = row
        latest_by_title = {}
        for row in rows_by_child.values():
            key = str(row[5] or "").strip().casefold()
            if key and (key not in latest_by_title or str(row[4] or "") > str(latest_by_title[key][4] or "")):
                latest_by_title[key] = row
        rows = [row for row in rows_by_child.values() if not str(row[5] or "").strip() or latest_by_title.get(str(row[5]).strip().casefold()) is row]
        output = []
        for row in rows:
            sub_id, child_id, provider, status, completed_at, title, payload = row
            cid = str(child_id or sub_id)
            latest_user = conn.execute(
                "SELECT updated_at FROM orchestration_v2_projection_messages WHERE thread_id=? AND role='user' "
                "ORDER BY updated_at DESC LIMIT 1", (cid,)
            ).fetchone()
            if latest_user and str(latest_user[0] or "") > str(completed_at or ""):
                continue
            actions = conn.execute(
                "SELECT count(*) FROM orchestration_v2_projection_turn_items WHERE thread_id=? "
                "AND type IN ('command_execution','dynamic_tool','file_change','web_search','file_search') "
                "AND status='completed'", (cid,)
            ).fetchone()[0]
            message = conn.execute(
                "SELECT payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id=? "
                "AND type='assistant_message' AND status='completed' ORDER BY ordinal DESC LIMIT 1", (cid,)
            ).fetchone()
            kept = [line.strip() for line in _text(message and message[0]).splitlines() if line.strip()]
            # A verdict may open the reply or close it.
            final = "\n".join(kept[:2] + kept[2:][-TAIL_LINES:]) or None
            is_error = str(status).lower() in {"failed", "errored"}
            label = " ".join(str(title or "untitled delegated unit").split())[:80]
            output.append((cid, label, final, actions, is_error, _report_done(conn, cid, str(latest_user[0] or "") if latest_user else "")))
        return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("parent_thread")
    parser.add_argument("--db", type=Path, default=state.T3_STATE_DEFAULT)
    parser.add_argument("--summary", action="store_true")
    parser.add_argument("--limit", type=int, default=4)
    parser.add_argument("--resolutions", type=Path, default=RESOLUTIONS)
    parser.add_argument("--ids", action="store_true", help="print the thread id after each title")
    args = parser.parse_args()
    found = []
    try:
        ended = ended_children(args.parent_thread, args.db)
    except (sqlite3.Error, OSError) as error:
        print(f"dead unit check skipped: {type(error).__name__}", file=sys.stderr)
        return 0
    resolved = load_resolved(args.resolutions)
    for cid, child, final, actions, error, report_done in ended:
        reason = classify(final, actions, error, report_done)
        if reason and cid not in resolved:
            found.append((f"{child} [{cid}]" if args.ids else child, reason))
    if args.summary:
        print(f"recent_direct_ended={len(ended)} suspected={len(found)}")
    elif found:
        for title, reason in found[:max(0, args.limit)]:
            print(f"{title}: {reason}; ping the same thread, diagnose root cause, and fix it")
        if len(found) > max(0, args.limit):
            print(f"and {len(found) - max(0, args.limit)} more suspected dead units")
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
