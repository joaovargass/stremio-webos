from __future__ import annotations

import datetime as dt
import json
import shutil
import sys
from pathlib import Path

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from limits_providers import (  # noqa: E402
    FREE_ROUTES,
    PRIVACY_BLOCKED_MODELS,
    glm_usage,
    parse_datetime,
    run_command,
)


def _probe_status(code: int, output: str) -> tuple[str, str]:
    """Summarize Cursor status output without retaining credential material."""
    if code == 0:
        return "ok", "cursor status succeeded"
    return "failed", f"cursor status exited {code}"


def _bare_model(route: str, model: str) -> str:
    """Strip a leading route prefix, such as opencode/, from a ledger model id."""
    # Only the route's own prefix is removed, so every other model id keeps its full text.
    prefix, separator, suffix = model.partition("/")
    return suffix if separator and prefix.lower() == route.lower() else model


def _latest_probe(probes: list[dict], route: str, model: str) -> dict | None:
    """Return the newest T3 probe unit row matching a route and model."""
    # Rows from the CLI or earlier runs carry no T3 source, so they never fill a lane.
    matches = [
        item
        for item in probes
        if item.get("route", "").lower() == route.lower()
        and _bare_model(route, item.get("model", "")) == _bare_model(route, model)
        and item.get("source") == "T3 probe unit"
        and parse_datetime(item.get("probed_at")) is not None
    ]
    return max(matches, key=lambda item: parse_datetime(item["probed_at"])) if matches else None


