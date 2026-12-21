"""Keep the live agent configuration and its versioned copy in this folder identical.

The repository copy is the source of truth. Modes:

    --check    report every file whose live copy differs from the repository copy
    --install  copy repository files to their live locations (repository wins)
    --pull     copy live files into the repository (use once after editing a live file)

Secrets never enter this folder: only the files listed in ``FILES`` are handled. Home paths in repository copies use __LG_TV_HOME__; --install/--check expand it and --pull writes it.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import sys
import tempfile
import time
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
# Isolated python -I omits this folder, so the sibling helper is loaded from HERE
sys.path.insert(0, str(HERE))
from home_paths import collapse_home, contains_home, expand_home, synced_for_mode


def _project_root(here: Path) -> Path:
    """Locate the lg-tv project root that owns AGENTS.md and tmp/stremio-webos25."""
    for candidate in here.parents:
        if (candidate / "AGENTS.md").is_file() and (candidate / "tmp" / "stremio-webos25").is_dir():
            return candidate
    raise SystemExit("project root not found (expected AGENTS.md and tmp/stremio-webos25)")


PROJECT = _project_root(HERE)
TMP = PROJECT / "tmp" / "stremio-webos25"
HOOKS_TOOLS = TMP / "tools" / "agent-hooks"
HYGIENE_TOOLS = TMP / "tools" / "hygiene"
TEST_MODE = os.environ.get("SYNC_AGENT_CONFIG_TEST") == "1"
_PRIVATE_TMP = Path("/private/tmp").resolve()

if TEST_MODE:
    project_root = Path(os.environ.get("SYNC_AGENT_CONFIG_PROJECT_ROOT", "")).resolve()
    live_root = Path(os.environ.get("SYNC_AGENT_CONFIG_LIVE_ROOT", "")).resolve()
    if not project_root.is_relative_to(_PRIVATE_TMP) or not live_root.is_relative_to(_PRIVATE_TMP):
        raise SystemExit("test roots must resolve under /private/tmp")
    PROJECT = project_root
    HERE = PROJECT / "repo"
    TMP = PROJECT / "tmp" / "stremio-webos25"
    T3_HOME = live_root
    CLAUDE_USER_HOOKS = live_root / ".claude" / "hooks"
else:
    T3_HOME = Path.home() / ".t3" / "userdata"
    CLAUDE_USER_HOOKS = Path.home() / ".claude" / "hooks"
T3_TASKS = "t3/scheduled-tasks.json"

FILES: tuple[tuple[str, Path], ...] = (
    ("instructions/AGENTS.md", PROJECT / "AGENTS.md"),
    ("claude/settings.json", PROJECT / ".claude" / "settings.json"),
    ("claude/hooks/after-compact.sh", PROJECT / ".claude" / "hooks" / "after-compact.sh"),
    ("claude/hooks/prompt-research.sh", PROJECT / ".claude" / "hooks" / "prompt-research.sh"),
    ("claude/rules/service-folder.md", PROJECT / ".claude" / "rules" / "service-folder.md"),
    ("claude/rules/samsung-folder.md", PROJECT / ".claude" / "rules" / "samsung-folder.md"),
    ("claude/rules/macapp-folder.md", PROJECT / ".claude" / "rules" / "macapp-folder.md"),
    ("claude/rules/repository-standards.md", PROJECT / ".claude" / "rules" / "repository-standards.md"),
    ("codex/hooks.json", PROJECT / ".codex" / "hooks.json"),
    ("cursor/rules/lg-tv-standing-context.mdc", PROJECT / ".cursor" / "rules" / "lg-tv-standing-context.mdc"),
    ("cursor/rules/service-folder.mdc", PROJECT / ".cursor" / "rules" / "service-folder.mdc"),
    ("cursor/rules/samsung-folder.mdc", PROJECT / ".cursor" / "rules" / "samsung-folder.mdc"),
    ("cursor/rules/macapp-folder.mdc", PROJECT / ".cursor" / "rules" / "macapp-folder.mdc"),
    ("cursor/rules/repository-standards.mdc", PROJECT / ".cursor" / "rules" / "repository-standards.mdc"),
    ("cursor/rules/orchestrator-turn-end.mdc", PROJECT / ".cursor" / "rules" / "orchestrator-turn-end.mdc"),
    ("cursor/hooks.json", PROJECT / ".cursor" / "hooks.json"),
    ("opencode/opencode.json", PROJECT / ".opencode" / "opencode.json"),
    ("opencode/instructions/service-folder.md", PROJECT / ".opencode" / "instructions" / "service-folder.md"),
    ("opencode/instructions/samsung-folder.md", PROJECT / ".opencode" / "instructions" / "samsung-folder.md"),
    ("opencode/instructions/macapp-folder.md", PROJECT / ".opencode" / "instructions" / "macapp-folder.md"),
    ("opencode/instructions/repository-standards.md", PROJECT / ".opencode" / "instructions" / "repository-standards.md"),
    ("opencode/bin/set-compact-limit.cjs", PROJECT / ".opencode" / "bin" / "set-compact-limit.cjs"),
    ("opencode/plugins/lg-tv-guard/index.ts", PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "index.ts"),
    ("opencode/plugins/lg-tv-guard/runtime.ts", PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "runtime.ts"),
    ("opencode/plugins/lg-tv-guard/protect.ts", PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "protect.ts"),
    ("opencode/plugins/lg-tv-guard/rules.ts", PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "rules.ts"),
    ("opencode/skills/lg-tv-tv-test/SKILL.md", PROJECT / ".opencode" / "skills" / "lg-tv-tv-test" / "SKILL.md"),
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
    ("shared/hygiene/trash_empty_folders.py", HYGIENE_TOOLS / "read-plan-scripts" / "trash_empty_folders.py"),
    ("shared/hygiene/check_path_registry.py", HYGIENE_TOOLS / "check_path_registry.py"),
    ("shared/hygiene/path-registry.tsv", TMP / "harness" / "registry" / "path-registry.tsv"),
    ("shared/intake/intake_gate.py", TMP / "tools" / "intake" / "intake_gate.py"),
    ("shared/guards/subagent_cap.py", TMP / "tools" / "guards" / "subagent_cap.py"),
    ("shared/guards/subagent_cap_reserve.py", TMP / "tools" / "guards" / "subagent_cap_reserve.py"),
    ("shared/guards/subagent_cap_pool.py", TMP / "tools" / "guards" / "subagent_cap_pool.py"),
    ("shared/guards/subagent_cap_state.py", TMP / "tools" / "guards" / "subagent_cap_state.py"),
    ("shared/guards/subagent_cap_policy.py", TMP / "tools" / "guards" / "subagent_cap_policy.py"),
    ("shared/guards/delegate-models.json", TMP / "tools" / "guards" / "delegate-models.json"),
    ("shared/guards/unit_finish_gate.py", TMP / "tools" / "guards" / "unit_finish_gate.py"),
    ("shared/guards/dead_unit_detector.py", TMP / "tools" / "guards" / "dead_unit_detector.py"),
    ("shared/guards/dead-unit-resolutions.tsv", TMP / "tools" / "guards" / "dead-unit-resolutions.tsv"),
    ("shared/guards/git_guard_host.py", TMP / "tools" / "guards" / "git_guard_host.py"),
    ("shared/guards/claude_delete_guard.py", TMP / "tools" / "guards" / "claude_delete_guard.py"),
    ("shared/guards/delete_guard_paths.py", TMP / "tools" / "guards" / "delete_guard_paths.py"),
    ("shared/guards/status_freshness_gate.py", TMP / "tools" / "guards" / "status_freshness_gate.py"),
    ("shared/guards/status_freshness.json", TMP / "tools" / "guards" / "status_freshness.json"),
    ("claude/user-hooks/agents-general-git-guard.py", CLAUDE_USER_HOOKS / "agents-general-git-guard.py"),
    ("claude/user-hooks/git_guard_owner_push.py", CLAUDE_USER_HOOKS / "git_guard_owner_push.py"),
    ("claude/user-hooks/git_guard_syntax.py", CLAUDE_USER_HOOKS / "git_guard_syntax.py"),
    ("claude/user-hooks/git_guard_heredoc.py", CLAUDE_USER_HOOKS / "git_guard_heredoc.py"),
    ("claude/user-hooks/git_guard_shell.py", CLAUDE_USER_HOOKS / "git_guard_shell.py"),
    ("claude/user-hooks/git_guard_push.py", CLAUDE_USER_HOOKS / "git_guard_push.py"),
    ("t3/settings.json", T3_HOME / "settings.json"),
    ("t3/client-settings.json", T3_HOME / "client-settings.json"),
    ("t3/desktop-settings.json", T3_HOME / "desktop-settings.json"),
    ("t3/keybindings.json", T3_HOME / "keybindings.json"),
    (
        "shared/hygiene/purge_unregistered_scratch.py",
        HYGIENE_TOOLS / "purge_unregistered_scratch.py",
    ),
    ("shared/governance/check_repository_readability.py", TMP / "tools" / "agent-config" / "check_repository_readability.py"),
    ("shared/agent-config/path_guard.py", TMP / "tools" / "agent-config" / "path_guard.py"),
    ("shared/agent-config/tier_catalogue.py", TMP / "tools" / "agent-config" / "tier_catalogue.py"),
    ("shared/agent-config/check_compact_hook.py", TMP / "tools" / "agent-config" / "check_compact_hook.py"),
    ("shared/agent-config/install_safe_config.py", TMP / "tools" / "agent-config" / "install_safe_config.py"),
    ("shared/agent-config/check_drift.py", TMP / "tools" / "agent-config" / "check_drift.py"),
    ("shared/naming/check_naming.py", TMP / "tools" / "naming" / "check_naming.py"),
    ("shared/naming/naming_scan.py", TMP / "tools" / "naming" / "naming_scan.py"),
    ("shared/hygiene/check_cleanup_receipts.py", HYGIENE_TOOLS / "read-plan-scripts" / "check_cleanup_receipts.py"),
    ("shared/hygiene/check_first_version_docs.py", HYGIENE_TOOLS / "check_first_version_docs.py"),
    ("shared/hygiene/first_version_model.py", HYGIENE_TOOLS / "checker-support" / "first-version-modules" / "first_version_model.py"),
    ("shared/hygiene/first_version_paths.py", HYGIENE_TOOLS / "checker-support" / "first-version-modules" / "first_version_paths.py"),
    ("shared/hygiene/first_version_rules.py", HYGIENE_TOOLS / "checker-support" / "first-version-modules" / "first_version_rules.py"),
    ("shared/hygiene/first_version_scan.py", HYGIENE_TOOLS / "checker-support" / "first-version-modules" / "first_version_scan.py"),
    ("shared/hygiene/first_version_scope.tsv", HYGIENE_TOOLS / "checker-support" / "hygiene-scope-data" / "first_version_scope.tsv"),
    ("shared/hygiene/first_version_allowlist.tsv", HYGIENE_TOOLS / "checker-support" / "hygiene-scope-data" / "first_version_allowlist.tsv"),
    ("shared/naming/naming_core.py", TMP / "tools" / "naming" / "naming_core.py"),
    ("shared/limits/limits_snapshot.py", TMP / "tools" / "limits" / "limits_snapshot.py"),
    ("shared/limits/limits_providers.py", TMP / "tools" / "limits" / "limits_providers.py"),
    ("shared/limits/limits_probes.py", TMP / "tools" / "limits" / "limits_probes.py"),
    ("shared/limits/limits_render.py", TMP / "tools" / "limits" / "limits_render.py"),
    ("shared/limits/limits_glm.py", TMP / "tools" / "limits" / "limits_glm.py"),
    ("shared/limits/limits_opencode_usage.py", TMP / "tools" / "limits" / "limits_opencode_usage.py"),
    ("shared/limits/limits_selftest.py", TMP / "tools" / "limits" / "limits_selftest.py"),
    ("shared/limits/README.md", TMP / "tools" / "limits" / "README.md"),
    ("shared/limits/settings.json", TMP / "tools" / "limits" / "settings.json"),
    ("githooks/commit-msg", PROJECT / "stremio-webos" / ".githooks" / "commit-msg"),
)

IGNORED_WATCHED = {"tools/agent-config/check_edited_files.py", "tools/agent-config/check_hygiene.py", "tools/agent-config/check_master.py", "tools/agent-config/release_doc_lock.py", "tools/agent-config/shared_doc_lock.py"}
SECRET_VALUE = re.compile(
    r"(?i)([\"']?([\w-]*(?:key|token|secret|password|credential)[\w-]*)[\"']?\s*[:=]\s*[\"'])([^\"']+)",
)
SECRET_PREFIX = re.compile(r"(?i)([\"']?([\w-]*)[\"']?\s*[:=]\s*[\"'])(sk-[A-Za-z0-9_-]{8,})")
_SAFE_SECRET_NAMES = frozenset({"keybindings", "keychain_service_name"})
TASKS_UNAPPLIED = False
BACKUP_DIR: Path | None = None

def _backup_name(target: Path) -> str:
    """Short backup filename derived from the absolute target path."""
    resolved = str(target.resolve())
    digest = hashlib.sha256(resolved.encode()).hexdigest()[:16]
    leaf = target.name[:80] or "file"
    return f"{digest}__{leaf}"


def _atomic_write_bytes(target: Path, payload: bytes, mode: int) -> None:
    """Write bytes to target through a private temp file in the same directory."""
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=f".{target.name}.", dir=target.parent)
    temp = Path(temp_path)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        temp.chmod(mode & 0o777)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def _copy(source: Path, target: Path, payload: bytes | None = None) -> None:
    """Back up an overwritten target and replace it atomically."""
    global BACKUP_DIR
    # Install expands the home placeholder; pull collapses it; payload is already translated
    data = source.read_bytes() if payload is None else payload
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and target.read_bytes() != data:
        if BACKUP_DIR is None:
            prefix = f"sync-agent-config-{time.strftime('%Y%m%d-%H%M%S')}-"
            BACKUP_DIR = Path(tempfile.mkdtemp(prefix=prefix))
            print(f"BACKUP {BACKUP_DIR}")
        shutil.copy2(target, BACKUP_DIR / _backup_name(target))
    mode = source.stat().st_mode
    _atomic_write_bytes(target, data, mode)


def _manifest_errors(mode: str) -> list[str]:
    """Return missing sources of the chosen copy direction and files omitted from watched folders."""
    listed = {str(live.relative_to(PROJECT)) for _, live in FILES if live.is_relative_to(PROJECT)}
    # A copy needs its source on the side it reads from; check mode reports a missing side as drift
    errors = []
    if mode != "check":
        errors = [
            f"missing source {rel}"
            for rel, live in FILES
            if not ((HERE / rel) if mode == "install" else live).is_file()
        ]
    for folder in ("tools/guards", "tools/agent-hooks", "tools/limits", "tools/agent-config"):
        root = TMP / folder
        if root.is_dir():
            errors.extend(f"unlisted {folder}/{p.name}" for p in root.iterdir() if p.is_file() and f"tmp/stremio-webos25/{folder}/{p.name}" not in listed and f"{folder}/{p.name}" not in IGNORED_WATCHED)
    return errors


def _contains_secret(path: Path) -> str | None:
    """Return a secret-shaped key name without exposing its value."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return None
    for match in SECRET_VALUE.finditer(text):
        name, secret_value = match.group(2), match.group(3)
        if name.lower() in _SAFE_SECRET_NAMES:
            continue
        if len(secret_value) < 8 and not name.lower().endswith(("token", "secret", "password")):
            continue
        return name
    match = SECRET_PREFIX.search(text)
    return match.group(2) if match else None


