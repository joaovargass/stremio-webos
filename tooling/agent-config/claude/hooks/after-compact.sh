#!/bin/sh
# SessionStart hook (matcher "compact"): stdout is added to the context of the session that continues after a compaction.
ROOT="/Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv"
DOCS="$ROOT/tmp/stremio-webos25"
cat <<TXTEND
IF YOU ARE A DELEGATED UNIT (your task brief names a chunk, repair, research or implementation unit): ignore everything below, do not re-read the project files, and continue your own task from your notes. Only the top-level orchestrator session follows the rest.
AFTER COMPACTION, STREMIO WEBOS PROJECT. Do this before anything else, without asking the user to repeat anything:
1. Re-read in full: $DOCS/INDEX.md, $DOCS/HANDOFF_PROMPT.md, $DOCS/REQUESTS.md (current requests and standing rules; $DOCS/briefs/requests-raw/REQUESTS_RAW.md only if a detail is missing), $DOCS/briefs/r395_order_of_work.md (the only queue), $DOCS/BACKLOG.md (sections Q and R), the last 3 entries of $DOCS/tracking.md, $DOCS/REQUIREMENTS.md sections 19 and later, the research notes in $DOCS/research/, the project rules $ROOT/AGENTS.md and the repo guide $ROOT/stremio-webos/CLAUDE.md.
2. Then continue the work in progress named in the last tracking entry and the open items in BACKLOG.md. Do not stop at a summary.
Standing rules (they apply to every item; the full rules are in $ROOT/AGENTS.md):
- Before each new thing, ask whether a trusted free library or tool already does it. Research scales with complexity: at least 10 reads per decision, up to 100 for the most complex. The main chat only orchestrates and never fetches pages: volume goes to T3 delegate_task workers (Luna or Haiku), at most 3 paid implementation units at a time (free read-only units have their own pool of up to 3). Decide from the research, cite it, then build one unit at a time.
- The user prefers higher video quality over waiting. Never trade quality for a faster start.
- Everything must work on the TV alone; the Mac only adds speed.
- TV tests: open the session with node tools/tv-session/tv_session.mjs <port> begin and close it with node tools/tv-session/tv_session.mjs <port> end. They save and restore the exact route, title, millisecond position and play/pause state, manage the TV control frame and remove the test HUD. Use the title the viewer is watching, read from the TV. Never force play or pause.
- Judge work with the 50-parameter gate ($DOCS/harness/gate.cjs) and $DOCS/rubric/TEMPLATE.json: executable acceptance criteria, an end-to-end run on the TV with logged output, no test edits to pass, a clean committed state and an independent check. The agent that wrote the code may mark Done; only a script marks Verified; only the user marks Accepted.
- Commits: Conventional Commits, title only, atomic, no agent attribution. Never push without the user's explicit authorization.
- Reply in the user's language, brief, commands in their own bash block.
TXTEND
