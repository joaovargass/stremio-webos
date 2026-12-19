from __future__ import annotations

import json
import urllib.error
import urllib.request
from unittest.mock import patch

from limits_providers import _glm_items, _glm_percent, _glm_request, _glm_reset


def selftest() -> int:
    """Run recorded provider payloads through parsers without network or credentials."""
    if _run_request_cases():
        return 1
    return _audit_credential_access()


def _run_request_cases() -> int:
    class Response:
        status = 200

        def __init__(self, payload):
            self.payload = payload

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self, _limit):
            return self.payload.encode()

    cases = [
        ("sign-out", None, "unknown"),
        ("access denied", urllib.error.HTTPError("fixture", 403, "denied", {}, None), "unknown"),
        ("malformed payload", "{broken", "unknown"),
        ("timeout", TimeoutError(), "unknown"),
        (
            "exhausted limit",
            json.dumps(
                {"data": {"limits": [{"type": "tokens", "percentage": 100, "nextResetTime": 0}]}}
            ),
            "window",
        ),
        (
            "missing reset",
            json.dumps({"data": {"limits": [{"type": "tokens", "percentage": 5}]}}),
            "unknown",
        ),
    ]
    for name, fixture, expected in cases:
        calls = []

        def fake_urlopen(request, timeout, fixture=fixture, calls=calls):
            calls.append((request, timeout))
            if isinstance(fixture, Exception):
                raise fixture
            return Response(fixture or "null")

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            result = _glm_request("fixture-secret", "https://fixture.invalid/quota")
        actual = _result_kind(name, result)
        if _case_failed(name, calls, actual, expected):
            return 1
        print(f"{name}: {actual}")
    return 0


def _case_failed(name: str, calls: list, actual: str, expected: str) -> bool:
    if len(calls) > 1 or (calls and calls[0][1] != 10) or actual != expected:
        print(f"{name}: FAIL")
        return True
    return False


def _result_kind(name: str, result: dict) -> str:
    windows = result.get("windows", {})
    actual = (
        "window"
        if windows and all(row["resets_at"] != "n/a" for row in windows.values())
        else "unknown"
    )
    if name == "exhausted limit" and windows:
        return "window" if next(iter(windows.values()))["used_percent"] == 100 else "unknown"
    return actual


def _audit_credential_access() -> int:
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
