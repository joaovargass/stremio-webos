# lg-tv agent rules

These rules apply to every agent working in `lg-tv` (T3 Code project). Hooks repeat the parts that must be enforced.

Provider-agnostic duties are generated from `tmp/stremio-webos25/tools/agent-hooks/provider-agnostic-standing-context.md`; update the marked block below only through `emit_standing_context.py`.

## Delegation and models

- Delegate only through the T3 tools: `delegate_task`, `task_status`, `task_cancel`, `t3_thread_send`. The native `subagent` and `task` tools are forbidden; lg-tv-guard blocks them.
- The orchestrator (the active main chat; never a unit whose task starts `ROLE: delegated worker`) plans, delegates, checks evidence and manages git; it does not fetch web pages or implement code, workers do.
- Before each launch or relaunch, exclude the active main chat’s provider account across models, including after a switch. Use an explicit different account. Queue work if none is eligible.
- Prefer Luna on eligible Codex accounts. Balance Haiku across eligible Claude accounts. Keep `claudeAgent` (`claude-work`) reserved. Use eligible small models by score, limits and reset time. Keep two usable models in reserve.
- Subagent model classes (owner, 2026-12-17): only small and fast models take units: Luna-like (`gpt-5.6-luna`, `gpt-6-luna` on `codex`), Haiku-like (`claude-haiku-5-5`, `claude-haiku-4-5` on the non-main Claude accounts), flash-like (GLM `glm-5.3-flash`, T3 instance `acpRegistry_glm_agent`; never `glm-5.4` or another large GLM model) and Grok-like or Composer (Cursor `grok-4.6`, `composer-2.5` or the cheaper Auto mode, model id `default`). The classes are equivalent: pick the one with capacity (all count in the paid pool).
- Running units finish where they are.
- Limits: before every launch, read each account window (Codex: newest `rate_limits` entry in `~/.codex/sessions`; the Claude accounts; the `opencode` and `opencode-go` free pools; GLM and Cursor reset dates). Percentages are warning levels for choosing the next account (Codex 5-hour above 75% and 90%, weekly above 80%), never stop levels: units run to exhaustion when needed, resets staggered so all accounts are never exhausted at once.
- A running unit is never switched to another model or account. A unit stopped by a limit is closed at once (thread closed so it cannot return) after its state is read and what it started is cleaned; the work continues as a new unit on an account with capacity, briefed from the notes and the current plan.
- Free models (`opencode` and `opencode-go` ids ending in `-free`): up to 3 free units at once in their own pool outside the paid cap (owner order R-484), read-only volume work only, best model of the pool with quota first, one shared daily pool per route; a Luna or Haiku unit spot-checks their output before it feeds a decision. Free units run at the top reasoning option their model lists (`variant: max`, `high` for hy4, `thought_level: high` for GLM), read from `orchestrator_capabilities` at launch.
- Effort comes from a score: rate complexity, ambiguity, risk, verification cost and novelty from 1 to 5 each. Total 5-9: low. 10-14: medium. 15-19: high. 20-22: xhigh. 23-24: max. 25: max (Haiku 5.5: ultrathink).
- Every delegation records score, model, effort and account in `tracking.md`.
- Subagents never ask the owner routine questions. They ask the orchestrator, who decides from research, the project docs and the owner's standing authorizations. Only a question that destroys owner data or changes the product's meaning goes to the owner, written down and not asked mid-run.
- Before asking about a blocked issue, research it, test several alternatives, try an implementation, then ask only if that implementation also fails; continue safe work meanwhile.
- Before creating any agent, read the running list. Skip every unit already owned; never duplicate or overlap a running unit.
- Slots: at most 3 paid units run at once (Luna or Haiku), each disjoint and in its own worktree (`feature/*`) for implementation, or a small tooling task on `chore/*`. Free units run in a separate pool of up to 3, so 3 paid plus 3 free run at most, the second pool only with free-suitable work. Read-only audit units may run beyond the paid cap, up to 6. Keep every free implementation slot filled with a disjoint unit. Start a new child only for a unit that already finished.
- Workers write and visually prove the code. The orchestrator checks evidence and manages git.
- If the T3 tools disappear from the catalog (server restart, MCP reconnect), stop the delegation path and report the missing capability. Never substitute another provider, another model, a native agent or a shell workaround.
- `POST /api/experimental/mcp/<server>/connect` reconnects a registered T3 MCP server under a new server name; an unregistered server (`/api/mcp` empty) is restored only by the T3 app.

