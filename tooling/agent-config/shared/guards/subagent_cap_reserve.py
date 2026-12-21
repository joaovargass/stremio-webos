"""Reservation ledger that closes the launch race of the subagent cap hook.

Two launches judged at the same moment both read the same live count, because a started
child shows up in the thread state only after the hook has allowed the call. Each allowed
launch records the pool counts it expects after it starts, keyed to that launch; the next
judge, holding the same lock, counts the larger of the live number and the expected number
for each pool, so the second launch of a pair at the cap is denied. Age uses a monotonic
clock so a wall-clock jump does not drop a live reservation.
"""

from __future__ import annotations

import fcntl
import json
import math
import os
import stat
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

RESERVATION_TTL_SECONDS = 20.0
POOLS = 3
MAX_EXPECTED = 50
# One sqlite busy timeout plus a retry; the caller retries if the holder still runs.
LOCK_WAIT_SECONDS = 4.0
DIR_MODE = 0o700
FILE_MODE = 0o600
LOCK_POLL_SECONDS = 0.02


class LockTimeoutError(OSError):
    """The reservation flock was not taken before the wait deadline."""

    # Distinct from ledger OSError so the judge can tell the caller to retry the same call.


def ledger_dir() -> Path:
    """Return the per-user folder that holds the lock and ledger files."""
    # The folder override exists only for fixture runs, so the live hook never reads it.
    override = (
        os.environ.get("SUBAGENT_CAP_RESERVE_DIR")
        if os.environ.get("SUBAGENT_CAP_TEST") == "1"
        else None
    )
    if override:
        return Path(override)
    cache = Path(os.environ.get("XDG_CACHE_HOME") or (Path.home() / ".cache"))
    return cache / "agents-general" / "subagent-cap-reservations"


def now_mono() -> float:
    """Return the monotonic clock used for reservation age, or a fixture override."""
    override = (
        os.environ.get("SUBAGENT_CAP_NOW_MONO")
        if os.environ.get("SUBAGENT_CAP_TEST") == "1"
        else None
    )
    if override:
        return float(override)
    return time.monotonic()


