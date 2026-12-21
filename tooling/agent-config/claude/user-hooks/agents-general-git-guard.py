"""Block direct, bulk and force pushes and unsafe merges or rebases of main or master.

PreToolUse hook (Claude Code, matcher Bash). Here-document bodies are stripped before parsing; a
shell-fed body is parsed as a command. A parse error still denies a visible push, rebase or merge.
"""

from __future__ import annotations

import json
import re
import shlex
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import git_guard_owner_push as owner_push

PROTECTED = frozenset({"main", "master"})
SEPARATORS = frozenset({";", "&&", "||", "|", "&", ";;", "(", ")"})
SHELLS = frozenset({"bash", "sh", "zsh"})
GIT_VALUE_OPTIONS = frozenset({"-C", "-c"})
PUSH_VALUE_OPTIONS = frozenset({"-o", "--push-option", "--repo", "--receive-pack", "--exec"})
REBASE_VALUE_OPTIONS = frozenset({"--onto", "-x", "--exec", "-s", "--strategy", "-X", "--strategy-option"})
RESUME_REBASE_FLAGS = frozenset({"--continue", "--abort", "--skip", "--quit", "--edit-todo", "--show-current-patch"})
BULK_PUSH_FLAGS = frozenset({"--all", "--mirror"})
BRANCH_TIMEOUT_S = 2
REASON_FORCE = (
    "Bloqueado pelo git-guard do Agents General: force-push para main/master (regra: force-push para main). "
    "Force-push so em branch de feature, so se for estritamente necessario, com --force-with-lease "
    "e a SHA anterior registrada antes."
)
REASON_DIRECT = (
    "Bloqueado pelo git-guard do Agents General: push direto para main/master (regra: push direto para main). "
    "Main so muda por PR com squash."
)
REASON_BULK = (
    "Bloqueado pelo git-guard do Agents General: git push --all/--mirror pode mudar main/master "
    "(regra: push em massa inclui main). Empurre a branch de feature pelo nome."
)
REASON_MERGE = (
    "Bloqueado pelo git-guard do Agents General: git merge sem --ff-only depois de checkout de main/master "
    "na mesma cadeia. Use --ff-only ou faca o merge por PR."
)
REASON_REBASE = (
    "Bloqueado pelo git-guard do Agents General: git rebase que reescreve main/master, ou em cadeia "
    "com checkout de main/master (regra: rebase em main). Main so muda por PR com squash."
)
REASON_NO_BRANCH_PUSH = "could not read the current branch; push the feature branch by name"
REASON_NO_BRANCH_REBASE = "could not read the current branch; name the branch to rebase"
REASON_PARSE = "git-guard: could not parse the command"
REASON_PARSE_RISK = REASON_PARSE + "; a git push, rebase or merge is present, so the command is denied"
GIT_RISK = re.compile(
    r"(^|[\s;&|()])(?:\S*/)?git(?:\s+(?:-[Cc]\s+\S+|[^\s;&|]+))*\s+(push|rebase|merge)\b"
)


def read_heredoc_marker(command: str, index: int) -> tuple[str, int]:
    """Read a here-document marker, removing quote and escape syntax."""
    marker: list[str] = []
    quote = ""
    while index < len(command):
        char = command[index]
        if quote:
            if char == "\\" and quote == '"' and index + 1 < len(command):
                index += 1
                char = command[index]
            elif char == quote:
                quote = ""
                index += 1
                continue
            marker.append(char)
        elif char in ("'", '"'):
            quote = char
        elif char == "\\" and index + 1 < len(command):
            index += 1
            marker.append(command[index])
        elif char.isspace() or char in ";&|<>":
            break
        else:
            marker.append(char)
        index += 1
    if quote or not marker:
        raise ValueError("unreadable here-document marker")
    return "".join(marker), index


def feeds_shell(line: str) -> bool:
    """Return whether a command line runs bash, sh or zsh, including as a pipe target."""
    for part in line.replace("|&", "|").split("|"):
        tokens = [tok for tok in part.split() if not ("=" in tok and not tok.startswith("-"))]
        if tokens and tokens[0].rsplit("/", 1)[-1] in SHELLS:
            return True
    return False