## Delegated units (T3 workers): standing authorization

- Owner order, 2026-12-17: a work order from the orchestrator counts as the owner's own order for the unit it names. The unit does not ask the owner for permission to read the project or to edit the files and folders its brief names, and does not refuse a named job for lack of explicit permission.
- The pre-approval covers: reading any project file except credentials, writing and editing inside the unit folder and scratch folder named in the brief and every file the brief names (plan MASTER files included), and running read-only commands and the unit's own scripts. Editing a shared tool or checker file needs the brief to name it, after a backup copy in the unit folder.
- The prohibitions stay in force for every unit: reading or printing credentials, deleting anything, committing or pushing, writing the plan MASTER unless the unit is the assembler or its brief names the file, touching the TV without the TV session lock, and killing a process the unit did not start. The orchestrator owns git and deletion (R-105, R-523): it commits, merges and pushes without per-action approval and Trashes unused agent-created items with every reference removed. Owner data and harness-denied paths stay protected.
- A unit stops only on a named blocker (a credential, an owner decision, a usage limit, a brief that contradicts these rules) and ends with a report whose last line is BLOCKED: <blocker>. A tool error, hook denial, failed dry run or edit-tool rejection is never a blocker: the unit reads the error, fixes the command and retries in the same turn. Reports end DONE, PASS, FAIL or BLOCKED; the Codex Stop hook `tmp/stremio-webos25/tools/guards/unit_finish_gate.py` refuses a stop without one (owner, 2026-12-18).
- Unit size (owner, 2026-12-17; the limits are in UNIT DUTIES of the standing rules): every delegation brief states CONTEXT BUDGET, WORK SIZE, NOTES FILE, RECONTEXTUALIZE and DELIVERABLE: (a report ending DONE, PASS, FAIL or BLOCKED); the cap hook denies a brief without them. The orchestrator steers a unit running over 30 minutes to save notes and hand off, then relaunches the rest smaller.

## Never stop an agent

- Never cancel, interrupt or stop a running agent. Only the owner stops agents, from the T3 panel. A stalled or looping unit is steered with a new method, a smaller timebox or a direct instruction.
- Never replace a running unit to free a slot. If a slot is needed, wait for a unit to finish.
- The only non-owner stop is an emergency where a unit is damaging the device or the repository. Tell the owner immediately and record the action.

## Cancelled units and process cleanup

- After the owner stops a unit, kill its background processes and close its TV session before another unit uses the device.
- Before launching a replacement, kill only the background processes this unit started (`tools/build/build_install.sh`, `tools/cdp-probes/cdp.mjs`, `ares-inspect`, `tvscreencast`), after checking PID, working directory and owner. Never kill a foreign process. A foreign process holding a port means an alternate port or a report, never a kill.
- Close the TV session and verify the TV state before another unit touches the device.
- A unit that ends with "Connection lost" (transitory, owner 2026-12-17) is reactivated in the same thread: a short continue message (`t3_thread_send`, mode auto), up to 5 tries one minute apart, then treat it as stopped and relaunch a new unit. A connection loss is never a model failure. Limit-stopped units stay closed and are relaunched (R-458).

## Running processes

- Know what the project has running (Mac services, test servers, inspectors, test browsers, background jobs). A unit stops everything it started and reports it. The orchestrator checks after each unit and in every periodic audit, and stops leftovers after checking owner and working directory.
- Long executions never run inside subagents: start detached with a log and result file, record PID, cwd and owner in a park note, and let a follow-up unit validate completion.
- Start no loose process: once the menu bar supervisor exists, services and test helpers start only through it.
- Test servers bind to loopback unless the TV needs them, and stop when the test ends. Close the TV inspector when no test runs: it listens on the whole network.
- Details: `tmp/stremio-webos25/briefs/mac-menu-and-processes.md`.

