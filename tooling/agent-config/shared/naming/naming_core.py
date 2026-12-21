"""Classify code tokens by their placement: named, exempt, code first or bare.

Holds the code families and the placement rules for prose text. The file scanners and the names
registry reader live in naming_scan.py; the command line lives in check_naming.py.
"""

from __future__ import annotations

import csv
import json
import re
from dataclasses import dataclass
from pathlib import Path

FAMILIES = (
    ("requirement", r"RQ-[A-Z0-9]+(?:-[A-Z0-9]+)*"),
    ("coverage_task", r"COV-[AB]-\d{2,3}"),
    ("task", r"NFT-[A-Z0-9]+(?:-[A-Z0-9]+)*|IPT-\d{2,3}|CFGP-\d{2,3}|DST-\d{2,3}|NT-\d{2,3}|MT-\d{2,3}|ATT-[A-Z]?\d+|X-\d{3}"),
    ("amendment", r"OA-[A-Z]\d*-?\d+"),
    ("decision", r"DEC-(?:[A-Z]\d+-\d+|\d+)"),
    ("track_item", r"BF-\d{2,3}|DS-\d{2,3}|IP-\d{2,3}|NF-\d{2,3}"),
    ("improvement", r"IMP-\d+"),
    ("request", r"R-\d{1,4}[a-z]?"),
    ("check", r"Q\d{2}"),
    ("unit", r"U\d+[A-Za-z]?(?:[_-]\d+[A-Za-z0-9]*)*"),
    ("short_task", r"T\d{2}"),
    ("brief", r"B\d{2,3}"),
)

CODE_RE = re.compile(
    r"(?<![A-Za-z0-9_\-])(" + "|".join(f"(?:{pattern})" for _, pattern in FAMILIES) + r")(?![A-Za-z0-9])"
)

_FOLDER_EXTRA = (
    r"[Rr]-?\d{1,4}[a-z]?",
    r"[Uu]\d+[A-Za-z]?(?:[_-]\d+[A-Za-z0-9]*)*",
    r"[Aa][Pp]\d+",
    r"[Pp]\d{1,2}",
)
FOLDER_CODE_RE = re.compile(
    r"(?<![a-z0-9])("
    + "|".join(f"(?:{pattern})" for _, pattern in FAMILIES)
    + "|"
    + "|".join(f"(?:{pattern})" for pattern in _FOLDER_EXTRA)
    + r")(?![a-z0-9])",
    re.IGNORECASE,
)


class NamingInputError(Exception):
    """A missing or unreadable input path."""

    def __init__(self, path: Path, reason: str) -> None:
        self.path = path
        self.reason = reason
        super().__init__(f"{path}: {reason}")

PATH_EXT_RE = re.compile(r"\.(?:md|tsv|json|py|js|cjs|mjs|sh|html|txt|csv|png|pdf|log|ts)(?![A-Za-z])")

BACKTICK_RE = re.compile(r"`([^`]*)`")

COMMAND_RE = re.compile(
    r"\\|^--|=|\$|^(?:python3?|git|rg|grep|sed|awk|ls|cat|cd|npm|node|ruff|pytest|curl|cp|mv)\b"
)

STOPWORDS = frozenset(
    "the and for from with into not are was were has have had can will that this which its per "
    "via also por para com que uma nos nas das dos pelo pela sem mas ou etc tem ser foi sob sobre "
    "entre onde quando como mais todo cada pode deve".split()
)

OK_KINDS = frozenset({"named", "exempt"})

PROSE_NAME_WORDS = 8

@dataclass(frozen=True)
class Hit:
    """One code occurrence or one finding.

    Attributes:
        path: Label of the file (relative to the scanned folder) or of the input.
        line: One-based line number, or 0 when there is no line.
        code: The code, or "-" for a file-level finding.
        family: The code family, such as task or request.
        finding: named, exempt, bare, code_first, name_mismatch, unregistered or a rule kind.
        name: The name written beside the code, when there is one.
    """

    path: str
    line: int
    code: str
    family: str
    finding: str
    name: str = ""

