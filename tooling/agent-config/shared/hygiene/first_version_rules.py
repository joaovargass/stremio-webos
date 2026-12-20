"""First-version wording and retired-number rules."""

from __future__ import annotations

import re
import sys
from pathlib import Path

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from first_version_model import Hit  # noqa: E402

TEXT_CAP = 200

WORDING_TERMS = (
    "was",
    "now",
    "previously",
    "replaces",
    "replaced",
    "old",
    "legacy",
    "superseded",
    "deprecated",
    "retired",
    "no longer",
    "addendum",
    "patch",
    "round",
    "changelog",
    "as before",
    "instead of the earlier",
)
WORDING_RE = re.compile(
    r"\b(?:" + "|".join(re.escape(term) for term in WORDING_TERMS) + r")\b", re.IGNORECASE
)
HISTORY_PHRASE_RES = (
    re.compile(r"\bwere\s+(?:moved|renamed|removed|replaced|deleted|merged|split)\b", re.I),
    re.compile(r"\b(?:moved|renamed)\s+and\s+(?:moved|renamed)\b", re.I),
    re.compile(r"\bmoved here\b", re.I),
    re.compile(r"\bprevious\s+(?:value|version|name|path|file|rule|text)\b", re.I),
    re.compile(r"\bformerly\b", re.I),
    re.compile(r"\boriginally\b", re.I),
    re.compile(r"\bearlier version\b", re.I),
    re.compile(r"\bused to\b", re.I),
    re.compile(r"(?<![\w-])v[12](?![\w-])", re.I),
)
VOCABULARY_TOKENS = ("keep-old", "retained-superseded", "superseded-by")
VOCABULARY_RE = re.compile(r"\b(?:" + "|".join(re.escape(t) for t in VOCABULARY_TOKENS) + r")\b")
API_NOW_RE = re.compile(r"performance\.now(?:\(\))?")
QUOTE_RE = re.compile(r'"[^"\n]*"|\'[^\']*\'|[“”][^”\n]*[“”]|[‘’][^’\n]*[‘’]')
BACKTICK_RE = re.compile(r"`[^`\n]*`")
FENCE_OPEN_RE = re.compile(r"^\s*(```+|~~~+)")
R_NUMBER_RE = re.compile(r"\bR-\d{1,4}\b")


def prose_lines(text: str) -> list[tuple[int, str, bool]]:
    """Return numbered lines and whether each is non-prose (fence or indent)."""
    rows: list[tuple[int, str, bool]] = []
    fence_len = 0
    for number, line in enumerate(text.splitlines(), start=1):
        fence_match = FENCE_OPEN_RE.match(line)
        if fence_match:
            marker_len = len(fence_match.group(1))
            if fence_len == 0:
                fence_len = marker_len
            elif marker_len >= fence_len:
                fence_len = 0
            continue
        indented = line.startswith("    ") or line.startswith("\t")
        in_code = fence_len > 0 or indented
        rows.append((number, line, in_code))
    return rows


def wording_hit(rel: str, number: int, line: str, fenced: bool) -> Hit | None:
    """Return a history-wording hit when prose uses a flagged term."""
    if fenced:
        return None
    stripped = API_NOW_RE.sub(" ", line)
    stripped = VOCABULARY_RE.sub(" ", stripped)
    stripped = QUOTE_RE.sub(" ", stripped)
    stripped = BACKTICK_RE.sub(" ", stripped)
    if WORDING_RE.search(stripped) or any(rx.search(stripped) for rx in HISTORY_PHRASE_RES):
        return Hit(rel, number, "history-wording", line.strip())
    return None


def retired_hit(rel: str, number: int, line: str, retired: set[str]) -> Hit | None:
    """Return a retired-number hit when the line cites a retired R-number."""
    found = sorted({token for token in R_NUMBER_RE.findall(line) if token in retired})
    if not found:
        return None
    detail = f"{' '.join(found)} :: {line.strip()}"
    return Hit(rel, number, "retired-number", detail[:TEXT_CAP])
