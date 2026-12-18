"""Deterministic intake gate: every owner request opens a full-plan worksheet that must be closed.

Claude Code hooks:
    UserPromptSubmit -> ``intake_gate.py open``  reads the hook JSON from stdin, scans every
    surface that can relate to the request (requests, plan rows, tasks, briefs, instruction
    files, agent configuration, memory, registers) and writes a worksheet with one row per
    surface that has related text.
    Stop             -> ``intake_gate.py stop``  blocks the end of the turn while a worksheet has
    a row that is still TODO or marked ``edited`` without a newer modification of its files.

Decision cell values: ``edited`` (a listed file changed after the worksheet opened) or
``none: <reason>``. Always exits 0; the answer is a JSON object on stdout.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
import time
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[4]
TMP = PROJECT / "tmp" / "stremio-webos25"
PLAN = TMP / "harness" / "consolidation" / "MASTER"
MEMORY = Path.home() / ".claude" / "projects" / "-Users-indicium-tech-Desktop-Agents-General-10-2026-lg-tv" / "memory"
WORKSHEETS = TMP / "harness" / "intake"
SURFACES: tuple[tuple[str, tuple[Path, ...], str], ...] = (
    ("owner requests", (TMP / "REQUESTS.md",), ""),
    ("plan requirement rows", (PLAN / "REQUIREMENTS.tsv", PLAN / "R_NUMBER_REGISTER.tsv"), ""),
    ("plan tasks", (PLAN / "TASKS.json",), ""),
    ("plan documents", tuple(sorted(PLAN.glob("*.md"))), ""),
    ("briefs", tuple(sorted((TMP / "briefs").glob("*.md"))), ""),
    ("instruction files", (PROJECT / "AGENTS.md", PROJECT / "stremio-webos" / "CLAUDE.md"), ""),
    ("agent configuration catalogue", tuple(sorted((PLAN.parent / "agent-config").glob("*.md"))), ""),
    ("provider parity and standing context", tuple(sorted((TMP / "tools" / "agent-hooks").glob("*.md"))), ""),
    ("memory notes", tuple(sorted(MEMORY.glob("*.md"))), ""),
    ("registers", (TMP / "harness" / "complaints" / "complaint-register.md", TMP / "harness" / "creation-register.md"), ""),
)
ALWAYS_ROWS = (
    ("scheduled tasks (titles and prompts)", ""),
    ("running units and queued briefs (steer or amend)", ""),
)
STOP_WORDS = set(
    "about above after again also because before being between could does doing during each "
    "from have here into just like make more most must need never only other over same should "
    "some such than that their them then there these they this those through under very want "
    "were what when where which while will with would your para como isso esse essa esta este "
    "mais muito quando onde porque pelo pela pelos sobre ainda assim fazer fiz fica ficar tudo "
    "todas todos tambem ja nao sim voce voces ele ela eles elas meu minha seu sua isto aqui ali "
    "literally everything inside planned coding really actually something anything nothing "
    "whatever always entire whole full".split()
)
MIN_PROMPT = 40
SKIP_PREFIXES = (
    "[T3 Code:",
    "Delegated task node:",
    "<task-notification>",
    "[SYSTEM NOTIFICATION",
    "<t3_code_orchestration_instructions>",
)
MAX_BLOCKS = 3

HOOK_LOG_PATH = Path(__file__).resolve().parents[2] / "tools" / "agent-hooks" / "hook_log.py"
HOOK_NAME = "intake-gate"


def record(decision: str, reason: str, started: float, session: str = "", trigger: str = "") -> None:
    """Write one hook invocation line like every other hook; a logging failure never changes the gate exit code."""
    try:
        spec = importlib.util.spec_from_file_location("hook_log", HOOK_LOG_PATH)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.log_invocation(
            HOOK_NAME,
            trigger,
            decision,
            reason,
            duration_ms=round((time.monotonic() - started) * 1000),
            session=session or None,
        )
    except Exception:
        pass


def load_corpus() -> dict[Path, list[str]]:
    """Read every surface file once as lowercase lines."""
    corpus: dict[Path, list[str]] = {}
    for _, files, _ in SURFACES:
        for path in files:
            if path.is_file():
                corpus[path] = path.read_text(errors="replace").splitlines()
    return corpus


def keywords(prompt: str, corpus: dict[Path, list[str]], limit: int = 10) -> list[str]:
    """Pick the distinctive words of a prompt: not generic, not stop words, rare ones first."""
    seen: dict[str, int] = {}
    for word in re.findall(r"[A-Za-z][A-Za-z-]{5,}", prompt.lower()):
        if word not in STOP_WORDS:
            seen[word] = seen.get(word, 0) + 1
    text = "\n".join(line.lower() for lines in corpus.values() for line in lines)
    total = max(1, text.count("\n"))
    # A word on more than 2 percent of all lines is generic in this project and is dropped
    freq = {word: text.count(word) for word in seen}
    kept = [word for word in seen if 2 <= freq[word] <= 0.02 * total]
    return sorted(kept, key=lambda w: (freq[w], -len(w), w))[:limit]


def scan(files: tuple[Path, ...], words: list[str], corpus: dict[Path, list[str]]) -> tuple[int, str, list[str]]:
    """Return hit count, one sample line and the file names with lines that match two words."""
    hits = 0
    sample = ""
    names = []
    for path in files:
        count = 0
        for line in corpus.get(path, []):
            low = line.lower()
            if sum(1 for word in words if word in low) >= 2:
                count += 1
                if not sample:
                    sample = f"{path.name}: {line.strip()[:120]}".replace("|", "/")
        if count:
            names.append(path.name)
        hits += count
    return hits, sample, names


def open_worksheet(prompt: str, session: str = "") -> str:
    """Write the worksheet for one prompt of one session and return its path."""
    corpus = load_corpus()
    words = keywords(prompt, corpus)
    rows = []
    for name, files, _ in SURFACES:
        hits, sample, names = scan(files, words, corpus)
        if hits:
            rows.append(f"| {name} | {hits} | {sample} | TODO | {', '.join(names[:6])} |")
    for name, _ in ALWAYS_ROWS:
        rows.append(f"| {name} | n/a | always reviewed | TODO | |")
    stamp = time.strftime("%Y%m%d-%H%M%S")
    WORKSHEETS.mkdir(parents=True, exist_ok=True)
    path = WORKSHEETS / f"{stamp}_intake-worksheet.md"
    head = [
        f"# Intake worksheet {stamp}",
        f"opened: {time.time():.0f}",
        f"session: {session}",
        "gate_blocks: 0",
        f"keywords: {', '.join(words)}",
        f"request: {' '.join(prompt.split())[:300]}",
        "",
        "Decision per surface: `edited` (a listed file changed after opening) or `none: <reason>`.",
        "",
        "| Surface | Related lines | Sample | Decision | Files with related lines |",
        "|---|---:|---|---|---|",
    ]
    path.write_text("\n".join(head + rows) + "\n", encoding="utf-8")
    return str(path)


def parse_rows(path: Path) -> list[list[str]]:
    """Return the table rows (cells) of a worksheet."""
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("| ") and not line.startswith(("| Surface", "|---")):
            rows.append([cell.strip() for cell in line.strip("|").split("|")])
    return rows


def open_time(path: Path) -> float:
    """Return the opening timestamp stored in the worksheet header."""
    match = re.search(r"^opened: (\d+)", path.read_text(encoding="utf-8"), re.M)
    return float(match.group(1)) if match else 0.0


def problems(path: Path) -> list[str]:
    """List the rows of a worksheet that are open or claim an edit that did not happen."""
    opened = open_time(path)
    found = []
    surface_files = {name: files for name, files, _ in SURFACES}
    for cells in parse_rows(path):
        name, decision = cells[0], cells[3]
        files = surface_files.get(name, ())
        if decision == "TODO" or not decision:
            found.append(f"{name}: no decision")
        elif decision == "edited" and files and not any(f.stat().st_mtime > opened for f in files if f.is_file()):
            found.append(f"{name}: marked edited but no listed file changed")
        elif decision != "edited" and not decision.startswith("none:"):
            found.append(f"{name}: decision must be edited or none: reason")
    return found


def bump_blocks(path: Path) -> int:
    """Increase the stored block counter and return the new value."""
    text = path.read_text(encoding="utf-8")
    match = re.search(r"^gate_blocks: (\d+)", text, re.M)
    count = int(match.group(1)) + 1 if match else 1
    text = re.sub(r"^gate_blocks: \d+", f"gate_blocks: {count}", text, flags=re.M)
    path.write_text(text, encoding="utf-8")
    return count


def strip_citations(prompt: str) -> str:
    """Replace a citation block by the owner's comments and the quoted text, dropping its boilerplate."""
    block = re.search(r"<assistant_citations>.*?</assistant_citations>", prompt, re.S)
    if not block:
        return prompt
    body = block.group(0)
    comments = re.findall(r'"comment": "(.*?)"', body)
    quotes = re.findall(r'"text": "(.*?)",\s*"comment"', body, re.S)
    # The owner's own words come first because they carry the request
    rest = prompt.replace(body, " ")
    return " ".join(comments + quotes + [rest])