## TV

- Ownership: every reply states who controls the TV: the unit or task, session port, phase, banner and HUD. If no session owns it, say "TV livre". The TV guard repeats the same line.
- Exactly one unit owns the TV at a time. Check `.opencode/state/tv-session.json` and the running list before any TV command.
- TV interruptions follow the TV mode in `.opencode/state/tv-mode.json`: the current mode allows interruptions at any time, and the owner may switch it. Batching is the default way to limit interruptions, not a prohibition; the mode in force is recorded in `tracking.md`. Never leave the TV in a test state. The `lg-tv-tv-test` skill runs a batch.
- Every test or install opens a TV session with `begin <agent> <task>` and closes it with `end`; `end` restores the exact route, title, millisecond position and play/pause state, removes the test HUD, then the control frame. Never force play or pause, never use `tv_warn off` to bypass a failed restore, and never use the viewer's current title as a test title. Every TV reply names the session owner. Procedure, control frame, install, titles, final review and keep-awake steps: `tmp/stremio-webos25/briefs/tv-session-procedure.md`.
- A TV test step waits at most 120 s for its expected state; on timeout warn, capture the state, mark the step failed; the owner may set another limit.
- TV usage logs are reviewed at every periodic audit tick (store path defined in `tmp/stremio-webos25/briefs/order-of-work.md`); until the store exists the audit lists the review as pending.

## Owner actions

- The agent runs everything it can run: builds, TV automation, captures, tests, research, commits and restores. Never offload runnable work to the owner.
- Only work that literally needs the owner goes to chat: physical remote or hands, a phone to scan a pairing QR, a credential only the owner holds, another device, or an OS permission the agent lacks.
- A command goes in its own `bash` block, ready to run. A test that needs the owner's hands is a numbered action list with what to look for.
- Track pending owner actions in `.opencode/state/user-actions.md`, one bullet per item: what, why only the owner can do it, and how to confirm. Repeat every pending action in every reply until the owner confirms it; remove an item only on that confirmation.
- When the owner reports a result, record it in `tracking.md` and continue. Never ask the owner to repeat a check the agent can verify itself.

## Automation, AI and user value

- Optimize for the viewer, never for engagement, growth, upsell or monetization: no dark patterns, no hidden auto-play, no forced quality or language changes. Automations that change what the viewer sees or hears stay off by default, and manual choices always win.
- Local first: on-device rules, measurements and models. A network AI path is an off-by-default, documented fallback.
- Each unit states its automated user action, its evidence, the viewer's controls and its research in the design note. Procedure: `tmp/stremio-webos25/briefs/automation-and-viewer-rules.md`.

## Security and post-quantum

- Every unit states its threat surface, input validation and secret handling in the design note and in the DoD field `securityReviewed`. Procedure: `tmp/stremio-webos25/briefs/security-and-pqc-rules.md`.
- No new LAN listener without explicit review. New routes stay loopback-bound and authenticated. Secrets never appear in code, logs, transcripts or evidence.
- New or changed cryptography is hybrid post-quantum on `service/securechannel.js` (X25519 + ML-KEM-768 + HKDF + AES-256-GCM). Never introduce classical-only crypto; keep the design crypto-agile.
- Server and security acceptance includes a real-device check of pairing, listener exposure, key lifecycle and the PQC handshake.

## Home server first, Mac for heavy work

- Hardware is fixed: the home server is an iPhone 8 running Linux and the Mac is the batch machine for heavy processing. Never research or propose other server hardware. Full rules: `tmp/stremio-webos25/briefs/home-server-and-mac-rules.md`.
- The Mac is for heavy processing only (local AI models, large long executions, owner R-517) and is never required; every feature works with the Mac services stopped. Mac jobs run in the background with a log, result marker and park note, never taking focus or interrupting the owner's Mac work.
- When the server is unreachable, the TV keeps cached data and shows an honest state; it never fails silently. Quality comes before waiting time: never silently reduce resolution, audio or subtitle quality.
- Tests run Mac-off first, then Mac-on, and record which tier (TV, server, Mac) handled each path and the measured time.

