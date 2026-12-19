#!/usr/bin/env python3
"""Print local provider windows, free model pools, and live T3 child counts."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

_FALLBACK_PYTHON = "/opt/homebrew/bin/python3.15"
_MIN_PYTHON = (3, 11)


def _ensure_modern_python() -> None:
    """Re-run this script under the Homebrew Python when this one is older than 3.11."""
    if sys.version_info[:2] >= _MIN_PYTHON:
        return
    # The tool must never die with a feature traceback under the system 3.9 interpreter.
    if not os.path.isfile(_FALLBACK_PYTHON):
        print("needs Python 3.11 or newer", file=sys.stderr)
        raise SystemExit(2)
    # Carry the no-bytecode and isolation flags over, so the re-exec behaves the same.
    flags = []
    if sys.flags.dont_write_bytecode:
        flags.append("-B")
    if sys.flags.isolated:
        flags.append("-I")
    if sys.flags.ignore_environment:
        flags.append("-E")
    os.execv(_FALLBACK_PYTHON, [_FALLBACK_PYTHON, *flags, sys.argv[0], *sys.argv[1:]])


_ensure_modern_python()

HERE = Path(__file__).resolve().parent
# The task acceptance caps outbound provider calls at 10 seconds.
GLM_TIMEOUT_SECONDS = 10
GLM_KEYCHAIN_TIMEOUT_SECONDS = 4
GLM_KEYCHAIN_SERVICE = "lg-tv-zai-api-key"
GLM_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit"
PRIVACY_BLOCKED_MODELS = {"flint-v1.1-free", "iceman-contributor-free"}
FREE_ROUTES = ("opencode", "opencode-go")


def load_config() -> dict:
    """Load paths and limits from the adjacent settings file."""
    config = json.loads((HERE / "settings.json").read_text(encoding="utf-8"))
    for key, value in config.items():
        if isinstance(value, str):
            config[key] = os.path.expanduser(value)
    return config


def parse_datetime(value: object) -> dt.datetime | None:
    """Parse an ISO timestamp, treating a missing zone as UTC."""
    if not isinstance(value, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.replace(tzinfo=dt.UTC) if parsed.tzinfo is None else parsed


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


def codex_window(raw: dict, captured: dt.datetime, now: dt.datetime) -> dict:
    """Normalize a Codex window and mark measurements whose reset has passed."""
    reset = dt.datetime.fromtimestamp(float(raw["resets_at"]), dt.UTC)
    stale = now >= reset
    return {
        "used_percent": None if stale else raw.get("used_percent"),
        "window_minutes": raw.get("window_minutes"),
        "resets_at": reset.astimezone().isoformat(timespec="minutes"),
        "state": "window reopened, use unmeasured" if stale else "measured",
        "captured_at": captured.astimezone().isoformat(timespec="seconds"),
    }


def find_codex_entry(root: Path, now: dt.datetime) -> dict | None:
    """Return the newest usable Codex event, skipping missing windows."""
    # Finished sessions move to the sibling archived_sessions folder, so both folders are scanned.
    candidates = [*root.rglob("*.jsonl"), *(root.parent / "archived_sessions").rglob("*.jsonl")]
    for path in sorted(candidates, key=lambda item: item.name, reverse=True):
        usable = []
        try:
            with path.open(encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    if '"limit_id"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                    except ValueError:
                        continue
                    payload = event.get("payload", {}) if isinstance(event, dict) else {}
                    rates = payload.get("rate_limits", {}) if isinstance(payload, dict) else {}
                    if rates.get("limit_id") != "codex":
                        continue
                    primary, secondary = rates.get("primary"), rates.get("secondary")
                    if not isinstance(primary, dict) or not isinstance(secondary, dict):
                        continue
                    stamp = parse_datetime(event.get("timestamp"))
                    if stamp is not None:
                        usable.append((stamp, primary, secondary))
        except OSError:
            continue
        if usable:
            stamp, primary, secondary = max(usable, key=lambda row: row[0])
            return {
                "captured_at": stamp.astimezone().isoformat(timespec="seconds"),
                "source": str(path),
                "windows": {
                    "primary": codex_window(primary, stamp, now),
                    "secondary": codex_window(secondary, stamp, now),
                },
            }
    return None


def run_command(command: list[str], timeout: int) -> tuple[int, str]:
    """Run a configured local CLI without shell expansion."""
    try:
        result = subprocess.run(
            command, check=False, capture_output=True, text=True, timeout=timeout
        )
        return result.returncode, result.stdout
    except (OSError, subprocess.TimeoutExpired):
        return 1, ""


def claude_usage(config: dict, command: list[str]) -> dict:
    """Read one Claude account's session and weekly windows from its wrapper command.

    Args:
        config: Loaded settings with the usage arguments and timeout.
        command: Wrapper command for the account, without the usage arguments.

    Returns:
        A dict with ``five_hour`` and ``weekly`` entries (percent and reset text), or
        ``None`` values and a reason when the command printed no usage lines.
    """
    # The wrapper prints the plan bars for its own profile; warnings may share the stream
    code, output = run_command(
        command + config["claudeUsageArgs"], config["claudeUsageTimeoutSeconds"]
    )
    windows = {}
    for key, label in (
        ("five_hour", "Current session"),
        ("weekly", "Current week \\(all models\\)"),
    ):
        match = re.search(rf"{label}: (\d+)% used.*?resets ([^\n]+)", output)
        windows[key] = (
            {"used_percent": int(match.group(1)), "resets": match.group(2).strip()}
            if match
            else None
        )
    reason = "" if all(windows.values()) else f"no usage lines (exit {code})"
    return {**windows, "reason": reason}


def free_models(config: dict) -> dict:
    """Read free model ids from OpenCode and separate them by provider route."""
    status, output = run_command(
        config["opencodeCommand"] + ["models"], config["commandTimeoutSeconds"]
    )
    models = {"opencode": [], "opencode-go": []}
    for line in output.splitlines():
        match = re.fullmatch(r"([A-Za-z0-9_-]+)/([A-Za-z0-9._-]+)", line.strip())
        if match and match.group(2).endswith("-free") and match.group(1) in models:
            models[match.group(1)].append(match.group(2))
    return {route: sorted(set(ids)) for route, ids in models.items()} | {"available": status == 0}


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
    # Persist each probe after collection so an interrupted run preserves progress.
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
    return []


def local_usage(config: dict) -> dict:
    """Aggregate today's free-model tokens from OpenCode local statistics."""
    command = config["opencodeStatsCommand"] + [
        "--days",
        str(config["opencodeStatsDays"]),
    ]
    status, output = run_command(command, config["commandTimeoutSeconds"])
    result = {
        "available": False,
        "kind": "local daily token statistics, not quota",
        "routes": {},
    }
    try:
        rows = json.loads(output).get("models", [])
    except (ValueError, AttributeError):
        return result
    if status != 0 or not isinstance(rows, list):
        return result
    for route in ("opencode", "opencode-go"):
        selected = [
            row
            for row in rows
            if isinstance(row, dict)
            and isinstance(row.get("model"), dict)
            and row["model"].get("providerID") == route
            and str(row["model"].get("id", "")).endswith("-free")
        ]
        result["routes"][route] = {
            "free_models_with_usage": len(selected),
            "tokens": sum(sum_numeric(row.get("tokens", {})) for row in selected),
        }
    result["available"] = True
    return result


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
        meters = None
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
        reset = meter.get("resetsAt")
        try:
            reset_text = (
                dt.datetime.fromtimestamp(float(reset) / 1000, dt.UTC)
                .astimezone()
                .isoformat(timespec="minutes")
            )
        except (TypeError, ValueError, OSError, OverflowError):
            reset_text = "unknown"
        percent = meter.get("percent")
        result["windows"][key] = {
            "used_percent": percent
            if isinstance(percent, (int, float)) and not isinstance(percent, bool)
            else None,
            "resets_at": reset_text,
            "limited": meter.get("limited") is True,
        }
    result["available"] = any(isinstance(value, dict) for value in result["windows"].values())
    return result