def _symlink_drift(rel: str, repo: Path, live: Path) -> bool:
    """Return True when either side is a symlink that is not a matching file pair."""
    if repo.is_symlink() or live.is_symlink():
        print(f"DRIFT symlink {rel} (live: {live})")
        return True
    return False


def _preflight_writable(mode: str) -> list[str]:
    """List targets that cannot be written before any copy runs."""
    problems: list[str] = []
    for rel, live in FILES:
        repo = HERE / rel
        if mode == "install" and live.exists() and not os.access(live.parent, os.W_OK):
            problems.append(f"not writable {rel}")
        if mode == "pull" and repo.exists() and not os.access(repo.parent, os.W_OK):
            problems.append(f"not writable {rel}")
    return problems


def run(mode: str) -> tuple[int, bool, bool]:
    """Apply the chosen mode to every listed file.

    Args:
        mode: One of ``check``, ``install`` or ``pull``.

    Returns:
        Drift or change count, whether pull refused a secret, and whether a preflight or copy failed.
    """
    errors = _manifest_errors(mode)
    if errors:
        print("PREFLIGHT " + "; ".join(errors))
        return 0, False, True
    errors = _preflight_writable(mode)
    if errors:
        print("PREFLIGHT " + "; ".join(errors))
        return 0, False, True
    changed = 0
    refused = False
    pending_install: list[tuple[str, Path, Path]] = []
    pending_pull: list[tuple[str, Path, Path]] = []
    for rel, live in FILES:
        repo = HERE / rel
        if _symlink_drift(rel, repo, live):
            changed += 1
            continue
        if mode == "check" and repo.is_file() and contains_home(repo.read_bytes()):
            print(f"LEAK {rel} contains home path")
            changed += 1
            continue
        if synced_for_mode(repo, live, mode):
            continue
        changed += 1
        if mode == "check":
            print(f"DRIFT {rel} (live: {live})")
        elif mode == "install":
            pending_install.append((rel, repo, live))
        else:
            secret_key = _contains_secret(live)
            if secret_key:
                print(f"REFUSED {rel} key {secret_key}")
                refused = True
                continue
            pending_pull.append((rel, live, repo))
    try:
        for rel, source, target in pending_install:
            _copy(source, target, expand_home(source.read_bytes()))
            print(f"INSTALLED {rel}")
        for rel, source, target in pending_pull:
            _copy(source, target, collapse_home(source.read_bytes()))
            print(f"PULLED {rel}")
    except OSError as exc:
        print(f"PREFLIGHT copy failed: {exc}")
        return changed, refused, True
    if not TEST_MODE:
        changed += _sync_tasks(mode)
    print(f"{mode}: {changed} of {len(FILES) + 1} files differ or changed")
    return changed, refused, False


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
    try:
        from t3_tasks import export_tasks
    except ImportError:
        print(f"SKIPPED {T3_TASKS} (t3_tasks helper not available)")
        return 0

    global TASKS_UNAPPLIED
    live = export_tasks()
    repo = HERE / T3_TASKS
    if live is None:
        print(f"SKIPPED {T3_TASKS} (app state not readable here)")
        return 0
    collapsed = collapse_home(live.encode("utf-8")).decode("utf-8")
    if repo.is_file() and repo.read_text(encoding="utf-8") == collapsed:
        return 0
    if mode == "pull":
        payload = collapsed.encode("utf-8")
        mode_bits = repo.stat().st_mode if repo.is_file() else 0o644
        _atomic_write_bytes(repo, payload, mode_bits)
        print(f"PULLED {T3_TASKS}")
    else:
        label = "DRIFT" if mode == "check" else "MANUAL"
        print(f"{label} {T3_TASKS} (apply with the scheduling tool, then check again)")
        TASKS_UNAPPLIED = True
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
    changed, refused, failed = run(mode)
    if failed or refused:
        return 1
    if mode == "check" and changed:
        return 1
    if TASKS_UNAPPLIED:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
