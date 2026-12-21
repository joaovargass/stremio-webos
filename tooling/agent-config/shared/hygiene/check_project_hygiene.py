"""Warn about project hygiene problems the owner already complained about.

Checks (warnings only, never blocks, exit code 0):
    empty folders, loose items in the project root, loose items in the project tmp,
    product repository versus main, stray files and merged worktrees in wt/,
    versioned agent configuration drift, untracked files in the product repository.

Run: python3 -B -I check_project_hygiene.py
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
REPO = PROJECT / "stremio-webos"
SYNC = REPO / "tooling" / "agent-config" / "sync_agent_config.py"
ROOT_ALLOWED = {
    ".claude",
    ".codex",
    ".cursor",
    ".opencode",
    "AGENTS.md",
    "stremio-webos",
    "tmp",
    "wt",
}
TMP_ALLOWED = {"stremio-webos25"}
SKIP_PARTS = {"node_modules", ".git"}
WORKTREE_DIR = PROJECT / "wt"
SHOW_LIMIT = 25
GIT_TIMEOUT = 30
CHECKER_TIMEOUT = 120
AGENTS_CAP = 32768
SKIP_MARKERS = (".app/", "tools/webos-local/", "host-fixture-artifacts")
REGISTER = PROJECT / "tmp" / "stremio-webos25" / "harness" / "creation-register.md"


def _git(*args: str, cwd: Path | None = None) -> tuple[str, str | None]:
    """Run a read-only git command and return stdout plus a warning on failure."""
    # Only read-only subcommands are passed in by the checks below
    done = subprocess.run(
        ["git", "-C", str(cwd or REPO), *args],
        capture_output=True,
        text=True,
        check=False,
        timeout=GIT_TIMEOUT,
    )
    if done.returncode:
        detail = done.stderr.strip() or done.stdout.strip() or f"exit {done.returncode}"
        return done.stdout.strip(), f"git {' '.join(args)} failed: {detail}"
    return done.stdout.strip(), None


def empty_folders() -> list[str]:
    """List empty folders anywhere in the project, skipping dependency and git folders."""
    found = []
    for folder, dirs, _ in os.walk(PROJECT):
        dirs[:] = sorted(name for name in dirs if name not in SKIP_PARTS)
        path = Path(folder)
        # Empty folders inside application bundles, test fixtures and worktrees are not ours
        if any(marker in str(path) for marker in SKIP_MARKERS) or WORKTREE_DIR in path.parents:
            continue
        # A folder with no entries at all counts, hidden files included
        if not dirs and not any(path.iterdir()):
            found.append(str(path))
    return found


def loose_items() -> list[str]:
    """List items in the project root and tmp that are not on the allowed lists."""
    found = []
    for folder, allowed in ((PROJECT, ROOT_ALLOWED), (PROJECT / "tmp", TMP_ALLOWED)):
        if not folder.is_dir():
            continue
        found.extend(str(item) for item in sorted(folder.iterdir()) if item.name not in allowed)
    return found


def main_drift() -> list[str]:
    """Report commits of the current branch that main does not have, and unpushed ones."""
    out = []
    # Squash merges rewrite history, so main is compared by content, not by commit count
    differing_text, warn_diff = _git("diff", "--name-only", "main", "HEAD")
    if warn_diff:
        out.append(warn_diff)
    differing = [name for name in differing_text.splitlines() if name]
    if differing:
        out.append(f"main differs from the current branch in {len(differing)} files (must stay in sync)")
    ahead, warn_ahead = _git("rev-list", "--count", "@{u}..HEAD")
    if warn_ahead:
        out.append(warn_ahead)
    elif ahead and ahead != "0":
        out.append(f"{ahead} local commits are not on the remote")
    status_text, warn_status = _git("status", "--porcelain")
    if warn_status:
        out.append(warn_status)
    out.extend(f"untracked or changed in the product repository: {line}" for line in status_text.splitlines())
    return out


def worktree_findings() -> list[str]:
    """Report stray files in wt/ and worktrees whose branch is already merged."""
    out = []
    for item in sorted(WORKTREE_DIR.iterdir()) if WORKTREE_DIR.is_dir() else []:
        if item.is_file():
            out.append(f"stray file in wt/: {item}")
    merged_text, warn_merged = _git("branch", "--merged", "main")
    if warn_merged:
        out.append(warn_merged)
    merged = {line.strip(" *+") for line in merged_text.splitlines()} - {"main"}
    # The porcelain format keeps paths with spaces intact
    list_text, warn_list = _git("worktree", "list", "--porcelain")
    if warn_list:
        out.append(warn_list)
    for block in list_text.split("\n\n"):
        fields = dict(line.split(" ", 1) for line in block.splitlines() if " " in line)
        path = fields.get("worktree", "")
        branch = fields.get("branch", "").removeprefix("refs/heads/")
        if not branch or Path(path) == REPO:
            continue
        if branch in merged:
            # A checkout created at main can still hold a worker's only copy of a change.
            status, problem = _git("status", "--porcelain", "--untracked-files=all", cwd=Path(path))
            if problem:
                out.append(f"worktree status unknown, retain: {path} ({branch}): {problem}")
            elif status:
                out.append(
                    f"worktree has {len(status.splitlines())} uncommitted files, retain: "
                    f"{path} ({branch})"
                )
            else:
                out.append(f"clean worktree merged into main but still present: {path} ({branch})")
        elif branch != "main":
            out.append(worktree_state(path, branch))
    return out


def worktree_state(path: str, branch: str) -> str:
    """Describe one unmerged worktree: commits main lacks (patch-equivalent aware) and dirty files."""
    cherry_text, warn_cherry = _git("cherry", "main", branch)
    unique = sum(1 for line in cherry_text.splitlines() if line.startswith("+"))
    dirty_text, warn_dirty = _git("status", "--porcelain", cwd=Path(path))
    extra = "; ".join(item for item in (warn_cherry, warn_dirty) if item)
    suffix = f" ({extra})" if extra else ""
    return (
        f"worktree not merged: {path} ({branch}) unique commits {unique}, "
        f"dirty files {len(dirty_text.splitlines())}{suffix}"
    )


def unregistered_scratch() -> list[str]:
    """List scratchpad files whose name the creation register does not mention."""
    register = REGISTER.read_text(errors="replace") if REGISTER.is_file() else ""
    registered = {
        line.split("|")[1].strip()
        for line in register.splitlines()
        if line.startswith("|") and len(line.split("|")) > 2
    }
    encoded = str(PROJECT).lstrip("/").replace("/", "-")
    out = []
    for pad in sorted(Path("/private/tmp").glob(f"claude-*/{encoded}/*/scratchpad")):
        loose = [
            item
            for item in pad.iterdir()
            if str(item) not in registered and item.name not in registered
        ]
        if loose:
            out.append(f"{len(loose)} items not in the creation register: {pad}")
    return out


def instruction_block_drift() -> list[str]:
    """Check that AGENTS.md carries the current generated block and stays under 32 KiB."""
    emitter = PROJECT / "tmp" / "stremio-webos25" / "tools" / "agent-hooks" / "emit_standing_context.py"
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(emitter), "--provider", "agents-block"],
        capture_output=True,
        text=True,
        check=False,
        timeout=CHECKER_TIMEOUT,
    )
    text = (PROJECT / "AGENTS.md").read_text(encoding="utf-8")
    out = []
    # The generated block must appear verbatim between the markers
    if done.returncode or not done.stdout or done.stdout not in text:
        out.append("AGENTS.md does not carry the current standing-context block")
    if done.returncode:
        out.append(f"standing-context emitter exited {done.returncode}: {done.stderr.strip()}")
    if len(text.encode("utf-8")) > AGENTS_CAP:
        out.append("AGENTS.md is above the 32 KiB cap Codex reads")
    return out


def path_registry() -> list[str]:
    """Run the path registry check and return its summary lines."""
    script = Path(__file__).resolve().parent / "check_path_registry.py"
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(script)], capture_output=True, text=True,
        check=False, timeout=CHECKER_TIMEOUT,
    )
    lines = done.stdout.splitlines()
    warnings = [
        line
        for line in lines
        if line.startswith(("UNREGISTERED", "DEAD ", "INVALID "))
    ]
    summary = next((line for line in lines if line.startswith("unregistered:")), "")
    if summary and "unregistered: 0 dead rows: 0 invalid rows: 0" not in summary:
        warnings.insert(0, summary)
    if done.returncode:
        warnings.append(f"path registry checker exited {done.returncode}: {done.stderr.strip()}")
    return warnings


def config_drift() -> list[str]:
    """Run the agent configuration drift check and return its drift lines."""
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(SYNC), "--check"],
        capture_output=True,
        text=True,
        check=False,
        timeout=CHECKER_TIMEOUT,
    )
    drift = [line for line in done.stdout.splitlines() if line.startswith("DRIFT")]
    return drift + ([f"configuration sync checker exited {done.returncode}: {done.stderr.strip()}"]
                    if done.returncode else [])


def first_version_documents() -> list[str]:
    """Run the first-version document checker and return its hit lines."""
    script = Path(__file__).resolve().parent / "check_first_version_docs.py"
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(script)], capture_output=True, text=True,
        check=False, timeout=CHECKER_TIMEOUT,
    )
    # Hit lines carry the rule name after the file and line; the count line is not a hit
    rules = (" history-wording: ", " dead-path: ", " retired-number: ")
    hits = [line for line in done.stdout.splitlines() if any(rule in line for rule in rules)]
    stderr = done.stderr.strip()
    if done.returncode not in (0, 1) or stderr:
        return hits + [f"document checker exited {done.returncode}: {stderr}"]
    return hits


def main() -> int:
    """Print every warning grouped by check and return 0."""
    checks = (
        ("empty folders", empty_folders),
        ("loose items in project root or tmp", loose_items),
        ("product repository versus main", main_drift),
        ("worktrees", worktree_findings),
        ("scratch files without a register line", unregistered_scratch),
        ("files not in the path registry", path_registry),
        ("agent configuration drift", config_drift),
        ("instruction file block", instruction_block_drift),
        ("first-version document hits", first_version_documents),
    )
    total = 0
    for title, check in checks:
        try:
            items = check()
        except subprocess.TimeoutExpired as error:
            command = error.cmd if isinstance(error.cmd, str) else " ".join(error.cmd)
            items = [f"{command} timed out after {error.timeout:g} seconds"]
        except (OSError, ValueError, RuntimeError) as error:
            items = [f"check failed: {type(error).__name__}: {error}"]
        total += len(items)
        print(f"## {title}: {len(items)}")
        for item in items[:SHOW_LIMIT]:
            print(f"WARN {item}")
        # Long lists are cut so the report stays readable; the count above is complete
        if len(items) > SHOW_LIMIT:
            print(f"... {len(items) - SHOW_LIMIT} more")
    print(f"total warnings: {total}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
