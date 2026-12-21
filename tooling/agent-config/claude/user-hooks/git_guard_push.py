"""Push, alias and `gh api` reading for the git guard.

Pure argument parsing: nothing here runs git except the alias lookup, which only reads config.
"""

from __future__ import annotations

import re
import shlex
import subprocess
from pathlib import Path
from typing import NamedTuple

PROTECTED = frozenset({"main", "master"})
PUSH_VALUE_OPTIONS = frozenset(
    {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}
)
BULK_PUSH_FLAGS = frozenset({"--all", "--mirror", "--branches"})
CONFIG_TIMEOUT_S = 2
MAX_ALIAS_DEPTH = 3
BUILTINS = frozenset(
    [
        "add",
        "am",
        "apply",
        "archive",
        "bisect",
        "blame",
        "branch",
        "bundle",
        "checkout",
        "cherry",
        "cherry-pick",
        "clean",
        "clone",
        "commit",
        "config",
        "describe",
        "diff",
        "difftool",
        "fetch",
        "format-patch",
        "gc",
        "grep",
        "gui",
        "help",
        "init",
        "log",
        "ls-files",
        "ls-remote",
        "ls-tree",
        "merge",
        "mergetool",
        "mv",
        "notes",
        "pull",
        "push",
        "range-diff",
        "rebase",
        "reflog",
        "remote",
        "reset",
        "restore",
        "revert",
        "rm",
        "shortlog",
        "show",
        "stash",
        "status",
        "submodule",
        "switch",
        "tag",
        "version",
        "whatchanged",
        "worktree",
        "rev-parse",
        "rev-list",
        "cat-file",
        "hash-object",
        "update-ref",
        "symbolic-ref",
        "for-each-ref",
        "show-ref",
        "maintenance",
        "sparse-checkout",
    ]
)
GH_PROTECTED_REF = re.compile(r"heads/(?:main|master)(?:$|[/?])|\$")
GH_DELETE_DENY = re.compile(r"/protection|/rulesets")
GH_GRAPHQL_DENY = re.compile(
    r"deleteRef|updateRef|createRef|mergeBranch|deleteBranchProtection|updateBranchProtection",
    re.IGNORECASE,
)
GH_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
GH_VALUE_OPTIONS = frozenset(
    {
        "-H",
        "--header",
        "-q",
        "--jq",
        "-t",
        "--template",
        "--hostname",
        "--cache",
        "-p",
        "--preview",
    }
)
GH_FIELD_OPTIONS = frozenset({"-f", "-F", "--field", "--raw-field"})


class PushInfo(NamedTuple):
    """What a git push command line names: force flag, destination branches, bulk and tag flags."""

    forced: bool
    names: list[str]
    bulk: bool
    tags: bool
    glob: bool


def _destination(refspec: str) -> str:
    """Return the destination ref of one refspec without the refs/heads/ prefix."""
    dst = refspec.lstrip("+").split(":", 1)[-1]
    for prefix in ("refs/heads/", "heads/"):
        if dst.startswith(prefix):
            return dst[len(prefix) :]
    return dst


def push_info(args: list[str]) -> PushInfo:
    """Parse the args of git push."""
    forced = bulk = tags = skip = False
    positional: list[str] = []
    for token in args:
        if skip:
            skip = False
        elif token in PUSH_VALUE_OPTIONS:
            skip = True
        elif token in BULK_PUSH_FLAGS:
            bulk = True
        elif token == "--tags":
            tags = True
        elif token.startswith("--"):
            forced = forced or token.startswith("--force")
        elif token.startswith("-") and len(token) > 1:
            forced = forced or "f" in token[1:]
        else:
            positional.append(token)
    names: list[str] = []
    glob = False
    for refspec in positional[1:]:
        forced = forced or refspec.startswith("+")
        dst = _destination(refspec)
        glob = glob or any(char in dst for char in "*?[")
        if not dst.startswith(("refs/tags/", "tags/")):
            names.append(dst)
    return PushInfo(forced, names, bulk, tags, glob)


def config_alias(name: str, where: Path | None, git_dir: Path | None) -> str | None:
    """Return the configured alias body for name, or None."""
    base = (
        ["git", "--git-dir", str(git_dir)]
        if git_dir
        else ["git", "-C", str(where)]
        if where
        else None
    )
    if base is None:
        return None
    try:
        result = subprocess.run(
            [*base, "config", "--get", f"alias.{name}"],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=CONFIG_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout.strip() or None if result.returncode == 0 else None


def alias_body(
    name: str, inline: dict, where: Path | None, git_dir: Path | None
) -> str | None:
    """Return the alias body git would run for subcommand name (inline -c first), or None for a builtin."""
    lowered = {key.lower(): value for key, value in inline.items()}
    if name.lower() in lowered:
        return lowered[name.lower()]
    return None if name in BUILTINS else config_alias(name, where, git_dir)


def alias_call(body: str, args: list[str]) -> tuple:
    """Return (subcommand, args) for a plain alias body, or (None, command) for a `!` shell alias."""
    if body.startswith("!"):
        return None, " ".join([body[1:], *(shlex.quote(arg) for arg in args)])
    words = shlex.split(body)
    return (words[0], words[1:] + args) if words else ("", args)


def gh_reason(argv: list[str], reason: str) -> str | None:
    """Return reason when a `gh api` call mutates refs, branches or default-branch contents."""
    if len(argv) < 3 or argv[1] != "api":
        return None
    method, fields, path, fielded, index = "GET", [], "", False, 2
    while index < len(argv):
        token = argv[index]
        name, equals, value = token.partition("=")
        takes = (
            name in GH_VALUE_OPTIONS
            or name in GH_FIELD_OPTIONS
            or name in {"-X", "--method", "--input"}
        )
        if takes and not equals:
            value = argv[index + 1] if index + 1 < len(argv) else ""
            index += 1
        if name in {"-X", "--method"}:
            method = value.upper()
        elif name in GH_FIELD_OPTIONS or name == "--input":
            fielded = True
            fields.append(value)
        elif not token.startswith("-") and not path:
            path = token
        index += 1
    if fielded and method == "GET":
        method = "POST"
    text = " ".join(argv[2:])
    if method not in GH_METHODS:
        return None
    if "graphql" in path:
        return reason if GH_GRAPHQL_DENY.search(text) else None
    fields_map = dict(field.partition("=")[::2] for field in fields)
    if method == "DELETE" and GH_DELETE_DENY.search(path):
        return reason
    if path.rstrip("/").endswith("/merges"):
        return reason if fields_map.get("base", "main") in PROTECTED else None
    if "git/refs" in path:
        if method == "POST":
            ref = fields_map.get("ref", "")
            ok = ref.startswith("refs/tags/") or (
                ref.startswith("refs/heads/") and ref[11:] not in PROTECTED
            )
            return None if ok else reason
        return reason if GH_PROTECTED_REF.search(path) else None
    if "/contents/" in path:
        branch = fields_map.get("branch")
        return reason if branch is None or branch in PROTECTED else None
    return None
