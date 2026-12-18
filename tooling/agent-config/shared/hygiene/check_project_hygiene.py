"""Warn about project hygiene problems the owner already complained about.

Checks (warnings only, never blocks, exit code 0):
    empty folders, loose items in the project root, loose items in the project tmp,
    product repository versus main, stray files and merged worktrees in wt/,
    versioned agent configuration drift, untracked files in the product repository.

Run: python3 -B -I check_project_hygiene.py
"""

from __future__ import annotations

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
AGENTS_CAP = 32768
SKIP_MARKERS = (".app/", "tools/webos-local/", "host-fixture-artifacts")
REGISTER = PROJECT / "tmp" / "stremio-webos25" / "harness" / "creation-register.md"
SCRATCH_GLOB = "claude-*/-Users-indicium-tech-Desktop-Agents-General-10-2026-lg-tv/*/scratchpad"


def _git(*args: str) -> str:
    """Run a read-only git command in the product repository and return stdout."""
    # Only read-only subcommands are passed in by the checks below
    done = subprocess.run(
        ["git", "-C", str(REPO), *args], capture_output=True, text=True, check=False
    )
    return done.stdout.strip()


def empty_folders() -> list[str]:
    """List empty folders anywhere in the project, skipping dependency and git folders."""
    found = []
    for path in PROJECT.rglob("*"):
        if SKIP_PARTS & set(path.parts) or not path.is_dir():
            continue
        # Empty folders inside application bundles, test fixtures and worktrees are not ours
        if any(marker in str(path) for marker in SKIP_MARKERS) or WORKTREE_DIR in path.parents:
            continue
        # A folder with no entries at all counts, hidden files included
        if not any(path.iterdir()):
            found.append(str(path))
    return found


def loose_items() -> list[str]:
    """List items in the project root and tmp that are not on the allowed lists."""
    found = []
    for folder, allowed in ((PROJECT, ROOT_ALLOWED), (PROJECT / "tmp", TMP_ALLOWED)):
        for item in sorted(folder.iterdir()):
            if item.name not in allowed:
                found.append(str(item))
    return found


def main_drift() -> list[str]:
    """Report commits of the current branch that main does not have, and unpushed ones."""
    out = []
    # Squash merges rewrite history, so main is compared by content, not by commit count
    differing = [name for name in _git("diff", "--name-only", "main", "HEAD").splitlines() if name]
    if differing:
        out.append(f"main differs from the current branch in {len(differing)} files (must stay in sync)")
    ahead = _git("rev-list", "--count", "@{u}..HEAD")
    if ahead and ahead != "0":
        out.append(f"{ahead} local commits are not on the remote")
    for line in _git("status", "--porcelain").splitlines():
        out.append(f"untracked or changed in the product repository: {line}")
    return out


def worktree_findings() -> list[str]:
    """Report stray files in wt/ and worktrees whose branch is already merged."""
    out = []
    for item in sorted(WORKTREE_DIR.iterdir()) if WORKTREE_DIR.is_dir() else []:
        if item.is_file():
            out.append(f"stray file in wt/: {item}")
    merged = {
        line.strip(" *+") for line in _git("branch", "--merged", "main").splitlines()
    } - {"main"}
    # The porcelain format keeps paths with spaces intact
    for block in _git("worktree", "list", "--porcelain").split("\n\n"):
        fields = dict(line.split(" ", 1) for line in block.splitlines() if " " in line)
        path = fields.get("worktree", "")
        branch = fields.get("branch", "").removeprefix("refs/heads/")
        if not branch or Path(path) == REPO:
            continue
        if branch in merged:
            out.append(f"worktree merged into main but still present: {path} ({branch})")
        elif branch != "main":
            out.append(worktree_state(path, branch))
    return out


def worktree_state(path: str, branch: str) -> str:
    """Describe one unmerged worktree: commits main lacks (patch-equivalent aware) and dirty files."""
    cherry = _git("cherry", "main", branch).splitlines()
    unique = sum(1 for line in cherry if line.startswith("+"))
    dirty = subprocess.run(
        ["git", "-C", path, "status", "--porcelain"], capture_output=True, text=True, check=False
    ).stdout.splitlines()
    return f"worktree not merged: {path} ({branch}) unique commits {unique}, dirty files {len(dirty)}"


def unregistered_scratch() -> list[str]:
    """List scratchpad files whose name the creation register does not mention."""
    register = REGISTER.read_text(errors="replace") if REGISTER.is_file() else ""
    out = []
    for pad in sorted(Path("/private/tmp").glob(SCRATCH_GLOB)):
        loose = [item for item in pad.iterdir() if item.name not in register]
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
    )
    text = (PROJECT / "AGENTS.md").read_text(encoding="utf-8")
    out = []
    # The generated block must appear verbatim between the markers
    if done.stdout not in text:
        out.append("AGENTS.md does not carry the current standing-context block")
    if len(text.encode("utf-8")) > AGENTS_CAP:
        out.append("AGENTS.md is above the 32 KiB cap Codex reads")
    return out


def path_registry() -> list[str]:
    """Run the path registry check and return its summary lines."""
    script = Path(__file__).resolve().parent / "check_path_registry.py"
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(script)], capture_output=True, text=True, check=False
    )
    lines = done.stdout.splitlines()
    return [line for line in lines if line.startswith(("unregistered:", "UNREGISTERED"))
            and not line.startswith("unregistered: 0")]


def config_drift() -> list[str]:
    """Run the agent configuration drift check and return its drift lines."""
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(SYNC), "--check"],
        capture_output=True,
        text=True,
        check=False,
    )
    return [line for line in done.stdout.splitlines() if line.startswith("DRIFT")]


def first_version_documents() -> list[str]:
    """Run the first-version document checker and return its hit lines."""
    script = Path(__file__).resolve().parent / "check_first_version_docs.py"
    done = subprocess.run(
        [sys.executable, "-B", "-I", str(script)], capture_output=True, text=True, check=False
    )
    # Hit lines carry the rule name after the file and line; the count line is not a hit
    rules = (" history-wording: ", " dead-path: ", " retired-number: ")
    return [line for line in done.stdout.splitlines() if any(rule in line for rule in rules)]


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
        items = check()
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
