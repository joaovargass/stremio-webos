"""Check the canonical project documents for first-version violations (R-522).

Rules, each printed as one line per hit (file:line rule: sentence):
    history-wording: words that narrate history, patches or replaced material.
    dead-path: a path-like token that exists under neither project root.
    retired-number: an R-number the alias map retires into a parent topic (only with --retired-map).

The scope and exclusions live in first_version_scope.tsv and the justified uses in
first_version_allowlist.tsv, so both are edited without touching this code. Bare codes are
checked by tools/naming/check_naming.py and are not repeated here.

Run: python3 -B -I check_first_version_docs.py [--summary] [--json] [--retired-map PATH]
"""

from __future__ import annotations

import argparse
import csv
import fnmatch
import functools
import glob
import json
import re
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = Path(__file__).resolve().parents[4]
WORK = PROJECT / "tmp" / "stremio-webos25"
SCOPE_FILE = HERE / "first_version_scope.tsv"
ALLOW_FILE = HERE / "first_version_allowlist.tsv"
# Bare tools/ and harness/ tokens also name folders of the product repository
PATH_ROOTS = (PROJECT, WORK, PROJECT / "stremio-webos")
TEXT_CAP = 200
REGISTRY_FILE = WORK / "harness" / "registry" / "path-registry.tsv"
# Registry kinds whose folders exist only between a request and its closure
RECURRING_KINDS = frozenset({"worksheet"})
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
# Status tokens the plan checks define as vocabulary (decision resolutions, currency labels)
VOCABULARY_TOKENS = ("keep-old", "retained-superseded", "superseded-by")
VOCABULARY_RE = re.compile(r"\b(?:" + "|".join(re.escape(t) for t in VOCABULARY_TOKENS) + r")\b")
QUOTE_RE = re.compile(r'"[^"\n]*"')
FENCE_RE = re.compile(r"^\s*(```|~~~)")
TOKEN_RE = re.compile(
    r"(?<![\w/.:\-])("
    r"/Users/indicium\.tech/Desktop/Agents General/10-2026/lg-tv[\w./*\-]*"
    r"|(?:tmp|harness|tools|briefs|stremio-webos|wt)/[\w./*\-]*"
    r")"
)
R_NUMBER_RE = re.compile(r"\bR-\d{1,4}\b")


@dataclass(frozen=True)
class Hit:
    """One first-version violation found in a canonical document."""

    file: str
    line: int
    rule: str
    text: str


def read_tsv(path: Path) -> list[dict[str, str]]:
    """Read a tab-separated file with a header row and return its non-empty rows as dictionaries.

    Args:
        path: The TSV file to read.

    Returns:
        One dictionary per row, keyed by the header names.
    """
    # Blank rows are dropped so trailing newlines in the data files are harmless
    with path.open(encoding="utf-8", newline="") as handle:
        return [row for row in csv.DictReader(handle, delimiter="\t") if any(row.values())]


def is_excluded(rel: str, patterns: list[str]) -> bool:
    """Return True when the project-relative path matches one exclusion pattern.

    Args:
        rel: Path relative to the project root, in POSIX form.
        patterns: Shell-style exclusion patterns from the scope file.

    Returns:
        Whether the path is excluded from the scan.
    """
    return any(fnmatch.fnmatch(rel, pattern) for pattern in patterns)


def scoped_files() -> list[Path]:
    """Return the canonical document files named by the scope file, minus the exclusions.

    Returns:
        Sorted existing files that the scan covers.
    """
    rows = read_tsv(SCOPE_FILE)
    # Include patterns are globbed from the project root; exclusions are matched afterwards
    included = {
        path
        for row in rows
        if row["action"] == "scan"
        for path in PROJECT.glob(row["pattern"])
        if path.is_file()
    }
    excluded = [row["pattern"] for row in rows if row["action"] == "exclude"]
    return sorted(
        path for path in included if not is_excluded(path.relative_to(PROJECT).as_posix(), excluded)
    )