def _finite_number(value: object) -> float | None:
    """Return a finite float, or None when the value cannot be used as a timestamp."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _ensure_private_dir(folder: Path) -> None:
    """Create the ledger folder at mode 0700 and refuse a foreign or linked directory."""
    folder.mkdir(mode=DIR_MODE, parents=True, exist_ok=True)
    if folder.is_symlink():
        raise OSError("reservation folder is a symlink")
    info = folder.stat()
    if info.st_uid != os.getuid():
        raise OSError("reservation folder owner mismatch")
    if stat.S_IMODE(info.st_mode) != DIR_MODE:
        os.chmod(folder, DIR_MODE)


def _open_nofollow(path: Path, flags: int, mode: int = FILE_MODE) -> int:
    """Open a ledger path without following a symlink."""
    return os.open(path, flags | os.O_NOFOLLOW | os.O_CLOEXEC, mode)


def _acquire_lock(fd: int, deadline: float) -> None:
    """Take an exclusive flock, raising OSError when the deadline passes."""
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError as exc:
            if time.monotonic() >= deadline:
                raise LockTimeoutError("reservation lock wait exceeded") from exc
            time.sleep(LOCK_POLL_SECONDS)


class Ledger:
    """Expected pool counts of the launches allowed within the reservation window."""

    def __init__(self, path: Path, now: float, session_id: str) -> None:
        self.path = path
        self.now = now
        self.session_id = session_id
        self.mono = now_mono()
        self.rows = self._load()
        self._seq = 0

    def _row_age(self, row: dict) -> float | None:
        """Return monotonic age when stored, else wall-clock age of a legacy row."""
        stamp = _finite_number(row.get("mono"))
        if stamp is not None:
            return self.mono - stamp
        stamp = _finite_number(row.get("at"))
        if stamp is not None:
            return self.now - stamp
        return None

    def _keep_row(self, row: object) -> bool:
        """Return whether a ledger row is a live reservation of this chat."""
        if not isinstance(row, dict):
            return False
        expected = row.get("expected")
        if not isinstance(expected, list) or len(expected) != POOLS:
            return False
        age = self._row_age(row)
        if age is None:
            return False
        # A reboot resets monotonic time; a stamp from the previous boot looks far in the future.
        if age < -RESERVATION_TTL_SECONDS:
            return False
        # A small backward clock jump yields a negative age; keep the keyed launch.
        if age < 0:
            return True
        return age <= RESERVATION_TTL_SECONDS

    def _load(self) -> list[dict]:
        """Read the ledger rows that have not expired yet."""
        try:
            fd = _open_nofollow(self.path, os.O_RDONLY)
        except FileNotFoundError:
            return []
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            raw = handle.read()
        try:
            rows = json.loads(raw) if raw.strip() else []
        except ValueError:
            rows = None
        if not isinstance(rows, list):
            # A corrupt ledger is replaced with empty under the lock, not ignored.
            self.rows = []
            self._write()
            return []
        return [row for row in rows if self._keep_row(row)]

    def floor(self) -> tuple[int, int, int]:
        """Return the largest expected count of each pool among the unexpired rows."""
        best = [0] * POOLS
        for row in self.rows:
            for index, value in enumerate(row["expected"]):
                if isinstance(value, int) and not isinstance(value, bool):
                    best[index] = max(best[index], min(value, MAX_EXPECTED))
        return best[0], best[1], best[2]

    def drop_covered(self, live: tuple[int, int, int], started_after: object = None) -> None:
        """Drop launch rows covered by live children or by a child row started after the launch."""
        kept = []
        for row in self.rows:
            extra = started_after(row.get("at")) if started_after is not None else (0, 0, 0)
            counts = tuple(live[i] + extra[i] for i in range(POOLS))
            if not _row_covered(row, counts):
                kept.append(row)
        if len(kept) != len(self.rows):
            self.rows = kept
            self._write()

    def youngest_age(self) -> float | None:
        """Return the age in seconds of the newest unexpired reservation, or None."""
        ages = [age for row in self.rows if (age := self._row_age(row)) is not None and age >= 0]
        return min(ages) if ages else None

    def record(
        self,
        expected: tuple[int, int, int],
        requested: tuple[int, int, int] | None = None,
    ) -> None:
        """Store the pool counts expected once the allowed launch has started."""
        self._seq += 1
        token = f"{self.session_id}:{self.mono:.6f}:{os.getpid()}:{self._seq}"
        added = list(requested if requested is not None else expected)
        self.rows.append(
            {
                "at": self.now,
                "mono": self.mono,
                "launch": token,
                "expected": list(expected),
                "requested": added,
            }
        )
        self._write()

    def _write(self) -> None:
        """Replace the ledger file from a sibling temp file opened with O_NOFOLLOW."""
        temp = self.path.with_suffix(".tmp")
        fd = _open_nofollow(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, FILE_MODE)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(self.rows))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp, self.path)
        except OSError:
            try:
                os.unlink(temp)
            except OSError:
                pass
            raise


def _row_covered(row: dict, live: tuple[int, int, int]) -> bool:
    """Return True when live children cover the pools this launch reserved."""
    requested = row.get("requested")
    if not isinstance(requested, list) or len(requested) != POOLS:
        requested = row["expected"]
    expected = row["expected"]
    for index, value in enumerate(requested):
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            continue
        want = expected[index] if index < len(expected) else value
        if not isinstance(want, int) or isinstance(want, bool):
            return False
        if live[index] < min(want, MAX_EXPECTED):
            return False
    return True


@contextmanager
def locked_ledger(session_id: str, now: float) -> Iterator[Ledger]:
    """Hold the exclusive lock of one chat and yield its ledger."""
    folder = ledger_dir()
    _ensure_private_dir(folder)
    lock_path = folder / f"{session_id}.lock"
    fd = _open_nofollow(lock_path, os.O_RDWR | os.O_CREAT, FILE_MODE)
    try:
        _acquire_lock(fd, time.monotonic() + LOCK_WAIT_SECONDS)
        yield Ledger(folder / f"{session_id}.json", now, session_id)
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)
