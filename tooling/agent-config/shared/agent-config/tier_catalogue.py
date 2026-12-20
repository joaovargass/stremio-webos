"""Validate and query the model tier catalogue."""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
from pathlib import Path

LOGGER = logging.getLogger(__name__)


def load_catalogue(path: Path) -> dict[str, object]:
    """Load a catalogue and validate its top-level shape."""
    # Reject malformed or incomplete catalogue inputs at the boundary.
    try:
        catalogue = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Cannot read catalogue: {exc}") from exc
    if not isinstance(catalogue, dict) or not isinstance(catalogue.get("tiers"), dict):
        raise ValueError("Catalogue must contain a tiers object")
    return catalogue


def validate_catalogue(catalogue: dict[str, object]) -> list[str]:
    """Return validation errors for the required tiers and discovery rule."""
    # Require the established tier names and launch-time discovery guidance.
    tiers = catalogue["tiers"]
    required = {"tier:complex-code", "tier:simple-edit", "tier:read-only-volume"}
    errors = []
    if not required.issubset(tiers):
        errors.append(f"missing required tier: {', '.join(sorted(required - set(tiers)))}")
    if "discover" not in str(catalogue.get("discovery", "")).lower():
        errors.append("missing live discovery rule")
    for name, spec in tiers.items():
        if not name.startswith("tier:") or not isinstance(spec, dict):
            errors.append(f"invalid tier entry: {name}")
        else:
            examples = spec.get("examples")
            reasoning = spec.get("reasoning")
            if not isinstance(examples, list) or not examples:
                errors.append(f"tier lacks examples or reasoning: {name}")
            elif not all(isinstance(item, str) and item for item in examples):
                errors.append(f"tier examples must be strings: {name}")
            elif not isinstance(reasoning, str) or not reasoning.strip():
                errors.append(f"tier lacks examples or reasoning: {name}")
    return errors


def classify_brief(text: str, catalogue: dict[str, object]) -> tuple[int, str | None]:
    """Find fixed example model names and return their tier replacement."""
    # Match known examples as whole identifiers, without treating them as permanent facts.
    tiers = catalogue["tiers"]
    matches = []
    for tier, spec in tiers.items():
        for model in spec.get("examples", []):
            # A trailing period ends a sentence; a period before a word character continues the id.
            if re.search(rf"(?<![\w.-]){re.escape(model)}(?![\w-]|\.\w)", text):
                matches.append((model, tier))
    found = list(dict.fromkeys(tier for _, tier in matches))
    return len(matches), ", ".join(found) if found else None


def check_ledger(path: Path) -> int:
    """Validate probe ledger rows for status and reason."""
    # Require each ledger record to explain its outcome.
    try:
        rows = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Cannot read probe ledger: {exc}") from exc
    if not isinstance(rows, list):
        raise ValueError("Probe ledger must be an array")
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Every probe row must be an object")
        status = row.get("status")
        reason = row.get("reason")
        if not isinstance(status, str) or not status.strip():
            raise ValueError("Every probe row requires a string status")
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("Every probe row requires a string reason")
    statuses = {row["status"] for row in rows}
    if not {"failed", "vanished"}.issubset(statuses):
        raise ValueError("Ledger must include failed and vanished statuses")
    return len(rows)


def main() -> int:
    """Run catalogue validation or fixture checks."""
    # Keep outputs small and suitable for evidence capture.
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", metavar="CATALOGUE")
    parser.add_argument("--brief")
    parser.add_argument("--lookup", action="store_true")
    parser.add_argument("--probe-ledger")
    args = parser.parse_args()
    try:
        if args.probe_ledger:
            print(f"probe_rows={check_ledger(Path(args.probe_ledger))}")
            return 0
        catalogue = load_catalogue(Path(args.check or "agent-config/model-tiers.json"))
        errors = validate_catalogue(catalogue)
        if errors:
            raise ValueError("; ".join(errors))
        print(f"tiers={len(catalogue['tiers'])}")
        if args.brief:
            flagged, tier = classify_brief(Path(args.brief).read_text(encoding="utf-8"), catalogue)
            print(f"flagged_rows={flagged}")
            if args.lookup:
                print(f"replacement={tier or 'none'}")
        return 0
    except (ValueError, OSError) as exc:
        LOGGER.error("%s", exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