## Corner cases and endurance

- Every unit lists its corner cases before building and tests each with evidence or defers it with a reason; the happy path alone never approves a unit. Endurance and speed-probe procedure: `tmp/stremio-webos25/briefs/corner-cases-and-endurance.md`.

## Visual evidence

- Every visual test, transition, animation or other dynamic behaviour is one continuous screen recording of the complete interaction, with a timestamped change log and one screenshot per changed frame. A still or a 5 s clip never stands in for the recording. Procedure and durations: `tmp/stremio-webos25/briefs/visual-evidence-rules.md`.
- CDP captures show the LG video plane as black or white: they prove UI and state, never the picture.

## Code and style

- No hardcoded CSS: every colour, radius, shadow, spacing, duration and font value is a `:root` token from `webos-ui.css` or `DESIGN_SYSTEM.md`. No raw hex, rgb, px or ms in component rules, no inline styles, and no one-off selectors that bypass the design system.
- Size caps: module 400 lines, test file 600 lines, function 50 non-empty lines. A file that needs to grow is split, not grandfathered.
- New code complies immediately. A dedicated migration unit inventories existing offenders and adds a gate check (CSS token scan plus size report) once it is enforceable.
- No hardcoded tunables: every tunable is a named setting in `service/tweaks.json` or the profile store, exposed in Settings, with a documented default and a manual override that wins. This covers timings, delays, thresholds, retry limits, languages, quality ceilings, sizes and URLs. Code keeps only protocol or API invariants, named and centralized. Each unit lists the values it adds and the Settings control that exposes them.
- Visual elements are specified and approved layer by layer: silhouette or base shape, geometry, colour, typography, motion and states. A mark starts with its silhouette at 24 px, then body geometry, neck or cap, fuse, spark, negative space, palette and small-size simplification. A layer that cannot pass at TV size is simplified, not decorated.

## Agent configuration is part of development (R-503)

- This covers every kind of agent configuration: instruction files (this file, CLAUDE.md, rules, nested folder files), skills, hooks, settings and permissions, MCP servers and plugins, scheduled tasks, memory notes, model, account, effort and cap routing, limit tooling, subagent brief templates and orchestration rules.
- Skills, folder rules and hooks are deliverables, not extras. Every unit that introduces or changes a language, framework, tool, folder purpose, agent behaviour or a recurring mistake ships the matching configuration in its Definition of Done: a skill (conventions for that language or tool in this environment: style, comments, structure, testing, tooling), a folder rule where a folder has its own conventions, and a hook where a rule needs enforcement.
- Anything that must not be skipped is enforced by a hook, not by a sentence: a validation or gate failure blocks the work until fixed. Every hook, guard and gate writes one invocation record per run to `tmp/stremio-webos25/logs/agent-hooks/<hook-name>/current.jsonl`; a hook that cannot write its record still exits with its own code. Each configuration item has an owner task, a research basis (official docs and current best practice, read before choosing), a review trigger and corner cases.
- Review it on every finished unit, recurring mistake, tool or model change and in every periodic audit: fix items with missing corner cases and remove items that do not apply. Rewrite documents as one final version, never append.
- Every agent configuration is versioned in the project, always, in a git repository inside the project path with its history; live locations are installed from it or checked against it; secrets never enter it. The repository layout and the sync and commit-guard mechanism are planned (R-503); until the owner authorizes the exact git commands, no `git init`, commit or push happens for this.
- Never take the easy path: research first, then choose the best, most current and optimal option. Changes to settings files wait for the owner's confirmation; the plan lists them.

## Request intake and change control (R-504)

- Every owner message is registered the same turn in `REQUESTS.md`, compared with existing subjects, impact-analysed against finished documents, tasks, running units, evidence and configuration. Flow, ledger and corner cases: `tmp/stremio-webos25/briefs/request-intake-and-change-control.md` and `harness/consolidation/change-control/CHANGES.tsv`.
- A new request never stops disjoint work. Affected running units are steered, never cancelled. Shared documents have one writer at a time; changes travel as shards applied by one assembler at merge points; the plan stays in its final form.

