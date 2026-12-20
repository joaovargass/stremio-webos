#!/usr/bin/env python3
"""Pool policy and brief validation for the subagent cap guard."""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # noqa: E402

import subagent_cap_pool as _pool  # noqa: E402
import subagent_cap_state as _state  # noqa: E402

JSONDict = _state.JSONDict
Child = _state.Child
UnusableError = _state.UnusableError
restart_pool = _state.restart_pool
has_audit_title = _pool.has_audit_title
target_is_free = _pool.target_is_free
CAP = 3
FREE_CAP = 3
AUDIT_CAP = 6
AUDIT_ROLES = frozenset({"review", "research"})
AUDIT_TITLE_PREFIX = _pool.AUDIT_TITLE_PREFIX
DELEGATE_TOOL = "mcp__t3-code__delegate_task"
BRIEF_MIN_CHARS = 800
BRIEF_MARKERS = ("CONTEXT BUDGET", "WORK SIZE", "NOTES FILE", "RECONTEXTUALIZE", "DELIVERABLE:")
ROLE_LINE = "ROLE: delegated worker"
SEND_TOOL = "mcp__t3-code__t3_thread_send"
CAP_TOOLS = frozenset(
    {"Agent", "Task", "mcp__t3-code__delegate_task", "mcp__t3-code__create_threads", SEND_TOOL}
)


def is_audit_call(entry: JSONDict, defaults: JSONDict) -> bool:
    """Return whether a delegate_task entry is a read-only audit on a paid provider."""
    target = entry.get("target") or defaults.get("target")
    role = entry.get("role") or defaults.get("role")
    title = entry.get("title") or defaults.get("title")
    return role in AUDIT_ROLES and has_audit_title(title) and not target_is_free(target)


def _task_entries(tool_input: JSONDict) -> list[JSONDict]:
    """Return the delegate_task entries, raising when a batch item has no task string."""
    if "tasks" not in tool_input:
        if not isinstance(tool_input.get("task"), str):
            raise UnusableError("delegate_task needs a task string")
        return [tool_input]
    tasks = tool_input["tasks"]
    if not isinstance(tasks, list) or not tasks:
        raise UnusableError("tasks must be a non-empty list")
    if any(not isinstance(entry, dict) for entry in tasks):
        raise UnusableError("every tasks batch entry must be an object with a task brief")
    if any(not isinstance(entry.get("task"), str) for entry in tasks):
        raise UnusableError("every tasks batch entry must be an object with a task brief")
    return tasks


def count_new(tool_name: str, tool_input: JSONDict) -> tuple[int, int, int]:
    """Return how many (paid, free, audit) children the call would start."""
    if tool_name in ("Agent", "Task"):
        return 1, 0, 0
    if tool_name == "mcp__t3-code__delegate_task":
        entries = _task_entries(tool_input)
        free = sum(
            1 for entry in entries if target_is_free(entry.get("target") or tool_input.get("target"))
        )
        audit = sum(1 for entry in entries if is_audit_call(entry, tool_input))
        return len(entries) - free - audit, free, audit
    if tool_name == SEND_TOOL:
        return restart_pool(tool_input.get("threadId"))
    # Every new thread of create_threads counts as a paid child of this chat.
    threads = tool_input.get("threads")
    if not isinstance(threads, list) or not threads:
        raise UnusableError("create_threads needs a non-empty threads list")
    if any(not isinstance(entry, dict) for entry in threads):
        raise UnusableError("every create_threads batch entry must be an object")
    return len(threads), 0, 0


def briefs_of(tool_input: JSONDict) -> list[str]:
    """Return the brief of a delegate_task call, or the brief of each entry of a batch."""
    return [entry["task"] for entry in _task_entries(tool_input)]


def audit_title_mismatch(tool_input: JSONDict) -> bool:
    """Return whether a paid entry has an Audit: title but a role outside review and research."""
    tasks = tool_input.get("tasks")
    if "tasks" in tool_input:
        entries = [e for e in tasks if isinstance(e, dict)] if isinstance(tasks, list) else []
    else:
        entries = [tool_input]
    for entry in entries:
        title = entry.get("title") or tool_input.get("title")
        role = entry.get("role") or tool_input.get("role")
        target = entry.get("target") or tool_input.get("target")
        if has_audit_title(title) and role not in AUDIT_ROLES and not target_is_free(target):
            return True
    return False


def missing_brief_parts(tool_input: JSONDict) -> list[str]:
    """Return what the long briefs of a delegate_task call lack (sizing markers, opening role line)."""
    missing: list[str] = []
    for brief in briefs_of(tool_input):
        if len(brief) <= BRIEF_MIN_CHARS:
            continue
        first = next((line.strip() for line in brief.lstrip("\ufeff").splitlines() if line.strip()), "")
        # The role line must open the brief, because a provider reads the first line as the unit's role.
        if not first.startswith(ROLE_LINE) and ROLE_LINE + " (first line)" not in missing:
            missing.append(ROLE_LINE + " (first line)")
        for marker in BRIEF_MARKERS:
            if marker not in brief and marker not in missing:
                missing.append(marker)
    return missing


def pool_name(child: Child) -> str:
    """Return the pool label of a live child."""
    if child.free:
        return "free"
    return "audit" if child.audit else "paid"


def deny_message(tool_name: str, requested: tuple[int, int, int], live: list[Child]) -> str:
    """Build the reason shown to the model when a call is denied."""
    paid_live = [child for child in live if not child.free and not child.audit]
    free_live = [child for child in live if child.free]
    audit_live = [child for child in live if child.audit]
    lines = [
        f"Subagent cap: {tool_name} denied. This chat has {len(paid_live)} live paid and "
        f"{len(free_live)} live free and {len(audit_live)} live audit subagent(s); the caps are "
        f"{CAP} paid, {FREE_CAP} free and {AUDIT_CAP} audit, "
        f"and this call adds {requested[0]} paid and {requested[1]} free and {requested[2]} audit."
    ]
    lines.extend(f"- {child.child_id} ({pool_name(child)}: {child.label})" for child in live)
    lines.append("Wait for a live subagent of that pool to finish, or do this work in this chat.")
    return "\n".join(lines)


def over_cap(live_counts: tuple[int, int, int], requested: tuple[int, int, int]) -> bool:
    """Return whether the call adds to a pool that it would take above its cap."""
    # A pool the call does not add to never blocks it, so a full paid pool cannot stop a free read or an audit.
    caps = (CAP, FREE_CAP, AUDIT_CAP)
    return any(
        added > 0 and live + added > cap
        for live, added, cap in zip(live_counts, requested, caps, strict=True)
    )
