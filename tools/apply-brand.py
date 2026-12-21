#!/usr/bin/env python3
"""Puts the app's own name and artwork into the built frontend (service/www).
Usage: apply-brand.py <www folder>
Upstream shows its own brand in the side menu logo, in the page icon and in many interface texts. This script
swaps the two images for brand/wordmark.png and brand/icon256.png and replaces visible product names
in translation values and screen text. It preserves web addresses, e-mail addresses, add-on
identifiers or the legal terms (settings.chunk.js), and the app id stays as it is."""

import ast
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

NAME = "BombaFlix"
ROOT = Path(__file__).resolve().parent.parent
# A word on its own: not part of an address (stremio.com), a handle (@stremio), an identifier (stremio-circle, STREMIO_TV) or a longer word
WORD = re.compile(
    r"(?<![A-Za-z0-9_./@:#=$-])(?:Cinder|Stremio)(?![A-Za-z0-9_@-]|\.(?:com|io|rocks|org|net|tv|dev|app)\b|/)"
)
TRANSLATION_WORD = re.compile(WORD.pattern, re.IGNORECASE)
PAYLOAD = re.compile(r"JSON\.parse\('((?:\\.|[^'\\])*)'\)", re.DOTALL)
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


def rewrite_translation_value(value: str) -> str:
    """Replace legacy names in translated display text and keep technical references."""

    def replacer(match: re.Match[str]) -> str:
        name = match.group(0)
        # Keep the lower-case URI scheme while replacing localized product names.
        if name == "stremio" and value[match.end() :].startswith(":"):
            return name
        return NAME

    return TRANSLATION_WORD.sub(replacer, value)


def rewrite_translation_chunk(path: Path) -> int:
    """Replace product names in locale values without changing translation keys."""
    text = path.read_text(encoding="utf-8")
    match = PAYLOAD.search(text)
    if not match:
        raise ValueError(f"No translation payload found in {path}")

    try:
        payload = ast.literal_eval(f"'{match.group(1)}'")
        translations = json.loads(payload)
    except (SyntaxError, ValueError, json.JSONDecodeError) as error:
        raise ValueError(f"Cannot parse translation payload in {path}") from error
    if not isinstance(translations, dict):
        raise TypeError(f"Translation payload is not an object in {path}")

    changed = 0
    for key, value in translations.items():
        if not isinstance(value, str):
            continue
        translated = rewrite_translation_value(value)
        changed += translated != value
        translations[key] = translated

    if any(
        rewrite_translation_value(value) != value
        for value in translations.values()
        if isinstance(value, str)
    ):
        raise ValueError(f"Legacy brand remains in translation values in {path}")

    if changed:
        serialized = json.dumps(translations, ensure_ascii=False, separators=(",", ":"))
        serialized = serialized.replace("\\", "\\\\").replace("'", "\\'")
        updated = text[: match.start(1)] + serialized + text[match.end(1) :]
        write_text_atomic(path, updated)
    return changed


def verify_translations(www: Path) -> int:
    """Confirm that no locale display values keep a legacy product name."""
    chunks = sorted(www.glob("translations*.chunk.js"))
    if not chunks:
        raise ValueError(f"No translation chunks found in {www}")
    for path in chunks:
        rewrite_translation_chunk(path)
    return len(chunks)


def write_text_atomic(path: Path, text: str) -> None:
    """Write the file through a same-directory temp so a crash cannot truncate it."""
    handle_fd, tmp_path = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(handle_fd, "w", encoding="utf-8") as handle:
            handle_fd = -1
            handle.write(text)
        # Preserve the packaged asset's read permissions across the atomic swap.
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


def main() -> None:
    # Copy artwork and rewrite locale values before other visible UI strings.
    if len(sys.argv) != 2:
        print("Usage: apply-brand.py <www folder>", file=sys.stderr)
        sys.exit(2)
    www = Path(sys.argv[1])
    shutil.copy(ROOT / "brand" / "wordmark.png", www / "logo.png")
    shutil.copy(ROOT / "brand" / "icon256.png", www / "icon.png")
    locale_count = verify_translations(www)
    total = 0
    missing = [name for name in CHUNK_NAMES if not (www / name).is_file()]
    if missing:
        # A renamed upstream chunk must fail the build, never ship a half-rebranded app
        print(f"missing chunks, brand not applied: {', '.join(missing)}", file=sys.stderr)
        sys.exit(1)
    for name in CHUNK_NAMES:
        path = www / name
        text = path.read_text(encoding="utf-8")
        new, n = replace_in_strings(text)
        if n:
            write_text_atomic(path, new)
            total += n
    print(f"brand applied: {NAME}, {total} UI texts, {locale_count} translation chunks")


if __name__ == "__main__":
    main()
