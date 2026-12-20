"""Render limits data; free children are identified by provider instance ID `opencode`."""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sqlite3
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from limits_probes import (  # noqa: E402
    _free_lane_rows,
    _glm_cells,
    _glm_state,
    _glm_t3_probe,
)
from limits_providers import parse_datetime  # noqa: E402


def live_counts(config: dict, thread_id: str, now: dt.datetime) -> dict:
    """Count fresh T3 app-owned children using the cap hook's state rules."""
    state = Path(config["t3StatePath"])
    uri = state.resolve().as_uri() + "?mode=ro"
    query = (
        "SELECT s.child_thread_id,s.subagent_id,s.provider,s.status,s.updated_at,t.payload_json "
        "FROM orchestration_v2_projection_subagents s LEFT JOIN "
        "orchestration_v2_projection_threads t ON t.thread_id=s.child_thread_id "
        "WHERE s.thread_id=? AND s.origin='app_owned'"
    )
    connection = sqlite3.connect(uri, uri=True, timeout=config["sqliteBusyTimeoutSeconds"])
    try:
        rows = connection.execute(query, (thread_id,)).fetchall()
    finally:
        connection.close()
    terminal, seen, providers = set(config["terminalStatuses"]), set(), []
    for child_id, subagent_id, provider, status, updated, payload_text in rows:
        key = child_id or subagent_id
        if key in seen or status in terminal:
            continue
        try:
            loaded = json.loads(payload_text or "{}")
        except ValueError:
            loaded = {}
        payload = loaded if isinstance(loaded, dict) else {}
        if payload.get("settledAt") is not None or payload.get("settledOverride") == "settled":
            continue
        stamp = parse_datetime(updated)
        if stamp is None or (now - stamp).total_seconds() > config["liveChildStaleSeconds"]:
            continue
        seen.add(key)
        providers.append(provider)
    free = sum(provider == "opencode" for provider in providers)
    paid = sum(isinstance(p, str) and p not in ("", "opencode") for p in providers)
    return {
        "free": free,
        "paid": paid,
        "total": len(providers),
        "free_cap": config["freeCap"],
        "paid_cap": config["paidCap"],
        "source": "T3 SQLite app_owned children; terminal, settled, stale excluded",
    }


def lanes_line(live: dict) -> str:
    """Render the live lane counts and a fill warning for every free or paid lane left empty."""
    text = f"LIVE LANES: free {live['free']} of {live['free_cap']}, paid {live['paid']} of {live['paid_cap']}."
    empty_free = live["free_cap"] - live["free"]
    empty_paid = live["paid_cap"] - live["paid"]
    if empty_free > 0:
        text += f" FILL {empty_free} FREE LANE(S) NOW with read-only work, or state the exact blocker in the reply."
    if empty_paid > 0:
        text += f" {empty_paid} paid lane(s) empty."
    return text


def window_text(window: dict | None) -> tuple[str, str, str]:
    """Format one Codex window as table cells."""
    if not window:
        return "?", "?", "no usable entry"
    minutes = window.get("window_minutes")
    length = (
        "?"
        if not isinstance(minutes, int) or isinstance(minutes, bool)
        else (
            f"{minutes // 60} h"
            if minutes and minutes % 60 == 0 and minutes < 1440
            else (f"{minutes // 1440} d" if minutes and minutes % 1440 == 0 else f"{minutes} min")
        )
    )
    used = "?" if window["used_percent"] is None else f"{window['used_percent']:g}%"
    reset = window["resets_at"] if window["used_percent"] is not None else window["state"]
    return length, used, reset


def _claude_pair(info: dict) -> str:
    """Format one Claude account as session percent and weekly percent."""
    # A missing window prints a question mark so a failed reader is never read as zero
    cells = [
        f"{info[key]['used_percent']}%" if info[key] else "?" for key in ("five_hour", "weekly")
    ]
    return "/".join(cells)


def _claude_resets(info: dict) -> str:
    """Format the two reset texts of one Claude account."""
    # Reset text comes straight from the usage page, in the machine's local zone
    if not (info["five_hour"] and info["weekly"]):
        return info["reason"] or "no data"
    return f"session resets {info['five_hour']['resets']}; week resets {info['weekly']['resets']}"


def summary_line(data: dict) -> str:
    """Build the hook summary under the 300 character ceiling."""
    windows = (data.get("codex") or {}).get("windows", {})

    def fmt(value: float | None) -> str:
        # An unmeasured percentage prints a question mark, never zero.
        return "?" if value is None else f"{value:g}%"

    live = data["live"]
    accounts = " ".join(
        f"{name.removeprefix('claudePro_')} {_claude_pair(info)}"
        for name, info in data["claude"].items()
    )
    return (
        f"codex 5h {fmt(windows.get('primary', {}).get('used_percent'))} "
        f"weekly {fmt(windows.get('secondary', {}).get('used_percent'))} | claude 5h/7d {accounts} | "
        f"free {live['free']}/{live['free_cap']} paid {live['paid']}/{live['paid_cap']}"
    )[:300]


