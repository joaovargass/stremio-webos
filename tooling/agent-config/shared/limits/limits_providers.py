from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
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
        entry = _codex_file_entry(path, now)
        if entry is not None:
            return entry
    return None


def _codex_file_entry(path: Path, now: dt.datetime) -> dict | None:
    try:
        with path.open(encoding="utf-8", errors="replace") as handle:
            usable = [row for line in handle if (row := _codex_event(line)) is not None]
    except OSError:
        return None
    if not usable:
        return None
    stamp, primary, secondary = max(usable, key=lambda row: row[0])
    return {
        "captured_at": stamp.astimezone().isoformat(timespec="seconds"),
        "source": str(path),
        "windows": {
            "primary": codex_window(primary, stamp, now),
            "secondary": codex_window(secondary, stamp, now),
        },
    }


def _codex_event(line: str) -> tuple[dt.datetime, dict, dict] | None:
    if '"limit_id"' not in line:
        return None
    try:
        event = json.loads(line)
    except ValueError:
        return None
    payload = event.get("payload", {}) if isinstance(event, dict) else {}
    rates = payload.get("rate_limits", {}) if isinstance(payload, dict) else {}
    if rates.get("limit_id") != "codex":
        return None
    primary, secondary = rates.get("primary"), rates.get("secondary")
    if not isinstance(primary, dict) or not isinstance(secondary, dict):
        return None
    stamp = parse_datetime(event.get("timestamp"))
    return (stamp, primary, secondary) if stamp is not None else None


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
    for key in ("percentage", "percent", "usedPercent"):
        value = item.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def _glm_reset(item: dict) -> str:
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
                return {
                    "available": False,
                    "reason": f"http status {response.status}",
                    "windows": {},
                }
            body = response.read(1_000_000).decode("utf-8")
        parsed = json.loads(body)
        windows: dict[str, dict] = {}
        for label, item in _glm_items(parsed):
            key = label if label not in windows else f"{label} #{len(windows) + 1}"
            windows[key] = {"used_percent": _glm_percent(item), "resets_at": _glm_reset(item)}
        if not windows:
            keys = sorted(parsed.keys()) if isinstance(parsed, dict) else []
            return {
                "available": False,
                "reason": "unrecognized response keys: " + ", ".join(keys),
                "windows": {},
            }
        return {"available": True, "windows": windows, "auth_form": "Bearer", "reason": ""}
    except urllib.error.HTTPError as exc:
        return {"available": False, "reason": f"http status {exc.code}", "windows": {}}
    except (urllib.error.URLError, TimeoutError, OSError):
        return {"available": False, "reason": "network failure", "windows": {}}
    except (ValueError, UnicodeError, TypeError):
        return {"available": False, "reason": "parse error", "windows": {}}


def sum_numeric(value: object) -> int:
    if isinstance(value, dict):
        return sum(sum_numeric(item) for item in value.values())
    return int(value) if isinstance(value, (int, float)) else 0
