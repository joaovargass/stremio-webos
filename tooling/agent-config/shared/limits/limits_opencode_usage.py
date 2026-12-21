"""Read OpenCode Go quota meters from its local CLI API."""
from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from limits_providers import parse_reset, run_command  # noqa: E402


def _coerce_percent(value: object) -> float | None:
    """Return a numeric percent, including numeric strings; anything else is unreadable."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def opencode_go_usage(config: dict) -> dict:
    """Read OpenCode Go meters through the authenticated local CLI server."""
    code, output = run_command(config["opencodeGoUsageCommand"], config["commandTimeoutSeconds"])
    result = {
        "available": False,
        "source": "OpenCode local usage limits API",
        "windows": {},
    }
    try:
        response = json.loads(output)
        data = response.get("data")
        meters = data.get("go") if isinstance(data, dict) else None
    except (ValueError, AttributeError):
        result["reason"] = "parse error"
        return result
    if code != 0 or not isinstance(meters, dict):
        result["reason"] = (
            "no signed-in Go usage meters" if code == 0 else f"CLI error (exit {code})"
        )
        return result
    for key in ("rolling", "weekly", "monthly"):
        meter = meters.get(key)
        if not isinstance(meter, dict):
            result["windows"][key] = None
            continue
        reset_stamp = parse_reset(meter.get("resetsAt"))
        reset_text = (
            reset_stamp.astimezone().isoformat(timespec="minutes")
            if reset_stamp is not None
            else "unknown"
        )
        percent = _coerce_percent(meter.get("percent"))
        if reset_stamp is not None and reset_stamp <= dt.datetime.now(dt.UTC):
            percent = None
        result["windows"][key] = {
            "used_percent": percent,
            "resets_at": reset_text,
            "limited": meter.get("limited") is True,
        }
    result["available"] = any(isinstance(value, dict) for value in result["windows"].values())
    return result