def register_keys(master: Path) -> tuple[list[Hit], list[Hit]]:
    """Read the key codes of the structured registers; each one must have a names row.

    Args:
        master: The plan folder.

    Returns:
        Register key hits and any problems while reading structured files.
    """
    keys: list[Hit] = []
    problems: list[Hit] = []
    requirements = master / "REQUIREMENTS.tsv"
    if requirements.is_file():
        with requirements.open(encoding="utf-8", errors="replace", newline="") as handle:
            for number, row in enumerate(csv.DictReader(handle, delimiter="\t"), 2):
                code = (row.get("master_id") or "").strip()
                if not code:
                    problems.append(Hit(requirements.name, number, "-", "register", "empty_id"))
                    continue
                keys.append(Hit(requirements.name, number, code, family_of(code), "key"))
    attachment = master / "ATTACHMENT_ASKS.tsv"
    if attachment.is_file():
        with attachment.open(encoding="utf-8", errors="replace", newline="") as handle:
            for number, row in enumerate(csv.DictReader(handle, delimiter="\t"), 2):
                code = (row.get("ask_key") or row.get("ask_id") or "").strip()
                if code:
                    keys.append(Hit(attachment.name, number, code, family_of(code), "key"))
    register = master / "R_NUMBER_REGISTER.tsv"
    if register.is_file():
        with register.open(encoding="utf-8", errors="replace", newline="") as handle:
            for number, row in enumerate(csv.DictReader(handle, delimiter="\t"), 2):
                code = (row.get("r_number") or row.get("id") or "").strip()
                if code:
                    keys.append(Hit(register.name, number, code, family_of(code), "key"))
    tasks = master / "TASKS.json"
    if tasks.is_file():
        try:
            payload = json.loads(tasks.read_text(encoding="utf-8", errors="replace"))
        except json.JSONDecodeError as error:
            raise NamingInputError(tasks, f"invalid JSON: {error.msg}") from error
        if not isinstance(payload, dict):
            raise NamingInputError(tasks, "TASKS.json root must be an object")
        task_rows = payload.get("tasks")
        if task_rows is None:
            raise NamingInputError(tasks, "TASKS.json has no tasks key")
        if not isinstance(task_rows, list):
            raise NamingInputError(tasks, "TASKS.json tasks must be a list")
        for number, task in enumerate(task_rows, 1):
            if not isinstance(task, dict):
                raise NamingInputError(tasks, f"TASKS.json tasks[{number - 1}] must be an object")
            code = (task.get("master_task_id") or "").strip()
            if code:
                keys.append(Hit(tasks.name, number, code, family_of(code), "key"))
    return keys, problems


def _folder_stem(name: str) -> str:
    """Strip a trailing version suffix so folder codes are judged on the descriptive stem."""
    return re.sub(r"[_-]?v\d+$", "", name, flags=re.IGNORECASE)


def folder_kind(name: str) -> str:
    """Classify one folder or file name: named, code_first or code_only.

    Args:
        name: The name without its extension.

    Returns:
        named when the name has no code or ends with one; code_first when a code leads; code_only
        when the name is only codes.
    """
    stem = _folder_stem(name)
    matches = list(FOLDER_CODE_RE.finditer(stem))
    if not matches:
        return "named"
    if not re.search(r"[^\W\d_]{2,}", FOLDER_CODE_RE.sub(" ", stem)):
        return "code_only"
    first_start = matches[0].start()
    if first_start > 0 and re.search(r"[^\W\d_]{2,}", stem[:first_start]):
        return "named"
    if len(matches) > 1:
        return "code_first"
    tail = re.sub(r"[\s._\-)]+$", "", stem[matches[-1].end() :])
    at_end = not tail or not re.search(r"[^\W\d_]", tail)
    return "named" if at_end else "code_first"


