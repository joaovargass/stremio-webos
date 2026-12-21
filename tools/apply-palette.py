#!/usr/bin/env python3
"""Recolours the compiled app styles (main.js, player.chunk.js) to the app palette.

Usage: apply-palette.py <www folder>

Run only on a fresh upstream www unpack (after patches, before a second recolour pass).
The upstream styles hard-code colours inside JS strings. Each (file, colour) pair has a
pinned occurrence count for this Vidaa tarball: every match is replaced when the count is
positive; a zero count means the token is absent on this pin and is only an error when the
file unexpectedly contains that string. Values match tokens in service/webos-ui.css.
"""

import os
import shutil
import sys
import tempfile
from pathlib import Path

COLOURS = {
    "#7b5bf5": "#e50914",  # accent fill (white text on it is 4.79:1)
    "#0c0c10": "#141414",  # canvas
    "#141418": "#1f1f1f",  # raised surface
    "#2a2a2d": "#2e2e2e",  # borders and wells
    "rgba(12, 12, 16, 0.8)": "rgba(20, 20, 20, 0.8)",  # dim layer behind the open side menu
    "hsl(147.7, 68%, 51.7%)": "#e50914",  # the green play and progress colour follows the accent
}
FILES = ["main.js", "player.chunk.js"]
# Occurrence counts in the pinned Vidaa frontend after patches/. Zero means that
# compiled file does not contain the token; the overlay CSS already paints it.
EXPECTED = {
    "main.js": {
        "#7b5bf5": 3,
        "#0c0c10": 10,
        "#141418": 2,
        "#2a2a2d": 5,
        "rgba(12, 12, 16, 0.8)": 4,
        "hsl(147.7, 68%, 51.7%)": 4,
    },
    "player.chunk.js": {
        "#7b5bf5": 3,
        "#0c0c10": 6,
        "#141418": 0,
        "#2a2a2d": 1,
        "rgba(12, 12, 16, 0.8)": 0,
        "hsl(147.7, 68%, 51.7%)": 1,
    },
}
ABSENT = {
    ("player.chunk.js", "#141418"): (
        "raised surface is compiled into main.js only; overlay uses --twk-surface-raised"
    ),
    ("player.chunk.js", "rgba(12, 12, 16, 0.8)"): (
        "side-menu dim is compiled into main.js only; overlay uses --twk-nf-menu-shade"
    ),
}


def write_text_atomic(path: Path, text: str) -> None:
    """Write the file through a same-directory temp so a crash cannot truncate it."""
    handle_fd, tmp_path = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(handle_fd, "w", encoding="utf-8") as handle:
            handle_fd = -1
            handle.write(text)
        shutil.copymode(path, tmp_path)
        os.replace(tmp_path, path)
        tmp_path = ""
    finally:
        if handle_fd >= 0:
            os.close(handle_fd)
        if tmp_path:
            try:
                os.remove(tmp_path)
            except OSError:
                pass


def counted_text(www: Path, name: str) -> str:
    """Read one compiled file and check every colour count against the pin."""
    # Fail before any write if this pin's counts do not match the compiled file
    path = www / name
    if not path.is_file():
        sys.exit(f"ERROR: missing {name}")
    text = path.read_text(encoding="utf-8")
    expected = EXPECTED[name]
    if set(expected) != set(COLOURS):
        sys.exit(f"ERROR: expected map for {name} does not match COLOURS")
    for old in COLOURS:
        count = text.count(old)
        want = expected[old]
        if count != want:
            sys.exit(f"ERROR: expected {want} occurrence(s) of {old!r} in {name}, found {count}")
        if want == 0:
            reason = ABSENT.get((name, old), "not present in this pin")
            print(f"palette absent: {old!r} not in {name}: {reason}", file=sys.stderr)
    return text


def main() -> None:
    # Validate every target, then write all of them so a later file cannot leave an earlier one half-recoloured
    if len(sys.argv) != 2:
        print("Usage: apply-palette.py <www folder>", file=sys.stderr)
        sys.exit(2)
    www = Path(sys.argv[1])
    bodies = {name: counted_text(www, name) for name in FILES}
    for name, text in bodies.items():
        for old, new in COLOURS.items():
            text = text.replace(old, new)
        write_text_atomic(www / name, text)
        print(f"palette applied: {name}")


if __name__ == "__main__":
    main()