def prose_lines(text: str) -> list[tuple[int, str, bool]]:
    """Split a document into numbered lines and mark which ones sit inside a fenced code block.

    Args:
        text: The full document text.

    Returns:
        Tuples of line number, line text and whether the line is inside a fence.
    """
    rows = []
    fenced = False
    for number, line in enumerate(text.splitlines(), start=1):
        # A fence line toggles the state and is never itself scanned
        if FENCE_RE.match(line):
            fenced = not fenced
            continue
        rows.append((number, line, fenced))
    return rows


def wording_hit(rel: str, number: int, line: str, fenced: bool) -> Hit | None:
    """Return a history-wording hit when prose outside quotes and fences uses a flagged term.

    Args:
        rel: Project-relative file path.
        number: One-based line number.
        line: Raw line text.
        fenced: Whether the line sits inside a fenced code block.

    Returns:
        The hit, or None when the line is clean.
    """
    # Owner words quoted in double quotes and code blocks are history, not wording to fix
    if fenced:
        return None
    unquoted = VOCABULARY_RE.sub(" ", QUOTE_RE.sub(" ", line))
    if WORDING_RE.search(unquoted):
        return Hit(rel, number, "history-wording", line.strip()[:TEXT_CAP])
    return None


@functools.cache
def recurring_folders() -> frozenset[str]:
    """Return the absolute folders of registry rows of a recurring kind.

    Returns:
        Folder paths without the trailing glob, for example the intake worksheet folder.
    """
    folders = set()
    with REGISTRY_FILE.open(encoding="utf-8", newline="") as handle:
        for row in csv.DictReader(handle, delimiter="\t"):
            if row["kind"] in RECURRING_KINDS:
                folders.add(str(PROJECT / row["pattern"].removesuffix("/**").rstrip("/")))
    return frozenset(folders)


def path_exists(token: str) -> bool:
    """Return True when the token names an existing file or folder under a project root.

    Args:
        token: A path-like token, relative to either root or absolute.

    Returns:
        Whether at least one root holds the path, or a glob matches at least one path.
    """
    for root in PATH_ROOTS:
        candidate = str(root / token)
        # A recurring registered folder counts as present while it is empty and removed
        if candidate in recurring_folders():
            return True
        # Glob tokens count as present when at least one path matches
        if any(mark in token for mark in "*?["):
            if glob.glob(candidate):
                return True
        elif Path(candidate).exists():
            return True
    return False


def dead_path_hits(rel: str, number: int, line: str) -> list[Hit]:
    """Return one dead-path hit for each path-like token that exists under no root.

    Args:
        rel: Project-relative file path.
        number: One-based line number.
        line: Raw line text, code blocks included.

    Returns:
        Hits for missing paths on this line.
    """
    hits = []
    for match in TOKEN_RE.finditer(line):
        token = match.group(1).rstrip("./")
        # Tokens that do not resolve in any root are reported with the sentence
        if token and not path_exists(token):
            hits.append(Hit(rel, number, "dead-path", f"{token} :: {line.strip()}"[:TEXT_CAP]))
    return hits


def retired_hit(rel: str, number: int, line: str, retired: set[str]) -> Hit | None:
    """Return a retired-number hit when the line cites an R-number the alias map retires.

    Args:
        rel: Project-relative file path.
        number: One-based line number.
        line: Raw line text.
        retired: R-numbers retired into a parent topic.

    Returns:
        The hit, or None when no retired number appears.
    """
    found = sorted({token for token in R_NUMBER_RE.findall(line) if token in retired})
    if not found:
        return None
    return Hit(rel, number, "retired-number", f"{' '.join(found)} :: {line.strip()}"[:TEXT_CAP])


def allowed_pairs() -> list[tuple[str, str]]:
    """Return the allowlist as (file, line text) pairs; a hit is suppressed when both match.

    Returns:
        Allowlisted pairs read from the allowlist file.
    """
    rows = read_tsv(ALLOW_FILE) if ALLOW_FILE.is_file() else []
    return [(row["file"].strip(), row["line text"].strip()) for row in rows]


def is_allowed(hit: Hit, pairs: list[tuple[str, str]]) -> bool:
    """Return True when the hit is covered by an allowlist entry.

    Args:
        hit: The candidate violation.
        pairs: Allowlisted (file, line text) pairs.

    Returns:
        Whether the hit is an allowed use.
    """
    return any(hit.file == file and text in hit.text for file, text in pairs if text)


