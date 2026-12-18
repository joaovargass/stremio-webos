"""Check that every provider carries the live provider-agnostic standing context.

Deterministic checks only: the files each provider reads are compared with what the
renderer produces, and each hook command is executed once. Live model triggers are
run separately and recorded in PROVIDER_PARITY.md.
"""

from __future__ import annotations

import json
import shlex
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

HOOKS_DIR = Path(__file__).resolve().parent
PROJECT = next(
    parent
    for parent in (HOOKS_DIR, *HOOKS_DIR.parents)
    if (parent / "AGENTS.md").is_file() and (parent / "tmp" / "stremio-webos25").is_dir()
)
RENDERER = HOOKS_DIR / "emit_standing_context.py"
CANONICAL = HOOKS_DIR / "provider-agnostic-standing-context.md"
MARKERS = (
    "1. RESEARCH:",
    "INTAKE ORDER (R-452)",
    "NAMING (R-518)",
    "CREATION (R-523)",
    "UNIT DUTIES (R-524)",
    "REPEATED COMPLAINT (R-525)",
    "LIMITS AND LANES",
    "OWNED WORKSTREAMS (R-473)",
)
USER_PATH = "/Users/"
# Project-doc limit of the Codex loader: the root AGENTS.md is truncated beyond 32 KiB.
AGENTS_PATH = PROJECT / "AGENTS.md"
AGENTS_BYTE_LIMIT = 32768


@dataclass
class Result:
    """One check outcome."""

    name: str
    status: str
    detail: str


def render(provider: str) -> str:
    """Return the renderer output for one provider."""
    run = subprocess.run(
        [sys.executable, "-B", "-I", str(RENDERER), "--provider", provider],
        capture_output=True,
        text=True,
        check=True,
    )
    return run.stdout


def missing_markers(text: str) -> list[str]:
    """List the standing-context markers absent from a text."""
    return [marker for marker in MARKERS if marker not in text]


def check_renderer() -> list[Result]:
    """Every provider rendering carries every marker."""
    results = []
    for provider in ("claude", "codex", "opencode", "cursor-rule", "agents-block"):
        absent = missing_markers(render(provider))
        status = "PASS" if not absent else "FAIL"
        results.append(Result(f"renderer {provider}", status, ", ".join(absent) or "all markers"))
    return results


def check_canonical_privacy() -> Result:
    """The canonical text holds no absolute personal path."""
    text = CANONICAL.read_text(encoding="utf-8")
    status = "PASS" if USER_PATH not in text else "FAIL"
    return Result("canonical text has no absolute user path", status, f"{len(text)} bytes")


def check_agents_size() -> Result:
    """The root AGENTS.md stays under the project-doc byte limit."""
    size = AGENTS_PATH.stat().st_size
    status = "PASS" if size < AGENTS_BYTE_LIMIT else "FAIL"
    return Result("root AGENTS.md under 32 KiB", status, f"{size} bytes, limit {AGENTS_BYTE_LIMIT}")


def run_hook_command(command: str) -> str:
    """Run a hook command line and return its stdout."""
    run = subprocess.run(shlex.split(command), capture_output=True, text=True, check=True)
    return run.stdout


def check_claude() -> list[Result]:
    """The Claude Code project hook is registered, executable and renders the same text."""
    hook = PROJECT / ".claude" / "hooks" / "prompt-research.sh"
    settings = json.loads((PROJECT / ".claude" / "settings.json").read_text(encoding="utf-8"))
    entries = settings.get("hooks", {}).get("UserPromptSubmit", [])
    registered = "prompt-research.sh" in json.dumps(entries)
    executable = hook.is_file() and hook.stat().st_mode & 0o111 != 0
    same = run_hook_command(shlex.quote(str(hook))) == render("claude")
    return [
        Result("claude hook registered in project settings", "PASS" if registered else "FAIL", str(hook)),
        Result("claude hook executable", "PASS" if executable else "FAIL", str(hook)),
        Result("claude hook output equals renderer", "PASS" if same else "FAIL", "claude"),
    ]


def check_codex() -> list[Result]:
    """The Codex project hook file is valid and its command renders the same text."""
    config = json.loads((PROJECT / ".codex" / "hooks.json").read_text(encoding="utf-8"))
    entries = config.get("hooks", {}).get("UserPromptSubmit", [])
    commands = [h["command"] for e in entries for h in e.get("hooks", []) if "command" in h]
    if not commands:
        return [Result("codex UserPromptSubmit hook", "FAIL", "no command")]
    same = run_hook_command(commands[0]) == render("codex")
    return [Result("codex hook output equals renderer", "PASS" if same else "FAIL", commands[0][:80])]


def check_cursor() -> Result:
    """The Cursor rule file equals the generated rule."""
    rule = PROJECT / ".cursor" / "rules" / "lg-tv-standing-context.mdc"
    same = rule.is_file() and rule.read_text(encoding="utf-8") == render("cursor-rule")
    return Result("cursor rule equals renderer", "PASS" if same else "FAIL", str(rule))


def check_opencode() -> list[Result]:
    """The opencode plugin reads the canonical text and carries no old gate text."""
    live = PROJECT / ".opencode" / "plugins" / "lg-tv-guard" / "index.ts"
    text = live.read_text(encoding="utf-8")
    reads = "provider-agnostic-standing-context.md" in text and 'join("tmp/stremio-webos25")' in text
    fixed = "REQUEST POLICY: every new user request" in text
    table = "const DELEGATE_MODELS" in text
    return [
        Result("opencode plugin reads the canonical text with a relative path", "PASS" if reads else "FAIL", str(live)),
        Result("opencode plugin has no old gate text", "PASS" if not fixed else "FAIL", "gate"),
        Result("opencode plugin has no fixed delegate model table", "WARN" if table else "PASS", "DELEGATE_MODELS"),
    ]


def main() -> int:
    """Run every check, print one line each and return 1 when a check fails."""
    results = check_renderer() + [check_canonical_privacy(), check_agents_size()]
    results += check_claude() + check_codex() + [check_cursor()] + check_opencode()
    for item in results:
        sys.stdout.write(f"{item.status} {item.name}: {item.detail}\n")
    counts = {s: sum(1 for r in results if r.status == s) for s in ("PASS", "WARN", "FAIL")}
    sys.stdout.write(f"TOTAL pass={counts['PASS']} warn={counts['WARN']} fail={counts['FAIL']}\n")
    return 1 if counts["FAIL"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
