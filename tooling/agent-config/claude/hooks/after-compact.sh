#!/bin/sh
# SessionStart hook (matchers compact, startup, resume, clear): stdout is added to the context of the orchestrator session that continues the project after a compaction, a new session or a switch of account.
ROOT="/Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv"
DOCS="$ROOT/tmp/stremio-webos25"
HOOK_LOG="$DOCS/tools/agent-hooks/hook_log.py"
STARTED_AT_MS=$(python3 -B -I -c 'import time; print(round(time.time() * 1000))')
cat <<TXTEND
IF YOU ARE A DELEGATED UNIT (your task brief names a chunk, repair, research or implementation unit): ignore the orchestrator resume list below, but RECONTEXTUALIZE first: re-read your brief (the first message of your thread), your notes file and the project rules in AGENTS.md, then continue your own task from your notes, never from the summary alone. Only the top-level orchestrator session follows the rest.
RESUME, STREMIO WEBOS PROJECT (new session, compaction or switch of account). Do this before anything else, without asking the user to repeat anything:
1. Re-read in full: $DOCS/INDEX.md, $DOCS/HANDOFF_PROMPT.md, $DOCS/REQUESTS.md (current requests and standing rules), $DOCS/harness/complaints/complaint-register.md (every owner complaint and the mechanism that enforces it), $DOCS/harness/creation-register.md and $DOCS/harness/registry/path-registry.tsv (what exists and its lifecycle), $DOCS/briefs/order-of-work.md (the only queue), $DOCS/harness/consolidation/PLAN_VIEW.md (the plan view, re-read at every tick, every 3 units and after compaction), $DOCS/BACKLOG.md, the last 12 entries of $DOCS/tracking.md, the project rules $ROOT/AGENTS.md and the repo guide $ROOT/stremio-webos/CLAUDE.md. The running units and the staged unit folders are in $DOCS/harness/consolidation/coverage-plan/assembler/p3-work/P4 (BRIEF.md and REPORT.md in each).
2. Then list the running delegated threads (t3_thread_list, includeSubagents), ping every running unit, and continue the work named in the last tracking entry. Do not stop at a summary.
3. This session may run on another Claude account than the one the project was started on: user-level hooks and memory notes of the first account may be missing. The project hooks in $ROOT/.claude (standing context, intake gate, creation warning) are the deterministic floor; the subagent caps (3 paid, 3 free, 6 audit), the git rules (main only by pull request with squash, no agent names in commits) and the deletion rule (Trash, no leftovers) still hold even if no hook enforces them.
Standing rules (they apply to every item; the full rules are in $ROOT/AGENTS.md):
- Before each new thing, ask whether a trusted free library or tool already does it. Research scales with complexity: at least 10 reads per decision, up to 100 for the most complex. The main chat only orchestrates and never fetches pages: volume goes to T3 delegate_task workers (never the active main chat provider instance, even after a switch; Luna on an eligible Codex account that is not that instance, Haiku on non-main Claude accounts), at most 3 paid units at a time (free read-only units have their own pool of up to 3). Decide from the research, cite it, then build one unit at a time.
- The user prefers higher video quality over waiting. Never trade quality for a faster start.
- Everything must work on the TV alone; the Mac only adds speed.
- TV tests: open the session with node tools/tv-session/tv_session.mjs <port> begin and close it with node tools/tv-session/tv_session.mjs <port> end. They save and restore the exact route, title, millisecond position and play/pause state, manage the TV control frame and remove the test HUD. Use the title the viewer is watching, read from the TV. Never force play or pause.
- Judge work with the 50-parameter gate ($DOCS/harness/gate.cjs) and $DOCS/rubric/TEMPLATE.json: executable acceptance criteria, an end-to-end run on the TV with logged output, no test edits to pass, a clean committed state and an independent check.
- Git is the orchestrator's responsibility with no per-action approval (R-105); Conventional Commits, title only, atomic, no agent or tool names; main changes only by pull request with squash.
- Every owner request is a full plan analysis (intake worksheet, Stop gate); an ambiguous new request is asked, a harness-denied action is raised as a permission question.
- Reply in the user's language (pt-BR), brief, commands in their own bash block.
TXTEND
python3 -B -I "$HOOK_LOG" --name after-compact --trigger SessionStart:compact \
    --decision allow --reason "re-grounding order injected" --started-at-ms "$STARTED_AT_MS"