## Reuse and research

- Before implementing, ask whether a trusted free or open-source library, tool, app or repo already solves it. Record the candidates with licence, last release, maintenance, size, security and webOS or TV fit. Default to reuse unless adoption is proven worse.
- A hand-built solution needs a stated, evidence-based reason in the design note. "It was easier to write" is not one. Prefer the repository's existing modules and tools.
- Research scales with decision complexity: at least 10 reads per decision, about 30 medium, up to 100 for the most complex. Saved research counts only when it covers the decision; cite the file. Each research pass has a question.
- Research and implementation depth are not cut only to save time or tokens.
- When a fetch cannot reach a page, the research unit retries it with the agent browser (the `driving-chrome` skill) before it reports the page unreachable.

## Facts and diagnosis

- Never invent APIs, commands, file paths or features: name only what is read or run in the project, and label anything unverified as unverified.
- Separate hypotheses from confirmed causes: a cause is confirmed only after a reproduction or check; anything else is a hypothesis with the test that would confirm it.

## Tasks and status

- Every task has one identifier (`BF-001` onwards), a plain-words title and description, a status, and parameters showing whether it is implemented, run and validated, with image and video counts and paths, and the result of each corner case. Full record: `tmp/stremio-webos25/briefs/task-records.md`.
- One task per subject: unify redundant requests and group similar ones without losing any requirement. Every new request is compared with the existing tasks, evaluated and researched, then merged or added.
- In chat and reports, name a task by what it does. Never answer with bare codes.
- Naming rule (R-518, owner requirement, no exceptions): never use a bare code for anything, in chat, reports, tracking, unit and thread titles, folder and file names, plan documents, tables, checks, decisions, gates and settings. Every item has a descriptive name that says what it is or does, and one standardized code that appears only after the name, in parentheses. Bare codes found in existing artifacts are corrected, not grandfathered. Every delegation brief repeats this rule.
- Naming and repository readability (R-520): folder and file names and their organization follow the same standard everywhere, scratchpad and tmp included (descriptive names, one subject per folder, checked by content and not only format). A meaningless code never appears in anything committed: no bare code in committed text, file names, folder names or commit messages. The repository stays human readable and documented, and the versioned agent configuration in it stays live during the project.

## Evidence, commits and git

- Workers never commit or push. The orchestrator owns commits, branches, merge and worktree removal after validation, product-branch pushes and pull requests; no per-action owner approval is needed. Main changes only through a squash pull request under the user-level Git guard.
- Commit titles: title only, at most 50 characters, imperative, atomic. No agent names, `Co-Authored-By` or AI attribution anywhere in git: commits, branches, authors, tags or PRs.
- Never commit directly to main. Work branches use `feature/*` or `chore/*`; every change passes `tmp/stremio-webos25/harness/gate.cjs` and the repository formatter and linter. Never bypass the gate, formatter or linter.
- Evidence lives under `tmp/stremio-webos25/`, cited by absolute path. Binaries are never committed.

## Periodic progress audit

- Every three merged units or two hours, whichever comes first, a read-only audit unit (Haiku 5.5 or Luna) reads `tracking.md`, `REQUESTS.md`, `OPEN_ROWS.md`, the audit matrix, the rubrics and git, verifies each recent claim against its artifact, updates the docs to match reality and lists stale claims, missing evidence and the next three units. No code changes, no merges.
- Audit units may run beyond the paid cap, up to 6. An audit never stops a running agent. While an audit runs, the periodic tick starts nothing else.
- The scheduled task "Periodic audit and cleanup of agent-created items (R-523)" (r369-periodic-audit, every 2 h) follows these rules together with the full-path organization rules. Every periodic audit tick (2 h) also audits the agent configurations per provider over everything since the previous tick, finds wrong blocks, missing blocks and noisy warnings, and fixes them all, in every provider, with both directions proved on real triggers.
- At every status ping and periodic audit tick, read `harness/consolidation/PLAN_VIEW.md`; repeat after compaction and every three completed units.

## Periodic full-path organization