def _consume_heredocs(command: str, index: int, pending: list) -> tuple[int, list[str]]:
    """Skip pending here-document bodies and return shell-fed bodies."""
    bodies: list[str] = []
    for marker, strip_tabs, feed in pending:
        lines: list[str] = []
        while index < len(command):
            end = command.find("\n", index)
            line = command[index:] if end < 0 else command[index:end]
            index = len(command) if end < 0 else end + 1
            if (line.lstrip("\t") if strip_tabs else line) == marker:
                break
            lines.append(line)
        else:
            raise ValueError("unterminated here-document")
        if feed:
            bodies.append("\n".join(lines))
    return index, bodies


def _open_heredoc(command: str, index: int, out: list[str], pending: list) -> int:
    """Record one here-document operator and return the index after its marker."""
    strip_tabs = command.startswith("<<-", index)
    index += 3 if strip_tabs else 2
    while index < len(command) and command[index] in " \t":
        index += 1
    marker, index = read_heredoc_marker(command, index)
    line_end = command.find("\n", index)
    rest = command[index : len(command) if line_end < 0 else line_end]
    prefix = "".join(out)
    pending.append((marker, strip_tabs, feeds_shell(prefix[prefix.rfind("\n") + 1 :] + rest)))
    out.extend(("<<- " if strip_tabs else "<< ", marker))
    return index


def strip_heredocs(command: str) -> tuple[str, list[str]]:
    """Return the command without here-document bodies, plus bodies fed to a shell."""
    command = command.replace("\r\n", "\n").replace("\r", "\n")
    out: list[str] = []
    pending: list[tuple[str, bool, bool]] = []
    bodies: list[str] = []
    quote, escaped, index = "", False, 0
    while index < len(command):
        char = command[index]
        if escaped or quote:
            out.append(char)
            if escaped:
                escaped = False
            else:
                escaped = char == "\\" and quote == '"'
                quote = "" if char == quote else quote
            index += 1
            continue
        if char == "\\":
            out.append(char)
            escaped = True
        elif char in ("'", '"'):
            quote = char
            out.append(char)
        elif command.startswith("<<<", index):
            out.append("<<<")
            index += 3
            continue
        elif command.startswith("<<", index):
            index = _open_heredoc(command, index, out, pending)
            continue
        elif char == "\n" and pending:
            out.append("\n")
            index, found = _consume_heredocs(command, index + 1, pending)
            bodies.extend(found)
            pending.clear()
            continue
        else:
            out.append(char)
        index += 1
    if pending:
        raise ValueError("unterminated here-document")
    return "".join(out), bodies


def split_segments(command: str) -> list[list[str]]:
    """Split a command into simple commands, respecting shell quotes; newlines separate commands."""
    lexer = shlex.shlex(command.replace("\n", " ; "), posix=True, punctuation_chars=";&|()")
    lexer.whitespace_split = True
    segments: list[list[str]] = [[]]
    for token in lexer:
        if token in SEPARATORS:
            segments.append([])
        else:
            segments[-1].append(token)
    return [s for s in segments if s]


def shell_command(words: list[str]) -> str | None:
    """Return the command string of `bash -c`, `sh -c` or `zsh -c`, else None."""
    if not words or words[0].rsplit("/", 1)[-1] not in SHELLS:
        return None
    for index, token in enumerate(words[1:], start=1):
        if token.startswith("-") and not token.startswith("--") and "c" in token[1:]:
            return words[index + 1] if index + 1 < len(words) else None
    return None


def join_dir(base: Path | None, part: str) -> Path | None:
    """Return part resolved against base, or None when part is relative and base is unknown."""
    path = Path(part).expanduser()
    return path if path.is_absolute() else (base / path if base is not None else None)


def git_call(words: list[str]) -> tuple[str, list[str], str | None] | None:
    """Return (subcommand, args, -C directory) when a simple command runs git, else None."""
    i = 0
    while i < len(words) and "=" in words[i] and not words[i].startswith("-"):
        i += 1
    if i >= len(words) or words[i].rsplit("/", 1)[-1] != "git":
        return None
    i += 1
    git_dir = None
    while i < len(words) and words[i].startswith("-"):
        if words[i] == "-C" and i + 1 < len(words):
            git_dir = words[i + 1]
        i += 2 if words[i] in GIT_VALUE_OPTIONS else 1
    return None if i >= len(words) else (words[i], words[i + 1 :], git_dir)


