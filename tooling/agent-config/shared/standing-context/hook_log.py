"""Append agent hook invocation records to the project hooks log.

Every project hook, guard or script writes exactly one JSON line per run to
``T/logs/agent-hooks/<hook-name>/current.jsonl``; the schema is
``briefs/structure.md`` section 8.2. When ``current.jsonl`` reaches 5 MB the
writer renames it into ``<hook-name>/shard-NN/part.jsonl`` and starts a new
``current.jsonl``. The newest 10 shards are kept; older shard folders are
removed after the line is written. A hook that cannot write its line still
exits with its own code: the write errors are swallowed here and the caller
keeps its own exit path.

Use as a library (``log_invocation``) or from a shell hook through the CLI::

    python3 -B -I hook_log.py --name after-compact --trigger SessionStart:compact \
        --decision allow --reason "re-grounding order injected" --started-at-ms 1730000000000
"""

from __future__ import annotations

import argparse
import fcntl
import json
import re
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS_DIR))  # noqa: E402
LOGS_DIR = TOOLS_DIR.parents[1] / "logs" / "agent-hooks"
ROTATE_BYTES = 5_000_000
MAX_SHARDS = 10
DECISIONS = ("allow", "deny", "observe", "error", "skip")
NAME_PATTERN = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
_TOKEN = r"[A-Za-z0-9._\-+=/]{8,}"
SECRET_PATTERNS = (
    re.compile(r"(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}"),
    re.compile(rf"(?i)(?<![A-Za-z])Bearer\s+{_TOKEN}"),
    re.compile(rf"(?i)(?:api[_-]?key|token)\s*[=:]\s*{_TOKEN}"),
    re.compile(r"(?i)(?:password|passwd|pwd)\s*[=:]\s*\S{4,}"),
    re.compile(r"(?i)Authorization\s*:\s*Basic\s+\S+"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{20,}"),
    re.compile(r"AIza[0-9A-Za-z\-_]{20,}"),
    re.compile(r"xox[baprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
    re.compile(r"://[^\s/@:]+:[^\s/@]+@"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----", re.DOTALL),
)


def _shard_folders(parent: Path) -> list[Path]:
    """Return shard directories under parent, sorted by numeric suffix."""
    folders = [
        folder
        for folder in parent.glob("shard-*")
        if len(folder.name.split("-")) > 1 and folder.name.split("-")[1].isdigit()
    ]
    folders.sort(key=lambda folder: int(folder.name.split("-")[1]))
    return folders


def _rotate(current: Path) -> None:
    """Rename a full current.jsonl into the next shard folder."""
    folders = _shard_folders(current.parent)
    numbers = [int(folder.name.split("-")[1]) for folder in folders]
    target = current.parent / f"shard-{max(numbers, default=0) + 1:02d}"
    target.mkdir(parents=True, exist_ok=True)
    current.rename(target / "part.jsonl")


def _prune_shards(parent: Path) -> None:
    """Remove shard folders beyond the 10-shard retention, best effort."""
    folders = _shard_folders(parent)
    for stale in folders[:-MAX_SHARDS]:
        stale_path = stale / "part.jsonl"
        stale_path.unlink(missing_ok=True)
        stale_path.parent.rmdir()


def _reason_text(reason: object) -> str:
    """Return a one-line reason with common secret shapes redacted."""
    # Over-redaction is acceptable; ordinary words such as task-run must stay intact.
    text = " ".join(str(reason).split())[:200]
    for pattern in SECRET_PATTERNS:
        text = pattern.sub("[redacted]", text)
    return text


def _write_current(current: Path, record: dict) -> None:
    """Rotate when full, then append one JSON line to current.jsonl."""
    # Rotation happens before the append so the new line always lands in current.jsonl.
    if current.exists() and current.stat().st_size >= ROTATE_BYTES:
        _rotate(current)
    with current.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def _append_locked(folder: Path, record: dict) -> None:
    """Append one record under the folder lock, then prune old shards."""
    # Prune under the same lock so two writers cannot drop each other's new shard.
    current = folder / "current.jsonl"
    with (folder / ".lock").open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            _write_current(current, record)
        finally:
            try:
                _prune_shards(current.parent)
            except OSError:
                pass
            fcntl.flock(lock, fcntl.LOCK_UN)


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
        if not isinstance(name, str) or not isinstance(decision, str):
            return False
        if not NAME_PATTERN.match(name):
            raise ValueError(f"hook name {name!r} is not kebab-case")
        if decision not in DECISIONS:
            raise ValueError(f"decision {decision!r} is outside the schema enum")
        if duration_ms is None:
            end = time.time() * 1000
            duration_ms = int(max(0, end - (started_at_ms if started_at_ms is not None else end)))
        now = datetime.now(UTC)
        record = {
            "schema_version": 1,
            "name": name,
            "trigger": _reason_text(trigger)[:120],
            "time": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "duration_ms": int(max(0, duration_ms)),
            "decision": decision,
            "reason": _reason_text(reason),
        }
        if session:
            record["session"] = _reason_text(session)[:120]
        folder = LOGS_DIR / name
        folder.mkdir(parents=True, exist_ok=True)
        _append_locked(folder, record)
        return True
    except (OSError, TypeError, ValueError):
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
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