def blocked_provider(config: dict, name: str) -> dict:
    """Return a configured provider blocker and its owner action."""
    details = config["blockedProviders"][name]
    return {
        "available": False,
        "reason": details["reason"],
        "owner_action": details["ownerAction"],
    }


def _glm_percent(item: dict) -> float | None:
    # The quota endpoint reports the used share as a percentage for each limit entry.
    for key in ("percentage", "percent", "usedPercent"):
        value = item.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def _glm_reset(item: dict) -> str:
    # Normalize epoch milliseconds and ISO timestamps to local time.
    for key, value in item.items():
        if "reset" not in key.lower() and "time" not in key.lower():
            continue
        try:
            stamp = (
                dt.datetime.fromtimestamp(float(value) / 1000, dt.UTC)
                if isinstance(value, (int, float))
                else parse_datetime(value)
            )
            if stamp is not None:
                return stamp.astimezone().isoformat(timespec="minutes")
        except (TypeError, ValueError, OSError, OverflowError):
            continue
    return "n/a"


def _glm_label(item: dict, position: int) -> str:
    """Name one quota entry from its type, unit and number fields."""
    # Fall back to the list position when the entry carries no type name.
    type_name = item.get("type")
    name = type_name if isinstance(type_name, str) else f"limit {position}"
    details = [f"{key} {item[key]}" for key in ("unit", "number") if item.get(key) is not None]
    return ", ".join([name, *details])


