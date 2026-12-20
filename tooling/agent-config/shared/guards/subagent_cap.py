#!/usr/bin/env python3
"""PreToolUse guard for bounded subagent launches."""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import time
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))  # noqa: E402
sys.path.insert(0, str(_HERE.parent / "agent-hooks"))  # noqa: E402

import hook_log  # noqa: E402
import subagent_cap_policy as _policy  # noqa: E402
import subagent_cap_pool as _pool  # noqa: E402
import subagent_cap_reserve as _reserve  # noqa: E402
import subagent_cap_state as _state  # noqa: E402

JSONDict = _state.JSONDict
SESSION_RE = _state.SESSION_RE
UnusableError = _state.UnusableError
now_utc = _state.now_utc
t3_children = _state.t3_children
native_children = _state.native_children
CAP_TOOLS = _policy.CAP_TOOLS
DELEGATE_TOOL = _policy.DELEGATE_TOOL
SEND_TOOL = _policy.SEND_TOOL
audit_title_mismatch = _policy.audit_title_mismatch
count_new = _policy.count_new
deny_message = _policy.deny_message
missing_brief_parts = _policy.missing_brief_parts
over_cap = _policy.over_cap
AUDIT_TITLE_MESSAGE = (
    "Subagent cap: denied, a title starting with Audit: needs role review or research."
)


def _denial_host(event: dict) -> str:
    """Return the provider instance of the denied launch, or empty."""
    # Batch entries store the target on the first task when the top level has none.
    tool_input = event.get("tool_input")
    if not isinstance(tool_input, dict):
        return ""
    target = tool_input.get("target")
    if isinstance(target, dict):
        return _pool.provider_from_mapping(target)[:40]
    tasks = tool_input.get("tasks")
    if isinstance(tasks, list) and tasks and isinstance(tasks[0], dict):
        nested = tasks[0].get("target")
        if isinstance(nested, dict):
            return _pool.provider_from_mapping(nested)[:40]
    return ""


def log_denial(payload: object, message: str) -> None:
    """Append a redacted denial record without changing the denial on failure."""
    event = payload if isinstance(payload, dict) else {}
    tool_name = event.get("tool_name")
    match = re.search(
        r"has (\d+) live paid and (\d+) live free and (\d+) live audit"
        r".*adds (\d+) paid and (\d+) free and (\d+) audit",
        message,
    )
    if match:
        rule = "subagent cap"
        target = (
            f"{match.group(1)} paid + {match.group(2)} free + {match.group(3)} audit live, "
            f"{match.group(4)} paid + {match.group(5)} free + {match.group(6)} audit requested"
        )
    elif message.startswith("Unit size:"):
        rule = "brief sizing markers and opening role line"
        target = "long brief lacks required parts"
    elif "Audit:" in message:
        rule = "audit title requires review or research role"
        target = "Audit: title with a non-audit role"
    else:
        rule = "fail closed on empty, invalid or unverified input"
        target = "invalid or unverified input"
    log_path = Path(
        os.environ.get("AGENTS_GENERAL_GUARD_LOG")
        or Path.home() / ".config/agents-general/guard-log/denials.jsonl"
    )
    record = {
        "ts": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "host": _denial_host(event),
        "tool": tool_name if isinstance(tool_name, str) else "",
        "rule": rule,
        "target": target[:120],
        "program": "",
        "cwd": event.get("cwd") if isinstance(event.get("cwd"), str) else "",
        "session": event.get("session_id") if isinstance(event.get("session_id"), str) else "",
    }
    if os.environ.get("AGENTS_GENERAL_GUARD_PROBE"):
        record["probe"] = True
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        return