def family_of(token: str) -> str:
    """Return the family name of a code token.

    Args:
        token: A code token, such as X-016.

    Returns:
        The family name, or "other" when no family matches.
    """
    # The first family whose pattern matches the whole token wins, in the order of FAMILIES.
    for family, pattern in FAMILIES:
        if re.fullmatch(pattern, token):
            return family
    return "other"

def find_codes(text: str) -> list[tuple[int, int, str, str]]:
    """Find every code token in a text.

    Args:
        text: Any text, one line or one cell.

    Returns:
        Tuples of start, end, code and family for each token, in reading order.
    """
    # Each match carries its span so the caller can read the text around the code.
    return [(m.start(1), m.end(1), m.group(1), family_of(m.group(1))) for m in CODE_RE.finditer(text)]

def is_name(text: str) -> bool:
    """Tell whether a text is a name: at least two words, with the codes removed.

    Args:
        text: A cell or a phrase.

    Returns:
        True when the text holds two or more words of letters and no other content.
    """
    # Codes and punctuation do not count as words, so "X-016" alone is not a name.
    return len(re.findall(r"[^\W\d_]{2,}", CODE_RE.sub(" ", text))) >= 2

def is_namespace_prefix(text: str, start: int, end: int) -> bool:
    """Tell whether a code token is only the namespace prefix of requirement ids, such as RQ-MT in RQ-MT-.

    Args:
        text: The line or cell that holds the token.
        start: Start index of the token.
        end: End index of the token.

    Returns:
        True when the token starts with RQ- and is followed by a dash that ends no id.
    """
    # A real requirement id always continues with a letter or digit after its dash, so a dash
    # that ends the token cannot belong to an id.
    return (
        text[start:end].startswith("RQ-")
        and text[end : end + 1] == "-"
        and not text[end + 1 : end + 2].isalnum()
    )


def is_exempt(text: str, start: int, end: int) -> bool:
    """Tell whether a code sits in a context the standard exempts: a path, URL, tag, quoted key or command.

    Args:
        text: The line or cell that holds the code.
        start: Start index of the code in text.
        end: End index of the code in text.

    Returns:
        True when the code is exempt.
    """
    # The whitespace-delimited token that holds the code decides the path and URL cases.
    token_start = max(text.rfind(" ", 0, start), text.rfind("\t", 0, start)) + 1
    rest = text[end:]
    cuts = [index for index in (rest.find("\t"), rest.find(" ")) if index >= 0]
    token_end = end + min(cuts) if cuts else len(text)
    token = text[token_start:token_end]
    if "://" in token or token.startswith(("/", "./")) or PATH_EXT_RE.search(token):
        return True
    # A requirement namespace prefix such as RQ-MT- ends in a dash and is never a code of its own.
    if is_namespace_prefix(text, start, end):
        return True
    # An unfinished tag-like prefix before the code means the code is inside markup.
    before = text[:start]
    if re.search(r"<[^>]*$", before):
        return True
    if before.endswith('"') and text[end : end + 1] == '"':
        return True
    return any(
        m.start() < start and end <= m.end() and COMMAND_RE.search(m.group(1))
        for m in BACKTICK_RE.finditer(text)
    )

def paren_open(text: str, start: int, end: int) -> int:
    """Return the index of the opening parenthesis of a group that holds only codes.

    Args:
        text: The line or cell that holds the code.
        start: Start index of the code.
        end: End index of the code.

    Returns:
        The index of the "(" that opens the group, or -1 when the code is not in such a group.
    """
    # The group must hold codes and separators only, so "(a note about X-016)" is not a code group.
    open_at = text.rfind("(", 0, start)
    if open_at < 0 or ")" in text[open_at:start]:
        return -1
    close_at = text.find(")", end)
    if close_at < 0 or "(" in text[end:close_at]:
        return -1
    inner = CODE_RE.sub("", text[open_at + 1 : close_at])
    return open_at if re.fullmatch(r"[\s,;/&+\-–]*", inner) else -1

