"""Deterministic intake gate: every owner request opens a full-plan worksheet that must be closed.

open writes one row per related surface. Stop blocks TODO or unverified ``edited`` rows.
Decision cells: ``edited`` or ``none: <reason>``. Always exits 0 with JSON on stdout. Foreign worksheets leave the scan after ``MAX_SHEET_AGE`` seconds; this session's are all checked.
"""

from __future__ import annotations

import fcntl
import hashlib
import importlib.util
import json
import os
import re
import sys
import time
import uuid
from collections.abc import Callable
from pathlib import Path

MIN_PROMPT, MAX_PROMPT, MAX_STDIN, MAX_BLOCKS = 40, 100_000, 2_000_000, 3
MAX_SHEET_AGE, CLOCK_MARGIN = 24 * 60 * 60, 120
HOOK_NAME, LOCK_NAME = "intake-gate", ".intake-gate.lock"
NONE_PLACEHOLDERS = frozenset({"", "todo", "n/a", "na", "<reason>", "tbd", "-"})
SKIP_PREFIXES = ("[T3 Code:", "Delegated task node:", "<task-notification>",
    "[SYSTEM NOTIFICATION", "<t3_code_orchestration_instructions>", "Intake worksheet ")
STOP_WORDS = set(
    "about above after again also because before being between could does doing during each "
    "from have here into just like make more most must need never only other over same should "
    "some such than that their them then there these they this those through under very want were "
    "what when where which while will with would your para como isso esse essa esta este mais muito "
    "quando onde porque pelo pela pelos sobre ainda assim fazer fiz fica ficar tudo todas todos "
    "tambem ja nao sim voce voces ele ela eles elas meu minha seu sua isto aqui ali literally "
    "everything inside planned coding really actually something anything nothing whatever always "
    "entire whole full".split()
)


def _project_root() -> Path:
    """Resolve the lg-tv project from CLAUDE_PROJECT_DIR or an upward AGENTS.md marker."""
    env = os.environ.get("CLAUDE_PROJECT_DIR", "").strip()
    if env:
        return Path(env)
    here = Path(__file__).resolve()
    for folder in here.parents:
        if (folder / "AGENTS.md").is_file() and (folder / "tmp" / "stremio-webos25").is_dir():
            return folder
    return here.parents[4]


PROJECT = _project_root()
TMP = PROJECT / "tmp" / "stremio-webos25"
PLAN = TMP / "harness" / "consolidation" / "MASTER"
MEMORY = Path.home() / ".claude" / "projects" / (
    "-" + re.sub(r"[^A-Za-z0-9]+", "-", str(PROJECT).lstrip("/")).strip("-")) / "memory"
WORKSHEETS = Path(os.environ["INTAKE_WORKSHEETS"]) if os.environ.get("INTAKE_WORKSHEETS", "").strip() else TMP / "harness" / "intake"
HOOK_LOG_PATH = TMP / "tools" / "agent-hooks" / "hook_log.py"
SURFACES: tuple[tuple[str, tuple[Path, ...]], ...] = (
    ("owner requests", (TMP / "REQUESTS.md",)),
    ("plan requirement rows", (PLAN / "REQUIREMENTS.tsv", PLAN / "R_NUMBER_REGISTER.tsv")),
    ("plan tasks", (PLAN / "TASKS.json",)),
    ("plan documents", tuple(sorted(PLAN.glob("*.md")))),
    ("briefs", tuple(sorted((TMP / "briefs").glob("*.md")))),
    ("instruction files", (PROJECT / "AGENTS.md", PROJECT / "stremio-webos" / "CLAUDE.md")),
    ("agent configuration catalogue", tuple(sorted((PLAN.parent / "agent-config").glob("*.md")))),
    ("provider parity and standing context", tuple(sorted((TMP / "tools" / "agent-hooks").glob("*.md")))),
    ("memory notes", tuple(sorted(MEMORY.glob("*.md")))),
    ("registers", (TMP / "harness" / "complaints" / "complaint-register.md", TMP / "harness" / "creation-register.md")),
)
ALWAYS_ROWS = ("scheduled tasks (titles and prompts)", "running units and queued briefs (steer or amend)")


def record(decision: str, reason: str, started: float, session: str = "", trigger: str = "") -> None:
    """Write one hook invocation line; a logging failure never changes the gate exit code."""
    try:
        spec = importlib.util.spec_from_file_location("hook_log", HOOK_LOG_PATH)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.log_invocation(
            HOOK_NAME, trigger, decision, reason, session=session or None,
            duration_ms=round((time.monotonic() - started) * 1000))
    except Exception:
        pass


