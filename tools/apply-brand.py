#!/usr/bin/env python3
"""Puts the app's own name and artwork into the built frontend (service/www).
Usage: apply-brand.py <www folder>
Upstream shows its own brand in the side menu logo, in the page icon and in many interface texts. This script
swaps the two images for brand/wordmark.png and brand/icon256.png and replaces the word Stremio in the interface
texts of the translation chunks and the screens. It never touches web addresses, e-mail addresses, add-on
identifiers or the legal terms (settings.chunk.js), and the app id stays as it is."""
import re
import shutil
import sys
from pathlib import Path

NAME = 'Cinder'
ROOT = Path(__file__).resolve().parent.parent
www = Path(sys.argv[1])
shutil.copy(ROOT / 'brand' / 'wordmark.png', www / 'logo.png')
shutil.copy(ROOT / 'brand' / 'icon256.png', www / 'icon.png')

# A word on its own: not part of an address (stremio.com), a handle (@stremio), an identifier (stremio-circle, STREMIO_TV) or a longer word
WORD = re.compile(
    r'(?<![\w./@:#=$-])Stremio(?![\w@-]|\.(?:com|io|rocks|org|net|tv|dev|app)\b|/)'
)
files = sorted(www.glob('translations*.chunk.js')) + [www / n for n in ('details.chunk.js', 'home.chunk.js', 'library.chunk.js', 'player.chunk.js', 'discover.chunk.js', 'addons.chunk.js', 'login.chunk.js', 'search.chunk.js', 'main.js')]
total = 0
for path in files:
    text = path.read_text(encoding='utf-8')
    new, n = WORD.subn(NAME, text)
    if n:
        path.write_text(new, encoding='utf-8')
        total += n
print(f'brand applied: {NAME}, {total} texts')