def registered_item(before: str, registered: str) -> str:
    """Return the list item before a parenthesis when the item is exactly the registry name.

    Args:
        before: The text before the opening parenthesis.
        registered: The registry name of the code, which may contain a colon.

    Returns:
        The item text, or an empty string when no item equals the registry name.
    """
    # An item starts at the beginning of the text or after a comma, so the match begins at an item start.
    wanted = " ".join(registered.lower().split())
    starts = [0, *(m.end() for m in re.finditer(r",\s+", before))]
    for start in starts:
        item = before[start:].strip()
        if " ".join(item.lower().split()) == wanted:
            return item
    return ""


def name_before(
    text: str, open_at: int, in_table: bool = False, registered: str = "", name_words: int = 0
) -> str:
    """Return the name written just before a parenthesis: its last words after a separator.

    Args:
        text: The line or cell.
        open_at: Index of the opening parenthesis.
        in_table: True in a table cell, where the name may cite a code in its own text.
        registered: The registry name of the code, or an empty string when none is known.
        name_words: Word count of the longest registered name of the code, in any language; 0 when unknown.

    Returns:
        The name, or an empty string when no name of two or more words precedes it.
    """
    before = text[:open_at]
    # A registry name with a colon is read whole when the item before the group is exactly that name.
    item = registered_item(before, registered) if registered else ""
    if item:
        return item
    # A colon, semicolon, pipe or dash ends the name, so "Plan repair: closing holder (U5-10r4)" works.
    segment = re.split(r"[:;|]|\s[-–—]\s", before)[-1]
    # A one-word segment after a separator is a label, so the name is the whole text before the group.
    if not is_name(segment):
        segment = before
    # In prose the words after the last code are the name; in a table only a code that opens a group ends it.
    ends = [m for m in CODE_RE.finditer(segment) if not in_table or re.search(r"\(\s*$", segment[: m.start()])]
    if ends:
        segment = segment[ends[-1].end() :]
    tokens = [t.strip("*_`#>[]") for t in segment.split()]
    tokens = [t for t in tokens if t]
    # Prose keeps the last eight words, or more when a registered name is longer; a table cell keeps all.
    if not in_table:
        tokens = tokens[-max(PROSE_NAME_WORDS, name_words) :]
    phrase = " ".join(tokens)
    if not is_name(phrase):
        return ""
    return phrase

def code_first(text: str, end: int) -> bool:
    """Tell whether a code is followed by a word that reads as its name.

    Args:
        text: The line or cell.
        end: End index of the code.

    Returns:
        True when a word of three or more letters follows the code, optionally after a colon or a "(".
    """
    # A leading colon, dash or open parenthesis is skipped before the word is read.
    match = re.match(r"\s*[:\-–—]?\s*\(?([^\W\d_]{3,})", text[end:])
    return bool(match) and match.group(1).lower() not in STOPWORDS

def classify(
    text: str, start: int, end: int, in_table: bool = False, registered: str = "", name_words: int = 0
) -> tuple[str, str]:
    """Classify one code occurrence in a text.

    Args:
        text: The line or cell that holds the code.
        start: Start index of the code.
        end: End index of the code.
        in_table: True when the text is a table cell.
        registered: The registry name of the code, or an empty string when none is known.
        name_words: Word count of the longest registered name of the code, in any language; 0 when unknown.

    Returns:
        The finding (exempt, named, code_first or bare) and the name written beside the code.
    """
    # The order matters: an exempt context is never judged, a name in parentheses is the compliant form.
    if is_exempt(text, start, end):
        return "exempt", ""
    open_at = paren_open(text, start, end)
    if open_at >= 0:
        name = name_before(text, open_at, in_table, registered, name_words)
        if name:
            return "named", name
    if code_first(text, end):
        return "code_first", ""
    return "bare", ""
