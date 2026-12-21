#!/usr/bin/env python3
"""PreToolUse guard for bounded subagent launches."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sqlite3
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
T3_PARENT_INSTANCE_QUERY = (
    "SELECT provider_instance_id FROM orchestration_v2_projection_threads "
    "WHERE thread_id = ? AND provider_instance_id IS NOT NULL AND provider_instance_id != ''"
)
T3_NATIVE_PARENT_QUERY = (
    "SELECT t.provider_instance_id "
    "FROM orchestration_v2_projection_provider_threads AS p "
    "JOIN orchestration_v2_projection_threads AS t ON t.thread_id = p.thread_id "
    "WHERE json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ? "
    "AND t.provider_instance_id IS NOT NULL AND t.provider_instance_id != ''"
)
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


def _first_instance(connection: sqlite3.Connection, session_id: str) -> str:
    """Return the current provider instance of a T3 thread or native session."""
    # Column metadata only; historical provider_threads rows are not the active account.
    row = connection.execute(T3_PARENT_INSTANCE_QUERY, (session_id,)).fetchone()
    if row and isinstance(row[0], str) and row[0].strip():
        return row[0].strip()
    row = connection.execute(T3_NATIVE_PARENT_QUERY, (session_id,)).fetchone()
    if row and isinstance(row[0], str) and row[0].strip():
        return row[0].strip()
    return ""


def parent_provider_instance(session_id: str) -> str:
    """Return the live parent provider instance id from T3 projection metadata."""
    # Fail closed when the live column cannot be read; never infer the account from a model id.
    state = Path(_state.test_override("SUBAGENT_CAP_T3_STATE") or _state.T3_STATE_DEFAULT)
    if not state.is_file():
        raise _state.StateError(f"T3 state file not found at {state}")
    uri = f"{state.resolve().as_uri()}?mode=ro"
    last_error: sqlite3.Error | None = None
    for _attempt in range(_state.T3_READ_ATTEMPTS):
        try:
            connection = sqlite3.connect(uri, uri=True, timeout=2)
            try:
                instance = _first_instance(connection, session_id)
            finally:
                connection.close()
            if not instance:
                raise _state.StateError("parent provider instance not found")
            return instance
        except sqlite3.Error as exc:
            last_error = exc
            time.sleep(_state.T3_READ_RETRY_SECONDS)
    raise _state.StateError(
        f"T3 state unreadable after {_state.T3_READ_ATTEMPTS} reads: {last_error}"
    )


def _delegate_reserved(session_id: str, tool_input: JSONDict) -> str:
    """Return a denial when a fresh delegate uses the parent provider instance."""
    # Only fresh delegate_task launches are judged here; steering uses a different tool.
    parent = parent_provider_instance(session_id)
    return _policy.reserved_account_message(parent, _policy.launch_instances(tool_input))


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
    elif message.startswith("Account reservation:"):
        rule = "exclude the active main chat provider instance"
        target = "fresh delegate_task on the reserved parent instance"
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
            "WORK SIZE (items and chunk size, sized for a run of 25 to 40 minutes), a NOTES FILE path and RECONTEXTUALIZE "
            "(after compaction re-read the brief, the notes file and AGENTS.md), and a DELIVERABLE: line naming the report "
            "whose last line is DONE, PASS, FAIL or BLOCKED (the Stop gate holds the unit until it does), or split the task. "
            "The brief must start with the line ROLE: delegated worker, followed by one sentence saying "
            "the unit is a worker started by the orchestrator, not the orchestrator."
        )
    if tool_name == DELEGATE_TOOL and audit_title_mismatch(tool_input):
        return 2, AUDIT_TITLE_MESSAGE
    if tool_name == DELEGATE_TOOL:
        reserved = _delegate_reserved(session_id, tool_input)
        if reserved:
            return 2, reserved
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


def _pool_of(provider: object, title: object, payload_json: object) -> int:
    """Return 0 paid, 1 free or 2 audit for one child."""
    provider = _pool.payload_provider(payload_json, provider)
    model = _pool.payload_model(payload_json)
    if _pool.is_free_unit(provider, model):
        return 1
    return 2 if _pool.has_audit_title(title) else 0


def started_pool_counts(session_id: str, after_epoch: object) -> tuple[int, int, int]:
    """Count children of any status whose start is after the reservation timestamp."""
    try:
        after = float(after_epoch)
    except (TypeError, ValueError):
        return 0, 0, 0
    counts = [0, 0, 0]
    state = Path(_state.test_override("SUBAGENT_CAP_T3_STATE") or _state.T3_STATE_DEFAULT)
    if state.is_file():
        uri = f"{state.resolve().as_uri()}?mode=ro"
        query = (
            "SELECT s.provider, s.started_at, t.title, t.payload_json "
            "FROM orchestration_v2_projection_subagents AS s "
            "LEFT JOIN orchestration_v2_projection_threads AS t ON t.thread_id = s.child_thread_id "
            "WHERE s.thread_id = ? AND s.origin = 'app_owned'"
        )
        try:
            connection = sqlite3.connect(uri, uri=True, timeout=2)
            try:
                parents = {_state.T3_PARENT_PREFIX + session_id}
                parents.update(
                    row[0] for row in connection.execute(_state.T3_THREAD_QUERY, (session_id,))
                )
                for parent in parents:
                    for provider, started_at, title, payload_json in connection.execute(
                        query, (parent,)
                    ):
                        started = _state.parse_time(started_at)
                        if started is not None and started.timestamp() > after:
                            counts[_pool_of(provider, title, payload_json)] += 1
            finally:
                connection.close()
        except sqlite3.Error:
            # Older fixture schemas lack started_at; live counting still uses the TTL path.
            pass
    root = Path(os.environ.get("SUBAGENT_CAP_CLAUDE_PROJECTS") or _state.claude_projects_default())
    if root.is_dir():
        for folder in root.glob(f"*/{session_id}/subagents"):
            for entry in folder.iterdir():
                info = entry.stat()
                created = getattr(info, "st_birthtime", info.st_ctime)
                if entry.name.endswith(".meta.json") and created > after:
                    counts[0] += 1
    return counts[0], counts[1], counts[2]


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
        ledger.drop_covered(live_counts, lambda at: started_pool_counts(session_id, at))
        counts = tuple(map(max, live_counts, ledger.floor()))
    else:
        counts = live_counts
    if over_cap(counts, requested):
        age = ledger.youngest_age() if ledger is not None else None
        return 2, deny_message(
            tool_name, requested, live, counts, age, _reserve.RESERVATION_TTL_SECONDS
        )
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


def _cli_check_account(parent_thread_id: str, target_instance: str, started: float) -> int:
    """Compare a live parent instance to a named target without reserving a slot."""
    # Codex has no live PreToolUse guard; this path must not open the reservation ledger.
    payload = {
        "tool_name": DELEGATE_TOOL,
        "session_id": parent_thread_id,
        "tool_input": {"target": {"providerInstanceId": target_instance}},
    }
    try:
        parent = parent_provider_instance(parent_thread_id)
        message = _policy.reserved_account_message(parent, [target_instance])
        code = 2 if message else 0
        if not message:
            if parent.strip() == "cursor" and target_instance.strip() in ("", "cursor"):
                message = (
                    "Account reservation: allowed, Cursor main chat may launch Cursor subagents."
                )
            else:
                message = (
                    f"Account reservation: allowed, target {target_instance.strip()} is distinct "
                    f"from parent instance {parent}."
                )
    except UnusableError as exc:
        code, message = 2, f"Subagent cap: denied, the hook payload is unusable ({exc})."
    except Exception as exc:  # noqa: BLE001
        code, message = 2, f"Subagent cap: denied, live state could not be checked ({exc})."
    if code:
        log_denial(payload, message)
        sys.stderr.write(message + "\n")
    else:
        sys.stdout.write(message + "\n")
    # The shared logger returns False on a write error, leaving the decision intact.
    hook_log.log_invocation(
        "subagent-cap",
        "CLI:check-account",
        _decision_label(code, message),
        message,
        duration_ms=round((time.monotonic() - started) * 1000),
        session=parent_thread_id,
    )
    return code


def main() -> int:
    """Read the payload from stdin, or run the check-only account CLI."""
    # Check argv before stdin so the CLI does not wait for a hook payload.
    started = time.monotonic()
    if len(sys.argv) > 1 and sys.argv[1] == "--check-account":
        if len(sys.argv) != 4:
            sys.stderr.write(
                "Account reservation: usage: subagent_cap.py --check-account "
                "PARENT_THREAD_ID TARGET_INSTANCE\n"
            )
            return 2
        return _cli_check_account(sys.argv[2], sys.argv[3], started)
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
    tool_name = (
        event.get("tool_name") if isinstance(event.get("tool_name"), str) else "unread-payload"
    )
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
