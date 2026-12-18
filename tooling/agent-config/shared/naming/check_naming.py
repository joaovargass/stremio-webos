"""Check the naming standard: a descriptive name beside every code, and the code only after its name.

Modes: --plan (plan documents), --process (tracking, requests, backlog, briefs), --title (one
delegation title), --brief (one delegation brief), --folders (folder and file names). Add --summary
to print counts per file instead of findings. Exit status 1 when a finding exists.
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from naming_core import OK_KINDS, Hit, family_of  # noqa: E402
from naming_scan import (  # noqa: E402
    SCANNED_SUFFIXES,
    STRUCTURED,
    load_pt_names,
    load_registry,
    scan_cells,
    scan_file,
)

FOLDER_CODE_RE = re.compile(
    r"(?<![a-z0-9])(?:r-?\d{1,4}[a-z]?|u\d+[a-z]?(?:[_-]\d+[a-z]*)*|ap\d+|p\d{1,2}|x-\d{3}"
    r"|mt-\d{2,3}|ipt-\d{2,3}|cfgp-\d{2,3}|dst-\d{2,3}|nt-\d{2,3}|bf-\d{2,3}|q\d{2}|t\d{2}"
    r"|cov-[ab]-\d{2,3}|att-[a-z]?\d+|nft-(?:[a-z]+-)*\d+)(?![a-z0-9])",
    re.IGNORECASE,
)

NAMING_SENTENCE = (
    "Naming rule (R-518): never show a bare code; every item has a descriptive name, and its code "
    "appears only after the name, in parentheses."
)

KNOWN_KINDS = frozenset({"named", "bare", "code_first", "name_mismatch", "unregistered", "exempt"})
GENERIC_NAMES = frozenset({"tmp", "temp", "misc", "stuff", "new", "old", "final", "copy", "untitled", "other"})

def register_keys(master: Path) -> list[Hit]:
    """Read the key codes of the structured registers; each one must have a names row.

    Args:
        master: The plan folder.

    Returns:
        A hit with the kind key for each register key.
    """
    # Keys come from the requirement register rows and the task list of the plan folder.
    keys: list[Hit] = []
    requirements = master / "REQUIREMENTS.tsv"
    if requirements.is_file():
        with requirements.open(encoding="utf-8", newline="") as handle:
            for number, row in enumerate(csv.DictReader(handle, delimiter="\t"), 2):
                code = row.get("master_id") or ""
                keys.append(Hit(requirements.name, number, code, family_of(code), "key"))
    tasks = master / "TASKS.json"
    if tasks.is_file():
        for number, task in enumerate(json.loads(tasks.read_text(encoding="utf-8"))["tasks"], 1):
            code = task.get("master_task_id") or ""
            keys.append(Hit(tasks.name, number, code, family_of(code), "key"))
    return keys

def plan_files(master: Path) -> list[Path]:
    """List the plan documents that the plan check reads.

    Args:
        master: The plan folder.

    Returns:
        The sorted paths of the scanned files, without the structured registers.
    """
    # Hidden folders and the structured registers are skipped; their keys are checked separately.
    return sorted(
        path
        for path in master.rglob("*")
        if path.is_file()
        and path.suffix in SCANNED_SUFFIXES
        and path.name not in STRUCTURED
        and not any(part.startswith(".") for part in path.relative_to(master).parts)
    )

def unregistered_hits(candidates: list[Hit], names: dict[str, str]) -> list[Hit]:
    """Return one finding per code that appears but has no names row.

    Args:
        candidates: Scanned hits and register keys.
        names: The names by code.

    Returns:
        One unregistered hit per distinct code, at its first appearance.
    """
    # Only the first appearance is reported, so a code used in many places is one finding.
    first: dict[str, Hit] = {}
    for hit in candidates:
        if hit.finding not in OK_KINDS and hit.code not in names:
            first.setdefault(hit.code, hit)
    return [Hit(h.path, h.line, h.code, h.family, "unregistered") for h in first.values()]

def plan_hits(master: Path) -> list[Hit]:
    """Run the plan check on a plan folder.

    Args:
        master: The plan folder, with an optional NAMES.tsv registry.

    Returns:
        Every finding and every hit of the plan documents.
    """
    # Scanned hits and register keys both feed the unregistered check, so each code is reported once.
    names, problems = load_registry(master / "NAMES.tsv")
    pt_names = load_pt_names(master / "NAMES.tsv")
    scanned: list[Hit] = []
    for path in plan_files(master):
        scanned.extend(scan_file(path, str(path.relative_to(master)), names, pt_names))
    keys = register_keys(master)
    return problems + scanned + unregistered_hits(scanned + keys, names)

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
        expanded.extend(sorted(item for item in path.rglob("*") if item.is_file()) if path.is_dir() else [path])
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
    hits: list[Hit] = list(problems)
    for path in expand_paths(paths):
        if path.suffix in SCANNED_SUFFIXES:
            hits.extend(scan_file(path, str(path), names, pt_names))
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
    text = path.read_text(encoding="utf-8", errors="replace")
    missing = NAMING_SENTENCE not in " ".join(text.split())
    rule = [Hit(str(path), 0, "-", "rule", "naming_rule_missing")] if missing else []
    return rule + scan_file(path, str(path), {})

def folder_kind(name: str) -> str:
    """Classify one folder or file name: named, code_first or code_only.

    Args:
        name: The name without its extension.

    Returns:
        named when the name has no code or ends with one; code_first when a code leads; code_only
        when the name is only codes.
    """
    # A name with a code and no descriptive word of three letters is code only.
    matches = list(FOLDER_CODE_RE.finditer(name))
    if not matches:
        return "named"
    if not re.search(r"[^\W\d_]{3,}", FOLDER_CODE_RE.sub(" ", name)):
        return "code_only"
    return "named" if matches[-1].end() == len(name) else "code_first"

def folder_hits(root: Path) -> list[Hit]:
    """Check every folder and file name under a root.

    Args:
        root: The folder to walk.

    Returns:
        One hit per name that is not named.
    """
    # Hidden paths are skipped; a file is judged by its stem, a folder by its full name.
    hits: list[Hit] = []
    for path in sorted(root.rglob("*")):
        if any(part.startswith(".") for part in path.relative_to(root).parts):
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
        if target.suffix in SCANNED_SUFFIXES and (root / rel).is_file():
            hits.extend(scan_file(root / rel, rel, {}))
    return hits


def message_hits(path: Path) -> list[Hit]:
    """Check a commit message: a code in it must have its name before it in parentheses.

    Args:
        path: A file that holds the commit message.

    Returns:
        The code findings of the message.
    """
    # The message is read as plain text, so a fenced block in it is skipped like in any document.
    return scan_file(path, "commit message", {})

def row_text(label: str, counts: Counter) -> str:
    """Format one summary row.

    Args:
        label: The file label or TOTAL.
        counts: The counts by finding kind.

    Returns:
        The row text.
    """
    # Kinds outside the known set are summed into one other column, so no finding is lost.
    other = sum(value for kind, value in counts.items() if kind not in KNOWN_KINDS)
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
    # The modes are tried in a fixed order, so combining two flags runs only the first one.
    if args.plan:
        return plan_hits(args.plan)
    if args.process:
        return process_hits(args.process, args.registry)
    if args.title is not None:
        return title_hits(args.title)
    if args.brief:
        return brief_hits(args.brief)
    if args.folders:
        return folder_hits(args.folders)
    if args.committed:
        return committed_hits(args.root, args.committed)
    if args.message:
        return message_hits(args.message)
    return None

def main(argv: list[str] | None = None) -> int:
    """Run the checks and print the findings or the summary.

    Args:
        argv: The arguments, or None to read sys.argv.

    Returns:
        0 when there is no finding (or with --summary), otherwise 1.
    """
    # A missing mode is a usage error, exit status 2, so it is not confused with a finding.
    args = parse_args(argv)
    hits = collect(args)
    if hits is None:
        print("no mode given: use --plan, --process, --title, --brief or --folders", file=sys.stderr)
        return 2
    if args.summary:
        print("\n".join(summary_lines(hits)))
        return 0
    findings = [h for h in hits if h.finding not in OK_KINDS]
    for hit in findings:
        print(f"{hit.path}:{hit.line} {hit.code} {hit.family} {hit.finding}")
    counts = Counter(h.finding for h in findings)
    detail = ", ".join(f"{kind}={count}" for kind, count in sorted(counts.items())) or "none"
    print(f"findings={len(findings)} ({detail})")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
