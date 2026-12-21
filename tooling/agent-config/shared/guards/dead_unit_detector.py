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
NOTHING_BLOCKED = re.compile(r"blocked\W*:\s*(?:none|nothing|nada|nenhum)", re.IGNORECASE)


def classify(final: str | None, tool_actions: int, provider_error: bool = False) -> str | None:
    """Return a concise dead-unit reason, or None for a healthy completion."""
    if provider_error:
        return "provider error"
    if tool_actions == 0:
        return "no tool actions"
    if not final:
        return "no final verdict"
    lines = final.splitlines()
    # Status reports end with "blocked: none" after the verdict or instead of it.
    if any(NOTHING_BLOCKED.search(line) for line in lines):
        return None
    verdict = next((line for line in reversed(lines) if finish.VERDICT.match(line)), "")
    if not verdict:
        return "no final DONE/PASS/FAIL/BLOCKED verdict"
    if verdict.strip(" *_`").upper().startswith("BLOCKED") and not verdict.partition(":")[2].strip():
        return "BLOCKED without an external blocker"
    return None


def ended_children(parent: str, db: Path) -> list[tuple[str, str | None, int, bool]]:
    """Read recent direct ended children, omitting threads already followed up or replaced."""
    uri = f"{db.resolve().as_uri()}?mode=ro"
    with sqlite3.connect(uri, uri=True, timeout=2) as conn:
        cutoff = (dt.datetime.now(dt.UTC) - dt.timedelta(hours=3)).isoformat()
        marks = ",".join("?" for _ in state.TERMINAL_STATUSES)
        rows_by_child = {}
        for row in conn.execute(
            "SELECT s.subagent_id,s.child_thread_id,s.provider,s.status,s.completed_at,t.title,t.payload_json "
            "FROM orchestration_v2_projection_subagents s LEFT JOIN orchestration_v2_projection_threads t "
            "ON t.thread_id=s.child_thread_id WHERE s.thread_id=? AND s.origin='app_owned' "
            f"AND s.status IN ({marks}) AND s.completed_at>=?",
            (parent, *sorted(state.TERMINAL_STATUSES), cutoff),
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
            final = None
            if message and message[0]:
                try:
                    obj = json.loads(message[0])
                except ValueError:
                    obj = {}
                text = obj.get("text") if isinstance(obj, dict) else None
                if isinstance(text, str):
                    kept = [line.strip() for line in text.splitlines() if line.strip()]
                    final = "\n".join(kept[-TAIL_LINES:]) or None
            is_error = str(status).lower() in {"failed", "errored"}
            output.append((str(title or "untitled delegated unit"), final, actions, is_error))
        return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("parent_thread")
    parser.add_argument("--db", type=Path, default=state.T3_STATE_DEFAULT)
    parser.add_argument("--summary", action="store_true")
    parser.add_argument("--limit", type=int, default=4)
    args = parser.parse_args()
    found = []
    ended = ended_children(args.parent_thread, args.db)
    for child, final, actions, error in ended:
        reason = classify(final, actions, error)
        if reason:
            found.append((child, reason))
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
