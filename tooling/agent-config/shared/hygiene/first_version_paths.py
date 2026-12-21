"""Path tokens and dead-path detection for first-version checks."""

from __future__ import annotations

import csv
import functools
import glob
import re
import sys
from pathlib import Path

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from first_version_model import Hit  # noqa: E402
from first_version_rules import TEXT_CAP  # noqa: E402

HERE = Path(__file__).resolve().parent
PROJECT = Path(__file__).resolve().parents[6]
WORK = PROJECT / "tmp" / "stremio-webos25"
REGISTRY_FILE = WORK / "harness" / "registry" / "path-registry.tsv"
PATH_ROOTS = (PROJECT, WORK, PROJECT / "stremio-webos")
RECURRING_KINDS = frozenset({"worksheet"})
TOKEN_RE = re.compile(
    r"(?<![\w/.:\-])("
    + re.escape(str(PROJECT))
    + r"[\w./*\-\[\]]*"
    r"|(?:tmp|harness|tools|briefs|stremio-webos|wt)/[\w./*\-\[\]]*"
    r")"
)


def _under_root(resolved: Path, root: Path) -> bool:
    try:
        resolved.relative_to(root.resolve())
        return True
    except ValueError:
        return False


@functools.cache
def recurring_folders() -> frozenset[str]:
    """Return absolute folders of registry rows with a recurring kind."""
    if not REGISTRY_FILE.is_file():
        return frozenset()
    folders: set[str] = set()
    with REGISTRY_FILE.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle, delimiter="\t"):
            pattern = row.get("pattern") or ""
            if row.get("kind") in RECURRING_KINDS and pattern:
                folders.add(str(PROJECT / pattern.removesuffix("/**").rstrip("/")))
    return frozenset(folders)


def _glob_exists(candidate: str, root_resolved: Path) -> bool:
    """Return True when a glob under root names an existing path."""
    # Tokens with glob marks must still resolve inside the same project root.
    for match in glob.glob(candidate, recursive=True):
        try:
            resolved = Path(match).resolve()
        except OSError:
            continue
        if _under_root(resolved, root_resolved) and Path(match).exists():
            return True
    return False


def _plain_exists(base: Path, root_resolved: Path, recurring: frozenset[str]) -> bool:
    """Return True when a non-glob path exists under root or is a recurring folder."""
    try:
        resolved = base.resolve()
    except OSError:
        return False
    if not _under_root(resolved, root_resolved):
        return False
    return str(resolved) in recurring or resolved.exists()


def path_exists(token: str) -> bool:
    """Return True when the token names a path under a project root."""
    recurring = recurring_folders()
    for root in PATH_ROOTS:
        root_resolved = root.resolve()
        base = Path(token) if token.startswith("/") else root_resolved / token
        if str(base) in recurring:
            return True
        if any(mark in token for mark in "*?["):
            if _glob_exists(str(base), root_resolved):
                return True
            continue
        if _plain_exists(base, root_resolved, recurring):
            return True
    return False


def dead_path_hits(rel: str, number: int, line: str) -> list[Hit]:
    """Return dead-path hits for path-like tokens missing under every root."""
    hits: list[Hit] = []
    for match in TOKEN_RE.finditer(line):
        token = match.group(1).rstrip("./")
        if token and not path_exists(token):
            detail = f"{token} :: {line.strip()}"[:TEXT_CAP]
            hits.append(Hit(rel, number, "dead-path", detail))
    return hits
