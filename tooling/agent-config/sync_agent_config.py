"""Keep the live agent configuration and its versioned copy in this folder identical.

The repository copy is the source of truth. Modes:

    --check    report every file whose live copy differs from the repository copy
    --install  copy repository files to their live locations (repository wins)
    --pull     copy live files into the repository (use once after editing a live file)

Secrets never enter this folder: only the files listed in ``FILES`` are handled.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
from pathlib import Path

_FALLBACK_PYTHON = "/opt/homebrew/bin/python3.15"
_MIN_PYTHON = (3, 11)


def _ensure_modern_python() -> None:
    """Re-run this script under the Homebrew Python when this one is older than 3.11."""
    if sys.version_info[:2] >= _MIN_PYTHON:
        return
    # The tool must never die with a feature traceback under the system 3.9 interpreter.
    if not os.path.isfile(_FALLBACK_PYTHON):
        print("needs Python 3.11 or newer", file=sys.stderr)
        raise SystemExit(2)
    # Carry the no-bytecode and isolation flags over, so the re-exec behaves the same.
    flags = []
    if sys.flags.dont_write_bytecode:
        flags.append("-B")
    if sys.flags.isolated:
        flags.append("-I")
    if sys.flags.ignore_environment:
        flags.append("-E")
    os.execv(_FALLBACK_PYTHON, [_FALLBACK_PYTHON, *flags, sys.argv[0], *sys.argv[1:]])


_ensure_modern_python()

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parents[2]
TMP = PROJECT / "tmp" / "stremio-webos25"
HOOKS_TOOLS = TMP / "tools" / "agent-hooks"
HYGIENE_TOOLS = TMP / "tools" / "hygiene"
T3_HOME = Path.home() / ".t3" / "userdata"
T3_TASKS = "t3/scheduled-tasks.json"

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
        "shared/standing-context/hook_log.py",
        HOOKS_TOOLS / "hook_log.py",
    ),
    (
        "shared/standing-context/check_provider_parity.py",
        HOOKS_TOOLS / "check_provider_parity.py",
    ),
    ("shared/standing-context/PROVIDER_PARITY.md", HOOKS_TOOLS / "PROVIDER_PARITY.md"),
    ("shared/standing-context/provider_subagent_tests.json", HOOKS_TOOLS / "provider_subagent_tests.json"),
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
    ("shared/guards/unit_finish_gate.py", TMP / "tools" / "guards" / "unit_finish_gate.py"),
    ("t3/settings.json", T3_HOME / "settings.json"),
    ("t3/client-settings.json", T3_HOME / "client-settings.json"),
    ("t3/desktop-settings.json", T3_HOME / "desktop-settings.json"),
    ("t3/keybindings.json", T3_HOME / "keybindings.json"),
    (
        "shared/hygiene/purge_unregistered_scratch.py",
        HYGIENE_TOOLS / "purge_unregistered_scratch.py",
    ),
    ("shared/governance/check_repository_readability.py", TMP / "tools" / "agent-config" / "check_repository_readability.py"),
    ("shared/naming/check_naming.py", TMP / "tools" / "naming" / "check_naming.py"),
    ("shared/naming/naming_scan.py", TMP / "tools" / "naming" / "naming_scan.py"),
    ("shared/hygiene/check_cleanup_receipts.py", HYGIENE_TOOLS / "check_cleanup_receipts.py"),
    ("shared/hygiene/check_first_version_docs.py", HYGIENE_TOOLS / "check_first_version_docs.py"),
    ("shared/limits/limits_snapshot.py", TMP / "tools" / "limits" / "limits_snapshot.py"),
    ("shared/limits/limits_providers.py", TMP / "tools" / "limits" / "limits_providers.py"),
    ("shared/limits/limits_probes.py", TMP / "tools" / "limits" / "limits_probes.py"),
    ("shared/limits/limits_render.py", TMP / "tools" / "limits" / "limits_render.py"),
    ("shared/limits/limits_selftest.py", TMP / "tools" / "limits" / "limits_selftest.py"),
    ("shared/limits/README.md", TMP / "tools" / "limits" / "README.md"),
    ("shared/limits/settings.json", TMP / "tools" / "limits" / "settings.json"),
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
    changed += _sync_tasks(mode)
    print(f"{mode}: {changed} of {len(FILES) + 1} files differ or changed")
    return changed


def _sync_tasks(mode: str) -> int:
    """Compare or pull the scheduled task definitions kept in the app state.

    The app owns its state database, so install never writes it: a difference in
    install mode is reported for the orchestrator to apply with the scheduling tool.

    Args:
        mode: One of ``check``, ``install`` or ``pull``.

    Returns:
        1 when the repository file differs from the live definitions, else 0.
    """
    # The helper sits next to this file; -I removes that folder from the import path.
    sys.path.insert(0, str(HERE))
    from t3_tasks import export_tasks

    live = export_tasks()
    repo = HERE / T3_TASKS
    if live is None:
        print(f"SKIPPED {T3_TASKS} (app state not readable here)")
        return 0
    if repo.is_file() and repo.read_text(encoding="utf-8") == live:
        return 0
    if mode == "pull":
        repo.parent.mkdir(parents=True, exist_ok=True)
        repo.write_text(live, encoding="utf-8")
        print(f"PULLED {T3_TASKS}")
    else:
        label = "DRIFT" if mode == "check" else "MANUAL"
        print(f"{label} {T3_TASKS} (apply with the scheduling tool, then check again)")
    return 1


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
