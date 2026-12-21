"""Check the naming standard: a descriptive name beside every code, and the code only after its name.

Modes: --plan (plan documents), --process (tracking, requests, backlog, briefs), --title (one
delegation title), --brief (one delegation brief), --folders (folder and file names). Add --summary
to print counts per file instead of findings. Exit status 1 when a finding exists.
"""

from __future__ import annotations

import argparse
import csv
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from naming_core import OK_KINDS, Hit, NamingInputError, family_of, folder_kind, register_keys  # noqa: E402
from naming_paths import hidden_segment, resolve_under_root, walk_paths  # noqa: E402
from naming_scan import (  # noqa: E402
    SCANNED_SUFFIXES,
    STRUCTURED,
    load_pt_names,
    load_registry,
    scan_cells,
    scan_file,
)

SUMMARY_COLUMNS = frozenset({"named", "bare", "code_first", "name_mismatch", "unregistered"})

# These registers define their own ids in the first column; they do not need a NAMES.tsv row.
SELF_DEFINED_REGISTERS = frozenset({"ATTACHMENT_ASKS.tsv", "R_NUMBER_REGISTER.tsv"})

NAMING_SENTENCE = (
    "Naming rule (R-518): never show a bare code; every item has a descriptive name, and its code "
    "appears only after the name, in parentheses."
)

GENERIC_NAMES = frozenset({"tmp", "temp", "misc", "stuff", "new", "old", "final", "copy", "untitled", "other"})


def plan_files(master: Path) -> list[Path]:
    """List the plan documents that the plan check reads.

    Args:
        master: The plan folder.

    Returns:
        The sorted paths of the scanned files, without the structured registers.
    """
    # Hidden folders and the structured registers are skipped; their keys are checked separately.
    return [
        path
        for path in walk_paths(master)
        if path.is_file()
        and path.suffix in SCANNED_SUFFIXES
        and path.name not in STRUCTURED
        and not any(hidden_segment(part) for part in path.relative_to(master).parts)
    ]

def unregistered_hits(
    candidates: list[Hit], names: dict[str, str], extra_codes: set[str] | None = None
) -> list[Hit]:
    """Return one finding per code that appears but has no register definition.

    Args:
        candidates: Scanned hits and names-backed register keys.
        names: The names by code from NAMES.tsv.
        extra_codes: Ids defined by other structured registers, such as attachment asks.

    Returns:
        One unregistered hit per distinct code, at its first appearance.
    """
    # A key still needs a names row; a scanned use is registered when any register defines it.
    extra = extra_codes or set()
    first: dict[str, Hit] = {}
    for hit in candidates:
        if hit.finding == "exempt":
            continue
        if hit.finding == "named" and hit.family != "task":
            continue
        if hit.code in names:
            continue
        if hit.finding != "key" and hit.code in extra:
            continue
        first.setdefault(hit.code, hit)
    return [Hit(h.path, h.line, h.code, h.family, "unregistered") for h in first.values()]

def plan_hits(master: Path) -> list[Hit]:
    """Run the plan check on a plan folder.

    Args:
        master: The plan folder, with an optional NAMES.tsv registry.

    Returns:
        Every finding and every hit of the plan documents.
    """
    if not master.is_dir():
        raise NamingInputError(master, "plan folder not found")
    # Scanned uses resolve against every register key; names-backed keys still need a names row.
    names, problems = load_registry(master / "NAMES.tsv")
    pt_names = load_pt_names(master / "NAMES.tsv")
    scanned: list[Hit] = []
    for path in plan_files(master):
        scanned.extend(scan_file(path, str(path.relative_to(master)), names, pt_names))
    keys, key_problems = register_keys(master)
    extra = {key.code for key in keys}
    backed = [key for key in keys if key.path not in SELF_DEFINED_REGISTERS]
    return problems + key_problems + scanned + unregistered_hits(scanned + backed, names, extra)

def expand_paths(paths: list[Path]) -> list[Path]:
    """Replace each folder by the files under it, so a whole briefs folder can be checked at once.

    Args:
        paths: Files and folders.

    Returns:
        The files, in the order given, with folders replaced by their sorted contents.
    """
    # A folder contributes its files in sorted order, so repeated runs print the same lines.
    expanded: list[Path] = []
    for path in paths:
        if path.is_dir():
            for item in walk_paths(path):
                if not item.is_file():
                    continue
                if any(hidden_segment(part) for part in item.relative_to(path).parts):
                    continue
                expanded.append(item)
        else:
            expanded.append(path)
    return expanded


