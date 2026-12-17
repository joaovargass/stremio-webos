"""Keep the live agent configuration and its versioned copy in this folder identical.

The repository copy is the source of truth. Modes:

    --check    report every file whose live copy differs from the repository copy
    --install  copy repository files to their live locations (repository wins)
    --pull     copy live files into the repository (use once after editing a live file)

Secrets never enter this folder: only the files listed in ``FILES`` are handled.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[2]
TMP = PROJECT / "tmp" / "stremio-webos25"
HOOKS_TOOLS = TMP / "tools" / "agent-hooks"
HYGIENE_TOOLS = TMP / "tools" / "hygiene"

FILES: tuple[tuple[str, Path], ...] = (
    ("instructions/AGENTS.md", PROJECT / "AGENTS.md"),
    ("claude/settings.json", PROJECT / ".claude" / "settings.json"),
    ("claude/hooks/after-compact.sh", PROJECT / ".claude" / "hooks" / "after-compact.sh"),
    ("claude/hooks/prompt-research.sh", PROJECT / ".claude" / "hooks" / "prompt-research.sh"),
    ("codex/hooks.json", PROJECT / ".codex" / "hooks.json"),
    (
        "cursor/rules/lg-tv-standing-context.mdc",
        PROJECT / ".cursor" / "rules" / "lg-tv-standing-context.mdc",
    ),
    ("opencode/opencode.json", PROJECT / ".opencode" / "opencode.json"),
    ("opencode/bin/set-compact-limit.cjs", PROJECT / ".opencode" / "bin" / "set-compact-limit.cjs"),
    (
        "opencode/plugins/lg-tv-guard/index.ts",
        PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "index.ts",
    ),
    (
        "opencode/skills/lg-tv-tv-test/SKILL.md",
        PROJECT / ".opencode" / "skills" / "lg-tv-tv-test" / "SKILL.md",
    ),
    (
        "shared/standing-context/provider-agnostic-standing-context.md",
        HOOKS_TOOLS / "provider-agnostic-standing-context.md",
    ),
    (
        "shared/standing-context/emit_standing_context.py",
        HOOKS_TOOLS / "emit_standing_context.py",
    ),
    (
        "shared/standing-context/check_provider_parity.py",
        HOOKS_TOOLS / "check_provider_parity.py",
    ),
    ("shared/standing-context/PROVIDER_PARITY.md", HOOKS_TOOLS / "PROVIDER_PARITY.md"),
    (
        "shared/hygiene/check_project_hygiene.py",
        HYGIENE_TOOLS / "check_project_hygiene.py",
    ),
    ("shared/hygiene/warn_file_creation.py", HYGIENE_TOOLS / "warn_file_creation.py"),
    ("shared/hygiene/trash_empty_folders.py", HYGIENE_TOOLS / "trash_empty_folders.py"),
    ("shared/hygiene/check_path_registry.py", HYGIENE_TOOLS / "check_path_registry.py"),
    ("shared/hygiene/path-registry.tsv", TMP / "harness" / "registry" / "path-registry.tsv"),
    ("shared/intake/intake_gate.py", TMP / "tools" / "intake" / "intake_gate.py"),
    ("shared/guards/subagent_cap.py", TMP / "tools" / "guards" / "subagent_cap.py"),
    ("shared/guards/delegate-models.json", TMP / "tools" / "guards" / "delegate-models.json"),
    (
        "shared/hygiene/purge_unregistered_scratch.py",
        HYGIENE_TOOLS / "purge_unregistered_scratch.py",
    ),
)


def _same(left: Path, right: Path) -> bool:
    """Return True when both files exist with identical bytes."""
    if not left.is_file() or not right.is_file():
        return False
    return left.read_bytes() == right.read_bytes()


def _copy(source: Path, target: Path) -> None:
    """Copy one file, creating parent folders and keeping the mode bits."""
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, target)


def run(mode: str) -> int:
    """Apply the chosen mode to every listed file.

    Args:
        mode: One of ``check``, ``install`` or ``pull``.

    Returns:
        Number of files that differ (check) or were copied (install, pull).
    """
    changed = 0
    for rel, live in FILES:
        repo = HERE / rel
        if _same(repo, live):
            continue
        changed += 1
        if mode == "check":
            print(f"DRIFT {rel} (live: {live})")
        elif mode == "install":
            _copy(repo, live)
            print(f"INSTALLED {rel}")
        else:
            _copy(live, repo)
            print(f"PULLED {rel}")
    print(f"{mode}: {changed} of {len(FILES)} files differ or changed")
    return changed


def main() -> int:
    """Parse arguments and run the chosen mode."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--check", action="store_true")
    group.add_argument("--install", action="store_true")
    group.add_argument("--pull", action="store_true")
    args = parser.parse_args()
    mode = "check" if args.check else "install" if args.install else "pull"
    changed = run(mode)
    return 1 if mode == "check" and changed else 0


if __name__ == "__main__":
    sys.exit(main())
