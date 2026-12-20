#!/usr/bin/env python3
"""Recolours the compiled app styles (main.js, player.chunk.js) to the app palette.
Usage: apply-palette.py <www folder>
The upstream styles hard-code a handful of colours inside JS strings, so they are replaced one for one here.
Values and reasons: tmp research S1b (Netflix colour language) and R1 (contrast), tokens in service/webos-ui.css."""
import sys
from pathlib import Path

COLOURS = {
    '#7b5bf5': '#e50914',  # accent fill (white text on it is 4.79:1)
    '#0c0c10': '#141414',  # canvas
    '#141418': '#1f1f1f',  # raised surface
    '#2a2a2d': '#2e2e2e',  # borders and wells
    'rgba(12, 12, 16, 0.8)': 'rgba(20, 20, 20, 0.8)',  # dim layer behind the open side menu
    'hsl(147.7, 68%, 51.7%)': '#e50914',  # the green play and progress colour follows the accent
}
FILES = ['main.js', 'player.chunk.js']


def counted_text(www: Path, name: str) -> str:
    # Count every colour first so a later file cannot leave an earlier one half-recoloured
    path = www / name
    if not path.is_file():
        sys.exit(f"ERROR: missing {name}")
    text = path.read_text(encoding="utf-8")
    for old in COLOURS:
        count = text.count(old)
        if count != 1:
            sys.exit(f"ERROR: expected 1 occurrence of {old!r} in {name}, found {count}")
    return text


def main() -> None:
    # Validate every target, then write all of them
    if len(sys.argv) != 2:
        print("Usage: apply-palette.py <www folder>", file=sys.stderr)
        sys.exit(2)
    www = Path(sys.argv[1])
    bodies = {name: counted_text(www, name) for name in FILES}
    for name, text in bodies.items():
        for old, new in COLOURS.items():
            text = text.replace(old, new)
        (www / name).write_text(text, encoding="utf-8")
        print(f"palette applied: {name}")


if __name__ == '__main__':
    main()