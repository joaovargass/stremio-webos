"""Check that every provider carries the live provider-agnostic standing context.

Deterministic checks only: the files each provider reads are compared with what the
renderer produces, and each hook command is executed once. Live model triggers are
run separately and recorded in PROVIDER_PARITY.md.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # noqa: E402

_HOOKS_DIR = Path(__file__).resolve().parent
TEST_MODE = os.environ.get("SYNC_AGENT_CONFIG_TEST") == "1"
_PROJECT: Path | None = None


def hooks_dir() -> Path:
    """Return the agent-hooks directory (test copies live under the synthetic project)."""
    if TEST_MODE:
        return get_project() / "tmp" / "stremio-webos25" / "tools" / "agent-hooks"
    return _HOOKS_DIR


def get_project() -> Path:
    """Resolve the lg-tv project root or exit with a clear message."""
    global _PROJECT
    if _PROJECT is not None:
        return _PROJECT
    if TEST_MODE:
        root = Path(os.environ["SYNC_AGENT_CONFIG_PROJECT_ROOT"]).resolve()
        tmp_root = Path(tempfile.gettempdir()).resolve()
        if not root.is_relative_to(tmp_root):
            raise SystemExit(f"test project root must be under {tmp_root}")
        _PROJECT = root
        return _PROJECT
    for parent in (_HOOKS_DIR, *_HOOKS_DIR.parents):
        if (parent / "AGENTS.md").is_file() and (parent / "tmp" / "stremio-webos25").is_dir():
            _PROJECT = parent
            return _PROJECT
    raise SystemExit("could not find project root (need AGENTS.md and tmp/stremio-webos25)")


RENDERER = hooks_dir() / "emit_standing_context.py"
CANONICAL = hooks_dir() / "provider-agnostic-standing-context.md"
USER_PATH_PATTERNS = ("/Users/", "/home/", "\\Users\\")
_EMIT = None
MARKER_PATTERN = re.compile(r"^[0-9]+\. .+?:", re.MULTILINE)


def emit_module():
    """Load the renderer module so marker strings and the byte cap stay in one place."""
    global _EMIT
    if _EMIT is not None:
        return _EMIT
    spec = importlib.util.spec_from_file_location(
        "emit_standing_context", hooks_dir() / "emit_standing_context.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _EMIT = module
    return module


def agents_path() -> Path:
    """Return the root AGENTS.md of the project under check."""
    return get_project() / "AGENTS.md"


@dataclass
class Result:
    """One check outcome."""

    name: str
    status: str
    detail: str


def canonical_text() -> str:
    """Return the canonical standing-context text."""
    return CANONICAL.read_text(encoding="utf-8") if CANONICAL.is_file() else ""


def extract_markers(text: str) -> tuple[str, ...]:
    """Return numbered rule headings extracted from canonical text."""
    return tuple(MARKER_PATTERN.findall(text))


def render(provider: str) -> str:
    """Return the renderer output for one provider."""
    run = subprocess.run(
        [sys.executable, "-B", "-I", str(RENDERER), "--provider", provider],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if run.returncode:
        raise subprocess.CalledProcessError(run.returncode, run.args, run.stdout, run.stderr)
    return run.stdout


def missing_markers(text: str, markers: tuple[str, ...]) -> list[str]:
    """List the standing-context markers absent from a text."""
    return [marker for marker in markers if marker not in text]


def check_renderer() -> list[Result]:
    """Every provider rendering carries every marker."""
    markers = extract_markers(canonical_text())
    if not markers:
        return [Result("canonical standing-context markers", "FAIL", "no numbered rule markers extracted")]
    results = []
    for provider in ("claude", "codex", "opencode", "cursor-rule", "agents-block"):
        absent = missing_markers(render(provider), markers)
        status = "PASS" if not absent else "FAIL"
        results.append(Result(f"renderer {provider}", status, ", ".join(absent) or "all markers"))
    return results


def check_canonical_privacy() -> Result:
    """The canonical text holds no absolute personal path."""
    text = canonical_text()
    leaked = [pattern for pattern in USER_PATH_PATTERNS if pattern in text]
    status = "PASS" if not leaked else "FAIL"
    return Result("canonical text has no absolute user path", status, f"{len(text)} bytes")


def check_agents_size() -> Result:
    """The root AGENTS.md stays under the project-doc byte limit."""
    text = agents_path().read_text(encoding="utf-8")
    size = len(text.encode("utf-8"))
    cap = emit_module().INSTRUCTION_FILE_CAP
    size_ok = size <= cap
    begin = emit_module().BEGIN
    end = emit_module().END
    actual = text.split(begin, 1)[1].split(end, 1)[0] if begin in text and end in text else ""
    same = actual == f"\n{render('agents-block')}"
    status = "PASS" if same and size_ok else "FAIL"
    return Result("root AGENTS.md generated block equals renderer", status, f"{size} bytes, limit {cap}")


def expand_hook_command(command: str) -> str:
    """Expand project variables in a hook command line."""
    return command.replace("$CLAUDE_PROJECT_DIR", str(get_project()))


def run_hook_command(command: str) -> str:
    """Run a hook command line and return its stdout."""
    run = subprocess.run(
        shlex.split(expand_hook_command(command)),
        input="",
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    return run.stdout


def resolve_hook_command(command: str) -> Path | None:
    """Resolve a hook command to its executable path."""
    expanded = expand_hook_command(command)
    parts = shlex.split(expanded)
    if not parts:
        return None
    return Path(parts[0]).resolve()


def _entry_has_hook(entry: object, target: Path) -> bool:
    """Return True when one settings entry lists a command that resolves to target."""
    if not isinstance(entry, dict):
        return False
    hooks = entry.get("hooks", [])
    if not isinstance(hooks, list):
        return False
    for item in hooks:
        if not isinstance(item, dict):
            continue
        command = item.get("command")
        if not isinstance(command, str) or not command.strip():
            continue
        if resolve_hook_command(command) == target:
            return True
    return False


def hook_command_registered(entries: object, hook: Path) -> bool:
    """Return True when a hook command resolves to the expected script path."""
    if not isinstance(entries, list):
        return False
    target = hook.resolve()
    return any(_entry_has_hook(entry, target) for entry in entries)


def _event_hooks(settings: object, event: str) -> list:
    """Return the hook entries for one event, or an empty list when the shape is wrong."""
    if not isinstance(settings, dict):
        return []
    hooks = settings.get("hooks")
    if not isinstance(hooks, dict):
        return []
    entries = hooks.get(event, [])
    return entries if isinstance(entries, list) else []


def check_claude() -> list[Result]:
    """The Claude Code project hook is registered, executable and renders the same text."""
    project = get_project()
    hook = project / ".claude" / "hooks" / "prompt-research.sh"
    settings = json.loads((project / ".claude" / "settings.json").read_text(encoding="utf-8"))
    entries = _event_hooks(settings, "UserPromptSubmit")
    registered = hook_command_registered(entries, hook)
    executable = hook.is_file() and hook.stat().st_mode & 0o111 != 0
    same = run_hook_command(shlex.quote(str(hook))) == render("claude")
    return [
        Result("claude hook registered in project settings", "PASS" if registered else "FAIL", str(hook)),
        Result("claude hook executable", "PASS" if executable else "FAIL", str(hook)),
        Result("claude hook output equals renderer", "PASS" if same else "FAIL", "claude"),
    ]


def check_codex() -> list[Result]:
    """The Codex project hook file is valid and its command renders the same text."""
    config = json.loads((get_project() / ".codex" / "hooks.json").read_text(encoding="utf-8"))
    entries = _event_hooks(config, "UserPromptSubmit")
    commands = [
        hook["command"]
        for entry in entries
        if isinstance(entry, dict)
        for hook in entry.get("hooks", [])
        if isinstance(hook, dict) and "command" in hook
    ]
    if not commands:
        return [Result("codex UserPromptSubmit hook", "FAIL", "no command")]
    same = run_hook_command(commands[0]) == render("codex")
    return [Result("codex hook output equals renderer", "PASS" if same else "FAIL", commands[0][:80])]


def check_cursor() -> Result:
    """The Cursor rule file equals the generated rule."""
    rule = get_project() / ".cursor" / "rules" / "lg-tv-standing-context.mdc"
    same = rule.is_file() and rule.read_text(encoding="utf-8") == render("cursor-rule")
    return Result("cursor rule equals renderer", "PASS" if same else "FAIL", str(rule))


def check_opencode() -> list[Result]:
    """The opencode plugin loads the complete canonical standing context."""
    live = get_project() / ".opencode" / "plugins" / "lg-tv-guard" / "index.ts"
    # The plugin is split in modules: the loader may sit in any of them.
    text = "\n".join(part.read_text(encoding="utf-8") for part in sorted(live.parent.glob("*.ts")))
    reads = (
        'join(TOOLS, "tools/agent-hooks/provider-agnostic-standing-context.md")' in text
        and 'split("{DOCS}").join("tmp/stremio-webos25").trim()' in text
    )
    renderer_same = render("opencode").strip() == canonical_text().replace(
        "{DOCS}", str(hooks_dir().parents[1])
    ).strip()
    table = "const DELEGATE_MODELS" in text
    return [
        Result(
            "opencode plugin loads full canonical context",
            "PASS" if reads and renderer_same else "FAIL",
            str(live),
        ),
        Result("opencode plugin has no fixed delegate model table", "WARN" if table else "PASS", "DELEGATE_MODELS"),
    ]


def check_codex_trust() -> Result:
    """Every project hook of Codex is trusted; Codex silently skips the others."""
    # hooks/list of the app server reports the trust state without printing the user config.
    root = str(get_project())
    messages = [
        {"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "parity", "title": "parity", "version": "1"}}},
        {"method": "initialized"},
        {"id": 1, "method": "hooks/list", "params": {"cwds": [root]}},
    ]
    proc = subprocess.Popen(
        ["codex", "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, text=True, cwd=root,
    )
    watchdog = threading.Timer(40, proc.kill)
    watchdog.start()
    hooks: list[dict] = []
    try:
        for message in messages:
            proc.stdin.write(json.dumps(message) + "\n")
        proc.stdin.flush()
        for line in proc.stdout:
            reply = json.loads(line)
            if reply.get("id") == 1:
                hooks = [h for e in reply.get("result", {}).get("data", []) for h in e.get("hooks", [])]
                break
    finally:
        watchdog.cancel()
        proc.kill()
    mine = [h for h in hooks if str(get_project() / ".codex" / "hooks.json") in h.get("key", "")]
    stale = [h["key"].split("hooks.json:")[-1] for h in mine if h.get("trustStatus") != "trusted"]
    ok = bool(mine) and not stale
    detail = f"{len(mine)} hooks" if ok else ("no hooks listed" if not mine else "not trusted: " + ", ".join(stale))
    return Result("codex project hooks trusted", "PASS" if ok else "FAIL", detail)


def run_check(name: str, fn) -> list[Result]:
    """Run one check callable and convert failures into FAIL rows."""
    try:
        outcome = fn()
    except Exception as error:
        return [Result(name, "FAIL", f"{type(error).__name__}: {str(error)[:120]}")]
    if isinstance(outcome, list):
        return outcome
    return [outcome]


def main() -> int:
    """Run every check, print one line each and return 1 when a check fails."""
    results: list[Result] = []
    for name, fn in (
        ("renderer checks", check_renderer),
        ("canonical text has no absolute user path", check_canonical_privacy),
        ("root AGENTS.md generated block equals renderer", check_agents_size),
        ("claude provider", check_claude),
        ("codex provider", check_codex),
        ("codex project hooks trusted", check_codex_trust),
        ("cursor provider", check_cursor),
        ("opencode provider", check_opencode),
    ):
        results.extend(run_check(name, fn))
    for item in results:
        sys.stdout.write(f"{item.status} {item.name}: {item.detail}\n")
    counts = {s: sum(1 for r in results if r.status == s) for s in ("PASS", "WARN", "FAIL")}
    sys.stdout.write(f"TOTAL pass={counts['PASS']} warn={counts['WARN']} fail={counts['FAIL']}\n")
    return 1 if counts["FAIL"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
