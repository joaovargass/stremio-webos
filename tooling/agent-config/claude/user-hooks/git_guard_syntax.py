"""Shell syntax reading shared by the git guard and the delete guard.

Nothing here runs a command. It reads a command line the way bash tokenises it (quotes,
comments, redirections, here-documents, command substitutions) and strips wrapper programs,
so the guards can judge each simple command. git_guard_shell builds on it.
"""

from __future__ import annotations

import re
import shlex
from typing import NamedTuple

SHELLS = frozenset({"bash", "sh", "zsh", "dash", "ksh"})
INTERPRETER = re.compile(
    r"^(?:python[\d.]*|node(?:js)?|deno|bun|perl|ruby|php|lua|osascript)$"
)
SEPARATORS = frozenset({";", "&&", "||", "|", "|&", "&", ";;", "(", ")"})
# Wrapper programs and the options of each that take a separate value.
WRAPPERS = {
    "command": frozenset(),
    "builtin": frozenset(),
    "nohup": frozenset(),
    "setsid": frozenset(),
    "exec": frozenset({"-a"}),
    "time": frozenset({"-f", "-o"}),
    "nice": frozenset({"-n"}),
    "sudo": frozenset(
        {"-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-r", "-t", "-U"}
    ),
    "doas": frozenset({"-u", "-C"}),
    "env": frozenset({"-u", "-C", "-P"}),
    "timeout": frozenset({"-s", "-k", "--signal", "--kill-after"}),
    "stdbuf": frozenset({"-i", "-o", "-e"}),
    "ionice": frozenset({"-c", "-n", "-p"}),
    "caffeinate": frozenset({"-t", "-w"}),
    "arch": frozenset(),
    "xargs": frozenset({"-I", "-n", "-P", "-L", "-s", "-E", "-d", "-a", "-J"}),
}
_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_PRIVATE = {
    ";": "\ue000",
    "&": "\ue001",
    "|": "\ue002",
    "(": "\ue003",
    ")": "\ue004",
    "<": "\ue005",
    ">": "\ue006",
}
_RESTORE = str.maketrans({value: key for key, value in _PRIVATE.items()})
_AMP = "\ue001"
_WORD_START = " \t\n;&|()"
RESERVED = frozenset(
    {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time"}
)
_REDIRECT = re.compile(
    "^(?:\\d+|" + _AMP + ")?(?:>>?\\|?|<>|<<<?-?|<)(?:" + _AMP + "(\\d+|-)?)?$"
)


class Simple(NamedTuple):
    """One simple command: its words, here-string operands and the words of a piping producer."""

    words: list[str]
    here: list[str]
    producer: list[str] | None


def basename(word: str) -> str:
    """Return the last path component of a program word."""
    return word.rsplit("/", 1)[-1]


def _read_redirect(command: str, index: int, out: list[str]) -> int:
    """Append one redirection operator as its own word and return the index after it."""
    digits = ""
    while out and out[-1].isdigit():
        digits = out.pop() + digits
    if digits and out and out[-1] not in _WORD_START:
        out.extend(digits)
        digits = ""
    operator = _AMP if command[index] == "&" else ""
    index += 1 if operator else 0
    while index < len(command) and command[index] in "<>":
        operator += command[index]
        index += 1
    if index < len(command) and command[index] == "-" and operator.endswith("<<"):
        operator += "-"
        index += 1
    follower = command[index] if index < len(command) else ""
    if (follower == "|" and operator.endswith(">")) or (
        follower == "&" and operator[-1:] in "<>"
    ):
        operator += _AMP if follower == "&" else "|"
        index += 1
        while (
            operator.endswith(_AMP)
            and index < len(command)
            and (command[index].isdigit() or command[index] == "-")
        ):
            operator += command[index]
            index += 1
    out.extend(" " + digits + operator + " ")
    return index


def prepare(command: str) -> str:
    """Return the command with comments dropped, redirections set apart and quoted operators hidden."""
    command = command.replace("\r\n", "\n").replace("\\\n", " ")
    out: list[str] = []
    quote, index, size = "", 0, len(command)
    while index < size:
        char = command[index]
        prev = out[-1] if out else " "
        if quote:
            out.append(_PRIVATE.get(char, char))
            if char == "\\" and quote == '"' and index + 1 < size:
                index += 1
                out.append(_PRIVATE.get(command[index], command[index]))
            elif char == quote:
                quote = ""
        elif char == "\\" and index + 1 < size:
            index += 1
            out.extend(("\\", _PRIVATE.get(command[index], command[index])))
        elif char in "'\"":
            quote = char
            out.append(char)
        elif char == "#" and prev in _WORD_START:
            while index < size and command[index] != "\n":
                index += 1
            continue
        elif char == "\n":
            out.extend(" ; ")
        elif (
            char in "<>" and not command.startswith(("<(", ">("), index)
        ) or command.startswith("&>", index):
            index = _read_redirect(command, index, out)
            continue
        else:
            out.append(char)
        index += 1
    return "".join(out)


def segments(command: str) -> list[Simple]:
    """Split a command into simple commands; raises ValueError when it cannot be tokenised."""
    lexer = shlex.shlex(prepare(command), posix=True, punctuation_chars=";&|()")
    lexer.whitespace_split = True
    lexer.commenters = ""
    result: list[Simple] = []
    words: list[str] = []
    here: list[str] = []
    producer: list[str] | None = None
    operand = ""
    for raw in lexer:
        if operand:
            if operand == "here":
                here.append(raw.translate(_RESTORE))
            operand = ""
        elif all(char in ";&|()" for char in raw):
            if words or here:
                result.append(Simple(words, here, producer))
            producer = words if raw in {"|", "|&"} and words else None
            words, here = [], []
        elif _REDIRECT.match(raw):
            match = _REDIRECT.match(raw)
            if match is not None and match.group(1) is None:
                operand = "here" if raw.endswith("<<<") else "skip"
        elif words or raw not in RESERVED:
            words.append(raw.translate(_RESTORE))
    if words or here:
        result.append(Simple(words, here, producer))
    return result


class Peeled(NamedTuple):
    """The program left after wrapper programs and assignments are removed."""

    argv: list[str]
    env: dict[str, str]
    dynamic: bool
    extra: list[str]


def _skip_options(
    name: str, rest: list[str], env: dict[str, str], extra: list[str]
) -> int:
    """Return how many words of rest are options (and values) of the wrapper called name."""
    spec, index = WRAPPERS[name], 0
    while index < len(rest) and rest[index].startswith("-") and rest[index] != "-":
        token = rest[index]
        if token == "--":
            return index + 1
        if name == "env" and token == "-S" and index + 1 < len(rest):
            extra.append(rest[index + 1])
        index += 2 if token in spec or (name == "env" and token == "-S") else 1
    while name == "env" and index < len(rest) and _ASSIGN.match(rest[index]):
        key, _, value = rest[index].partition("=")
        env[key] = value
        index += 1
    return index + 1 if name == "timeout" else index


def peel(words: list[str]) -> Peeled:
    """Strip assignments and wrapper programs (command, env, sudo, xargs, ...) from a command."""
    argv, env, dynamic, extra = list(words), {}, False, []
    while argv:
        if _ASSIGN.match(argv[0]):
            key, _, value = argv[0].partition("=")
            env[key] = value
            argv = argv[1:]
            continue
        name = basename(argv[0])
        if name not in WRAPPERS:
            break
        if name == "command" and len(argv) > 1 and argv[1] in {"-v", "-V"}:
            return Peeled([], env, dynamic, extra)
        dynamic = dynamic or name == "xargs"
        argv = argv[1 + _skip_options(name, argv[1:], env, extra) :]
    return Peeled(argv, env, dynamic, extra)
