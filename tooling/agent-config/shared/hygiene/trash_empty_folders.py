"""Move empty project folders to the macOS Trash and print a ledger line for each.

Folders inside worktrees (wt/), dependency folders and git folders are skipped. A folder whose
path is named by the live plan is left in place and reported, so its references are removed
first. Dry run by default; pass --apply to move.

Run: python3 -B -I trash_empty_folders.py [--apply]
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import shutil
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[5]
TMP = PROJECT / "tmp" / "stremio-webos25"
PLAN = TMP / "harness" / "consolidation" / "MASTER"
TRASH = Path.home() / ".Trash"
SKIP_PARTS = {"node_modules", ".git"}
SKIP_ROOTS = (PROJECT / "wt",)
SKIP_MARKERS = (".app/", "tools/webos-local/", "host-fixture-artifacts")


def _plan_text() -> tuple[str, bool]:
    """Return the concatenated live plan text and whether any plan file was readable."""
    chunks = []
    found = False
    for name in ("REQUIREMENTS.tsv", "TASKS.json", "README.md"):
        path = PLAN / name
        if not path.is_file():
            continue
        found = True
        chunks.append(path.read_text(errors="replace"))
    return "\n".join(chunks), found


def _empty_folders() -> list[Path]:
    """List empty folders, deepest first so parents that become empty are caught next pass."""
    found = []
    for path in PROJECT.rglob("*"):
        if not path.is_dir() or SKIP_PARTS & set(path.parts):
            continue
        # Empty folders inside application bundles and test fixtures belong to those artifacts
        if any(marker in str(path) for marker in SKIP_MARKERS):
            continue
        if any(root in path.parents for root in SKIP_ROOTS):
            continue
        # Entries of any kind, hidden files included, make a folder non-empty
        if not any(path.iterdir()):
            found.append(path)
    return sorted(found, key=lambda item: len(item.parts), reverse=True)


def _named(path: Path, plan: str) -> bool:
    """Return True when the plan text names this folder by its project-relative path."""
    # Paths in the plan are written relative to the project, tmp, or as an absolute path
    relative = path.relative_to(PROJECT)
    inner = path.relative_to(TMP) if TMP in path.parents else relative
    return str(relative) in plan or str(inner) in plan or str(path) in plan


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


def _trash_name(path: Path) -> str:
    """Build a unique Trash name that records the original location."""
    return "empty-folder__" + str(path.relative_to(PROJECT)).replace("/", "__")


def run(apply: bool) -> int:
    """Move (or list) every empty folder that the plan does not name.

    Args:
        apply: When True the folders are moved to the Trash, otherwise only listed.

    Returns:
        Number of folders moved or listed.
    """
    plan, found = _plan_text()
    if not found:
        print("WARN: live plan folder has no readable REQUIREMENTS, TASKS or README")
        if apply:
            print("FAIL: refuse --apply when the live plan is unreadable")
            return -1
    count = 0
    for _ in range(10):
        batch = [path for path in _empty_folders() if not _named(path, plan)]
        batch = [path for path in batch if path.exists()]
        if not batch:
            break
        for path in batch:
            if apply:
                shutil.move(str(path), str(_free_trash_path(_trash_name(path))))
            print(f"{'TRASHED' if apply else 'WOULD TRASH'} {path.relative_to(PROJECT)}")
            count += 1
        if not apply:
            break
    return count


def main() -> int:
    """Parse arguments, run and print the total."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    total = run(args.apply)
    print(f"total: {total}")
    return 2 if total < 0 else 0


if __name__ == "__main__":
    sys.exit(main())
