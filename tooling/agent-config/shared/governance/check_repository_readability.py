"""Check that scratch locations follow the naming standard (R-520, R-520-S1).

Named by the agent configuration audit checklist row for Standardized names and folder
organization everywhere (R-520) and owned by Install the commit guard and check repository
readability (X-054). The ``scratch`` scope covers the session scratchpads under /private/tmp,
the agent unit scratch folders directly under /private/tmp and the direct items of P/tmp, by
name and by content: a location is readable when its item names are descriptive words and its
markdown text carries no bare code without its name. The committed-repository and full tmp
content scan is the repo report of X-054; the deeper project tmp folders have their own
structure and naming checks in ``tools/naming`` and ``briefs/structure.md``.

Name rules (deterministic): an item name is unreadable when no hyphen, underscore or dot
separated token reaches three alphanumeric characters, or when the name opens with a short
code prefix like ``a1_`` or ``cc12-``. Content rules: markdown and text files up to 512 KiB
are scanned with ``tools/naming/naming_scan.py`` against the MASTER NAMES.tsv registry, so a
hit is exactly a code occurrence without its descriptive name.

Exit codes: 0 no findings, 1 readability findings (unreadable names or bare-code hits),
2 a scope location or the registry could not be read.

Run: python3 -B -I check_repository_readability.py --scope scratch
"""

from __future__ import annotations

import argparse
import csv
import importlib.util
import re
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
TMP = PROJECT / "tmp"
PRIVATE_TMP = Path("/private/tmp")
SCRATCHPAD_GLOB = "claude-*/-Users-indicium-tech-Desktop-Agents-General-10-2026-lg-tv/*/scratchpad"
UNIT_FOLDER = re.compile(r"^[a-z][a-z0-9]*(-[a-z0-9]+)+$")
MAX_SCAN_BYTES = 512 * 1024
NAMING_SCAN = PROJECT / "tmp" / "stremio-webos25" / "tools" / "naming" / "naming_scan.py"
NAMES_REGISTRY = PROJECT / "tmp" / "stremio-webos25" / "harness" / "consolidation" / "MASTER" / "NAMES.tsv"


def _naming_scan():
    """Load the naming scan library by path (this checker runs under python -I)."""
    spec = importlib.util.spec_from_file_location("naming_scan", NAMING_SCAN)
    if spec is None or spec.loader is None:
        raise FileNotFoundError(str(NAMING_SCAN))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def name_problem(name: str) -> str | None:
    """Return the readability problem of one item name, or None when it is readable."""
    stem = name.split(".")[0]
    if re.match(r"^[a-z]{1,3}\d+[_-]", stem):
        return "short code prefix name"
    tokens = [token for token in re.split(r"[-_.]+", stem) if token]
    if not any(re.search(r"[a-z0-9]{3}", token) for token in tokens):
        return "no token reaches three characters"
    return None


def unit_folders() -> list[Path]:
    """List the agent unit scratch folders directly under /private/tmp."""
    if not PRIVATE_TMP.is_dir():
        return []
    return [path for path in sorted(PRIVATE_TMP.iterdir()) if path.is_dir() and UNIT_FOLDER.match(path.name)]


def scope_locations() -> tuple[list[Path], list[str]]:
    """Return every location the scratch scope covers and any unreadable roots."""
    unreadable: list[str] = []
    locations = sorted(PRIVATE_TMP.glob(SCRATCHPAD_GLOB)) + unit_folders()
    if TMP.is_dir():
        try:
            locations.extend(sorted(path for path in TMP.iterdir()))
        except OSError as exc:
            unreadable.append(f"{TMP}: {exc}")
    return locations, unreadable


def _scan_item(item: Path, naming: object, names: dict, findings: list[str], unreadable: list[str]) -> None:
    """Record name and content findings for one scratch item."""
    # Stat sits in the same try as the content scan so a vanished file is unreadable, not a crash.
    problem = name_problem(item.name)
    if problem:
        findings.append(f"name {problem}: {item}")
    try:
        is_text = item.is_file() and item.suffix in {".md", ".txt"}
        if not is_text or item.stat().st_size > MAX_SCAN_BYTES:
            return
        hits = naming.scan_file(item, str(item), names)
    except OSError as exc:
        unreadable.append(f"{item}: {exc}")
        return
    for hit in hits:
        findings.append(f"bare code {hit.code} without its name: {item}")


def scan(locations: list[Path], root_unreadable: list[str]) -> tuple[list[str], list[str]]:
    """Return (findings, unreadable) across every location: names and markdown content."""
    findings: list[str] = []
    unreadable = list(root_unreadable)
    try:
        naming = _naming_scan()
    except (OSError, ImportError, AttributeError) as exc:
        return findings, unreadable + [f"naming_scan.py: {exc}"]
    if not NAMES_REGISTRY.is_file():
        return findings, unreadable + [f"{NAMES_REGISTRY}: registry could not be read"]
    try:
        names, registry_problems = naming.load_registry(NAMES_REGISTRY)
    except (OSError, ValueError, csv.Error) as exc:
        return findings, unreadable + [f"{NAMES_REGISTRY}: {exc}"]
    missing = [problem for problem in registry_problems if problem.finding == "registry_missing"]
    if missing:
        return findings, unreadable + [f"{NAMES_REGISTRY}: registry could not be read"]
    for problem in registry_problems:
        print(f"WARN registry: {problem}")
    for location in locations:
        try:
            items = sorted(location.iterdir())
        except OSError as exc:
            unreadable.append(f"{location}: {exc}")
            continue
        for item in items:
            _scan_item(item, naming, names, findings, unreadable)
    return findings, unreadable


def main() -> int:
    """Run the scratch scope and return the exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scope", choices=("scratch",), required=True)
    parser.parse_args()
    locations, root_unreadable = scope_locations()
    findings, unreadable = scan(locations, root_unreadable)
    print(f"scratch scope: {len(locations)} locations; findings {len(findings)}; unreadable {len(unreadable)}")
    for item in findings[:40]:
        print(f"FINDING {item}")
    if len(findings) > 40:
        print(f"... {len(findings) - 40} more")
    for item in unreadable:
        print(f"UNREADABLE {item}")
    if unreadable:
        print("exit 2: a scope location or the registry could not be read")
        return 2
    if findings:
        print(f"exit 1: {len(findings)} readability finding(s)")
        return 1
    print("scratch scope readable: every name is descriptive and no bare code hit was recorded")
    return 0


if __name__ == "__main__":
    sys.exit(main())