def _glm_items(payload: object) -> list[tuple[str, dict]]:
    """Return labelled quota entries from the wrapped, list or object response forms."""
    # Unwrap the data envelope so the wrapped and direct response forms parse alike.
    if isinstance(payload, dict) and isinstance(payload.get("data"), (dict, list)):
        payload = payload["data"]
    if isinstance(payload, dict):
        payload = payload.get("limits", payload)
    if isinstance(payload, list):
        return [
            (_glm_label(item, position), item)
            for position, item in enumerate(payload, start=1)
            if isinstance(item, dict)
        ]
    if isinstance(payload, dict):
        return [(str(key), value) for key, value in payload.items() if isinstance(value, dict)]
    return []


def _keychain_state(code: int, stderr: str) -> str:
    """Map one security find-* return code to a state label that never shows its output."""
    # Codes 36, 51 and 128, or an authorization message, mean the owner must approve access.
    lowered = stderr.lower()
    if code in (36, 51, 128) or any(
        phrase in lowered for phrase in ("authorization denied", "user canceled")
    ):
        return "keychain access needs approval"
    if code == 44:
        return "key not stored in the login keychain"
    if code == 0:
        return "keychain returned an empty value"
    return f"keychain error (return code {code})"


def glm_usage() -> dict:
    """Read GLM quota windows from Z.AI and report the keychain state beside them."""
    # Test overrides skip the keychain, and the URL override points tests at a local host.
    quota_url = os.environ.get("GLM_QUOTA_URL_OVERRIDE") or GLM_QUOTA_URL
    test_key = os.environ.get("GLM_API_KEY_OVERRIDE")
    if test_key:
        return {
            **_glm_request(test_key, quota_url),
            "keychain": "test override, keychain not read",
        }
    keychain_queries = (
        ["security", "find-generic-password", "-s", GLM_KEYCHAIN_SERVICE, "-w"],
        ["security", "find-generic-password", "-s", GLM_QUOTA_URL, "-w"],
        ["security", "find-internet-password", "-s", "api.z.ai", "-w"],
    )
    states: list[str] = []
    for command in keychain_queries:
        try:
            result = subprocess.run(
                command,
                check=False,
                capture_output=True,
                text=True,
                timeout=GLM_KEYCHAIN_TIMEOUT_SECONDS,
            )
        except (OSError, subprocess.TimeoutExpired):
            states.append("keychain error (no result)")
            continue
        if result.returncode == 0 and result.stdout.strip():
            # The secret stays in this call and leaves only as the request's Authorization header.
            return {
                **_glm_request(result.stdout.strip(), quota_url),
                "keychain": "key found",
            }
        states.append(_keychain_state(result.returncode, result.stderr))
    # Approval is reported before a missing key, because it is the owner's next step.
    keychain = next(
        (
            label
            for label in (
                "keychain access needs approval",
                "key not stored in the login keychain",
            )
            if label in states
        ),
        states[-1] if states else "keychain error (no query ran)",
    )
    return {"available": False, "reason": keychain, "windows": {}, "keychain": keychain}


