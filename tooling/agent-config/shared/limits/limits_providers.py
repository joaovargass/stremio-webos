from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Isolated mode (-I) leaves this folder off sys.path; sibling readers live here.
sys.path.insert(0, str(HERE))
GLM_TIMEOUT_SECONDS = 10
GLM_KEYCHAIN_TIMEOUT_SECONDS = 4
COMMAND_TIMEOUT_SECONDS = 30
GLM_KEYCHAIN_SERVICE = "lg-tv-zai-api-key"
GLM_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit"
PRIVACY_BLOCKED_MODELS = {"flint-v1.1-free", "iceman-contributor-free"}
FREE_ROUTES = ("opencode", "opencode-go")
# Unix stamps at or above this value are milliseconds; smaller values are seconds.
EPOCH_MS_MIN = 1_000_000_000_000

# Provider IDs, not model suffixes, determine free lane ownership.


def load_config() -> dict:
    """Load paths and limits from the adjacent settings file."""
    config = json.loads((HERE / "settings.json").read_text(encoding="utf-8"))
    for key, value in config.items():
        if isinstance(value, str):
            config[key] = os.path.expanduser(value)
    return config


def parse_datetime(value: object) -> dt.datetime | None:
    """Parse ISO timestamps; Codex session timestamps document UTC when zone-less."""
    if not isinstance(value, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed.replace(tzinfo=dt.UTC) if parsed.tzinfo is None else parsed


def parse_epoch(value: object) -> dt.datetime | None:
    """Parse a Unix epoch. Values at or above EPOCH_MS_MIN are milliseconds; others are seconds."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number <= 0:
        return None
    seconds = number / 1000 if number >= EPOCH_MS_MIN else number
    try:
        return dt.datetime.fromtimestamp(seconds, dt.UTC)
    except (OSError, OverflowError, ValueError):
        return None


def parse_reset(value: object) -> dt.datetime | None:
    """Parse a reset stamp from an ISO string or a Unix epoch in seconds or milliseconds."""
    return parse_datetime(value) or parse_epoch(value)


def codex_window(raw: dict, captured: dt.datetime, now: dt.datetime) -> dict:
    """Normalize a Codex window and mark measurements whose reset has passed."""
    try:
        reset = dt.datetime.fromtimestamp(float(raw["resets_at"]), dt.UTC)
    except (KeyError, TypeError, ValueError, OSError, OverflowError):
        return {"used_percent": None, "window_minutes": raw.get("window_minutes"),
                "resets_at": "unknown", "state": "unreadable reset", "captured_at": captured.astimezone().isoformat(timespec="seconds")}
    percent = raw.get("used_percent")
    valid_percent = isinstance(percent, (int, float)) and not isinstance(percent, bool)
    stale = now >= reset
    return {
        "used_percent": percent if valid_percent and not stale else None,
        "window_minutes": raw.get("window_minutes"),
        "resets_at": reset.astimezone().isoformat(timespec="minutes"),
        "state": "window reopened, use unmeasured" if stale else "measured" if valid_percent else "unreadable percent",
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


def run_command(command: list[str], timeout: int | None = None) -> tuple[int, str]:
    """Run a configured local CLI without shell expansion."""
    try:
        result = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            timeout=timeout if timeout is not None else COMMAND_TIMEOUT_SECONDS,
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
    unmatched = False
    for line in output.splitlines():
        stripped = line.strip()
        match = re.fullmatch(r"([A-Za-z0-9_-]+)/([A-Za-z0-9._+:-]+)", stripped)
        if match and match.group(2).endswith("-free") and match.group(1) in models:
            models[match.group(1)].append(match.group(2))
        elif stripped and "/" in stripped:
            unmatched = True
    extra = {"available": status == 0}
    if unmatched:
        extra["unmatched_lines"] = True
    return {route: sorted(set(ids)) for route, ids in models.items()} | extra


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
        result["reason"] = "parse error"
        return result
    if status != 0 or not isinstance(rows, list):
        result["reason"] = f"CLI error (exit {status})" if status != 0 else "no data"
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


def blocked_provider(config: dict, name: str) -> dict:
    """Return a configured provider blocker and its owner action."""
    details = config["blockedProviders"][name]
    return {
        "available": False,
        "reason": details["reason"],
        "owner_action": details["ownerAction"],
    }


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


def sum_numeric(value: object) -> int:
    if isinstance(value, dict):
        return sum(sum_numeric(item) for item in value.values())
    return int(value) if isinstance(value, (int, float)) else 0


def __getattr__(name: str):
    """Load provider readers on first use so this module never circular-imports them."""
    # glm_usage and opencode_go_usage import this module at load time.
    if name == "glm_usage":
        from limits_glm import glm_usage

        return glm_usage
    if name == "opencode_go_usage":
        from limits_opencode_usage import opencode_go_usage

        return opencode_go_usage
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
