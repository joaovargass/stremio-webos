"""Shell reading shared by the git guard and the delete guard.

Builds on git_guard_syntax: expands one simple command into everything it can execute
(wrapper programs, bash -c, eval, interpreters, find -exec, here-strings and echo-to-shell)
and parses git invocations. Nothing here runs a command.
"""

from __future__ import annotations

import os
import re
from typing import NamedTuple

from git_guard_heredoc import (  # noqa: F401
    heredoc_kind,
    split_heredocs,
    strip_heredocs,
    substitutions,
)
from git_guard_syntax import (  # noqa: F401
    INTERPRETER,
    SHELLS,
    Peeled,
    Simple,
    basename,
    peel,
    prepare,
    segments,
)

MAX_DEPTH = 8
GIT_VALUE_OPTIONS = frozenset(
    {
        "-C",
        "-c",
        "--git-dir",
        "--work-tree",
        "--namespace",
        "--super-prefix",
        "--config-env",
        "--attr-source",
    }
)
_INLINE_FLAGS = ("c", "e", "E", "r")
# Environment initialisers whose output is routinely evaluated: eval "$(pyenv init -)".
_INITIALIZER = re.compile(
    r"^\$\(\s*(?:\S*/)?(?:pyenv|rbenv|nodenv|jenv|brew|ssh-agent|direnv|fnm|mise|starship|zoxide|conda|opam|asdf|minikube)\s"
)


class Run(NamedTuple):
    """A command that will execute: argv, whether stdin appends arguments, assignments."""

    argv: list[str]
    dynamic: bool
    env: dict[str, str]


class Expansion(NamedTuple):
    """Everything one simple command can execute, flattened."""

    argvs: list[Run]
    commands: list[str]
    code: list[str]
    opaque: list[str]


class GitCall(NamedTuple):
    """A parsed git invocation: subcommand, its args and the global options before it."""

    sub: str
    args: list[str]
    directory: str | None
    git_dir: str | None
    work_tree: str | None
    aliases: dict[str, str]


def shell_command(words: list[str]) -> str | None:
    """Return the command string of `bash -c`, `sh -c` or `zsh -c`, else None."""
    if not words or basename(words[0]) not in SHELLS:
        return None
    for index, token in enumerate(words[1:], start=1):
        if token.startswith("-") and not token.startswith("--") and "c" in token[1:]:
            return words[index + 1] if index + 1 < len(words) else None
    return None


def inline_code(words: list[str]) -> str | None:
    """Return the code given to an interpreter with -c, -e, -r or --eval, else None."""
    for index, token in enumerate(words[1:], start=1):
        if token.startswith(("--eval=", "--print=")):
            return token.partition("=")[2]
        flag = (
            token.startswith("-")
            and not token.startswith("--")
            and token[-1] in _INLINE_FLAGS
        )
        if flag or token in {"--eval", "--print"}:
            return words[index + 1] if index + 1 < len(words) else None
    return None


def producer_text(producer: list[str] | None) -> str | None:
    """Return the text an echo or printf producer pipes, else None."""
    if not producer or basename(producer[0]) not in {"echo", "printf"}:
        return None
    args = [
        word
        for word in producer[1:]
        if not (word.startswith("-") and set(word[1:]) <= set("neE"))
    ]
    if basename(producer[0]) == "printf" and args and "%" in args[0]:
        args = args[1:]
    return "\n".join(args)


def find_roots(argv: list[str]) -> list[str]:
    """Return the start paths of a find command."""
    roots: list[str] = []
    for token in argv[1:]:
        if (
            token.startswith("-")
            and token not in {"-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x"}
            or token in {"(", "!", ","}
        ):
            break
        if token.startswith("-"):
            continue
        roots.append(token)
    return roots or ["."]


def find_exec(argv: list[str]) -> list[list[str]]:
    """Return the commands run by -exec, -execdir, -ok and -okdir, with {} standing for an entry below each start path."""
    roots, payloads, index = find_roots(argv), [], 1
    while index < len(argv):
        if argv[index] in {"-exec", "-execdir", "-ok", "-okdir"}:
            end = index + 1
            while (
                end < len(argv)
                and argv[end] not in {";", "+"}
                and argv[end] not in {"-exec", "-execdir", "-ok", "-okdir"}
            ):
                end += 1
            body = argv[index + 1 : end]
            payloads.extend(
                [word.replace("{}", root.rstrip("/") + "/found-entry") for word in body]
                for root in roots
            )
            index = end
        index += 1
    return payloads


def _add_command(out: Expansion, text: str) -> None:
    """Record a command string, or the reason it cannot be read when it is itself an expansion."""
    if _INITIALIZER.match(text.strip()):
        return
    if text.lstrip().startswith(("$", "`")):
        out.opaque.append(
            "the command text comes from an expansion the guard cannot read"
        )
    elif text.strip():
        out.commands.append(text)


def _stdin_sources(simple: Simple) -> list[str]:
    """Return the texts a shell or interpreter would read from here-strings or an echo pipe."""
    texts = list(simple.here)
    piped = producer_text(simple.producer)
    return texts + ([piped] if piped else [])


def _expand(words: list[str], simple: Simple, out: Expansion, depth: int) -> None:
    """Add what the command words execute to out, following wrappers, shells, eval and find -exec."""
    peeled = peel(words)
    out.commands.extend(peeled.extra)
    argv = peeled.argv
    if not argv or depth > MAX_DEPTH:
        return
    name = basename(argv[0])
    if name in SHELLS:
        payload = shell_command(argv)
        for text in [payload] if payload is not None else _stdin_sources(simple):
            _add_command(out, text)
    elif name == "eval":
        _add_command(out, " ".join(argv[1:]))
    elif INTERPRETER.match(name):
        payload = inline_code(argv)
        out.code.extend([payload] if payload is not None else _stdin_sources(simple))
    else:
        out.argvs.append(Run(argv, peeled.dynamic, peeled.env))
        if name == "find":
            for payload_words in find_exec(argv):
                _expand(payload_words, Simple(payload_words, [], None), out, depth + 1)


def expand(simple: Simple) -> Expansion:
    """Return the commands, code snippets and unreadable parts one simple command can execute."""
    out = Expansion([], [], [], [])
    _expand(simple.words, simple, out, 0)
    return out


def git_call(argv: list[str], env: dict[str, str] | None = None) -> GitCall | None:
    """Return the parsed git invocation of argv, or None when argv is not git."""
    if not argv or basename(argv[0]) != "git":
        return None
    dirs: list[str] = []
    git_dir = (env or {}).get("GIT_DIR")
    work_tree = (env or {}).get("GIT_WORK_TREE")
    aliases: dict[str, str] = {}
    index = 1
    while index < len(argv) and argv[index].startswith("-"):
        token = argv[index]
        option, equals, value = token.partition("=")
        if token[:2] in {"-C", "-c"} and len(token) > 2:
            option, value, equals = token[:2], token[2:], "="
        if option not in GIT_VALUE_OPTIONS:
            index += 1
            continue
        if not equals:
            value = argv[index + 1] if index + 1 < len(argv) else ""
            index += 1
        index += 1
        if option == "-C":
            dirs.append(value)
        elif option == "--git-dir":
            git_dir = value
        elif option == "--work-tree":
            work_tree = value
        elif option == "-c" and value.lower().startswith("alias."):
            key, _, body = value[6:].partition("=")
            aliases[key] = body
    if index >= len(argv):
        return None
    return GitCall(
        argv[index],
        argv[index + 1 :],
        os.path.join(*dirs) if dirs else None,
        git_dir,
        work_tree,
        aliases,
    )