def process_hits(paths: list[Path], registry: Path | None) -> list[Hit]:
    """Run the process check on tracking, request, backlog or brief files.

    Args:
        paths: The files to check.
        registry: Optional NAMES.tsv; when given, names are checked against it.

    Returns:
        Every hit of the files.
    """
    # Without a registry the names are only checked for placement, not against registry text.
    names, problems = load_registry(registry) if registry else ({}, [])
    pt_names = load_pt_names(registry) if registry else {}
    explicit_files = {item.resolve() for item in paths if item.is_file()}
    hits: list[Hit] = list(problems)
    scanned: list[Hit] = []
    for path in expand_paths(paths):
        if not path.is_file():
            raise NamingInputError(path, "file not found")
        if path.resolve() in explicit_files and path.suffix not in SCANNED_SUFFIXES:
            raise NamingInputError(path, f"cannot scan file type {path.suffix!r}")
        if any(hidden_segment(part) for part in path.parts):
            continue
        if path.suffix in SCANNED_SUFFIXES:
            file_hits = scan_file(path, str(path), names, pt_names)
            scanned.extend(file_hits)
            hits.extend(file_hits)
    if registry:
        hits.extend(unregistered_hits(scanned, names))
    return hits

def title_hits(title: str) -> list[Hit]:
    """Check one delegation title: every code must have a name before it in parentheses.

    Args:
        title: The title text.

    Returns:
        Every code of the title with its finding.
    """
    # The title is one cell, so the table rules do not apply and only prose placement is judged.
    return [
        Hit("title", 0, code, family_of(code), finding, name)
        for code, finding, name in scan_cells([title], None)
    ]

def brief_hits(path: Path) -> list[Hit]:
    """Check one delegation brief: the naming rule sentence must be present, and no code may be bare.

    Args:
        path: The brief file.

    Returns:
        The missing-rule hit, when any, and the code hits.
    """
    # Whitespace is collapsed first, so a sentence wrapped over two lines still matches.
    if not path.is_file():
        raise NamingInputError(path, "file not found")
    text = path.read_text(encoding="utf-8", errors="replace")
    missing = NAMING_SENTENCE not in " ".join(text.split())
    rule = [Hit(str(path), 0, "-", "rule", "naming_rule_missing")] if missing else []
    return rule + scan_file(path, str(path), {})

def folder_hits(root: Path) -> list[Hit]:
    """Check every folder and file name under a root.

    Args:
        root: The folder to walk.

    Returns:
        One hit per name that is not named.
    """
    # Hidden paths are skipped; a file is judged by its stem, a folder by its full name.
    if not root.is_dir():
        raise NamingInputError(root, "folder not found")
    hits: list[Hit] = []
    for path in walk_paths(root):
        if any(hidden_segment(part) for part in path.relative_to(root).parts):
            continue
        stem = path.stem if path.is_file() else path.name
        kind = folder_kind(stem)
        if kind != "named":
            hits.append(Hit(str(path.relative_to(root)), 0, "-", "folder", kind, stem))
        elif stem.lower() in GENERIC_NAMES:
            hits.append(Hit(str(path.relative_to(root)), 0, "-", "folder", "generic_name", stem))
    return hits


def committed_hits(root: Path, paths: list[str]) -> list[Hit]:
    """Check committed files: every folder and file name, and the codes in the text of text files.

    Args:
        root: The repository folder that the paths are relative to.
        paths: The committed file paths, relative to root.

    Returns:
        The name findings and the code findings of the files.
    """
    # Each path part is judged as a name, so one bad folder name is reported with its file.
    hits: list[Hit] = []
    for rel in paths:
        target = Path(rel)
        for name in [*target.parts[:-1], target.stem]:
            kind = folder_kind(name)
            if kind != "named":
                hits.append(Hit(rel, 0, "-", "folder", kind, name))
            elif name.lower() in GENERIC_NAMES:
                hits.append(Hit(rel, 0, "-", "folder", "generic_name", name))
        file_path = resolve_under_root(root, rel)
        if target.suffix in SCANNED_SUFFIXES and file_path.is_file():
            hits.extend(scan_file(file_path, rel, {}))
    return hits


def message_hits(path: Path) -> list[Hit]:
    """Check a commit message: a code in it must have its name before it in parentheses.

    Args:
        path: A file that holds the commit message.

    Returns:
        The code findings of the message.
    """
    # The message is read as plain text, so a fenced block in it is skipped like in any document.
    if not path.is_file():
        raise NamingInputError(path, "file not found")
    return scan_file(path, "commit message", {})

