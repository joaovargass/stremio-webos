"""Check that every file of the project path is covered by the path registry.

The registry (tmp/stremio-webos25/harness/registry/path-registry.tsv) holds one row per path
pattern with kind, purpose, owner and lifecycle. A file that no row matches is unregistered, a row
that matches no file is dead, and a row without a valid lifecycle is invalid.

Run: python3 -B -I check_path_registry.py [--strict]
``--strict`` exits 1 when anything is unregistered, dead or invalid; the default only reports.
"""

from __future__ import annotations

import argparse
import csv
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
        return list(csv.DictReader(handle, delimiter="\t"))


def project_files() -> list[str]:
    """List every file of the project as a path relative to the project root."""
    found = []
    for path in PROJECT.rglob("*"):
        if SKIP_PARTS & set(path.parts) or not path.is_file():
            continue
        found.append(path.relative_to(PROJECT).as_posix())
    return found


def evaluate(rows: list[dict[str, str]], files: list[str]) -> tuple[list[str], list[str], list[str]]:
    """Return unregistered files, dead rows and invalid rows."""
    patterns = [(row, to_regex(row["pattern"])) for row in rows]
    used: set[str] = set()
    unregistered = []
    for rel in files:
        match = next((row for row, rx in patterns if rx.match(rel)), None)
        if match is None:
            unregistered.append(rel)
        else:
            used.add(match["pattern"])
    # A class row of recurring short-lived files is alive while its folder can receive new files
    dead = [
        row["pattern"]
        for row in rows
        if row["pattern"] not in used and row["kind"] not in RECURRING_KINDS
    ]
    invalid = [
        row["pattern"]
        for row in rows
        if row["lifecycle"] not in LIFECYCLES or not all(row.get(c) for c in COLUMNS[:5])
    ]
    return unregistered, dead, invalid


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