def record_probe(
    config: dict,
    route: str,
    model: str,
    status: str,
    reason: str,
    probed_at: str | None = None,
) -> None:
    """Append a T3-owned free-model probe result to the ledger."""
    probe_path = Path(config["probesPath"])
    try:
        records = json.loads(probe_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        records = []
    if not isinstance(records, list):
        records = []
    stamp = parse_datetime(probed_at) if probed_at else dt.datetime.now().astimezone()
    if stamp is None:
        raise ValueError("invalid probe timestamp")
    records.append(
        {
            "route": route,
            "provider_instance": route,
            "model": model,
            "status": status,
            "message_summary": reason or f"T3 probe {status}",
            "source": "T3 probe unit",
            "reset": None,
            "probed_at": stamp.astimezone().isoformat(timespec="seconds"),
        }
    )
    probe_path.write_text(
        json.dumps(records, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )


def probe_cursor(records: list[dict]) -> None:
    """Record Cursor CLI authentication state when its CLI is installed."""
    # The status command is non-interactive and does not start an agent session.
    executable = shutil.which("cursor-agent")
    if not executable:
        return
    code, output = run_command([executable, "status", "--format", "json"], 12)
    status, summary = _probe_status(code, output)
    records.append(
        {
            "route": "cursor",
            "provider_instance": "cursor",
            "model": "status",
            "status": status,
            "message_summary": summary,
            "source": "cli",
            "reset": None,
            "probed_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        }
    )


def probe_glm(records: list[dict]) -> None:
    """Record GLM quota endpoint availability without launching a T3 unit."""
    # The quota read is the only GLM probe source used by this tool.
    result = glm_usage()
    status = "ok" if result.get("available") else "failed"
    records.append(
        {
            "route": "GLM",
            "provider_instance": "api.z.ai",
            "model": "quota",
            "status": status,
            "message_summary": result.get("reason") or "quota read succeeded",
            "source": "cli",
            "reset": None,
            "probed_at": dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        }
    )


def probe_all(config: dict) -> list[dict]:
    """Refresh route probes using local command and API interfaces only."""
    # Probes are collected then written once; callers receive the records that were stored.
    probe_path = Path(config["probesPath"])
    try:
        records = json.loads(probe_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        records = []
    if not isinstance(records, list):
        records = []
    probe_cursor(records)
    probe_glm(records)
    probe_path.write_text(
        json.dumps(records, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return records


def load_probes(config: dict, now: dt.datetime) -> list[dict]:
    """Load valid probe records, treating missing or malformed data as empty."""
    try:
        records = json.loads(Path(config["probesPath"]).read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return []
    if not isinstance(records, list):
        return []
    valid = []
    for record in records:
        if not isinstance(record, dict) or record.get("status") not in {
            "ok",
            "limit-hit",
            "failed",
        }:
            continue
        stamp = parse_datetime(record.get("probed_at"))
        if (
            not isinstance(record.get("route"), str)
            or not isinstance(record.get("provider_instance"), str)
            or not isinstance(record.get("model"), str)
            or stamp is None
        ):
            continue
        reset = record.get("reset")
        summary = record.get("message_summary")
        valid.append(
            {
                **record,
                "reset": reset if isinstance(reset, str) else "—",
                "message_summary": summary if isinstance(summary, str) else "",
                "probed_at": (
                    record["probed_at"]
                    if isinstance(record.get("probed_at"), str)
                    else stamp.isoformat(timespec="seconds")
                ),
                "stamp": stamp,
                "age_hours": max(0, (now - stamp).total_seconds() / 3600),
            }
        )
    # Oldest first, so the Probe results table reads in time order.
    valid.sort(key=lambda item: item["stamp"])
    return valid


def _glm_model_probes(data: dict) -> dict[str, dict]:
    """Return the newest T3 probe of each GLM model, excluding the quota read."""
    # The quota read records under api.z.ai, so it never stands in for the route state;
    # T3 probes carry either the short route name or the provider instance as route.
    latest: dict[str, dict] = {}
    for item in sorted(data["probes"], key=lambda entry: entry["stamp"]):
        route = item["route"].lower()
        if item.get("provider_instance") == "api.z.ai" or "glm" not in route:
            continue
        latest[item["model"]] = item
    return latest


def _glm_t3_probe(data: dict) -> dict | None:
    """Return the newest GLM T3 probe, or None when no model was probed."""
    # One failing model must not hide a working one, so callers also read the per-model view.
    probes = _glm_model_probes(data)
    return max(probes.values(), key=lambda item: item["stamp"], default=None)


def _glm_state(data: dict) -> str:
    """Return available when the quota answers and a model works, else failed or unknown."""
    # The quota proves credit exists; one working model proves the route can take a unit.
    probes = _glm_model_probes(data)
    if not probes:
        return "unknown"
    working = any(item["status"] == "ok" for item in probes.values())
    quota_ok = data["glm_usage"].get("available", False)
    return "available" if working and quota_ok else "failed"


def _glm_cells(data: dict) -> tuple[str, str, str]:
    """Return the GLM quota, T3 route and keychain texts used in the GLM rows."""
    # The route reason is shown as recorded, without the route-note prefix.
    glm = data["glm_usage"]
    quota = (
        "; ".join(
            f"{label}: {format_percent(meter.get('used_percent'))} used, "
            f"resets {meter.get('resets_at', 'n/a')}"
            for label, meter in glm.get("windows", {}).items()
        )
        or f"quota unavailable ({glm.get('reason', 'no data')})"
    )
    probes = _glm_model_probes(data)
    route = (
        "T3 models: "
        + "; ".join(
            f"{model} {probe['status']}"
            + (
                f" ({probe.get('message_summary', '').removeprefix('T3 route failing: ')})"
                if probe["status"] != "ok"
                else ""
            )
            + f" at {probe.get('probed_at', '')}"
            for model, probe in probes.items()
        )
        if probes
        else "no T3 probe recorded"
    )
    return quota, route, f"keychain: {glm.get('keychain', 'not checked')}"


def format_percent(value: object) -> str:
    """Format a used percentage, or n/a when the endpoint gave none."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f"{value:g}%"
    return "n/a"


def _free_lane_rows(data: dict, existing_rows: list[str]) -> list[str]:
    """Render the Free lanes table from the models already listed and T3 ledger rows."""
    # Keep the order of the models already listed, then append any new T3 model.
    keys: list[tuple[str, str]] = []
    for row in existing_rows:
        cells = [cell.strip() for cell in row.strip("|").split("|")]
        if len(cells) >= 2 and cells[1] in FREE_ROUTES:
            keys.append((cells[0], cells[1]))
    for probe in data["probes"]:
        if probe.get("source") != "T3 probe unit" or probe["route"] not in FREE_ROUTES:
            continue
        key = (_bare_model(probe["route"], probe["model"]), probe["route"])
        if key not in keys:
            keys.append(key)
    labels = {"ok": "works", "failed": "fails", "limit-hit": "limit-hit"}
    rows = ["| Model | Route | Status |", "|---|---|---|"]
    for model, route in keys:
        probe = _latest_probe(data["probes"], route, model)
        if probe:
            state = f"{labels[probe['status']]}: {probe['message_summary']} ({probe['probed_at']})"
        elif model in PRIVACY_BLOCKED_MODELS:
            state = "fails: account privacy setting (not retried)"
        else:
            state = "not probed by a T3 unit yet"
        rows.append(f"| {model} | {route} | {state} |")
    return rows
