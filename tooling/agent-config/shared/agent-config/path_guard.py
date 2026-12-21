#!/usr/bin/env python3
"""Deny checks for protected paths without opening their contents."""

from __future__ import annotations

import argparse
import os
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[2]
# Secret and binary path boundaries align with request rows RQ-MT-030 and RQ-MT-033 (CFGP-021).
PROTECTED_PATTERNS = (
    ".env*",
    "*.pem",
    "*.key",
    "secrets.*",
    "*token*",
    "*.token",
    "*.tokens",
    "~/.claude.json",
    "~/.claude/settings.json",
    "~/.codex/config.toml",
    "~/.codex/settings.json",
    "~/.config/opencode/opencode.json",
    "ai_key.mjs",
    "ai_key_lifecycle.log",
    "ai_key_service_lifecycle.log",
    "ai_key_source_grep.log",
    "tv_key.mjs",
    "keys.js",
)


def _matches(path: Path, pattern: str) -> bool:
    """Match a protected pattern against a normalized path, case-insensitively."""
    candidate = os.path.normcase(str(path)).casefold()
    name = path.name.casefold()
    rule = pattern.casefold()
    if rule.startswith("~/"):
        return candidate == str(Path.home().resolve() / rule[2:]).casefold()
    return Path(name).match(rule) or candidate.endswith("/" + rule)


def is_protected(path: Path, operation: str) -> bool:
    """Return whether a resolved path is protected for this operation."""
    resolved = path.expanduser().resolve(strict=False)
    if resolved.is_symlink():
        raise RuntimeError("path resolution left a symbolic link unresolved")
    root = PROJECT_ROOT.resolve()
    if operation in {"write", "readwrite"} and not resolved.is_relative_to(root):
        return True
    if "/evidence/archive/" in f"{str(resolved).casefold().rstrip('/')}/":
        return True
    relative = resolved.relative_to(root) if resolved.is_relative_to(root) else resolved
    for item in (relative, resolved):
        if any(_matches(item, rule) for rule in PROTECTED_PATTERNS):
            return True
    return False


def main() -> int:
    """Parse one path and print a single non-sensitive denial diagnostic."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", required=True, type=Path)
    parser.add_argument("--operation", choices=("read", "write", "readwrite"), default="read")
    args = parser.parse_args()
    try:
        denied = is_protected(args.check, args.operation)
    except (OSError, RuntimeError, ValueError):
        print("blocked: path could not be safely resolved")
        return 2
    if denied:
        print("blocked: protected path")
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
