"""Check the cleanup receipts ledger against the standing completion gate.

The ledger ``T/harness/audits/organization/cleanup-receipts.tsv`` records, one row per line with
the columns ``kind, area, item, command, count, result, reviewer, note``:

- the eight completion-gate areas (rows whose ``kind`` is ``area:``),
- one gate verdict row per request code of the agent configuration audit checklist,
- the forbidden-wording scan (command, count, result) and the finding rows.

Every ``result`` is ``pass``, ``fixed`` or ``owner-item``; a row outside these three counts as
non-pass. The gate passes when the non-pass count is zero, the eight areas are present exactly
once, and every checklist request code carries at least one verdict row.

Exit codes: 0 the gate passes, 1 threshold violation (non-pass rows, missing areas or verdicts),
2 the ledger or the checklist file could not be read or parsed.

Run: python3 -B -I check_cleanup_receipts.py [--ledger PATH] [--checklist PATH]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
PROJECT = TOOLS_DIR.parents[3]
LEDGER = PROJECT / "tmp" / "stremio-webos25" / "harness" / "audits" / "organization" / "cleanup-receipts.tsv"
CHECKLIST = (
    PROJECT
    / "tmp"
    / "stremio-webos25"
    / "harness"
    / "consolidation"
    / "coverage-plan"
    / "assembler"
    / "p3-work"
    / "P4"
    / "agent-configuration-audit-coverage_r521"
    / "AGENT_CONFIG_AUDIT_CHECKLIST.md"
)
HEADER = ["kind", "area", "item", "command", "count", "result", "reviewer", "note"]
AREAS = (
    "documents",
    "agent configuration",
    "folders and tmp layout",
    "scratchpads",
    "helper scripts and backups",
    "periodic cleanup items",
    "running processes",
    "TV state",
)
RESULTS = ("pass", "fixed", "owner-item")
CODE = re.compile(r"^(R-\d+)$")


def checklist_codes(path: Path) -> list[str]:
    """Return the request codes of the checklist table rows, in file order."""
    codes: list[str] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.lstrip().startswith("|"):
            continue
        cells = [cell.strip() for cell in line.split("|")]
        # A table row splits into an empty first cell, then Name, Request code, ...
        if len(cells) > 2 and CODE.match(cells[2]):
            codes.append(cells[2])
    return codes


def main() -> int:
    """Print the gate verdict and return the exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=LEDGER)
    parser.add_argument("--checklist", type=Path, default=CHECKLIST)
    args = parser.parse_args()
    try:
        lines = args.ledger.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        print(f"exit 2: the ledger is unreadable: {exc}")
        return 2
    rows: list[dict[str, str]] = []
    for number, line in enumerate(lines[1:], start=2):
        if not line.strip():
            continue
        cells = line.split("\t")
        if len(cells) != len(HEADER):
            print(f"exit 2: line {number} has {len(cells)} cells, expected {len(HEADER)}")
            return 2
        rows.append(dict(zip(HEADER, cells, strict=True)))
    try:
        codes = checklist_codes(args.checklist)
    except OSError as exc:
        print(f"exit 2: the checklist is unreadable: {exc}")
        return 2
    if not codes:
        print("exit 2: no request codes found in the checklist tables")
        return 2

    problems: list[str] = []
    area_rows = [row for row in rows if row["kind"] == "area:"]
    seen_areas = [row["area"] for row in area_rows]
    missing = [name for name in AREAS if name not in seen_areas]
    duplicated = sorted({name for name in seen_areas if seen_areas.count(name) > 1})
    if len(area_rows) != len(AREAS):
        problems.append(f"area: rows = {len(area_rows)}, expected {len(AREAS)}")
    if missing:
        problems.append(f"missing areas: {', '.join(missing)}")
    if duplicated:
        problems.append(f"duplicated areas: {', '.join(duplicated)}")

    verdicts = [row for row in rows if row["kind"] == "checklist" and CODE.match(row["item"])]
    covered = {row["item"] for row in verdicts}
    uncovered = [code for code in codes if code not in covered]
    if uncovered:
        problems.append(f"checklist items without a gate verdict row: {len(uncovered)} ({', '.join(uncovered[:8])}...)")

    non_pass = [
        (index, row)
        for index, row in enumerate(rows, start=2)
        if row["result"] not in RESULTS
    ]
    for index, row in non_pass:
        problems.append(f"line {index}: result {row['result']!r} is not pass, fixed or owner-item ({row['kind']} {row['item']})")

    print(f"ledger: {args.ledger}")
    print(f"areas: {len(area_rows)} of {len(AREAS)}")
    print(f"checklist codes: {len(codes)}; verdict rows: {len(verdicts)}; uncovered: {len(uncovered)}")
    print(f"non-pass rows: {len(non_pass)}")
    for problem in problems:
        print(f"FAIL {problem}")
    if problems:
        print(f"exit 1: {len(problems)} threshold violation(s)")
        return 1
    print("gate PASS: eight areas recorded, every checklist item has a verdict, non-pass count is 0")
    return 0


if __name__ == "__main__":
    sys.exit(main())
