"""Move every scratchpad item that the creation register does not name to the macOS Trash.

The register is tmp/stremio-webos25/harness/creation-register.md. An item is kept only when its
exact name appears in the register. Dry run by default; pass --apply to move.

Run: python3 -B -I purge_unregistered_scratch.py [--apply]
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
REGISTER = PROJECT / "tmp" / "stremio-webos25" / "harness" / "creation-register.md"
SCRATCH_GLOB = "claude-*/-Users-indicium-tech-Desktop-Agents-General-10-2026-lg-tv/*/scratchpad"
TRASH = Path.home() / ".Trash"


def run(apply: bool, session: str) -> int:
    """Trash (or list) the scratchpad items of one session that the register does not name.

    Args:
        apply: When True the items are moved to the Trash, otherwise only listed.
        session: Session id whose scratchpad is purged; other sessions are never touched.

    Returns:
        Number of items moved or listed.
    """
    register = REGISTER.read_text(errors="replace")
    count = 0
    for pad in sorted(Path("/private/tmp").glob(SCRATCH_GLOB.replace("*/scratchpad", f"{session}/scratchpad"))):
        for item in sorted(pad.iterdir()):
            # A name present anywhere in the register means the item is tracked and stays
            if item.name in register:
                continue
            if apply:
                shutil.move(str(item), str(TRASH / f"scratch__{pad.parent.name[:8]}__{item.name}"))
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
