#!/usr/bin/env python3
"""Run the existing SessionStart command with synthetic event payloads."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
HOOK = PROJECT / ".claude" / "hooks" / "after-compact.sh"
HOOK_LOG_LINE = re.compile(
    r"python3 -B -I \"\$HOOK_LOG\"[^\n]*\\\n[^\n]*\n?",
)


def _patched_hook(work: Path) -> Path:
    """Copy the live hook and drop the hook-log write so the checker is read-only."""
    # The live hook hardcodes ROOT and always writes the project hook log.
    text = HOOK.read_text(encoding="utf-8")
    patched, replaced = HOOK_LOG_LINE.subn("true", text, count=1)
    if replaced != 1:
        raise RuntimeError("hook log line did not match; refusing to run the live hook unchanged")
    copy = work / "after-compact.sh"
    copy.write_text(patched, encoding="utf-8")
    copy.chmod(0o755)
    return copy


def _run_source(hook: Path, source: str, env: dict[str, str]) -> dict[str, object]:
    """Run one SessionStart source against the patched hook copy."""
    payload = json.dumps({"hook_event_name": "SessionStart", "source": source}) + "\n"
    try:
        result = subprocess.run(
            ["/bin/sh", str(hook)],
            input=payload,
            text=True,
            capture_output=True,
            env=env,
            check=False,
            timeout=30,
        )
    except subprocess.TimeoutExpired:
        print(
            f"SessionStart hook timed out for {source} after 30 seconds",
            file=sys.stderr,
        )
        raise
    return {
        "source": source,
        "exit_code": result.returncode,
        "stdout": result.stdout,
        "stderr": result.stderr,
        "line_count": len(result.stdout.splitlines()),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=("compact", "startup", "resume", "all"), required=True)
    args = parser.parse_args()
    sources = ("compact", "startup", "resume") if args.source == "all" else (args.source,)
    if not HOOK.is_file():
        print(json.dumps({"hook": str(HOOK), "fixtures": [
            {"source": source, "exit_code": 127, "stdout": "", "stderr": "hook missing", "line_count": 0}
            for source in sources
        ]}, ensure_ascii=False, indent=2))
        return 1
    env = os.environ.copy()
    env["CLAUDE_PROJECT_DIR"] = str(PROJECT)
    results = []
    with tempfile.TemporaryDirectory(prefix="compact-hook-") as work:
        try:
            hook = _patched_hook(Path(work))
        except RuntimeError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        for source in sources:
            try:
                results.append(_run_source(hook, source, env))
            except subprocess.TimeoutExpired:
                return 1
    print(json.dumps({"hook": str(HOOK), "fixtures": results}, ensure_ascii=False, indent=2))
    if any(result["exit_code"] != 0 for result in results):
        return 1
    if args.source == "compact":
        required = ("INDEX.md", "HANDOFF_PROMPT.md", "REQUESTS.md")
        return 0 if all(path in results[0]["stdout"] for path in required) else 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
