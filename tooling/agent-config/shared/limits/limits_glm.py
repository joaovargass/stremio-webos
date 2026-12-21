"""Read GLM quota data and normalize its documented UTC and zoned reset values."""
from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from limits_providers import (  # noqa: E402
    GLM_KEYCHAIN_SERVICE,
    GLM_KEYCHAIN_TIMEOUT_SECONDS,
    GLM_QUOTA_URL,
    GLM_TIMEOUT_SECONDS,
    _keychain_state,
    parse_reset,
)

RESET_KEYS = ("reset", "resetTime", "reset_time", "nextResetTime")


def _glm_percent(item: dict) -> float | None:
    for key in ("percentage", "percent", "usedPercent"):
        value = item.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def _glm_reset_stamp(item: dict) -> dt.datetime | None:
    """Return the first parseable GLM reset stamp, ISO or Unix epoch, in UTC."""
    # Display and staleness share this stamp so a numeric reset cannot stay current after it passes.
    for key in RESET_KEYS:
        if key not in item:
            continue
        stamp = parse_reset(item[key])
        if stamp is not None:
            return stamp
    return None


def _glm_reset(item: dict) -> str:
    stamp = _glm_reset_stamp(item)
    if stamp is None:
        return "n/a"
    return stamp.astimezone().isoformat(timespec="minutes")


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
            reset_stamp = _glm_reset_stamp(item)
            reset_text = (
                reset_stamp.astimezone().isoformat(timespec="minutes")
                if reset_stamp is not None
                else "n/a"
            )
            percent = _glm_percent(item)
            if reset_stamp is not None and reset_stamp <= dt.datetime.now(dt.UTC):
                percent = None
            windows[key] = {"used_percent": percent, "resets_at": reset_text}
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