def load_corpus() -> dict[Path, list[str]]:
    """Read every surface file once as lowercase lines."""
    corpus: dict[Path, list[str]] = {}
    for _, files in SURFACES:
        for path in files:
            if path.is_file():
                corpus[path] = path.read_text(errors="replace").splitlines()
    return corpus


def keywords(prompt: str, corpus: dict[Path, list[str]], limit: int = 10) -> list[str]:
    """Pick the distinctive words of a prompt: not generic, not stop words, rare ones first."""
    token = re.compile(r"[A-Za-z][A-Za-z-]{5,}")
    seen = {word: 1 for word in token.findall(prompt.lower()) if word not in STOP_WORDS}
    blob = token.findall("\n".join(line.lower() for lines in corpus.values() for line in lines))
    total = max(1, len(blob))
    freq = {word: blob.count(word) for word in seen}
    kept = [word for word in seen if 1 <= freq[word] <= max(2, int(0.02 * total))]
    return sorted(kept, key=lambda word: (freq[word], -len(word), word))[:limit]


def scan(files: tuple[Path, ...], words: list[str], corpus: dict[Path, list[str]]) -> tuple[int, str, list[str]]:
    """Return hit count, one sample line and the file names with lines that match two words."""
    hits, sample, names = 0, "", []
    for path in files:
        count = 0
        for line in corpus.get(path, []):
            if sum(1 for word in words if word in line.lower()) < 2:
                continue
            count += 1
            sample = sample or f"{path.name}: {line.strip()[:120]}".replace("|", "/")
        if count:
            names.append(path.name)
        hits += count
    return hits, sample, names


def _session_token(session: str) -> str:
    """Sanitize a session id to the 24-character token used in worksheet names."""
    return re.sub(r"[^A-Za-z0-9.-]+", "-", session).strip("-")[:24] or "nosession"


def _rows_sha(names: list[str]) -> str:
    """Return the SHA-256 of the surface names recorded when the sheet opened."""
    return hashlib.sha256("\n".join(names).encode()).hexdigest()


def _header_has(text: str, prefixes: tuple[str, ...]) -> bool:
    """Return True when a pre-table header line starts with one of ``prefixes``."""
    header = text.split("\n|", 1)[0]
    return any(line.startswith(prefixes) for line in header.splitlines())


def _exclusive_worksheet(session: str) -> Path:
    """Create an empty worksheet path that no other session can share (O_EXCL plus a unique suffix)."""
    stamp, token = time.strftime("%Y%m%d-%H%M%S"), _session_token(session)
    WORKSHEETS.mkdir(parents=True, exist_ok=True)
    for _ in range(8):
        path = WORKSHEETS / f"{stamp}_{token}_{uuid.uuid4().hex[:8]}_intake-worksheet.md"
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        except FileExistsError:
            continue
        os.close(fd)
        return path
    raise OSError("could not create a unique intake worksheet")


def open_worksheet(prompt: str, session: str = "") -> tuple[str, int]:
    """Write the worksheet for one prompt of one session and return its path and row count."""
    corpus, rows, names = load_corpus(), [], []
    words = keywords(prompt, corpus)
    for name, files in SURFACES:
        hits, sample, files_hit = scan(files, words, corpus)
        if hits:
            names.append(name)
            rows.append(f"| {name} | {hits} | {sample} | TODO | {', '.join(files_hit[:6])} |")
    rows.extend(f"| {name} | n/a | always reviewed | TODO | |" for name in ALWAYS_ROWS)
    names.extend(ALWAYS_ROWS)
    path = _exclusive_worksheet(session)
    head = [
        f"# Intake worksheet {time.strftime('%Y%m%d-%H%M%S')}", f"opened: {time.time():.6f}",
        f"session: {re.sub(r'[\r\n]+', ' ', session).strip()}", "gate_blocks: 0",
        f"rows_sha: {_rows_sha(names)}", f"keywords: {', '.join(words)}",
        f"request: {' '.join(prompt.split())[:300]}", "",
        "Decision: `edited` if a listed file changed; always-reviewed rows use `none: <reason>`.",
        "", "| Surface | Related lines | Sample | Decision | Files with related lines |", "|---|---:|---|---|---|",
    ]
    path.write_text("\n".join(head + rows) + "\n", encoding="utf-8")
    return str(path), len(rows)


def parse_rows(text: str) -> list[list[str]]:
    """Return the table rows (cells), including rows that omit the space after ``|``."""
    rows = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("|") and not stripped.startswith(("| Surface", "|---")):
            rows.append([cell.strip() for cell in stripped.strip("|").split("|")])
    return rows


