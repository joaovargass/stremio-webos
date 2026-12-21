"""Scope, allowlist, and file scanning for first-version checks."""

from __future__ import annotations

import csv
import sys
from pathlib import Path, PurePosixPath

# Isolated mode (-I) leaves this folder off sys.path; sibling helpers live here.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from first_version_model import CheckerError, Hit  # noqa: E402
from first_version_paths import PROJECT, dead_path_hits  # noqa: E402
from first_version_rules import TEXT_CAP, prose_lines, retired_hit, wording_hit  # noqa: E402

_SCOPE_DATA = Path(__file__).resolve().parent.parent / "hygiene-scope-data"
SCOPE_FILE = _SCOPE_DATA / "first_version_scope.tsv"
ALLOW_FILE = _SCOPE_DATA / "first_version_allowlist.tsv"
MAX_FILE_BYTES = 5 * 1024 * 1024
KNOWN_ACTIONS = frozenset({"scan", "exclude"})


def read_tsv(path: Path, required: frozenset[str]) -> list[dict[str, str]]:
    """Read a TSV with a header and return non-empty data rows."""
    if not path.is_file():
        raise CheckerError(f"{path}: missing file")
    with path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle, delimiter="\t")
        if not reader.fieldnames:
            raise CheckerError(f"{path}: missing header row")
        missing = required - set(reader.fieldnames)
        if missing:
            raise CheckerError(f"{path}: missing columns {sorted(missing)}")
        rows = []
        for row in reader:
            if None in row:
                raise CheckerError(f"{path}: extra columns on a data row")
            if any(value is None for value in row.values()):
                raise CheckerError(f"{path}: missing cells on a data row")
            if row and any(value.strip() for value in row.values()):
                rows.append(row)
        return rows


def _project_glob(pattern: str):
    """Glob from the project root; follow directory symlinks on Python 3.13+."""
    if sys.version_info >= (3, 13):
        return PROJECT.glob(pattern, case_sensitive=True, recurse_symlinks=True)
    return PROJECT.glob(pattern)


def is_excluded(rel: str, patterns: list[str]) -> bool:
    """Return True when a project-relative path matches an exclusion pattern."""
    path = PurePosixPath(rel)
    return any(path.match(pattern) for pattern in patterns)


def scoped_files() -> list[Path]:
    """Return canonical files from the scope file minus exclusions."""
    rows = read_tsv(SCOPE_FILE, frozenset({"pattern", "action", "reason"}))
    scan_rows: list[dict[str, str]] = []
    excluded: list[str] = []
    for row in rows:
        action = (row.get("action") or "").strip().lower()
        if action not in KNOWN_ACTIONS:
            raise CheckerError(f"{SCOPE_FILE}: unknown action {row.get('action')!r}")
        if action == "scan":
            scan_rows.append(row)
        else:
            excluded.append(row["pattern"])
    if not scan_rows:
        raise CheckerError(f"{SCOPE_FILE}: no scan rows in scope")
    included: set[Path] = set()
    for row in scan_rows:
        pattern = row["pattern"]
        matched = [p for p in _project_glob(pattern) if p.is_file()]
        if not matched:
            raise CheckerError(f"{SCOPE_FILE}: pattern matches no files: {pattern}")
        included.update(matched)
    rel_paths = sorted(
        path
        for path in included
        if not is_excluded(path.relative_to(PROJECT).as_posix(), excluded)
    )
    if not rel_paths:
        raise CheckerError(f"{SCOPE_FILE}: no files remain after exclusions")
    return rel_paths


def read_document(path: Path) -> str:
    """Read a UTF-8 document with size and encoding checks."""
    try:
        data = path.read_bytes()
    except OSError as err:
        raise CheckerError(f"{path}: unreadable") from err
    if len(data) > MAX_FILE_BYTES:
        raise CheckerError(f"{path}: exceeds {MAX_FILE_BYTES} byte cap")
    if data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff"):
        raise CheckerError(f"{path}: UTF-16 is not supported")
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as err:
        raise CheckerError(f"{path}: not valid UTF-8") from err


def allowed_pairs() -> list[tuple[str, str]]:
    """Return allowlist (file, line text) pairs."""
    if not ALLOW_FILE.is_file():
        return []
    rows = read_tsv(ALLOW_FILE, frozenset({"file", "line text", "reason"}))
    return [(row["file"].strip(), row["line text"].strip()) for row in rows]


def _file_matches(hit_file: str, allow_file: str) -> bool:
    hit = hit_file.replace("\\", "/")
    allow = allow_file.replace("\\", "/")
    if hit == allow:
        return True
    # A path-component allowlist row matches only as a full suffix, never a bare name suffix.
    return "/" in allow and hit.endswith("/" + allow)


def is_allowed(hit: Hit, pairs: list[tuple[str, str]]) -> bool:
    """Return True when an allowlist row covers this hit."""
    for file, text in pairs:
        if not text or not _file_matches(hit.file, file):
            continue
        if hit.rule == "history-wording":
            if hit.text == text:
                return True
        elif text == hit.text or text in hit.text:
            return True
    return False


def line_hits(rel: str, number: int, line: str, fenced: bool, retired: set[str]) -> list[Hit]:
    """Run every rule on one line. Dead-path tokens inside fenced code are ignored."""
    hits = [] if fenced else dead_path_hits(rel, number, line)
    wording = wording_hit(rel, number, line, fenced)
    if retired:
        found = retired_hit(rel, number, line, retired)
        if found:
            hits.append(found)
    if wording:
        hits.append(wording)
    return hits


def display_name(path: Path) -> str:
    """Project-relative name, or absolute for paths outside the project."""
    try:
        return path.relative_to(PROJECT).as_posix()
    except ValueError:
        return str(path)


def collect_hits(files: list[Path], retired: set[str]) -> list[Hit]:
    """Scan files and return hits not covered by the allowlist."""
    pairs = allowed_pairs()
    hits: list[Hit] = []
    for path in files:
        rel = display_name(path)
        text = read_document(path)
        for number, line, fenced in prose_lines(text):
            hits.extend(
                hit
                for hit in line_hits(rel, number, line, fenced, retired)
                if not is_allowed(hit, pairs)
            )
    return hits


def retired_numbers(map_path: Path) -> set[str]:
    """Return R-numbers the alias map retires into a parent topic."""
    rows = read_tsv(map_path, frozenset({"mapping", "retired number"}))
    return {
        row["retired number"].strip()
        for row in rows
        if (row.get("mapping") or "").strip() == "parent"
    }


def resolve_input_files(paths: list[Path]) -> list[Path]:
    """Validate and resolve explicit --files paths."""
    resolved: list[Path] = []
    for raw in paths:
        if not raw.exists():
            raise CheckerError(f"{raw}: missing file")
        if raw.is_dir():
            raise CheckerError(f"{raw}: is a directory, not a file")
        try:
            resolved.append(raw.resolve())
        except OSError as err:
            raise CheckerError(f"{raw}: cannot resolve path") from err
    return resolved


def format_hit_text(hit: Hit) -> str:
    """Truncate display text while keeping full text for matching."""
    if len(hit.text) <= TEXT_CAP:
        return hit.text
    return hit.text[:TEXT_CAP]