def markdown(data: dict) -> str:
    """Render a compact account and route usage table."""
    rows = _markdown_account_rows(data)
    rows.extend(_markdown_provider_rows(data))
    rows.extend(_markdown_probe_rows(data))
    return "\n".join(rows)


def _markdown_account_rows(data: dict) -> list[str]:
    rows = [
        "| Account / route | Window | Used / models | Reset / local usage |",
        "|---|---:|---:|---|",
    ]
    windows = (data.get("codex") or {}).get("windows", {})
    for key in ("primary", "secondary"):
        length, used, reset = window_text(windows.get(key))
        rows.append(f"| Codex | {length} | {used} | {reset} |")
    for name, info in data["claude"].items():
        rows.append(f"| {name} | 5 h + 7 d | {_claude_pair(info)} | {_claude_resets(info)} |")
    models, usage = data["free_models"], data["opencode_local_usage"]
    for route in ("opencode", "opencode-go"):
        names = ", ".join(models.get(route, [])) or "unavailable"
        route_usage = usage.get("routes", {}).get(route)
        tokens = route_usage.get("tokens", "?") if isinstance(route_usage, dict) else (
            usage.get("reason") or "unavailable"
        )
        rows.append(f"| {route} | free pool | {names} | {tokens} local tokens today; not quota |")
    go = data["opencode_go_usage"]
    go_windows = go.get("windows", {})
    for key, label in (
        ("rolling", "5 h"),
        ("weekly", "7 d"),
        ("monthly", "billing month"),
    ):
        window = go_windows.get(key)
        used = (
            "?"
            if not window or window.get("used_percent") is None
            else f"{window['used_percent']:g}%"
        )
        reset = window.get("resets_at", "unknown") if window else go.get("reason", "no data")
        rows.append(f"| opencode-go paid | {label} | {used} used | resets {reset} |")
    return rows


def _markdown_provider_rows(data: dict) -> list[str]:
    rows = []
    for name, entry in (("Cursor Pro", data["cursor_usage"]),):
        route = "cursor"
        probe = next(
            (
                item
                for item in reversed(data["probes"])
                if item["route"].lower() == route.lower()
                and item["age_hours"] <= data["probe_freshness_hours"]
            ),
            None,
        )
        detail = (
            f"probe {probe['status']}"
            if probe
            else f"{entry['reason']}; owner step: {entry['owner_action']}"
        )
        rows.append(f"| {name} | blocked | ? | {detail} |")
    glm = data["glm_usage"]
    quota, route, keychain = _glm_cells(data)
    rows.append(
        f"| GLM Coding Plan | quota | {quota} | {route}; {keychain}; "
        f"auth {glm.get('auth_form', 'n/a')} |"
    )
    return rows


def _markdown_probe_rows(data: dict) -> list[str]:
    rows = []
    rows.extend(
        [
            "",
            "## Probe results",
            "",
            "| Route | Status | Reset | Probed at | Age |",
            "|---|---|---|---|---:|",
        ]
    )
    for probe in data["probes"]:
        age = f"{probe['age_hours']:.1f} h"
        rows.append(
            f"| {probe['route']} ({probe['provider_instance']}, {probe['model']}) | "
            f"{probe['status']} | {probe['reset']} | {probe['probed_at']} | {age} |"
        )
    if not data["probes"]:
        rows.append(
            "| no probe record | no probe record | no probe record | no probe record | no probe record |"
        )
    live = data["live"]
    rows.extend(
        [
            "",
            f"Live subagents: free {live['free']}/{live['free_cap']}, paid {live['paid']}/{live['paid_cap']}.",
            f"Updated: {data['updated_at']} local.",
        ]
    )
    return rows


def _update_account_rows(lines: list[str], data: dict) -> None:
    windows = (data.get("codex") or {}).get("windows", {})
    for index, line in enumerate(lines):
        if line.startswith("| Codex ("):
            account = line.split("|", 2)[1].strip()
            key = "primary" if "plus plan" in account else "secondary"
            window = windows.get(key)
            length, used, reset = window_text(window)
            state = (
                "window reopened, use unmeasured"
                if window and used == "?"
                else f"{used}, resets {reset}"
            )
            lines[index] = (
                f"| {account} | {length} | {state} | newest limit_id: codex entry in ~/.codex/sessions |"
            )
            continue
        cell = line.split("|", 2)[1].strip() if line.startswith("| ") else ""
        name = next(
            (key for key in data["claude"] if cell == key or cell.startswith(f"{key} (")), None
        )
        if name:
            info = data["claude"][name]
            lines[index] = (
                f"| {cell} | 5 h + 7 d | session/week {_claude_pair(info)} | "
                f'{_claude_resets(info)}; `{" ".join(data["claude_commands"][name])} -p "/usage"` |'
            )