def problems(path: Path) -> tuple[list[str], int]:
    """List the rows that are open, malformed, tampered, or claim an edit that did not happen."""
    text = path.read_text(encoding="utf-8", errors="replace")
    match, now, found = re.search(r"^opened: (\d+(?:\.\d+)?)\s*$", text, re.M), time.time(), []
    opened = float(match.group(1)) if match else None
    if opened is None:
        found.append("opened: header missing or unreadable")
    elif opened > now + CLOCK_MARGIN:
        found.append("opened: header is in the future")
    rows = parse_rows(text)
    stored = re.search(r"^rows_sha: ([0-9a-f]{64})\s*$", text, re.M)
    names = [cells[0] if cells else "row" for cells in rows]
    if not stored or stored.group(1) != _rows_sha(names):
        found.append("worksheet table does not match the opening fingerprint")
    surface_files = dict(SURFACES)
    for cells in rows:
        if len(cells) != 5:
            found.append(f"{cells[0] if cells else 'row'}: malformed row ({len(cells)} cells, expected 5)")
            continue
        name, decision, files = cells[0], cells[3], surface_files.get(cells[0], ())
        none_ok = decision.startswith("none:") and decision.split(":", 1)[1].strip().lower() not in NONE_PLACEHOLDERS
        if decision == "TODO" or not decision:
            found.append(f"{name}: no decision")
        elif decision == "edited" and opened is not None:
            if not files:
                found.append(f"{name}: use none: reason; this surface lists no files to prove an edit")
            elif not any(opened < item.stat().st_mtime <= now + CLOCK_MARGIN for item in files if item.is_file()):
                found.append(f"{name}: marked edited but no listed file changed")
        elif decision != "edited" and not none_ok:
            found.append(f"{name}: decision must be edited or none: reason")
    return found, len(rows)