def row_text(label: str, counts: Counter) -> str:
    """Format one summary row.

    Args:
        label: The file label or TOTAL.
        counts: The counts by finding kind.

    Returns:
        The row text.
    """
    # Every kind without its own column is summed into other, including exempt and rule kinds.
    other = sum(value for kind, value in counts.items() if kind not in SUMMARY_COLUMNS)
    return (
        f"{label} | {counts['named']} | {counts['bare']} | {counts['code_first']} | "
        f"{counts['name_mismatch']} | {counts['unregistered']} | {other}"
    )

def summary_lines(hits: list[Hit]) -> list[str]:
    """Print counts per file: named, bare, code-first and the other findings.

    Args:
        hits: Every hit of the run.

    Returns:
        The table lines, the last one with the totals.
    """
    # Counts are accumulated per file first, then added into the total row.
    per_file: dict[str, Counter] = {}
    for hit in hits:
        per_file.setdefault(hit.path, Counter())[hit.finding] += 1
    lines = ["file | named | bare | code_first | name_mismatch | unregistered | other"]
    total: Counter = Counter()
    for path in sorted(per_file):
        total.update(per_file[path])
        lines.append(row_text(path, per_file[path]))
    lines.append(row_text("TOTAL", total))
    return lines

def parse_args(argv: list[str] | None) -> argparse.Namespace:
    """Read the command line.

    Args:
        argv: The arguments, or None to read sys.argv.

    Returns:
        The parsed arguments.
    """
    # Each mode has its own flag; the first one given in collect() wins.
    parser = argparse.ArgumentParser(description="Check the naming standard (name first, code in parentheses).")
    parser.add_argument("--plan", type=Path, help="plan folder (MASTER) to check")
    parser.add_argument("--process", nargs="+", type=Path, help="process files to check")
    parser.add_argument("--registry", type=Path, help="NAMES.tsv for --process")
    parser.add_argument("--title", help="one delegation title to check")
    parser.add_argument("--brief", type=Path, help="one delegation brief to check")
    parser.add_argument("--folders", type=Path, help="folder whose names to check")
    parser.add_argument("--committed", nargs="+", help="committed file paths, relative to --root")
    parser.add_argument("--root", type=Path, default=Path("."), help="folder the committed paths sit in")
    parser.add_argument("--message", type=Path, help="file that holds a commit message to check")
    parser.add_argument("--summary", action="store_true", help="print counts per file")
    return parser.parse_args(argv)

def collect(args: argparse.Namespace) -> list[Hit] | None:
    """Run the mode the arguments name.

    Args:
        args: The parsed arguments.

    Returns:
        The hits, or None when no mode was given.
    """
    if args.title is not None and not str(args.title).strip():
        raise NamingInputError(Path("title"), "delegation title is empty")
    hits: list[Hit] = []
    if args.plan:
        hits.extend(plan_hits(args.plan))
    if args.process:
        hits.extend(process_hits(args.process, args.registry))
    if args.title is not None:
        hits.extend(title_hits(args.title))
    if args.brief:
        hits.extend(brief_hits(args.brief))
    if args.folders:
        hits.extend(folder_hits(args.folders))
    if args.committed:
        hits.extend(committed_hits(args.root, args.committed))
    if args.message:
        hits.extend(message_hits(args.message))
    modes = (args.plan, args.process, args.title is not None, args.brief, args.folders, args.committed, args.message)
    return hits if hits or any(modes) else None

def main(argv: list[str] | None = None) -> int:
    """Run the checks and print the findings or the summary.

    Args:
        argv: The arguments, or None to read sys.argv.

    Returns:
        0 when there is no finding, 1 when a finding exists, 2 on a usage or input error.
    """
    # A missing mode is a usage error, exit status 2, so it is not confused with a finding.
    args = parse_args(argv)
    try:
        hits = collect(args)
    except NamingInputError as error:
        print(f"{error.path}: {error.reason}", file=sys.stderr)
        return 2
    except (OSError, csv.Error) as error:
        print(f"naming check failed: {error}", file=sys.stderr)
        return 2
    if hits is None:
        print(
            "no mode given: use --plan, --process, --title, --brief, --folders, --committed or --message",
            file=sys.stderr,
        )
        return 2
    findings = [h for h in hits if h.finding not in OK_KINDS]
    if args.summary:
        print("\n".join(summary_lines(hits)))
        return 1 if findings else 0
    for hit in findings:
        print(f"{hit.path}:{hit.line} {hit.code} {hit.family} {hit.finding}")
    counts = Counter(h.finding for h in findings)
    detail = ", ".join(f"{kind}={count}" for kind, count in sorted(counts.items())) or "none"
    print(f"findings={len(findings)} ({detail})")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
