#!/usr/bin/env python3
"""Puts the app's own name and artwork into the built frontend (service/www).
Usage: apply-brand.py <www folder>
Upstream shows its own brand in the side menu logo, in the page icon and in many interface texts. This script
swaps the two images for brand/wordmark.png and brand/icon256.png and replaces the word Stremio in the interface
texts of the translation chunks and the screens. It never touches web addresses, e-mail addresses, add-on
identifiers or the legal terms (settings.chunk.js), and the app id stays as it is."""
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

NAME = "Cinder"
ROOT = Path(__file__).resolve().parent.parent
# A word on its own: not part of an address (stremio.com), a handle (@stremio), an identifier (stremio-circle, STREMIO_TV) or a longer word
WORD = re.compile(r"(?<![\w./@:#=$-])Stremio(?![\w@-]|\.(?:com|io|rocks|org|net|tv|dev|app)\b|/)")
STRING = re.compile(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'')
CHUNK_NAMES = (
    "details.chunk.js",
    "home.chunk.js",
    "library.chunk.js",
    "player.chunk.js",
    "discover.chunk.js",
    "addons.chunk.js",
    "login.chunk.js",
    "search.chunk.js",
    "main.js",
)


def replace_in_strings(text: str) -> tuple[str, int]:
    """Replace the product name only inside quoted JavaScript strings."""
    total = 0

    def replacer(match: re.Match[str]) -> str:
        # Identifiers stay intact; only quoted interface copy is renamed
        nonlocal total
        new, count = WORD.subn(NAME, match.group(0))
        total += count
        return new

    return STRING.sub(replacer, text), total


def write_text_atomic(path: Path, text: str) -> None:
    """Write the file through a same-directory temp so a crash cannot truncate it."""
    handle_fd, tmp_path = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(handle_fd, "w", encoding="utf-8") as handle:
            handle_fd = -1
            handle.write(text)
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


def main() -> None:
    # Copy artwork, then rename interface texts; skip a chunk that the tarball does not ship
    if len(sys.argv) != 2:
        print("Usage: apply-brand.py <www folder>", file=sys.stderr)
        sys.exit(2)
    www = Path(sys.argv[1])
    shutil.copy(ROOT / "brand" / "wordmark.png", www / "logo.png")
    shutil.copy(ROOT / "brand" / "icon256.png", www / "icon.png")
    files = sorted(www.glob("translations*.chunk.js")) + [www / name for name in CHUNK_NAMES]
    total = 0
    for path in files:
        if not path.is_file():
            print(f"skip missing {path.name}", file=sys.stderr)
            continue
        text = path.read_text(encoding="utf-8")
        new, n = replace_in_strings(text)
        if n:
            write_text_atomic(path, new)
            total += n
    print(f"brand applied: {NAME}, {total} texts")


if __name__ == "__main__":
    main()
