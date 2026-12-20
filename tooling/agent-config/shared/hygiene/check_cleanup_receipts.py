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
PROJECT = Path(__file__).resolve().parents[5]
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


def _read_utf8(path: Path, label: str) -> str | int:
    """Return UTF-8 text, or an exit code 2 after printing why the file failed."""
    try:
        return path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        print(f"exit 2: the {label} is not UTF-8")
        return 2
    except OSError as exc:
        print(f"exit 2: the {label} is unreadable: {exc}")
        return 2


def checklist_codes(path: Path) -> list[str] | int:
    """Return the request codes of the checklist table rows, in file order."""
    text = _read_utf8(path, "checklist")
    if isinstance(text, int):
        return text
    codes: list[str] = []
    for line in text.splitlines():
        if not line.lstrip().startswith("|"):
            continue
        cells = [cell.strip() for cell in line.split("|")]
        # A table row splits into an empty first cell, then Name, Request code, ...
        if len(cells) > 2 and CODE.match(cells[2]):
            codes.append(cells[2])
    return codes


def ledger_rows(text: str) -> list[tuple[int, dict[str, str]]] | int:
    """Parse the ledger TSV, requiring the documented header and cell count."""
    lines = text.splitlines()
    if not lines or lines[0].split("\t") != HEADER:
        print("exit 2: ledger header is missing or does not match")
        return 2
    rows: list[tuple[int, dict[str, str]]] = []
    for number, line in enumerate(lines[1:], start=2):
        if not line.strip():
            continue
        cells = line.split("\t")
        if len(cells) != len(HEADER):
            print(f"exit 2: line {number} has {len(cells)} cells, expected {len(HEADER)}")
            return 2
        rows.append((number, dict(zip(HEADER, cells, strict=True))))
    return rows


def collect_problems(
    rows: list[tuple[int, dict[str, str]]], codes: list[str]
) -> tuple[list[str], int, int, int, int]:
    """Return problem lines and the counts printed in the summary."""
    problems: list[str] = []
    area_rows = [row for _, row in rows if row["kind"] == "area:"]
    seen_areas = [row["area"] for row in area_rows]
    missing = [name for name in AREAS if name not in seen_areas]
    duplicated = sorted({name for name in seen_areas if seen_areas.count(name) > 1})
    if len(area_rows) != len(AREAS):
        problems.append(f"area: rows = {len(area_rows)}, expected {len(AREAS)}")
    if missing:
        problems.append(f"missing areas: {', '.join(missing)}")
    if duplicated:
        problems.append(f"duplicated areas: {', '.join(duplicated)}")
    verdicts = [row for _, row in rows if row["kind"] == "checklist" and CODE.match(row["item"])]
    covered = {row["item"] for row in verdicts}
    uncovered = [code for code in codes if code not in covered]
    extra = sorted({row["item"] for row in verdicts if row["item"] not in codes})
    if uncovered:
        shown = ", ".join(uncovered[:8])
        more = "" if len(uncovered) <= 8 else f", {len(uncovered) - 8} more"
        problems.append(
            f"checklist items without a gate verdict row: {len(uncovered)} ({shown}{more})"
        )
    if extra:
        problems.append(f"checklist verdicts not in the checklist: {', '.join(extra)}")
    non_pass = [(number, row) for number, row in rows if row["result"] not in RESULTS]
    for number, row in non_pass:
        problems.append(
            f"line {number}: result {row['result']!r} is not pass, fixed or owner-item "
            f"({row['kind']} {row['item']})"
        )
    return problems, len(area_rows), len(verdicts), len(uncovered), len(non_pass)


def main() -> int:
    """Print the gate verdict and return the exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ledger", type=Path, default=LEDGER)
    parser.add_argument("--checklist", type=Path, default=CHECKLIST)
    args = parser.parse_args()
    ledger_text = _read_utf8(args.ledger, "ledger")
    if isinstance(ledger_text, int):
        return ledger_text
    parsed = ledger_rows(ledger_text)
    if isinstance(parsed, int):
        return parsed
    codes = checklist_codes(args.checklist)
    if isinstance(codes, int):
        return codes
    if not codes:
        print("exit 2: no request codes found in the checklist tables")
        return 2
    problems, area_count, verdict_count, uncovered_count, non_pass_count = collect_problems(
        parsed, codes
    )
    print(f"ledger: {args.ledger}")
    print(f"areas: {area_count} of {len(AREAS)}")
    print(
        f"checklist codes: {len(codes)}; verdict rows: {verdict_count}; uncovered: {uncovered_count}"
    )
    print(f"non-pass rows: {non_pass_count}")
    for problem in problems:
        print(f"FAIL {problem}")
    if problems:
        print(f"exit 1: {len(problems)} threshold violation(s)")
        return 1
    print("gate PASS: eight areas recorded, every checklist item has a verdict, non-pass count is 0")
    return 0


if __name__ == "__main__":
    sys.exit(main())
