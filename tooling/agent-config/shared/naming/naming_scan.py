"""Scan plan and process files for codes, and read the names registry.

Markdown tables use their header row for the name column; TSV files read the first line as header.
"""

from __future__ import annotations

import csv
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from naming_core import (  # noqa: E402
    OK_KINDS,
    Hit,
    classify,
    family_of,
    find_codes,
    is_name,
)

SEPARATOR_RE = re.compile(r"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$")

NAME_HEADER_RE = re.compile(r"(?i)\s*(?:descriptive\s+)?name\b")

FORMER_WORDS = frozenset({"old", "former", "legacy"})

STRUCTURED = frozenset({"REQUIREMENTS.tsv", "ATTACHMENT_ASKS.tsv", "R_NUMBER_REGISTER.tsv", "NAMES.tsv"})

SCANNED_SUFFIXES = frozenset({".md", ".tsv", ".html", ".txt"})

def name_columns(header: list[str] | None) -> set[int]:
    """Return the indexes of every name column of a table header.

    Args:
        header: The header cells, or None when the table has no header row.

    Returns:
        The indexes of the columns titled Name or Descriptive name; empty when there are none.
    """
    # A table may hold several (name, code) pairs, so every Name header marks its own column.
    return {index for index, cell in enumerate(header or []) if NAME_HEADER_RE.match(cell)}


def former_columns(header: list[str] | None) -> set[int]:
    """Return the indexes of the columns whose header names an old, former or legacy id.

    Args:
        header: The header cells, or None when the table has no header row.

    Returns:
        The indexes of the columns whose header words include old, former or legacy, and id.
    """
    # The id in such a column is a requirement's old id, so the task registry does not judge it.
    return {index for index, cell in enumerate(header or []) if is_former_header(cell)}


def is_former_header(cell: str) -> bool:
    """Tell whether a header cell names an old, former or legacy id, such as old_master_id.

    Args:
        cell: One header cell.

    Returns:
        True when the cell has the word id and one of the words old, former or legacy.
    """
    # Underscores and spaces both separate the words, so old_master_id splits into three words.
    words = set(re.split(r"[\s_]+", cell.strip().lower()))
    return "id" in words and bool(words & FORMER_WORDS)

def holds_name(cell: str, code: str, names: dict[str, str]) -> bool:
    """Tell whether a table cell is the name of a code: two words, no code, and the registry name when one exists.

    Args:
        cell: The neighbouring cell.
        code: The code that the cell may name.
        names: The registry names by code.

    Returns:
        True when the cell can name the code.
    """
    # A cell that holds another code cannot be the name of this one.
    if find_codes(cell) or not is_name(cell):
        return False
    registered = names.get(code)
    if registered is None:
        return True
    reg = normalise(registered).split()
    words = normalise(cell).split()
    return reg == words or all(word in set(words) for word in reg)


def table_finding(
    cells: list[str], index: int, name_cols: set[int], span: tuple[int, int], names: dict[str, str]
) -> tuple[str, str]:
    """Classify a code in a table cell: named only by the cell right before it, or by its own text.

    Args:
        cells: The cells of the row.
        index: The index of the cell that holds the code.
        name_cols: The indexes of the Name columns; empty when the table has no Name header.
        span: Start and end index of the code in its cell.
        names: The registry names by code.

    Returns:
        The finding and the name.
    """
    # Only the code's own cell and the cell right before or after it are read, so other codes in the row are judged alone.
    start, end = span
    code = cells[index][start:end]
    finding, name = classify(
        cells[index], start, end, in_table=True, registered=names.get(code, "")
    )
    if finding in OK_KINDS:
        return finding, name
    before = index - 1
    after = index + 1
    # A Name header names the code column right after it; a Name column right after the code is the wrong order.
    if name_cols:
        if before in name_cols and is_name(cells[before]):
            return "named", cells[before].strip()
        if after in name_cols and is_name(cells[after]):
            return "code_first", cells[after].strip()
        return finding, name
    # Without a Name header the neighbour names the code only when it holds the code's registry name.
    if before >= 0 and holds_name(cells[before], code, names):
        return "named", cells[before].strip()
    if after < len(cells) and holds_name(cells[after], code, names):
        return "code_first", cells[after].strip()
    return finding, name

