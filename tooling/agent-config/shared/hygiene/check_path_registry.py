"""Check that every file of the project path is covered by the path registry.

The registry (tmp/stremio-webos25/harness/registry/path-registry.tsv) holds one row per path
pattern with kind, purpose, owner and lifecycle. A file that no row matches is unregistered, a row
that matches no file is dead, and a row without a valid lifecycle is invalid.

Run: python3 -B -I check_path_registry.py [--strict]
``--strict`` exits 1 when anything is unregistered, dead or invalid; the default only reports.
Patterns are case-sensitive on every filesystem.
"""

from __future__ import annotations

import argparse
import csv
import os
import re
import sys
from collections import Counter
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
REGISTRY = PROJECT / "tmp" / "stremio-webos25" / "harness" / "registry" / "path-registry.tsv"
SKIP_PARTS = {".git", "node_modules"}
LIFECYCLES = {"permanent", "transient", "consolidate", "replace", "delete"}
COLUMNS = ("pattern", "kind", "purpose", "owner", "lifecycle", "detail")
# Kinds whose files exist only between a request and its closure, so the class row may match nothing
RECURRING_KINDS = frozenset({"worksheet"})


def to_regex(pattern: str) -> re.Pattern[str]:
    """Translate a path glob (``*`` inside a folder, ``**`` across folders) to a regex."""
    out = ""
    index = 0
    while index < len(pattern):
        if pattern.startswith("**/", index):
            out += "(?:.*/)?"
            index += 3
        elif pattern.startswith("**", index):
            out += ".*"
            index += 2
        elif pattern[index] == "*":
            out += "[^/]*"
            index += 1
        else:
            out += re.escape(pattern[index])
            index += 1
    return re.compile(out + r"\Z")


def load_rows() -> list[dict[str, str]]:
    """Read the registry rows (tab separated, header first)."""
    if not REGISTRY.is_file():
        return []
    with REGISTRY.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle, delimiter="\t")
        names = reader.fieldnames
        if not names or tuple(names) != COLUMNS:
            raise SystemExit("path registry: header must be " + "\t".join(COLUMNS))
        rows = []
        for row in reader:
            if None in row:
                raise SystemExit("path registry: a row has extra cells")
            if any(not row.get(column) for column in COLUMNS[:5]):
                raise SystemExit("path registry: a row has the wrong number of cells")
            # The detail column may be omitted; the five required fields may not.
            row["detail"] = row.get("detail") or ""
            rows.append(row)
        return rows


def project_files() -> list[str]:
    """List every file of the project as a path relative to the project root."""
    found = []
    for folder, dirs, names in os.walk(PROJECT):
        dirs[:] = sorted(name for name in dirs if name not in SKIP_PARTS)
        for name in names:
            path = Path(folder) / name
            if path.is_file() or path.is_symlink():
                found.append(path.relative_to(PROJECT).as_posix())
    return found


def evaluate(rows: list[dict[str, str]], files: list[str]) -> tuple[list[str], list[str], list[str]]:
    """Return unregistered files, dead rows and invalid rows."""
    patterns = [(row, to_regex(row["pattern"]), specificity(row["pattern"]), index)
                for index, row in enumerate(rows)]
    used: set[int] = set()
    unregistered = []
    for rel in files:
        matches = [(score, -index, row_index) for row_index, (row, rx, score, index)
                   in enumerate(patterns) if rx.match(rel)]
        if not matches:
            unregistered.append(rel)
        else:
            used.add(max(matches)[2])
    # A class row of recurring short-lived files is alive while its folder can receive new files
    dead = [
        row["pattern"]
        for index, row in enumerate(rows)
        if index not in used and row["kind"] not in RECURRING_KINDS
    ]
    duplicate_patterns = {pattern for pattern, count in Counter(row["pattern"] for row in rows).items()
                          if count > 1}
    invalid = [
        row["pattern"]
        for row in rows
        if (row["lifecycle"] not in LIFECYCLES or not all(row.get(c) for c in COLUMNS[:5])
            or row["pattern"] in duplicate_patterns)
    ]
    return unregistered, dead, invalid


def specificity(pattern: str) -> int:
    """Count literal path segments so specific rows take precedence."""
    return sum(bool(segment) and "*" not in segment for segment in pattern.split("/"))


def main() -> int:
    """Print the coverage summary and return the exit code."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--strict", action="store_true")
    args = parser.parse_args()
    rows = load_rows()
    files = project_files()
    unregistered, dead, invalid = evaluate(rows, files)
    groups = Counter("/".join(rel.split("/")[:3]) for rel in unregistered)
    print(f"files: {len(files)} registered: {len(files) - len(unregistered)}")
    print(f"unregistered: {len(unregistered)} dead rows: {len(dead)} invalid rows: {len(invalid)}")
    for group, count in groups.most_common(15):
        print(f"UNREGISTERED {count:6d} {group}")
    for pattern in dead[:10]:
        print(f"DEAD {pattern}")
    for pattern in invalid[:10]:
        print(f"INVALID {pattern}")
    return 1 if args.strict and (unregistered or dead or invalid) else 0


if __name__ == "__main__":
    sys.exit(main())