def _glm_request(secret: str, quota_url: str) -> dict:
    """Fetch and normalize GLM quota data without exposing the key."""
    request = urllib.request.Request(
        quota_url,
        headers={"Authorization": f"Bearer {secret}", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=GLM_TIMEOUT_SECONDS) as response:
            if response.status != 200:
                return {"available": False, "reason": f"http status {response.status}", "windows": {}}
            body = response.read(1_000_000).decode("utf-8")
        parsed = json.loads(body)
        windows: dict[str, dict] = {}
        for label, item in _glm_items(parsed):
            key = label if label not in windows else f"{label} #{len(windows) + 1}"
            windows[key] = {"used_percent": _glm_percent(item), "resets_at": _glm_reset(item)}
        if not windows:
            keys = sorted(parsed.keys()) if isinstance(parsed, dict) else []
            return {"available": False, "reason": "unrecognized response keys: " + ", ".join(keys), "windows": {}}
        return {"available": True, "windows": windows, "auth_form": "Bearer", "reason": ""}
    except urllib.error.HTTPError as exc:
        return {"available": False, "reason": f"http status {exc.code}", "windows": {}}
    except (urllib.error.URLError, TimeoutError, OSError):
        return {"available": False, "reason": "network failure", "windows": {}}
    except (ValueError, UnicodeError, TypeError):
        return {"available": False, "reason": "parse error", "windows": {}}
    # Unreachable: every pass returns or raises, and the 401/403 case continues only once.


def sum_numeric(value: object) -> int:
    """Sum numeric token counters nested in the OpenCode statistics response."""
    if isinstance(value, dict):
        return sum(sum_numeric(item) for item in value.values())
    return int(value) if isinstance(value, (int, float)) else 0


def live_counts(config: dict, thread_id: str, now: dt.datetime) -> dict:
    """Count fresh T3 app-owned children using the cap hook's state rules."""
    state = Path(config["t3StatePath"])
    uri = state.resolve().as_uri() + "?mode=ro&immutable=1"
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
            payload = json.loads(payload_text or "{}")
        except ValueError:
            payload = {}
        if payload.get("settledAt") is not None or payload.get("settledOverride") == "settled":
            continue
        stamp = parse_datetime(updated)
        if stamp and (now - stamp).total_seconds() > config["liveChildStaleSeconds"]:
            continue
        seen.add(key)
        providers.append(provider)
    free = sum(provider == "opencode" for provider in providers)
    return {
        "free": free,
        "paid": len(providers) - free,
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
        valid.append(
            {
                **record,
                "reset": reset if isinstance(reset, str) else "—",
                "stamp": stamp,
                "age_hours": max(0, (now - stamp).total_seconds() / 3600),
            }
        )
    # Oldest first, so the Probe results table reads in time order.
    valid.sort(key=lambda item: item["stamp"])
    return valid


def make_data(config: dict, thread_id: str) -> dict:
    """Collect current read-only source values."""
    now = dt.datetime.now(dt.UTC)
    return {
        "updated_at": now.astimezone().isoformat(timespec="minutes"),
        "codex": find_codex_entry(Path(config["codexSessionsPath"]), now),
        "claude": {
            name: claude_usage(config, command)
            for name, command in config["claudeAccounts"].items()
        },
        "claude_commands": config["claudeAccounts"],
        "free_models": free_models(config),
        "opencode_local_usage": local_usage(config),
        "opencode_go_usage": opencode_go_usage(config),
        "cursor_usage": blocked_provider(config, "cursor"),
        "glm_usage": glm_usage(),
        "probes": load_probes(config, now),
        "probe_freshness_hours": config["probeFreshnessHours"],
        "live": live_counts(config, thread_id, now),
    }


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


def selftest() -> int:
    """Run recorded provider payloads through parsers without network or credentials."""
    from unittest.mock import patch

    class Response:
        status = 200
        def __init__(self, payload): self.payload = payload
        def __enter__(self): return self
        def __exit__(self, *_): return False
        def read(self, _limit): return self.payload.encode()

    cases = [
        ("sign-out", None, "unknown"),
        ("access denied", urllib.error.HTTPError("fixture", 403, "denied", {}, None), "unknown"),
        ("malformed payload", "{broken", "unknown"),
        ("timeout", TimeoutError(), "unknown"),
        ("exhausted limit", json.dumps({"data": {"limits": [{"type": "tokens", "percentage": 100, "nextResetTime": 0}]}}), "window"),
        ("missing reset", json.dumps({"data": {"limits": [{"type": "tokens", "percentage": 5}]}}), "unknown"),
    ]
    for name, fixture, expected in cases:
        calls = []
        def fake_urlopen(request, timeout):
            calls.append((request, timeout))
            if isinstance(fixture, Exception): raise fixture
            return Response(fixture or "null")
        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = _glm_request("fixture-secret", "https://fixture.invalid/quota")
        windows = result.get("windows", {})
        actual = "window" if windows and all(row["resets_at"] != "n/a" for row in windows.values()) else "unknown"
        if name == "exhausted limit" and windows:
            actual = "window" if next(iter(windows.values()))["used_percent"] == 100 else "unknown"
        if len(calls) > 1 or (calls and calls[0][1] != 10) or actual != expected:
            print(f"{name}: FAIL")
            return 1
        print(f"{name}: {actual}")
    opened = []
    real_open = open
    def traced_open(path, *args, **kwargs):
        value = str(path).lower()
        if any(word in value for word in ("env", "key", "token", "secret")):
            opened.append(value)
        return real_open(path, *args, **kwargs)
    with patch("builtins.open", side_effect=traced_open):
        parsed = _glm_items({"data": {"limits": [{"type": "tokens", "percentage": 1}]}})
        _glm_percent(parsed[0][1])
        _glm_reset(parsed[0][1])
    print(f"credential access audit: {len(opened)} matching file opens")
    return int(bool(opened))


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


def _percent_text(value: object) -> str:
    """Format a used percentage, or n/a when the endpoint gave none."""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return f"{value:g}%"
    return "n/a"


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
            f"{label}: {_percent_text(meter.get('used_percent'))} used, "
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
                f" ({probe['message_summary'].removeprefix('T3 route failing: ')})"
                if probe["status"] != "ok"
                else ""
            )
            + f" at {probe['probed_at']}"
            for model, probe in probes.items()
        )
        if probes
        else "no T3 probe recorded"
    )
    return quota, route, f"keychain: {glm.get('keychain', 'not checked')}"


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