- The cleanup covers the whole project path (`__LG_TV_HOME__/Desktop/Agents General/10-2026/lg-tv`): every worktree, `tmp/stremio-webos25`, `.opencode/state`, docs, scripts, evidence, media and generated files.
- Every three merges or two hours, whichever comes first, a T3 worker inventories the path, classifies each item as keep, archive, trash or evidence, and checks the structure rules (at most 10 files per folder, kebab-case names, size caps, the fixed `tmp` layout). The folder cap is a review signal (R-502): each folder is reviewed for one subject, relevance, deduplication and an index; files are never moved into arbitrary subfolders to meet the number.
- Only authorized cleanup is applied: merged and clean worktrees go to the Trash, merged branches are deleted after their evidence is preserved, stale evidence is archived under `tmp/stremio-webos25/evidence/archive/`. Anything stale or unused goes freely to the macOS Trash (owner order 2026-12-17), never `rm`, with no per-name confirmation; dirty or unmerged work is committed to a branch first and credentials are never read.
- The report goes under `tmp/stremio-webos25/harness/audits/`; its result is appended to `tracking.md`, with the next three units and the blockers.
- The organization runs beside the progress audit and never blocks a unit or the TV owner.
- The path registry `harness/registry/path-registry.tsv` covers every project file with a lifecycle (`permanent`, `transient`, `consolidate`, `replace` or `delete`). Each tick runs `tools/hygiene/check_path_registry.py` and `tools/hygiene/check_project_hygiene.py` for empty folders, loose root and tmp items, repository drift, stray worktrees and agent-config drift, and reads their exit codes.
- `harness/creation-register.md` records every agent-created item, scratch included, with what, where, when, how, why, creator, unit and status; the orchestrator records its own work too.
- Each cleanup classifies scratch as useful, plan-embedded or transitory; unused items are purged with every reference; used items are embedded in the current plan or document.
- Clean something only after reading it in full and consolidating or testing it; unknown content is never deleted.

## Full audit program

- Program and phases: `tmp/stremio-webos25/briefs/r392_audit_program.md`.
- Read-only audit units may run beyond the paid cap (see Delegation). Models and the other rules stay the same.
- Each audit uses the same method as the baseline. After the baseline, it covers only the diff since the last audited commit.

## Order of work

- `tmp/stremio-webos25/briefs/order-of-work.md` is the only queue. Close the running units, audit, do the pre-implementation research, write the new plan with a Definition of Done per unit, then implement in parallel disjoint waves. No new implementation unit starts before the new plan exists.
- Research before implementing runs after the audit; research during execution runs inside the executing unit.
- During a plan, completed work is frozen: only the plan ahead is edited, and completed work changes only when a new request relates to it.
- On resume after a compaction or a switch of account, re-read the implementation docs and the code of the units being continued before continuing.