def scan_cells(
    cells: list[str], header: list[str] | None, names: dict[str, str] | None = None
) -> list[tuple[str, str, str]]:
    """Classify every code in one table row.

    Args:
        cells: The cells of the row.
        header: The header cells of the table, or None.
        names: The registry names by code, used to check a name in a table without a Name header.

    Returns:
        Tuples of code, finding and name for each code occurrence, in cell order.
    """
    # The header is read once per row, so every code uses the same Name and old-id columns.
    name_cols = name_columns(header)
    former = former_columns(header)
    registry = names or {}
    rows: list[tuple[str, str, str]] = []
    for index, cell in enumerate(cells):
        for start, end, code, _family in find_codes(cell):
            finding, name = table_finding(cells, index, name_cols, (start, end), registry)
            # A named old id keeps its own namespace, so make_hit does not compare it with the registry.
            if index in former and finding == "named":
                finding = "former_named"
            rows.append((code, finding, name))
    return rows

def row_cells(line: str) -> list[str]:
    """Split a markdown table row into its cells.

    Args:
        line: The stripped table row.

    Returns:
        The cell texts, without the outer pipes.
    """
    # Only the outer pipes are removed, so an empty first or last cell keeps its place.
    body = line[1:] if line.startswith("|") else line
    body = body[:-1] if body.endswith("|") else body
    cells = re.split(r"(?<!\\)\|", body)
    return [cell.replace("\\|", "|") for cell in cells]

FENCE_ONLY_RE = re.compile(r"^(?P<fence>`{3,})\s*([\w.-]+)?\s*$")


def longest_name_words(code: str, names: dict[str, str] | None, pt_names: dict[str, str] | None) -> int:
    """Return the word count of the longest registered name of a code, English or Portuguese.

    Args:
        code: The code.
        names: The English registry names by code, or None.
        pt_names: The Portuguese registry names by code, or None.

    Returns:
        The largest word count, or 0 when the code has no registered name.
    """
    # Both languages count, because a written name may follow either registry name.
    texts = ((names or {}).get(code, ""), (pt_names or {}).get(code, ""))
    return max(len(text.split()) for text in texts)


def scan_markdown(
    lines: list[str], names: dict[str, str] | None = None, pt_names: dict[str, str] | None = None
) -> list[tuple[int, str, str, str]]:
    """Classify the codes of a markdown file, skipping fenced code blocks.

    Args:
        lines: The lines of the file.
        names: The registry names by code, or None.
        pt_names: The Portuguese registry names by code, or None.

    Returns:
        Tuples of line number, code, finding and name.
    """
    # A table header is the row before a separator row; a blank or prose line ends the table.
    rows: list[tuple[int, str, str, str]] = []
    fence_len = 0
    indent_block = False
    header: list[str] | None = None
    pending: list[str] | None = None
    for number, raw in enumerate(lines, 1):
        line = raw.strip()
        fence_match = FENCE_ONLY_RE.match(line)
        if fence_match:
            marker = fence_match.group("fence")
            if fence_len:
                if len(marker) >= fence_len:
                    fence_len = 0
            else:
                fence_len = len(marker)
            header = pending = None
            indent_block = False
            continue
        if fence_len:
            continue
        if not line:
            indent_block = False
            header = pending = None
            continue
        if indent_block:
            if raw and not raw[0].isspace():
                indent_block = False
            else:
                continue
        if re.match(r"^ {4,}\S", raw) or re.match(r"^ {4,}$", raw):
            indent_block = True
            continue
        if line.count("|") >= 2:
            if SEPARATOR_RE.match(line):
                header = pending
                continue
            cells = row_cells(line)
            rows.extend((number, *item) for item in scan_cells(cells, header, names))
            pending = cells
            continue
        header = pending = None
        for start, end, code, _family in find_codes(raw):
            registered = (names or {}).get(code, "")
            words = longest_name_words(code, names, pt_names)
            finding, name = classify(raw, start, end, registered=registered, name_words=words)
            rows.append((number, code, finding, name))
    return rows

def scan_tsv(
    lines: list[str], names: dict[str, str] | None = None
) -> list[tuple[int, str, str, str]]:
    """Classify the codes of a tab-separated file; the first line is the header.

    Args:
        lines: The lines of the file.
        names: The registry names by code, or None.

    Returns:
        Tuples of line number, code, finding and name.
    """
    # An empty file has no header and no rows, so it yields nothing.
    if not lines:
        return []
    rows: list[tuple[int, str, str, str]] = []
    first = lines[0]
    cells0 = [part.strip().lower() for part in first.split("\t")]
    known = {"ask_id", "ask_key", "code", "id", "kind", "master_id", "name", "name_pt_br", "r_number", "source", "text"}
    is_header = bool(set(cells0) & known) or any(NAME_HEADER_RE.match(c) for c in cells0)
    if find_codes(first) and not is_header:
        for number, raw in enumerate(lines, 1):
            rows.extend((number, *item) for item in scan_cells(raw.split("\t"), None, names))
        return rows
    header = lines[0].split("\t")
    for number, raw in enumerate(lines[1:], 2):
        rows.extend((number, *item) for item in scan_cells(raw.split("\t"), header, names))
    return rows


