"""Here-documents and command substitutions for the guards' shell reader.

Nothing here runs a command. split_heredocs removes here-document bodies (keeping the ones fed to
a shell or an interpreter) and substitutions finds the commands inside $( ), backticks and <( ).
"""

from __future__ import annotations

from git_guard_syntax import INTERPRETER, SHELLS, basename, peel


def _matching(command: str, start: int, closer: str) -> int:
    """Return the index of the closer matching an opener that ended just before start."""
    depth, quote, index = 1, "", start
    pending: list = []
    while index < len(command):
        char = command[index]
        if char == "\\" and quote != "'":
            index += 1
        elif quote:
            quote = "" if char == quote else quote
        elif char in "'\"":
            quote = char
        elif (
            closer == ")"
            and command.startswith("<<", index)
            and not command.startswith("<<<", index)
        ):
            strip_tabs = command.startswith("<<-", index)
            index += 3 if strip_tabs else 2
            while index < len(command) and command[index] in " \t":
                index += 1
            marker, index = read_heredoc_marker(command, index)
            pending.append((marker, strip_tabs, None))
            continue
        elif char == "\n" and pending:
            try:
                index, _ = _consume_heredocs(command, index + 1, pending, strict=True)
            except ValueError:
                # Bodies already removed by split_heredocs: only the operator is left.
                index += 1
            pending.clear()
            continue
        elif closer == ")" and char == "(":
            depth += 1
        elif char == closer:
            depth -= 1
            if depth == 0:
                return index
        index += 1
    raise ValueError("unterminated command substitution")


def substitutions(command: str) -> list[str]:
    """Return the commands inside $( ), backticks and <( ) / >( ), found with the quote rules of bash."""
    found: list[str] = []
    quote, index = "", 0
    while index < len(command):
        char = command[index]
        if char == "\\" and quote != "'":
            index += 2
            continue
        if quote == "'":
            quote = "" if char == "'" else quote
        elif char == "'" and not quote:
            quote = "'"
        elif char == '"':
            quote = "" if quote else '"'
        elif char == "`":
            end = _matching(command, index + 1, "`")
            found.append(command[index + 1 : end])
            index = end
        elif command.startswith("$((", index):
            index += 2
        elif command.startswith("$(", index) or (
            not quote and command.startswith(("<(", ">("), index)
        ):
            end = _matching(command, index + 2, ")")
            found.append(command[index + 2 : end])
            index = end
        index += 1
    return found


def read_heredoc_marker(command: str, index: int) -> tuple:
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


def heredoc_kind(line: str) -> str | None:
    """Return "shell" or "code" when a command line feeds stdin to a shell or an interpreter."""
    kind = None
    for part in line.replace("|&", "|").split("|"):
        argv = peel(part.split()).argv
        name = basename(argv[0]) if argv else ""
        if name in SHELLS:
            return "shell"
        if INTERPRETER.match(name):
            kind = "code"
    return kind


def _consume_heredocs(
    command: str, index: int, pending: list, strict: bool = False
) -> tuple:
    """Skip pending here-document bodies and return those fed to a shell or an interpreter."""
    bodies: list[tuple] = []
    for marker, strip_tabs, kind in pending:
        lines: list[str] = []
        while index < len(command):
            end = command.find("\n", index)
            line = command[index:] if end < 0 else command[index:end]
            index = len(command) if end < 0 else end + 1
            if (line.lstrip("\t") if strip_tabs else line) == marker:
                break
            lines.append(line)
        else:
            # Like bash, a body without terminator runs to the end of the input.
            if strict:
                raise ValueError("unterminated here-document")
        if kind:
            bodies.append((kind, "\n".join(lines)))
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
    pending.append(
        (marker, strip_tabs, heredoc_kind(prefix[prefix.rfind("\n") + 1 :] + rest))
    )
    out.extend(("<<- " if strip_tabs else "<< ", marker))
    return index


def split_heredocs(command: str) -> tuple:
    """Return the command without here-document bodies, the shell-fed bodies and the code-fed bodies."""
    command = command.replace("\r\n", "\n").replace("\r", "\n")
    out: list[str] = []
    pending: list = []
    bodies: list[tuple] = []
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
        elif char == "\\":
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
    # A here-document opened on the last line has an empty body, as in bash.
    shell_bodies = [text for kind, text in bodies if kind == "shell"]
    return "".join(out), shell_bodies, [text for kind, text in bodies if kind == "code"]


def strip_heredocs(command: str) -> tuple:
    """Return the command without here-document bodies, plus the bodies fed to a shell."""
    stripped, shell_bodies, _ = split_heredocs(command)
    return stripped, shell_bodies
