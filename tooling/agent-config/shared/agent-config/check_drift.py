"""Report missing, changed, or retargeted installed configuration links."""

from __future__ import annotations

import argparse
import csv
import hashlib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MANIFEST = ROOT / "agent-config/user-level/install-safe_CFGP-002/install-set.tsv"
OUTPUT = Path("agent-config/user-level/install-safe_CFGP-002")


def digest(path: Path) -> str:
    """Return a file's SHA-256 digest."""
    value = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            value.update(block)
    return value.hexdigest()


def inspect(home: Path) -> tuple[list[str], str | None]:
    """Return target names whose link or file content differs from source."""
    drifted: list[str] = []
    try:
        with MANIFEST.open(encoding="utf-8", newline="") as handle:
            reader = csv.DictReader(handle, delimiter="\t")
            for row in reader:
                try:
                    source = home / row["source"]
                    target = home / OUTPUT / row["target"]
                    if (
                        not target.is_symlink()
                        or target.resolve() != source.resolve()
                        or digest(target) != row["sha256"]
                    ):
                        drifted.append(row["target"])
                except (OSError, KeyError) as exc:
                    return [], f"{row.get('target', 'row')}: {exc}"
    except OSError as exc:
        return [], f"manifest: {exc}"
    return drifted, None


def main() -> int:
    """Print drifted path names and return 1 when any are found."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", required=True, type=Path)
    args = parser.parse_args()
    drifted, error = inspect(args.home.resolve())
    if error:
        print(error, file=sys.stderr)
        return 2
    for name in drifted:
        print(name)
    print(f"drifted paths: {len(drifted)}")
    return 1 if drifted else 0


if __name__ == "__main__":
    raise SystemExit(main())