def current_branch(where: Path | None) -> str | None:
    """Return the checked-out branch of the repository at where, or None when it cannot be read."""
    if where is None:
        return None
    try:
        result = subprocess.run(
            ["git", "-C", str(where), "rev-parse", "--abbrev-ref", "HEAD"],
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


def push_names(args: list[str]) -> tuple[bool, list[str], bool]:
    """Return (force requested, branch names named by the push, bulk flag) for the args of git push."""
    forced = bulk = skip = False
    positional: list[str] = []
    for token in args:
        if skip:
            skip = False
        elif token in PUSH_VALUE_OPTIONS:
            skip = True
        elif token in BULK_PUSH_FLAGS:
            bulk = True
        elif token.startswith("--"):
            forced = forced or token.startswith("--force")
        elif token.startswith("-") and len(token) > 1:
            forced = forced or "f" in token[1:]
        else:
            positional.append(token)
    names = []
    for refspec in positional[1:]:
        forced = forced or refspec.startswith("+")
        dst = refspec.lstrip("+").split(":", 1)[-1]
        names.append(dst.removeprefix("refs/heads/"))
    return forced, names, bulk


def push_reason(args: list[str], where: Path | None) -> str | None:
    """Return a denial for a git push that can update main or master, or has an unknown branch."""
    forced, names, bulk = push_names(args)
    if bulk:
        return REASON_BULK
    if not names or "HEAD" in names:
        branch = current_branch(where)
        if branch is None:
            return REASON_NO_BRANCH_PUSH
        names = [branch if name == "HEAD" else name for name in names] or [branch]
    if not PROTECTED.intersection(names):
        return None
    return REASON_FORCE if forced else owner_push.direct_reason(where, args, REASON_DIRECT)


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


def rebase_reason(args: list[str], where: Path | None, checks_out_main: bool) -> str | None:
    """Return a denial for a git rebase that rewrites main or master, or runs after a checkout of it."""
    if checks_out_main:
        return REASON_REBASE
    if RESUME_REBASE_FLAGS.intersection(args):
        return None
    positional = rebase_positionals(args)
    branch = positional[1] if len(positional) >= 2 else current_branch(where)
    if branch is None:
        return REASON_NO_BRANCH_REBASE
    return REASON_REBASE if branch in PROTECTED else None


def merge_reason(
    calls: list[tuple[str, list[str], Path | None]], checks_out_main: bool
) -> str | None:
    """Return a denial for git merge without --ff-only when the chain also checks out main or master."""
    if checks_out_main:
        for sub, args, _ in calls:
            if sub == "merge" and "--ff-only" not in args:
                return REASON_MERGE
    return None


def decide_parsed(command: str, cwd: Path | None) -> str | None:
    """Return a denial reason for a command whose here-document bodies are already stripped."""
    calls: list[tuple[str, list[str], Path | None]] = []
    for words in split_segments(command):
        if words[0] == "cd" and len(words) > 1:
            cwd = join_dir(cwd, words[1]) or cwd
            continue
        nested = shell_command(words)
        if nested is not None:
            reason = decide(nested, cwd)
            if reason:
                return reason
            continue
        call = git_call(words)
        if call is None:
            continue
        sub, args, git_dir = call
        calls.append((sub, args, join_dir(cwd, git_dir) if git_dir else cwd))
    checks_out_main = any(
        sub in {"checkout", "switch"} and PROTECTED.intersection(args) for sub, args, _ in calls
    )
    for sub, args, where in calls:
        if sub == "push":
            reason = push_reason(args, where)
        elif sub == "rebase":
            reason = rebase_reason(args, where, checks_out_main)
        else:
            continue
        if reason:
            return reason
    return merge_reason(calls, checks_out_main)


def decide(command: str, cwd: Path | None) -> str | None:
    """Return a denial reason for the Bash command run from cwd, or None."""
    inspect = command
    try:
        stripped, bodies = strip_heredocs(command)
        inspect = "\n".join([stripped, *bodies])
        reason = decide_parsed(stripped, cwd)
        if reason:
            return reason
        for body in bodies:
            nested = decide(body, cwd)
            if nested:
                return nested
        return None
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
            raise ValueError("payload is not a JSON object")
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