def judge(payload: object) -> tuple[int, str]:
    """Return the exit code and stderr message for one PreToolUse payload."""
    if not isinstance(payload, dict):
        raise UnusableError("payload is not a JSON object")
    tool_name = payload.get("tool_name")
    if not isinstance(tool_name, str):
        raise UnusableError("missing tool_name")
    if tool_name not in CAP_TOOLS:
        return 0, ""
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not SESSION_RE.match(session_id):
        raise UnusableError("missing or invalid session_id")
    tool_input = payload.get("tool_input")
    if not isinstance(tool_input, dict):
        raise UnusableError("tool_input is not an object")
    missing = missing_brief_parts(tool_input) if tool_name == DELEGATE_TOOL else []
    if missing:
        return 2, (
            "Unit size: delegate_task denied. The brief lacks: " + ", ".join(missing) + ". "
            "State CONTEXT BUDGET (stop at 60 percent of the context window, 80 at most with notes), "
            "WORK SIZE (items and chunk size, about 30 minutes), a NOTES FILE path and RECONTEXTUALIZE "
            "(after compaction re-read the brief, the notes file and AGENTS.md), and a DELIVERABLE: line naming the report "
            "whose last line is DONE, PASS, FAIL or BLOCKED (the Stop gate holds the unit until it does), or split the task. "
            "The brief must start with the line ROLE: delegated worker, followed by one sentence saying "
            "the unit is a worker started by the orchestrator, not the orchestrator."
        )
    if tool_name == DELEGATE_TOOL and audit_title_mismatch(tool_input):
        return 2, AUDIT_TITLE_MESSAGE
    requested = count_new(tool_name, tool_input)
    now = now_utc()
    try:
        with _reserve.locked_ledger(session_id, now.timestamp()) as ledger:
            return decide(tool_name, tool_input, session_id, requested, now, ledger)
    except _reserve.LockTimeoutError as exc:
        # An unreserved decide can admit a fourth paid child; deny and tell the caller to retry.
        return 2, (
            f"Subagent cap: denied, the reservation lock could not be taken ({exc}). "
            "retry the same call now"
        )
    except OSError as exc:
        return 2, f"Subagent cap: denied, the reservation ledger could not be used ({exc})."


def decide(
    tool_name: str,
    tool_input: JSONDict,
    session_id: str,
    requested: tuple[int, int, int],
    now: dt.datetime,
    ledger: object,
) -> tuple[int, str]:
    """Count the live children, apply the caps and reserve an allowed launch."""
    live = t3_children(session_id, now) + native_children(session_id, now)
    free_live = sum(1 for child in live if child.free)
    audit_live = sum(1 for child in live if child.audit)
    live_counts = (len(live) - free_live - audit_live, free_live, audit_live)
    if tool_name == SEND_TOOL and any(c.child_id == tool_input.get("threadId") for c in live):
        return 0, ""
    if ledger is not None:
        ledger.drop_covered(live_counts)
        counts = tuple(map(max, live_counts, ledger.floor()))
    else:
        counts = live_counts
    if over_cap(counts, requested):
        return 2, deny_message(tool_name, requested, live)
    if ledger is not None and any(requested):
        ledger.record(tuple(c + r for c, r in zip(counts, requested, strict=True)), requested)
    return 0, ""


def _decision_label(code: int, message: str) -> str:
    """Return the invocation-log decision for one hook result."""
    if not code:
        return "allow"
    if "not JSON" in message or "unusable" in message or "could not be checked" in message:
        return "error"
    return "deny"


def main() -> int:
    """Read the payload from stdin and return the hook exit code."""
    started = time.monotonic()
    payload: object = None
    try:
        payload = json.loads(sys.stdin.read())
        code, message = judge(payload)
    except json.JSONDecodeError as exc:
        code, message = 2, f"Subagent cap: denied, the hook payload is not JSON ({exc.msg})."
    except UnusableError as exc:
        code, message = 2, f"Subagent cap: denied, the hook payload is unusable ({exc})."
    except Exception as exc:  # noqa: BLE001
        code, message = 2, f"Subagent cap: denied, live state could not be checked ({exc})."
    if code:
        log_denial(payload, message)
        sys.stderr.write(message + "\n")
    decision = _decision_label(code, message)
    reason = message or "allowed within the live caps"
    event = payload if isinstance(payload, dict) else {}
    tool_name = event.get("tool_name") if isinstance(event.get("tool_name"), str) else "unread-payload"
    try:
        hook_log.log_invocation(
            "subagent-cap",
            f"PreToolUse:{tool_name}",
            decision,
            reason,
            duration_ms=round((time.monotonic() - started) * 1000),
            session=event.get("session_id") if isinstance(event.get("session_id"), str) else None,
        )
    except Exception:
        pass
    return code


if __name__ == "__main__":
    sys.exit(main())
