#!/usr/bin/env python3
"""Print local provider windows, free model pools, and live T3 child counts."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sqlite3
import sys
from pathlib import Path

_FALLBACK_PYTHON = "/opt/homebrew/bin/python3.15"
_MIN_PYTHON = (3, 11)


def _fallback_python() -> str:
    """Return a Python 3.11+ interpreter path from settings, else the documented Homebrew default."""
    settings = Path(__file__).resolve().parent / "settings.json"
    try:
        configured = json.loads(settings.read_text(encoding="utf-8")).get("fallbackPython")
    except (OSError, ValueError):
        configured = None
    if isinstance(configured, str) and os.path.isfile(configured):
        return configured
    if os.path.isfile(_FALLBACK_PYTHON):
        return _FALLBACK_PYTHON
    return ""


def _ensure_modern_python() -> None:
    """Re-run this script under the Homebrew Python when this one is older than 3.11."""
    if sys.version_info[:2] >= _MIN_PYTHON:
        return
    # The tool must never die with a feature traceback under the system 3.9 interpreter.
    fallback = _fallback_python()
    if not fallback:
        print("needs Python 3.11 or newer", file=sys.stderr)
        raise SystemExit(2)
    # Carry the no-bytecode and isolation flags over, so the re-exec behaves the same.
    flags = []
    if sys.flags.dont_write_bytecode:
        flags.append("-B")
    if sys.flags.isolated:
        flags.append("-I")
    if sys.flags.ignore_environment:
        flags.append("-E")
    os.execv(fallback, [fallback, *flags, sys.argv[0], *sys.argv[1:]])


_ensure_modern_python()

sys.path.insert(0, str(Path(__file__).resolve().parent))

from limits_probes import load_probes, probe_all, record_probe  # noqa: E402
from limits_providers import (  # noqa: E402
    blocked_provider,
    claude_usage,
    find_codex_entry,
    free_models,
    glm_usage,
    load_config,
    local_usage,
    opencode_go_usage,
    parse_datetime,
)
from limits_render import lanes_line, live_counts, markdown, summary_line, update_snapshot  # noqa: E402
from limits_selftest import selftest  # noqa: E402


def make_data(config: dict, thread_id: str) -> dict:
    """Collect current read-only source values."""
    now = dt.datetime.now(dt.UTC)
    return {
        "updated_at": now.astimezone().isoformat(timespec="minutes"),
        "codex": find_codex_entry(Path(config["codexSessionsPath"]), now),
        "claude": {
            name: claude_usage(config, command)
            for name, command in config["claudeAccounts"].items()
        },
        "claude_commands": config["claudeAccounts"],
        "free_models": free_models(config),
        "opencode_local_usage": local_usage(config),
        "opencode_go_usage": opencode_go_usage(config),
        "cursor_usage": blocked_provider(config, "cursor"),
        "glm_usage": glm_usage(),
        "probes": load_probes(config, now),
        "probe_freshness_hours": config["probeFreshnessHours"],
        "live": live_counts(config, thread_id, now),
    }


def main() -> int:
    """Run one requested output mode."""
    parser = argparse.ArgumentParser(description=__doc__)
    args = _parse_args(parser)
    try:
        return _run_mode(parser, args)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError) as exc:
        print(f"limits snapshot: {exc}", file=sys.stderr)
        return 1


def _parse_args(parser: argparse.ArgumentParser) -> argparse.Namespace:
    modes = parser.add_mutually_exclusive_group()
    for mode in ("json", "md", "line", "write", "probe", "lanes"):
        modes.add_argument(f"--{mode}", action="store_true")
    modes.add_argument("--selftest", action="store_true")
    parser.add_argument("--record-probe", nargs=3, metavar=("ROUTE", "MODEL", "STATUS"))
    parser.add_argument("--reason", default="")
    parser.add_argument("--probed-at", help="Local timestamp for a recorded T3 result")
    parser.add_argument("--thread-id", help="Override the configured orchestrator thread id")
    return parser.parse_args()


def _run_mode(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    config = load_config()
    if args.selftest:
        return selftest()
    thread_id = args.thread_id or os.environ.get("T3_ORCHESTRATOR_THREAD_ID")
    if args.record_probe:
        route, model, status = args.record_probe
        if status not in {"ok", "failed", "limit-hit"}:
            parser.error("--record-probe STATUS must be ok, failed or limit-hit")
        if args.probed_at and parse_datetime(args.probed_at) is None:
            parser.error("invalid --probed-at timestamp")
        record_probe(config, route, model, status, args.reason, args.probed_at)
        return 0
    if not any((args.json, args.md, args.line, args.write, args.probe, args.lanes)):
        parser.error("select an output mode or --selftest")
    if args.lanes:
        live = live_counts(
            config, thread_id or config["orchestratorThreadId"], dt.datetime.now(dt.UTC)
        )
        print(lanes_line(live))
        return 0
    return _render_mode(config, args, thread_id)


def _render_mode(config: dict, args: argparse.Namespace, thread_id: str | None) -> int:
    if args.probe:
        probe_all(config)
    data = make_data(config, thread_id or config["orchestratorThreadId"])
    if args.json:
        # `stamp` is an internal datetime used to order probe rows, not output data.
        for probe in data["probes"]:
            probe.pop("stamp", None)
        print(json.dumps(data, indent=2, ensure_ascii=False))
    elif args.md:
        print(markdown(data))
    elif args.line:
        print(summary_line(data))
    else:
        update_snapshot(Path(config["snapshotPath"]), data)
        print(f"Updated: {config['snapshotPath']}")
        print(markdown(data))
    return 0


if __name__ == "__main__":
    sys.exit(main())