def line_hits(rel: str, number: int, line: str, fenced: bool, retired: set[str]) -> list[Hit]:
    """Run every rule on one line and return the hits it produces.

    Args:
        rel: Project-relative file path.
        number: One-based line number.
        line: Raw line text.
        fenced: Whether the line sits inside a fenced code block.
        retired: R-numbers retired into a parent topic; empty when the map is not given.

    Returns:
        All hits on this line.
    """
    hits = dead_path_hits(rel, number, line)
    wording = wording_hit(rel, number, line, fenced)
    # Retired numbers are checked only when the alias map was supplied
    if retired:
        retired_found = retired_hit(rel, number, line, retired)
        hits.extend([retired_found] if retired_found else [])
    if wording:
        hits.append(wording)
    return hits


def display_name(path: Path) -> str:
    """Return the project-relative POSIX path, or the absolute path for files outside the project.

    Args:
        path: A scanned file.

    Returns:
        The name printed and matched against the allowlist.
    """
    # Files outside the project (scratch copies given with --files) keep their absolute path
    try:
        return path.relative_to(PROJECT).as_posix()
    except ValueError:
        return str(path)


def collect_hits(files: list[Path], retired: set[str]) -> list[Hit]:
    """Scan every file and return the hits that the allowlist does not cover.

    Args:
        files: Canonical documents to scan.
        retired: R-numbers retired into a parent topic.

    Returns:
        Hits in file and line order.
    """
    pairs = allowed_pairs()
    hits = []
    for path in files:
        rel = display_name(path)
        text = path.read_text(encoding="utf-8", errors="replace")
        for number, line, fenced in prose_lines(text):
            hits.extend(
                hit
                for hit in line_hits(rel, number, line, fenced, retired)
                if not is_allowed(hit, pairs)
            )
    return hits


def retired_numbers(map_path: Path) -> set[str]:
    """Return the R-numbers that the alias map retires into a parent topic.

    Args:
        map_path: The alias map TSV with the columns mapping and retired number.

    Returns:
        The retired R-numbers.
    """
    return {
        row["retired number"].strip()
        for row in read_tsv(map_path)
        if row["mapping"].strip() == "parent"
    }


def summary_lines(hits: list[Hit]) -> list[str]:
    """Build the per-file and per-rule counts for the --summary option.

    Args:
        hits: All hits of the run.

    Returns:
        Printable lines: counts per file and rule, then totals per rule.
    """
    per_file = Counter((hit.file, hit.rule) for hit in hits)
    per_rule = Counter(hit.rule for hit in hits)
    lines = [f"{count:5d} {rule:16s} {file}" for (file, rule), count in sorted(per_file.items())]
    lines += [f"total {rule}: {count}" for rule, count in sorted(per_rule.items())]
    return lines


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    """Parse the command line options.

    Args:
        argv: Arguments without the program name, or None for sys.argv.

    Returns:
        The parsed options.
    """
    parser = argparse.ArgumentParser(
        description="Check canonical documents for first-version rules."
    )
    parser.add_argument("--summary", action="store_true", help="print counts per file and rule")
    parser.add_argument("--json", action="store_true", help="print hits as JSON")
    parser.add_argument("--retired-map", type=Path, help="alias map TSV; off when omitted")
    parser.add_argument(
        "--files", nargs="+", type=Path, help="scan these files instead of the scope"
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """Run the check, print the hits and return the exit code (1 on any hit, else 0).

    Args:
        argv: Arguments without the program name, or None for sys.argv.

    Returns:
        Process exit code.
    """
    options = parse_args(argv)
    retired = retired_numbers(options.retired_map) if options.retired_map else set()
    files = [path.resolve() for path in options.files] if options.files else scoped_files()
    hits = collect_hits(files, retired)
    if options.json:
        print(json.dumps([asdict(hit) for hit in hits], ensure_ascii=False, indent=2))
        return 1 if hits else 0
    if options.summary:
        print("\n".join(summary_lines(hits)))
    else:
        for hit in hits:
            print(f"{hit.file}:{hit.line} {hit.rule}: {hit.text}")
    print(f"first-version hits: {len(hits)}")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main())