def _write_atomic(path: Path, transform: Callable[[str], str]) -> None:
    """Replace ``path`` with ``transform(text)`` under the folder lock (temp file then os.replace)."""
    WORKSHEETS.mkdir(parents=True, exist_ok=True)
    staging = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    with (WORKSHEETS / LOCK_NAME).open("a+", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            staging.write_text(transform(path.read_text(encoding="utf-8", errors="replace")), encoding="utf-8")
            os.replace(staging, path)
        finally:
            staging.unlink(missing_ok=True)
            fcntl.flock(lock, fcntl.LOCK_UN)


def bump_blocks(path: Path) -> int | None:
    """Increase the stored block counter atomically; return None when the write failed."""
    holder = {"count": 1}

    def transform(text: str) -> str:
        match = re.search(r"^gate_blocks: (\d+)", text, re.M)
        holder["count"] = int(match.group(1)) + 1 if match else 1
        if match:
            return re.sub(r"^gate_blocks: \d+", f"gate_blocks: {holder['count']}", text, count=1, flags=re.M)
        return f"gate_blocks: {holder['count']}\n{text}"
    try:
        if not os.access(path, os.W_OK):
            return None
        _write_atomic(path, transform)
        return holder["count"]
    except (OSError, UnicodeError, ValueError):
        return None


def is_bypassed(path: Path) -> bool:
    """Return True when a header line records that MAX_BLOCKS already fired."""
    try:
        return _header_has(path.read_text(encoding="utf-8", errors="replace"), ("bypassed: yes", "GATE BYPASSED"))
    except OSError:
        return False


def mark_bypassed(path: Path) -> None:
    """Record bypass once in the header so later Stop events do not append more lines."""
    def transform(text: str) -> str:
        if _header_has(text, ("bypassed: yes", "GATE BYPASSED")):
            return text
        if re.search(r"^gate_blocks:", text, re.M):
            return re.sub(r"^gate_blocks:", "bypassed: yes\ngate_blocks:", text, count=1, flags=re.M)
        return "bypassed: yes\n" + text
    try:
        _write_atomic(path, transform)
    except (OSError, UnicodeError, ValueError):
        pass


def strip_citations(prompt: str) -> str:
    """Replace a citation block by the owner's comments and the quoted text, dropping its boilerplate."""
    block = re.search(r"<assistant_citations>.*?</assistant_citations>", prompt, re.S)
    if not block:
        return prompt
    body = block.group(0)
    return " ".join(
        re.findall(r'"comment": "(.*?)"', body)
        + re.findall(r'"text": "(.*?)",\s*"comment"', body, re.S)
        + [prompt.replace(body, " ")])


def run_open(event: dict, started: float) -> dict:
    """Handle the UserPromptSubmit event."""
    prompt, session = event.get("prompt"), str(event.get("session_id") or "")
    if not isinstance(prompt, str):
        record("error", "prompt is not a string; worksheet not opened", started, session, "UserPromptSubmit")
        return {}
    prompt = prompt[:MAX_PROMPT]
    if len(prompt) < MIN_PROMPT or prompt.startswith(SKIP_PREFIXES):
        record("skip", "prompt below intake threshold; no worksheet opened", started, session, "UserPromptSubmit")
        return {}
    if not session:
        record("skip", "no session id; worksheet not opened", started, session, "UserPromptSubmit")
        return {}
    try:
        path, rows = open_worksheet(strip_citations(prompt), session)
    except OSError as exc:
        record("error", f"could not write intake worksheet: {exc}", started, session, "UserPromptSubmit")
        return {}
    record("allow", f"intake worksheet opened with {rows} surface rows ({Path(path).name})", started, session, "UserPromptSubmit")
    extra = f"INTAKE WORKSHEET opened: {path}. Close every row this turn: `edited` only when a listed file changed after opening; always-reviewed rows (no listed files) must use `none: <reason>`. A Stop gate blocks while any row is TODO or claims an edit that did not happen. Partial registration is not allowed: the full plan is analysed and every related part is edited."
    return {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": extra}}


def worksheet_session(path: Path) -> str:
    """Return the session id from the header, or from the filename when the header is gone."""
    try:
        match = re.search(r"^session: (\S+)", path.read_text(encoding="utf-8", errors="replace"), re.M)
        if match:
            return match.group(1)
    except OSError:
        pass
    parts = path.name.removesuffix("_intake-worksheet.md").split("_")
    return parts[1] if len(parts) >= 3 else ""


def owned_worksheets(session: str) -> list[Path]:
    """Return this session's worksheets. Foreign sheets never block and expire after MAX_SHEET_AGE."""
    if not session or not WORKSHEETS.is_dir():
        return []
    found: list[Path] = []
    now, token = time.time(), _session_token(session)
    for path in sorted(WORKSHEETS.glob("*_intake-worksheet.md"), reverse=True):
        try:
            mtime = path.stat().st_mtime
        except OSError:
            continue
        parts = path.name.removesuffix("_intake-worksheet.md").split("_")
        file_token = parts[1] if len(parts) >= 3 else ""
        age = max(0.0, now - mtime)
        if file_token != token and (age > MAX_SHEET_AGE or mtime > now + CLOCK_MARGIN):
            continue
        owner = worksheet_session(path)
        if owner == session or owner == token:
            found.append(path)
    return found


def run_stop(event: dict, started: float) -> dict:
    """Handle the Stop event: block the session that owns an open worksheet, a few times at most."""
    session = str(event.get("session_id") or "")
    if not WORKSHEETS.is_dir():
        record("skip", "no intake worksheets folder; nothing to check", started, session, "Stop")
        return {}
    sheets, rows_checked = owned_worksheets(session), 0
    for path in sheets:
        if is_bypassed(path):
            continue
        try:
            found, n_rows = problems(path)
        except (OSError, ValueError, IndexError, TypeError, UnicodeError) as exc:
            found, n_rows = [f"{path.name}: unreadable worksheet ({exc})"], 0
        rows_checked += n_rows
        if not found:
            continue
        count = bump_blocks(path)
        if count is None:
            reason = f"Intake worksheet {path} could not persist the block counter; stop blocked (fail closed). Close the worksheet or restore write access; after {MAX_BLOCKS} persisted blocks the bypass stays."
            record("deny", reason, started, session, "Stop")
            return {"decision": "block", "reason": reason}
        if count > MAX_BLOCKS:
            mark_bypassed(path)
            record("skip", f"worksheet {path.name} bypassed after {MAX_BLOCKS} blocks; rows left open", started, session, "Stop")
            continue
        reason = f"Intake worksheet {path} is not closed ({len(found)} open rows): " + "; ".join(found[:8])
        record("deny", reason, started, session, "Stop")
        return {"decision": "block", "reason": reason}
    record("allow", f"no open intake rows across {len(sheets)} session worksheets ({rows_checked} rows checked; foreign expire after {MAX_SHEET_AGE}s)", started, session, "Stop")
    return {}


def main() -> int:
    """Read the hook event from stdin and print the JSON answer. Always exits 0."""
    started, mode = time.monotonic(), sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        event = json.loads(sys.stdin.read(MAX_STDIN))
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError, MemoryError, ValueError):
        return 0
    if not isinstance(event, dict):
        record("error", "malformed hook event; not an object", started, trigger=mode or "unknown")
        return 0
    if mode not in ("open", "stop"):
        record("error", f"unknown intake gate mode {mode!r}", started, trigger=mode or "unknown")
        return 0
    answer = run_open(event, started) if mode == "open" else run_stop(event, started)
    if answer:
        sys.stdout.write(json.dumps(answer))
    return 0


if __name__ == "__main__":
    sys.exit(main())