def _update_opencode_rows(lines: list[str], data: dict) -> None:
    go_windows = data["opencode_go_usage"].get("windows", {})
    for index, line in enumerate(lines):
        if not line.startswith("| OpenCode Go ("):
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if len(cells) < 2:
            continue
        key = "rolling" if cells[1] == "5 h" else "weekly" if cells[1] == "7 d" else "monthly"
        window = go_windows.get(key)
        if window:
            used = "?" if window["used_percent"] is None else f"{window['used_percent']:g}% used"
            state = f"{used}, resets {window['resets_at']}"
        else:
            state = data["opencode_go_usage"].get("reason", "no data")
        lines[index] = (
            f"| {cells[0]} | {cells[1]} | {state} | opencode api experimental.usage.limits |"
        )


def _update_provider_rows(lines: list[str], data: dict) -> None:
    for index, line in enumerate(lines):
        entry = data["cursor_usage"] if line.startswith("| Cursor ") else None
        if entry:
            account = line.split("|", 2)[1].strip()
            route = "cursor"
            probe = next(
                (
                    item
                    for item in reversed(data["probes"])
                    if item["route"].lower() == route.lower()
                    and item["age_hours"] <= data["probe_freshness_hours"]
                ),
                None,
            )
            detail = (
                f"probe {probe['status']}"
                if probe
                else f"{entry['reason']}; owner step: {entry['owner_action']}"
            )
            source = (
                f"recorded {probe['probed_at']}"
                if probe
                else f"owner step: {entry['owner_action']}"
            )
            label = "available" if probe and probe["status"] == "ok" else "blocked"
            lines[index] = f"| {account} | {label} | {detail} | {source} |"
        if line.startswith("| GLM Agent "):
            quota, route, keychain = _glm_cells(data)
            probe = _glm_t3_probe(data)
            lines[index] = (
                f"| {line.split('|', 2)[1].strip()} | {_glm_state(data)} | "
                f"{quota}; {route}; {keychain} | {probe['probed_at'] if probe else 'not recorded'} |"
            )


def _update_probe_section(lines: list[str], data: dict) -> None:
    if "| Model | Route | Status |" in lines:
        header = lines.index("| Model | Route | Status |")
        end = header + 2
        while end < len(lines) and lines[end].startswith("| "):
            end += 1
        lines[header:end] = _free_lane_rows(data, lines[header + 2 : end])
    probe_section = [
        "## Probe results",
        "",
        "| Route | Status | Reset | Probed at | Age |",
        "|---|---|---|---|---:|",
    ]
    for probe in data["probes"]:
        probe_section.append(
            f"| {probe['route']} ({probe['provider_instance']}, {probe['model']}) | "
            f"{probe['status']} | {probe['reset']} | {probe['probed_at']} | "
            f"{probe['age_hours']:.1f} h |"
        )
    if not data["probes"]:
        probe_section.append(
            "| no probe record | no probe record | no probe record | no probe record | no probe record |"
        )
    if "## Probe results" in lines:
        start = lines.index("## Probe results")
        end = next(
            (i for i in range(start + 1, len(lines)) if lines[i].startswith("## ")),
            len(lines),
        )
        lines[start:end] = probe_section + [""]
    else:
        insert = next(
            (i for i, line in enumerate(lines) if line.startswith("## Live now")),
            len(lines),
        )
        lines[insert:insert] = [""] + probe_section + [""]


def _update_live_counts(lines: list[str], data: dict) -> None:
    live = data["live"]
    for index, line in enumerate(lines):
        if line.startswith("Free ") and " of " in line:
            # Free and paid counts share one line, so both are replaced in it.
            line = re.sub(r"Free \d+ of \d+", f"Free {live['free']} of {live['free_cap']}", line)
            lines[index] = re.sub(
                r"Paid \d+ of \d+", f"Paid {live['paid']} of {live['paid_cap']}", line
            )


def update_snapshot(path: Path, data: dict) -> None:
    """Update the timestamp, measured account rows, and numeric live counts."""
    text = path.read_text(encoding="utf-8")
    text, changed = re.subn(
        r"(?m)^Updated: .*?$", f"Updated: {data['updated_at']} local.", text, count=1
    )
    if changed != 1:
        raise ValueError("snapshot Updated line not found")
    lines = text.splitlines()
    _update_account_rows(lines, data)
    _update_opencode_rows(lines, data)
    _update_provider_rows(lines, data)
    _update_probe_section(lines, data)
    _update_live_counts(lines, data)
    # Keep the replacement on the same filesystem so readers never observe a partial snapshot.
    descriptor, temp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
        Path(temp_name).replace(path)
    except Exception:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise
