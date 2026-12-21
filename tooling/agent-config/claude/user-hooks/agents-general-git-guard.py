"""Block direct, bulk and force pushes and unsafe merges or rebases of main or master.

PreToolUse hook (Claude Code, matcher Bash; also run by git_guard_host.py for Codex, Cursor and
OpenCode). The command is read by git_guard_shell: here-documents, `bash -c`, eval, command
substitutions, wrapper programs, xargs and find -exec are followed to the git command they run.
A parse error still denies. What stays open is listed in the evidence of the hardening unit.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import git_guard_owner_push as owner_push
import git_guard_push as pushes
import git_guard_shell as shell

PROTECTED = pushes.PROTECTED
REBASE_VALUE_OPTIONS = frozenset(
    {"--onto", "-x", "--exec", "-s", "--strategy", "-X", "--strategy-option"}
)
RESUME_REBASE_FLAGS = frozenset(
    {"--continue", "--abort", "--skip", "--quit", "--edit-todo", "--show-current-patch"}
)
RESUME_MERGE_FLAGS = frozenset({"--abort", "--continue", "--quit"})
BRANCH_TIMEOUT_S = 2
PREFIX = "Bloqueado pelo git-guard do Agents General: "
REASON_FORCE = (
    PREFIX + "force-push para main/master (regra: force-push para main). "
    "Force-push so em branch de feature, so se for estritamente necessario, com --force-with-lease "
    "e a SHA anterior registrada antes."
)
REASON_DIRECT = (
    PREFIX
    + "push direto para main/master (regra: push direto para main). Main so muda por PR com squash."
)
REASON_BULK = (
    PREFIX + "git push --all/--mirror/--branches pode mudar main/master "
    "(regra: push em massa inclui main). Empurre a branch de feature pelo nome."
)
REASON_GLOB = (
    PREFIX
    + "refspec com curinga no destino pode mudar main/master. Empurre a branch de feature pelo nome."
)
REASON_MERGE = (
    PREFIX
    + "git merge sem --ff-only em main/master (branch atual ou checkout na mesma cadeia). "
    "Use --ff-only ou faca o merge por PR."
)
REASON_REBASE = (
    PREFIX + "git rebase que reescreve main/master, ou em cadeia "
    "com checkout de main/master (regra: rebase em main). Main so muda por PR com squash."
)
REASON_GH = (
    PREFIX
    + "gh api muda refs, branches ou o conteudo de main/master. Main so muda por PR com squash."
)
REASON_DYNAMIC = (
    PREFIX
    + "os argumentos de git push/merge/rebase vem de xargs/stdin e nao podem ser verificados."
)
REASON_OPAQUE = (
    PREFIX
    + "o texto do comando vem de uma expansao ($VAR, $(...)) que o guard nao consegue ler; escreva o comando."
)
REASON_CODE = (
    PREFIX
    + "codigo de interpretador/heredoc que chama git push/merge/rebase ou gh api; rode o comando git diretamente."
)
REASON_DEPTH = PREFIX + "comando aninhado demais para verificar."
REASON_NO_BRANCH_PUSH = (
    "could not read the current branch; push the feature branch by name"
)
REASON_NO_BRANCH_REBASE = "could not read the current branch; name the branch to rebase"
REASON_NO_BRANCH_MERGE = (
    "could not read the current branch; merge with --ff-only or by pull request"
)
REASON_PARSE = "git-guard: could not parse the command"
REASON_PARSE_RISK = (
    REASON_PARSE + "; a git push, rebase or merge is present, so the command is denied"
)
GIT_RISK = re.compile(
    r"(^|[\s;&|()`])(?:\S*/)?git(?:\s+(?:-[Cc]\s+\S+|[^\s;&|]+))*\s+(push|rebase|merge)\b"
)
CODE_RISK = re.compile(
    r"\bgit\b[^\n]{0,120}?\b(?:push|rebase|merge)\b|refs/heads/(?:main|master)|\bgh\b[^\n]{0,40}\bapi\b"
)


def join_dir(base: Path | None, part: str) -> Path | None:
    """Return part resolved against base, or None when part is relative and base is unknown."""
    if "$" in part or "`" in part:
        return None
    path = Path(part).expanduser()
    return path if path.is_absolute() else (base / path if base is not None else None)


def current_branch(where: Path | None, git_dir: Path | None = None) -> str | None:
    """Return the checked-out branch of the repository, or None when it cannot be read."""
    if git_dir is not None:
        base = ["git", "--git-dir", str(git_dir)]
    elif where is not None:
        base = ["git", "-C", str(where)]
    else:
        return None
    try:
        result = subprocess.run(
            [*base, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=BRANCH_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    name = result.stdout.strip()
    return None if result.returncode != 0 or not name or name == "HEAD" else name


def push_reason(
    args: list[str], where: Path | None, git_dir: Path | None
) -> str | None:
    """Return a denial for a git push that can update main or master, or has an unknown branch."""
    info = pushes.push_info(args)
    if info.bulk:
        return REASON_BULK
    if info.glob:
        return REASON_GLOB
    names = info.names
    if info.tags and not names:
        return None
    if not names or "HEAD" in names:
        branch = current_branch(where, git_dir)
        if branch is None:
            return REASON_NO_BRANCH_PUSH
        names = [branch if name == "HEAD" else name for name in names] or [branch]
    if not PROTECTED.intersection(names):
        return None
    if info.forced:
        return REASON_FORCE
    return owner_push.direct_reason(None if git_dir else where, args, REASON_DIRECT)


def rebase_positionals(args: list[str]) -> list[str]:
    """Return the non-option words of git rebase, skipping the values of options that take one."""
    positional: list[str] = []
    skip = False
    for token in args:
        if skip:
            skip = False
        elif token in REBASE_VALUE_OPTIONS:
            skip = True
        elif not token.startswith("-"):
            positional.append(token)
    return positional


def rebase_reason(
    args: list[str], where: Path | None, git_dir: Path | None, checks_out_main: bool
) -> str | None:
    """Return a denial for a git rebase that rewrites main or master, or runs after a checkout of it."""
    if checks_out_main:
        return REASON_REBASE
    if RESUME_REBASE_FLAGS.intersection(args):
        return None
    positional = rebase_positionals(args)
    branch = positional[1] if len(positional) >= 2 else current_branch(where, git_dir)
    if branch is None:
        return REASON_NO_BRANCH_REBASE
    return REASON_REBASE if branch in PROTECTED else None


def merge_reason(
    args: list[str], where: Path | None, git_dir: Path | None, checks_out_main: bool
) -> str | None:
    """Return a denial for git merge without --ff-only on main or master."""
    if "--ff-only" in args or RESUME_MERGE_FLAGS.intersection(args):
        return None
    if checks_out_main:
        return REASON_MERGE
    branch = current_branch(where, git_dir)
    if branch is None:
        return REASON_NO_BRANCH_MERGE
    return REASON_MERGE if branch in PROTECTED else None


def resolve_alias(
    call: shell.GitCall, where: Path | None, git_dir: Path | None, depth: int
) -> tuple:
    """Return (subcommand, args, shell command) after expanding aliases; the command is set for `!` aliases."""
    sub, args = call.sub, call.args
    for _ in range(pushes.MAX_ALIAS_DEPTH):
        body = pushes.alias_body(sub, call.aliases, where, git_dir)
        if body is None:
            return sub, args, None
        sub, args = pushes.alias_call(body, args)
        if sub is None:
            return "", args, args
    return sub, args, None


def code_reason(code: str) -> str | None:
    """Return a denial when interpreter code mentions a git push, rebase, merge or gh api call."""
    return REASON_CODE if CODE_RISK.search(code) else None


def decide_run(run: shell.Run, cwd: Path | None, calls: list, depth: int) -> str | None:
    """Judge one executed command: collect a git call, or deny a mutating gh api call."""
    name = shell.basename(run.argv[0])
    if name == "gh":
        return pushes.gh_reason(run.argv, REASON_GH)
    call = shell.git_call(run.argv, run.env)
    if call is None:
        return None
    base = join_dir(cwd, call.directory) if call.directory else cwd
    if call.work_tree:
        base = join_dir(base, call.work_tree)
    git_dir = (
        join_dir(base, call.git_dir) if call.git_dir and base is not None else None
    )
    where = None if call.git_dir and git_dir is None else base
    sub, args, command = resolve_alias(call, where, git_dir, depth)
    if command is not None:
        return decide(command, where, depth + 1)
    if sub in {"push", "rebase", "merge"} and run.dynamic:
        return REASON_DYNAMIC
    calls.append((sub, args, where, git_dir))
    return None


def decide_parsed(command: str, cwd: Path | None, depth: int) -> str | None:
    """Return a denial reason for a command whose here-document bodies are already stripped."""
    calls: list = []
    for simple in shell.segments(command):
        words = simple.words
        if words and words[0] == "cd" and len(words) > 1:
            cwd = join_dir(cwd, words[1])
            continue
        found = shell.expand(simple)
        if found.opaque:
            return REASON_OPAQUE
        reasons = [decide(text, cwd, depth + 1) for text in found.commands]
        reasons += [code_reason(code) for code in found.code]
        reasons += [decide_run(run, cwd, calls, depth) for run in found.argvs]
        reason = next((item for item in reasons if item), None)
        if reason:
            return reason
    checks_out_main = any(
        sub in {"checkout", "switch"} and PROTECTED.intersection(args)
        for sub, args, _, _ in calls
    )
    for sub, args, where, git_dir in calls:
        if sub == "push":
            reason = push_reason(args, where, git_dir)
        elif sub == "rebase":
            reason = rebase_reason(args, where, git_dir, checks_out_main)
        elif sub == "merge":
            reason = merge_reason(args, where, git_dir, checks_out_main)
        else:
            continue
        if reason:
            return reason
    return None


def decide(command: str, cwd: Path | None, depth: int = 0) -> str | None:
    """Return a denial reason for the Bash command run from cwd, or None."""
    if depth > shell.MAX_DEPTH:
        return REASON_DEPTH
    inspect = command
    try:
        stripped, shell_bodies, code_bodies = shell.split_heredocs(command)
        inspect = "\n".join([stripped, *shell_bodies, *code_bodies])
        nested = shell.substitutions(stripped) + shell_bodies
        reasons = [decide(text, cwd, depth + 1) for text in nested]
        reasons += [code_reason(code) for code in code_bodies]
        reasons.append(decide_parsed(stripped, cwd, depth))
        return next((item for item in reasons if item), None)
    except ValueError:
        return REASON_PARSE_RISK if GIT_RISK.search(inspect) else REASON_PARSE


def render(reason: str) -> str:
    """Format a deny decision in the Claude Code PreToolUse response format."""
    payload = {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": reason,
    }
    return json.dumps({"hookSpecificOutput": payload}, ensure_ascii=False) + "\n"


def main() -> int:
    """Read the hook event from stdin and print a deny decision when a rule matches."""
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict):
            raise TypeError("payload is not a JSON object")
        if event.get("tool_name", "Bash") != "Bash":
            return 0
        command = str((event.get("tool_input") or {}).get("command") or "")
        raw_cwd = event.get("cwd")
        cwd = Path(raw_cwd) if isinstance(raw_cwd, str) and raw_cwd else None
        owner_push.bind(event)
        reason = decide(command, cwd)
        if reason:
            sys.stdout.write(render(reason))
        return 0
    except (json.JSONDecodeError, ValueError, AttributeError, TypeError) as exc:
        sys.stderr.write(f"git-guard: malformed hook input: {exc}\n")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
