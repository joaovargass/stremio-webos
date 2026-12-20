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


def main() -> None:
    if len(sys.argv) != 2:
        print("Usage: apply-palette.py <www folder>", file=sys.stderr)
        sys.exit(2)
    www = Path(sys.argv[1])
    for name in FILES:
        path = www / name
        text = path.read_text(encoding='utf-8')
        for old, new in COLOURS.items():
            count = text.count(old)
            if count != 1:
                sys.exit(f"ERROR: expected 1 occurrence of {old!r} in {name}, found {count}")
            text = text.replace(old, new)
        path.write_text(text, encoding='utf-8')
        print(f'palette applied: {name}')


if __name__ == '__main__':
    main()