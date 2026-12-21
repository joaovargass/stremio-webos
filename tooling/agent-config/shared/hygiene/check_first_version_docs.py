"""Check the canonical project documents for first-version violations (R-522).

Rules, each printed as one line per hit (file:line rule: sentence):
    history-wording: words that narrate history, patches or replaced material.
    dead-path: a path-like token that exists under neither project root.
    retired-number: an R-number the alias map retires into a parent topic (only with --retired-map).

The scope and exclusions live in checker-support/hygiene-scope-data/first_version_scope.tsv
and the justified uses in checker-support/hygiene-scope-data/first_version_allowlist.tsv, so
both are edited without touching this code. Bare codes are
checked by tools/naming/check_naming.py and are not repeated here.

Run: python3 -B -I check_first_version_docs.py [--summary] [--json] [--retired-map PATH] [--files PATH ...]
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from dataclasses import asdict
from pathlib import Path

# Isolated mode (-I) leaves the script folder off the import path; helpers live in checker-support.
_HYGIENE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HYGIENE / "checker-support" / "first-version-modules"))

from first_version_model import CheckerError, Hit  # noqa: E402
from first_version_scan import (  # noqa: E402
    collect_hits,
    format_hit_text,
    resolve_input_files,
    retired_numbers,
    scoped_files,
)


def summary_lines(hits: list[Hit]) -> list[str]:
    """Build per-file and per-rule counts for --summary."""
    per_file = Counter((hit.file, hit.rule) for hit in hits)
    per_rule = Counter(hit.rule for hit in hits)
    lines = [f"{count:5d} {rule:16s} {file}" for (file, rule), count in sorted(per_file.items())]
    lines += [f"total {rule}: {count}" for rule, count in sorted(per_rule.items())]
    return lines


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    """Parse command-line options."""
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
    """Run the check and return 0 clean, 1 on hits, 2 on invalid input."""
    try:
        options = parse_args(argv)
        if options.summary and options.json:
            raise CheckerError("--summary and --json are mutually exclusive")
        retired = retired_numbers(options.retired_map) if options.retired_map else set()
        if options.files:
            files = resolve_input_files(options.files)
        else:
            files = scoped_files()
        hits = collect_hits(files, retired)
    except CheckerError as err:
        print(err.message, file=sys.stderr)
        return 2

    if options.json:
        payload = [{**asdict(hit), "text": format_hit_text(hit)} for hit in hits]
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1 if hits else 0

    if options.summary:
        summary = summary_lines(hits)
        if summary:
            print("\n".join(summary))
    else:
        for hit in hits:
            print(f"{hit.file}:{hit.line} {hit.rule}: {format_hit_text(hit)}")
    print(f"first-version hits: {len(hits)}")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main())
