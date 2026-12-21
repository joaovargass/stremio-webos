"""Path judgement for the delete guard: which paths a deletion may touch.

A path is deletable when it is a proper descendant of a scratch root (/private/tmp, /tmp, a root
named in AGENT_SCRATCH_ROOTS) or lies inside a `scratchpad` folder of the per-user temp area.
The root itself, `..` escapes, unprovable variables and unexpandable braces or wildcards are not.
"""

from __future__ import annotations

import os
import re
import tempfile

LEXICAL_ROOTS = frozenset({"/tmp", "/private/tmp"})
MAX_EXPANSIONS = 64
GLOB_CHARS = "*?["
_VARIABLE = re.compile(r"\$(?:(\w+)|\{(\w+)\})")
_INT_SEQUENCE = re.compile(r"^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$")
_CHAR_SEQUENCE = re.compile(r"^([A-Za-z])\.\.([A-Za-z])$")


def scratch_roots() -> list[str]:
    """Return the real paths of the scratch roots, read at each call so tests can set the environment."""
    configured = [
        item
        for item in os.environ.get("AGENT_SCRATCH_ROOTS", "").split(os.pathsep)
        if item
    ]
    return list(
        dict.fromkeys(
            os.path.realpath(root) for root in ("/private/tmp", "/tmp", *configured)
        )
    )


def _closing(word: str, start: int) -> int:
    """Return the index of the brace closing the one at start, or -1."""
    depth = 0
    for index in range(start, len(word)):
        depth += {"{": 1, "}": -1}.get(word[index], 0)
        if depth == 0:
            return index
    return -1


def _split_top(inside: str) -> list[str]:
    """Split a brace body at top-level commas."""
    parts, depth, current = [], 0, ""
    for char in inside:
        depth += {"{": 1, "}": -1}.get(char, 0)
        if char == "," and depth == 0:
            parts.append(current)
            current = ""
        else:
            current += char
    return [*parts, current]


def _sequence(inside: str) -> list[str] | None:
    """Return the items of a {a..b} or {1..9} sequence, or None when inside is not one."""
    numbers, letters = _INT_SEQUENCE.match(inside), _CHAR_SEQUENCE.match(inside)
    if numbers:
        first, last = int(numbers.group(1)), int(numbers.group(2))
        step = abs(int(numbers.group(3) or 1)) or 1
        items = (
            range(first, last + 1, step)
            if first <= last
            else range(first, last - 1, -step)
        )
        return [str(item) for item in items]
    if letters:
        first, last = ord(letters.group(1)), ord(letters.group(2))
        return [
            chr(item)
            for item in (
                range(first, last + 1) if first <= last else range(first, last - 1, -1)
            )
        ]
    return None


def expand_braces(word: str) -> list[str]:
    """Expand bash brace expressions; raises ValueError when there are too many results."""
    start = word.find("{")
    end = _closing(word, start) if start >= 0 else -1
    if end < 0:
        return [word]
    head, inside, tail = word[:start], word[start + 1 : end], word[end + 1 :]
    options = _split_top(inside)
    sequence = _sequence(inside)
    if len(options) > 1:
        middles = [item for option in options for item in expand_braces(option)]
    elif sequence is not None:
        middles = sequence
    else:
        middles = ["{" + inside + "}"]
    results = [
        head + middle + rest for middle in middles for rest in expand_braces(tail)
    ]
    if len(results) > MAX_EXPANSIONS:
        raise ValueError("brace expansion is too large to check")
    return results


def _inside(path: str, root: str) -> bool:
    """Return True when path is a proper descendant of root."""
    return path.startswith(root.rstrip(os.sep) + os.sep)


def _scratchpad(resolved: str) -> bool:
    """Return True when resolved lies inside a scratchpad folder of the per-user temp area."""
    temp = os.path.realpath(tempfile.gettempdir())
    if not _inside(resolved, temp):
        return False
    parts = resolved[len(temp) :].split(os.sep)
    return "scratchpad" in parts[:-1]


def _classify(resolved: str) -> str | None:
    """Return None when resolved may be deleted, else the reason it may not."""
    if resolved in LEXICAL_ROOTS or resolved in scratch_roots():
        return "is a scratch root itself"
    if any(_inside(resolved, root) for root in scratch_roots()) or _scratchpad(
        resolved
    ):
        return None
    return "is outside /private/tmp and the session scratchpad"


def _glob_problem(item: str) -> str | None:
    """Judge a path with wildcards by the folder that holds the first wildcard component."""
    if ".." in item.split(os.sep):
        return "uses a wildcard together with .., which cannot be checked"
    meta = min(item.find(char) for char in GLOB_CHARS if char in item)
    prefix = item[:meta]
    base = prefix.rsplit(os.sep, 1)[0] or os.sep
    resolved = os.path.realpath(base)
    leading_literal = bool(prefix) and not prefix.endswith(os.sep)
    problem = _classify(resolved)
    if problem and resolved in {*LEXICAL_ROOTS, *scratch_roots()} and leading_literal:
        return None
    return f"wildcard path {problem}" if problem else None


def _single_problem(item: str, cwd: str | None) -> str | None:
    """Judge one expanded path operand."""
    item = os.path.expanduser(item)
    if not os.path.isabs(item):
        if cwd is None:
            return "depends on a directory the guard cannot determine"
        item = os.path.join(cwd, item)
    if any(char in item for char in GLOB_CHARS):
        return _glob_problem(item)
    last = os.path.basename(item)
    if item.endswith(os.sep) or last in {"", ".", ".."}:
        resolved = os.path.realpath(item)
    else:
        resolved = os.path.join(os.path.realpath(os.path.dirname(item)), last)
    if os.path.normpath(item) in LEXICAL_ROOTS:
        return "is a scratch root itself"
    return _classify(resolved)


def substitute(raw: str, assigns: dict) -> str:
    """Replace $NAME and ${NAME} with the value assigned earlier in the same command."""

    def value(match: re.Match) -> str:
        name = match.group(1) or match.group(2)
        return assigns.get(name, match.group(0))

    return _VARIABLE.sub(value, raw)


def path_problem(raw: str, cwd: str | None, assigns: dict) -> str | None:
    """Return why the path operand raw may not be deleted, or None when it may."""
    resolved = substitute(raw, assigns)
    if "$" in resolved or "`" in resolved:
        return "uses a variable or expansion the guard cannot prove"
    try:
        items = expand_braces(resolved)
    except ValueError as exc:
        return str(exc)
    for item in items:
        problem = _single_problem(item, cwd)
        if problem:
            return problem
    return None
