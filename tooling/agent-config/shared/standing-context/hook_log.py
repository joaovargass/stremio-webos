"""Append agent hook invocation records to the project hooks log.

Every project hook, guard or script writes exactly one JSON line per run to
``T/logs/agent-hooks/<hook-name>/current.jsonl``; the schema is
``briefs/structure.md`` section 8.2. When ``current.jsonl`` reaches 5 MB the
writer renames it into ``<hook-name>/shard-NN/part.jsonl`` and starts a new
``current.jsonl``, so rotation never moves or deletes a file. A hook that
cannot write its line still exits with its own code: the write errors are
swallowed here and the caller keeps its own exit path.

Use as a library (``log_invocation``) or from a shell hook through the CLI::

    python3 -B -I hook_log.py --name after-compact --trigger SessionStart:compact \
        --decision allow --reason "re-grounding order injected" --started-at-ms 1730000000000
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
LOGS_DIR = TOOLS_DIR.parents[1] / "logs" / "agent-hooks"
ROTATE_BYTES = 5_000_000
DECISIONS = ("allow", "deny", "observe", "error", "skip")
NAME_PATTERN = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")


def _rotate(name: str, current: Path) -> None:
    """Rename a full current.jsonl into the next shard folder."""
    shards = [
        int(folder.name.split("-")[1])
        for folder in current.parent.glob("shard-*")
        if folder.name.split("-")[1].isdigit()
    ]
    target = current.parent / f"shard-{max(shards, default=0) + 1:02d}"
    target.mkdir(parents=True, exist_ok=True)
    current.rename(target / "part.jsonl")


def log_invocation(
    name: str,
    trigger: str,
    decision: str,
    reason: str,
    started_at_ms: float | None = None,
    duration_ms: int | None = None,
    session: str | None = None,
) -> bool:
    """Append one schema line for ``name``; return True when the line was written.

    Args:
        name: Kebab-case hook name; it must equal the log folder name.
        trigger: Event and matcher, for example ``UserPromptSubmit`` or ``git:pre-commit``.
        decision: One of ``allow``, ``deny``, ``observe``, ``error``, ``skip``.
        reason: One line up to 200 characters; on ``deny`` the reason the agent sees.
        started_at_ms: Wall-clock epoch milliseconds when the hook run began; used
            when ``duration_ms`` is not given.
        duration_ms: Wall time of the hook run in milliseconds; wins over ``started_at_ms``.
        session: Optional session or thread id.
    """
    try:
        if not NAME_PATTERN.match(name):
            raise ValueError(f"hook name {name!r} is not kebab-case")
        if decision not in DECISIONS:
            raise ValueError(f"decision {decision!r} is outside the schema enum")
        if duration_ms is None:
            end = time.time() * 1000
            duration_ms = int(max(0, end - (started_at_ms if started_at_ms is not None else end)))
        record = {
            "schema_version": 1,
            "name": name,
            "trigger": str(trigger)[:120],
            "time": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + f".{int(time.time() * 1000) % 1000:03d}Z",
            "duration_ms": int(max(0, duration_ms)),
            "decision": decision,
            "reason": " ".join(str(reason).split())[:200],
        }
        if session:
            record["session"] = str(session)[:120]
        folder = LOGS_DIR / name
        folder.mkdir(parents=True, exist_ok=True)
        current = folder / "current.jsonl"
        if current.exists() and current.stat().st_size >= ROTATE_BYTES:
            _rotate(name, current)
        with current.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        return True
    except OSError:
        # The hook keeps its own exit code even when the log line cannot be written.
        return False


def main(argv: list[str] | None = None) -> int:
    """Write one invocation line from CLI arguments and exit 0."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--name", required=True, help="kebab-case hook name, equal to the log folder")
    parser.add_argument("--trigger", required=True, help="event and matcher, for example UserPromptSubmit")
    parser.add_argument("--decision", default="allow", choices=DECISIONS)
    parser.add_argument("--reason", required=True, help="one line, up to 200 characters")
    parser.add_argument("--started-at-ms", type=float, default=None, help="epoch ms when the hook run began")
    parser.add_argument("--duration-ms", type=int, default=None, help="wall time of the hook run")
    parser.add_argument("--session", default=None, help="optional session or thread id")
    args = parser.parse_args(argv)
    written = log_invocation(
        args.name,
        args.trigger,
        args.decision,
        args.reason,
        started_at_ms=args.started_at_ms,
        duration_ms=args.duration_ms,
        session=args.session,
    )
    if not written:
        print(f"hook log line for {args.name} was not written", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
