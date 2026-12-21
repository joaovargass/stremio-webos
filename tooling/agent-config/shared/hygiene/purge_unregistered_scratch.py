"""Move every scratchpad item that the creation register does not name to the macOS Trash.

The register is tmp/stremio-webos25/harness/creation-register.md. An item is kept only when its
exact name appears in the register. Dry run by default; pass --apply to move.

Run: python3 -B -I purge_unregistered_scratch.py [--apply]
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import re
import shutil
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
REGISTER = PROJECT / "tmp" / "stremio-webos25" / "harness" / "creation-register.md"
TRASH = Path.home() / ".Trash"
SESSION_OK = re.compile(r"^[A-Za-z0-9._-]+$")
HEADER_NAMES = {"path", "Name", "name", "---"}


def _validate_session(session: str) -> str:
    """Reject glob characters, slashes and parent-path tokens in a session id."""
    if not SESSION_OK.fullmatch(session) or session in {".", ".."}:
        raise SystemExit(
            "rejected: --session must be a single session id with no glob, slash or parent path"
        )
    return session


def _register_names(text: str) -> set[str]:
    """Return exact path and basename cells from register table rows."""
    names: set[str] = set()
    for line in text.splitlines():
        if not line.startswith("|"):
            continue
        cells = [cell.strip() for cell in line.split("|")]
        if len(cells) < 3 or cells[1] in HEADER_NAMES or set(cells[1]) <= {"-"}:
            continue
        raw = cells[1]
        names.add(raw)
        names.add(Path(raw).name)
    return names


def _free_trash_path(name: str) -> Path:
    """Return a Trash path that does not already exist."""
    target = TRASH / name
    if not os.path.lexists(str(target)):
        return target
    stamp = dt.datetime.now(dt.UTC).strftime("%Y%m%dT%H%M%S")
    index = 0
    while True:
        suffix = stamp if index == 0 else f"{stamp}__{index}"
        candidate = TRASH / f"{name}__{suffix}"
        if not os.path.lexists(str(candidate)):
            return candidate
        index += 1


def _scratch_items(session: str) -> list[tuple[Path, Path]]:
    """List (scratchpad, item) pairs for one session under this project path."""
    encoded = str(PROJECT).lstrip("/").replace("/", "-")
    pad_glob = f"claude-*/{encoded}/{session}/scratchpad"
    pairs = []
    for pad in sorted(Path("/private/tmp").glob(pad_glob)):
        pairs.extend((pad, item) for item in sorted(pad.iterdir()))
    return pairs


def run(apply: bool, session: str) -> int:
    """Trash (or list) the scratchpad items of one session that the register does not name.

    Args:
        apply: When True the items are moved to the Trash, otherwise only listed.
        session: Session id whose scratchpad is purged; other sessions are never touched.

    Returns:
        Number of items moved or listed.
    """
    session = _validate_session(session)
    register = REGISTER.read_text(errors="replace") if REGISTER.is_file() else ""
    names = _register_names(register)
    if apply and not names:
        raise SystemExit("refused: creation register has no item rows")
    count = 0
    for pad, item in _scratch_items(session):
        # Keep only when the exact name or the registered path matches this item.
        if item.name in names or str(item) in names:
            continue
        if apply:
            dest = _free_trash_path(f"scratch__{pad.parent.name[:8]}__{item.name}")
            shutil.move(str(item), str(dest))
        count += 1
    print(f"{'moved' if apply else 'would move'}: {count}")
    return count


def main() -> int:
    """Parse arguments and run the purge."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--session", required=True)
    args = parser.parse_args()
    run(args.apply, args.session)
    return 0


if __name__ == "__main__":
    sys.exit(main())