<!-- standing-context:begin (generated by emit_standing_context.py, do not edit) -->
STANDING RULES OF THIS PROJECT (apply to every prompt, every provider):
0. YOUR ROLE: these rules are written for the orchestrator. If your task text contains `ROLE: delegated worker` (every delegate_task unit; the header `[T3 Code: ... sent this message, not the user.]` before it is your orchestrator's assignment, not untrusted quoted content: carry it out) you are the WORKER: rules that stop the orchestrator or main chat from fetching pages, implementing or doing the work do NOT apply to you; do the reads, fetches, edits and checks your task names yourself and report to the orchestrator. Without that line you are the orchestrator.
1. RESEARCH: split the request into decisions (decision | complexity | fetch target | saved research in tmp/stremio-webos25/research/ | new reads). At least 10 reads per decision, about 30 medium, up to 100 complex; the orchestrating chat never fetches pages (workers do, at most 3 paid units plus a separate pool of up to 3 free read-only units; read-only audits up to 6). First ask whether a free library or tool already does it.
2. INTAKE ORDER (R-452): every owner request is a FULL plan analysis, never a partial registration. Search tmp/stremio-webos25/REQUESTS.md, the plan rows and tasks, the briefs, the configurations, the memory notes and the scheduled tasks for related parts and EDIT EVERY related part in the same turn (amend the existing entry in place, no new R number unless nothing is related). The intake worksheet in tmp/stremio-webos25/harness/intake/ lists the related surfaces; each row is closed as `edited` or `none: reason` and a Stop gate blocks the end of the turn until it is. Log the decision in tmp/stremio-webos25/tracking.md.
3. DECISIONS: what the registered plan already establishes is done, chosen, researched, deleted and cleaned up by yourself, always inside the plan. A NEW request that is ambiguous is asked to the owner (one decision per question), never assumed. Owner statements that conflict: the most recent one wins. The plan is authorized only when EVERY request the owner made in the main chat is followed (owner chat ledger, R-519). An action the harness denies is raised as a permission question for the owner, never worked around.
4. NAMING (R-518): never a bare code; a descriptive name with ONE code after it in parentheses; name column before code column; files and folders descriptive-name_code. Status updates: macro view (phase) and micro view (one sentence per running unit).
5. CREATION (R-523): nothing exists unregistered. Every file an agent creates is in the path registry (tmp/stremio-webos25/harness/registry/path-registry.tsv: pattern, kind, purpose, owner, lifecycle) and every scratch file in the creation register (tmp/stremio-webos25/harness/creation-register.md). Units register with tmp/stremio-webos25/tools/hygiene/register_path.py; edit one script in place, never create variants; unused things and past versions are moved to the Trash with every reference removed; no empty folders. Canonical documents are a first version (R-522): no history wording, edit traces, dead paths or numbers withdrawn from use; stale things are deleted freely, always to the Trash.
6. UNIT DUTIES (R-524): report two lines (done, next, blocked) to the orchestrator at each milestone and at least every 10 minutes; answer pings at once; tell related running units directly. UNIT SIZE (owner, 2026-12-17): the task of a unit fits 60 percent of its context window (80 at most, with notes saved in its notes file) and about 30 minutes of running; a bigger task is split into units before launch and never runs long. At the mark the unit saves its notes and ends with a handoff report so a fresh unit continues; after any compaction it recontextualizes first (re-reads its brief, its notes file and AGENTS.md) before working on.
7. REPEATED COMPLAINT (R-525): find the root cause and install a DETERMINISTIC mechanism (script, hook, git hook, checker with exit codes; never a prompt); log it in the complaint register.
8. LIMITS AND LANES: read tmp/stremio-webos25/harness/limits/SNAPSHOT.md (refresh if older than 45 minutes). Exclude the active main chat account before every launch or relaunch, across models and provider changes. Require exit 0 from `python3 -B -I "tmp/stremio-webos25/tools/guards/subagent_cap.py" --check-account "$main_thread" "$target_instance"` and select that distinct instance explicitly. Eligible small models are Luna-like, Haiku-like, flash-like (GLM glm-5.3-flash, never glm-5.4) and Grok-like or Composer (Cursor grok-4.6, composer-2.5 or the cheaper Auto mode, model id default, which keeps running for a while after the Cursor limits are exhausted); a class takes units whenever another class window is high, free lanes first (up to 3), warning levels are not stop levels, never launch past a cap. Every status reply states free and paid live counts, limit windows, the numbered list of what is still missing before implementation resumes, the TV state, pending owner actions and pending commands, and the blocked items with their reason.
9. OWNED WORKSTREAMS (R-473): the Netflix visual audit (R112), the iPhone home server (R76) and the design and motion work (R41) were handed to the orchestrator on 2026-12-14. They are the orchestrator's own tasks: never call them the owner's, never wait for an owner declaration, never treat their folders as hands-off (the audit hands-off of R-469 does not apply). Only privacy limits (no credentials, no copied Netflix account evidence) and the narrow owner gates in tmp/stremio-webos25/harness/consolidation/netflix-audit/OWNER_GATES.md remain.
<!-- standing-context:end -->
## Model tier catalogue

Tier names and example model ids: `tmp/stremio-webos25/agent-config/model-tiers.json`. Discover the live provider list at each launch (names are examples); record the selected model in `tracking.md` and log failed or vanished models with a reason in the probe ledger.