def normalise(text: str) -> str:
    """Lower-case a text and collapse its whitespace.

    Args:
        text: Any text.

    Returns:
        The normalised text.
    """
    # Case and spacing differences alone never count as a name mismatch.
    return " ".join(text.lower().split())

def make_hit(
    label: str,
    number: int,
    row: tuple[str, str, str],
    names: dict[str, str],
    pt_names: dict[str, str] | None = None,
) -> Hit:
    """Build a hit, and turn a name that matches neither registry name into a name mismatch.

    Args:
        label: The file label.
        number: The line number.
        row: The code, finding and name.
        names: The English registry names by code.
        pt_names: The Portuguese registry names by code, or None.

    Returns:
        The hit.
    """
    # A named old id is reported as named: its name is the requirement's text, not the task's registry name.
    code, finding, name = row
    if finding == "former_named":
        return Hit(label, number, code, family_of(code), "named", name)
    # A written name must contain the English or the Portuguese registry name, so a shortened or different name is flagged.
    accepted =[text for text in (names.get(code), (pt_names or {}).get(code)) if text]
    if finding == "named" and accepted and not any(normalise(text) in normalise(name) for text in accepted):
        finding = "name_mismatch"
    return Hit(label, number, code, family_of(code), finding, name)

def scan_file(
    path: Path, label: str, names: dict[str, str], pt_names: dict[str, str] | None = None
) -> list[Hit]:
    """Scan one plan or process file.

    Args:
        path: The file to read.
        label: The label to print for the file.
        names: The English registry names by code.
        pt_names: The Portuguese registry names by code, or None.

    Returns:
        One hit per code occurrence.
    """
    # Tab-separated files are read as tables; everything else as markdown or plain text.
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    rows = scan_tsv(lines, names) if path.suffix == ".tsv" else scan_markdown(lines, names, pt_names)
    return [make_hit(label, number, (code, finding, name), names, pt_names) for number, code, finding, name in rows]

def load_pt_names(path: Path) -> dict[str, str]:
    """Read the Portuguese names of the registry, by code; rows without one are left out.

    Args:
        path: The NAMES.tsv file.

    Returns:
        The name_pt_br value by code, or an empty map when the registry is missing.
    """
    # A missing registry has no Portuguese names, so the checks fall back to the English names alone.
    if not path.is_file():
        return {}
    pt: dict[str, str] = {}
    with path.open(encoding="utf-8", errors="replace", newline="") as handle:
        for row in csv.DictReader(handle, delimiter="\t"):
            code = (row.get("code") or "").strip()
            name = (row.get("name_pt_br") or "").strip()
            if code and name and code not in pt:
                pt[code] = name
    return pt

def load_registry(path: Path) -> tuple[dict[str, str], list[Hit]]:
    """Read the names registry and check each row against the standard.

    Args:
        path: The NAMES.tsv file.

    Returns:
        The names by code, and the registry findings.
    """
    # A missing registry is one finding, so every later check can still run and report it.
    if not path.is_file():
        return {}, [Hit(path.name, 0, "-", "registry", "registry_missing")]
    names: dict[str, str] = {}
    problems: list[Hit] = []
    with path.open(encoding="utf-8", errors="replace", newline="") as handle:
        for number, row in enumerate(csv.DictReader(handle, delimiter="\t"), 2):
            code = (row.get("code") or "").strip()
            name = (row.get("name") or "").strip()
            problems.extend(registry_problems(path.name, number, code, name, names))
            names.setdefault(code, name)
    return names, problems

def registry_problems(label: str, number: int, code: str, name: str, seen: dict[str, str]) -> list[Hit]:
    """Return the findings of one registry row: empty code, duplicate, length or code inside the name.

    Args:
        label: The registry file name.
        number: The line number of the row.
        code: The code of the row.
        name: The name of the row.
        seen: The names already read, to find duplicates.

    Returns:
        The findings, possibly none.
    """
    # Each rule adds its own kind, so one row can carry several findings.
    words = name.split()
    kinds = []
    if not code:
        kinds.append("empty_code")
    if code in seen:
        kinds.append("duplicate_code")
    if len(words) < 2:
        kinds.append("short_name")
    if len(words) > 8:
        kinds.append("long_name")
    if find_codes(name):
        kinds.append("name_has_code")
    return [Hit(label, number, code or "-", family_of(code), kind, name) for kind in kinds]