def markdown(data: dict) -> str:
    """Render a compact account and route usage table."""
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
        tokens = usage.get("routes", {}).get(route, {}).get("tokens", "?")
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
    for name, entry in (("Cursor Pro", data["cursor_usage"]),):
        route = "cursor" if name == "Cursor Pro" else "GLM"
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
    return "\n".join(rows)


def update_snapshot(path: Path, data: dict) -> None:
    """Update the timestamp, measured account rows, and numeric live counts."""
    text = path.read_text(encoding="utf-8")
    text, changed = re.subn(
        r"(?m)^Updated: .*?$", f"Updated: {data['updated_at']} local.", text, count=1
    )
    if changed != 1:
        raise ValueError("snapshot Updated line not found")
    windows, lines = (data.get("codex") or {}).get("windows", {}), text.splitlines()
    for index, line in enumerate(lines):
        if not line.startswith("| Codex ("):
            continue
        account = line.split("|", 2)[1].strip()
        key = "primary" if "plus plan" in account else "secondary"
        window = windows.get(key)
        length, used, reset = window_text(window)
        state = (
            "window reopened, use unmeasured"
            if window and used == "?"
            else f"{used}, resets {reset}"
        )
        source = "newest limit_id: codex entry in ~/.codex/sessions"
        lines[index] = f"| {account} | {length} | {state} | {source} |"
    for index, line in enumerate(lines):
        # Claude account rows are keyed by the first cell: the T3 instance id or the main chat label
        cell = line.split("|", 2)[1].strip() if line.startswith("| ") else ""
        name = next(
            (key for key in data["claude"] if cell == key or cell.startswith(f"{key} (")),
            None,
        )
        if name:
            info = data["claude"][name]
            lines[index] = (
                f"| {cell} | 5 h + 7 d | session/week {_claude_pair(info)} | "
                f'{_claude_resets(info)}; `{" ".join(data["claude_commands"][name])} -p "/usage"` |'
            )
    go_windows = data["opencode_go_usage"].get("windows", {})
    for index, line in enumerate(lines):
        if line.startswith("| OpenCode Go ("):
            cells = [cell.strip() for cell in line.strip("|").split("|")]
            window_key = (
                "rolling" if cells[1] == "5 h" else "weekly" if cells[1] == "7 d" else "monthly"
            )
            window = go_windows.get(window_key)
            if window:
                used = (
                    "?" if window["used_percent"] is None else f"{window['used_percent']:g}% used"
                )
                state = f"{used}, resets {window['resets_at']}"
            else:
                state = data["opencode_go_usage"].get("reason", "no data")
            lines[index] = (
                f"| {cells[0]} | {cells[1]} | {state} | opencode api experimental.usage.limits |"
            )
    for index, line in enumerate(lines):
        entry = data["cursor_usage"] if line.startswith("| Cursor ") else None
        if entry:
            account = line.split("|", 2)[1].strip()
            route = "cursor" if line.startswith("| Cursor ") else "GLM"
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
            # A fresh ok probe means the route answers, so it is not blocked.
            label = "available" if probe and probe["status"] == "ok" else "blocked"
            lines[index] = f"| {account} | {label} | {detail} | {source} |"
        if line.startswith("| GLM Agent "):
            quota, route, keychain = _glm_cells(data)
            probe = _glm_t3_probe(data)
            lines[index] = (
                f"| {line.split('|', 2)[1].strip()} | {_glm_state(data)} | "
                f"{quota}; {route}; {keychain} | {probe['probed_at'] if probe else 'not recorded'} |"
            )
    if "| Model | Route | Status |" in lines:
        # The Free lanes table is rebuilt from the ledger, keeping the models it already lists.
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
    live = data["live"]
    for index, line in enumerate(lines):
        if line.startswith("Free ") and " of " in line:
            # Free and paid counts share one line, so both are replaced in it.
            line = re.sub(r"Free \d+ of \d+", f"Free {live['free']} of {live['free_cap']}", line)
            lines[index] = re.sub(
                r"Paid \d+ of \d+", f"Paid {live['paid']} of {live['paid_cap']}", line
            )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    """Run one requested output mode."""
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    for mode in ("json", "md", "line", "write", "probe", "lanes"):
        modes.add_argument(f"--{mode}", action="store_true")
    modes.add_argument("--selftest", action="store_true")
    parser.add_argument("--record-probe", nargs=3, metavar=("ROUTE", "MODEL", "STATUS"))
    parser.add_argument("--reason", default="")
    parser.add_argument("--probed-at", help="Local timestamp for a recorded T3 result")
    parser.add_argument("--thread-id", help="Override the configured orchestrator thread id")
    args = parser.parse_args()
    try:
        config = load_config()
        if args.selftest:
            return selftest()
        thread_id = args.thread_id or os.environ.get("T3_ORCHESTRATOR_THREAD_ID")
        if args.record_probe:
            route, model, status = args.record_probe
            if status not in {"ok", "failed"}:
                parser.error("--record-probe STATUS must be ok or failed")
            record_probe(config, route, model, status, args.reason, args.probed_at)
            return 0
        if not any((args.json, args.md, args.line, args.write, args.probe, args.lanes, args.selftest)):
            parser.error("select an output mode or --selftest")
        if args.lanes:
            live = live_counts(
                config, thread_id or config["orchestratorThreadId"], dt.datetime.now(dt.UTC)
            )
            print(lanes_line(live))
            return 0
        if args.probe:
            probe_all(config)
        data = make_data(config, thread_id or config["orchestratorThreadId"])
        if args.json:
            # `stamp` is an internal datetime used to order probe rows, not output data.
            for probe in data["probes"]:
                probe.pop("stamp", None)
            print(json.dumps(data, indent=2, ensure_ascii=False))
        elif args.md:
            print(markdown(data))
        elif args.line:
            print(summary_line(data))
        else:
            update_snapshot(Path(config["snapshotPath"]), data)
            print(f"Updated: {config['snapshotPath']}")
            print(markdown(data))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as exc:
        print(f"limits snapshot: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