def run_open(event: dict, started: float) -> dict:
    """Handle the UserPromptSubmit event."""
    prompt = event.get("prompt", "")
    session = str(event.get("session_id", ""))
    if len(prompt) < MIN_PROMPT or prompt.startswith(SKIP_PREFIXES):
        record("skip", "prompt below intake threshold; no worksheet opened", started, session, "UserPromptSubmit")
        return {}
    path = open_worksheet(strip_citations(prompt), session)
    rows = len(parse_rows(Path(path)))
    record("allow", f"intake worksheet opened with {rows} surface rows ({Path(path).name})", started, session, "UserPromptSubmit")
    text = (
        f"INTAKE WORKSHEET opened: {path}. Every related surface listed there must be decided in "
        "this turn: edit it (decision `edited`) or write `none: <reason>`; a Stop gate blocks the "
        "end of the turn while any row is TODO or claims an edit that did not happen. Partial "
        "registration is not allowed: the full plan is analysed and every related part is edited."
    )
    return {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}


def worksheet_session(path: Path) -> str:
    """Return the session id that opened the worksheet, or an empty string."""
    for line in path.read_text(encoding="utf-8").splitlines()[:6]:
        if line.startswith("session: "):
            return line[len("session: "):].strip()
    return ""


def run_stop(event: dict, started: float) -> dict:
    """Handle the Stop event: block the session that owns an open worksheet, a few times at most."""
    session = str(event.get("session_id", ""))
    if not WORKSHEETS.is_dir():
        record("skip", "no intake worksheets folder; nothing to check", started, session, "Stop")
        return {}
    for path in sorted(WORKSHEETS.glob("*_intake-worksheet.md"), reverse=True)[:3]:
        found = problems(path)
        if not found:
            continue
        # A delegated unit runs in its own session and is never held by the orchestrator worksheet.
        owner = worksheet_session(path)
        if owner and session and owner != session:
            continue
        if bump_blocks(path) > MAX_BLOCKS:
            with path.open("a", encoding="utf-8") as handle:
                handle.write("\nGATE BYPASSED after repeated blocks; rows left open.\n")
            record("skip", f"worksheet {path.name} bypassed after {MAX_BLOCKS} blocks; rows left open", started, session, "Stop")
            continue
        reason = f"Intake worksheet {path} is not closed ({len(found)} open rows): " + "; ".join(found[:8])
        record("deny", reason, started, session, "Stop")
        return {"decision": "block", "reason": reason}
    newest = sorted(WORKSHEETS.glob("*_intake-worksheet.md"), reverse=True)[:3]
    total = sum(len(parse_rows(item)) for item in newest)
    record("allow", f"no open intake rows across the {len(newest)} newest worksheets ({total} rows checked)", started, session, "Stop")
    return {}


def main() -> int:
    """Read the hook event from stdin and print the JSON answer."""
    started = time.monotonic()
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        event = json.load(sys.stdin)
    except json.JSONDecodeError:
        return 0
    answer = run_open(event, started) if mode == "open" else run_stop(event, started) if mode == "stop" else {}
    if answer:
        sys.stdout.write(json.dumps(answer))
    return 0


if __name__ == "__main__":
    sys.exit(main())
