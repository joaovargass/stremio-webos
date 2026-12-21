"""Install reviewed, non-secret agent configuration into an isolated home."""

from __future__ import annotations

import argparse
import csv
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = ROOT / "agent-config/user-level/install-safe_CFGP-002/install-set.tsv"
OUTPUT = Path("agent-config/user-level/install-safe_CFGP-002")
ALLOWED_PREFIXES = (
    ".claude/rules/",
    ".claude/skills/",
    ".codex/skills/",
    ".codex/agents/",
)
REQUIRED_FIELDS = ("name", "source", "target", "sha256")
FORBIDDEN_NAME_TOKENS = ("settings", "auth", "sqlite")


def _row_fields(row: dict[str, str | None]) -> dict[str, str]:
    """Return the required columns, or raise when a cell is missing."""
    out: dict[str, str] = {}
    for key in REQUIRED_FIELDS:
        value = row.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"manifest row missing {key}")
        out[key] = value.strip()
    return out


def _allowed_roots(home: Path) -> list[Path]:
    """Return resolved directory roots for manifest sources."""
    resolved_home = home.resolve()
    return [resolved_home / prefix for prefix in ALLOWED_PREFIXES]


def _forbidden_in_path(path: Path) -> bool:
    """Return True when the path carries a forbidden filename fragment."""
    lowered = str(path).lower()
    return any(token in lowered for token in FORBIDDEN_NAME_TOKENS)


def _safe_source(home: Path, source: str, name: str) -> Path:
    """Resolve a manifest source and keep it inside the fixture home."""
    source_path = Path(source)
    if source_path.is_absolute() or ".." in source_path.parts:
        raise ValueError(f"row outside safe allow-list: {name}")
    if not source.startswith(ALLOWED_PREFIXES):
        raise ValueError(f"row outside safe allow-list: {name}")
    if _forbidden_in_path(source_path):
        raise ValueError(f"forbidden path in manifest: {name}")
    src = (home / source_path).resolve()
    resolved_home = home.resolve()
    if not src.is_relative_to(resolved_home):
        raise ValueError(f"row outside safe allow-list: {name}")
    if not any(src.is_relative_to(root) for root in _allowed_roots(home)):
        raise ValueError(f"row outside safe allow-list: {name}")
    if _forbidden_in_path(src):
        raise ValueError(f"forbidden path in manifest: {name}")
    if not src.is_file():
        raise ValueError(f"source is not a file: {name}")
    return src


def read_manifest(home: Path) -> list[dict[str, str]]:
    """Read and validate every manifest row before writing any link."""
    rows: list[dict[str, str]] = []
    with MANIFEST.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle, delimiter="\t")
        if reader.fieldnames != ["name", "source", "target", "sha256"]:
            raise ValueError("manifest header must be name, source, target, sha256")
        for row in reader:
            fields = _row_fields(row)
            target = Path(fields["target"])
            if target.is_absolute() or ".." in target.parts:
                raise ValueError(f"row outside safe allow-list: {fields['name']}")
            src = _safe_source(home, fields["source"], fields["name"])
            digest = hashlib.sha256(src.read_bytes()).hexdigest()
            if digest != fields["sha256"].lower():
                raise ValueError(f"sha256 mismatch: {fields['name']}")
            rows.append(fields)
    if not rows:
        raise ValueError("manifest has no entries")
    return rows


def _confined_link_parent(output: Path, target: Path) -> Path:
    """Resolve the parent directory for a link and keep it under the output root."""
    parent = (output / target).parent.resolve()
    output_root = output.resolve()
    if output_root.is_symlink():
        raise ValueError("output root must not be a symlink")
    if not parent.is_relative_to(output_root):
        raise ValueError("link would escape the install output folder")
    return parent


def _preflight_links(home: Path, rows: list[dict[str, str]]) -> None:
    """Reject conflicting targets before creating any symlink."""
    output = home / OUTPUT
    for row in rows:
        link = output / row["target"]
        source = (home / row["source"]).resolve()
        _confined_link_parent(output, Path(row["target"]))
        if link.is_symlink():
            if link.resolve() != source:
                raise ValueError(f"existing link has a different target: {row['name']}")
        elif link.exists():
            raise ValueError(f"refusing to replace existing file: {row['name']}")


def install(home: Path, rows: list[dict[str, str]]) -> int:
    """Create links in the fixture install folder without replacing files."""
    output = home / OUTPUT
    _preflight_links(home, rows)
    created = 0
    for row in rows:
        link = output / row["target"]
        source = home / row["source"]
        parent = _confined_link_parent(output, Path(row["target"]))
        parent.mkdir(parents=True, exist_ok=True)
        if not link.exists() and not link.is_symlink():
            link.symlink_to(source)
            created += 1
    return created


def main() -> int:
    """Validate the manifest, then install its safe links."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", required=True, type=Path)
    args = parser.parse_args()
    try:
        home = args.home.resolve()
        if Path("/private/tmp") not in home.parents:
            raise ValueError("--home must be a fixture folder under /private/tmp")
        rows = read_manifest(home)
        count = install(home, rows)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"rejected: {error}", file=sys.stderr)
        return 2
    print(f"installed {count} safe links")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
