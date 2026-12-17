# lg-tv agent rules

These rules apply to every agent working in `lg-tv` (T3 Code project). The lg-tv-guard plugin and the hooks in `.claude/` repeat the parts that must be enforced.

## Delegation and models

- Delegate only through the T3 tools: `delegate_task`, `task_status`, `task_cancel`, `t3_thread_send`. The native `subagent` and `task` tools are forbidden; lg-tv-guard blocks them.
- The main chat only orchestrates: it plans, delegates, checks evidence and manages git. It does not fetch web pages or implement code; workers do that.
- New subagents are Luna on `codex`, for every kind of work: `gpt-5.6-luna` for simple tasks, `gpt-6-luna` for complex ones.
- Haiku (`claude-haiku-5-5`, or `claude-haiku-4-5` for fast mechanical work, no effort levels) is also allowed, on every Claude account except the main chat account (T3 instance `claudeAgent`, wrapper `claude-work`), so Haiku runs on `claudePro_gmail` and `claudePro_indicium`, balanced by the account windows. Use the main chat account for a subagent only when every other account limit is down; never otherwise on the main chat's account. Every other provider that the limits check shows as available (GLM, Cursor, paid opencode-go, the free models below) may also take units, under the same restrictions (owner order, 2026-12-16): alternate between providers and models so the load is spread, never use the main chat account while another account has capacity, never drain a provider to zero (keep a reserve so at least two usable models always remain), fit the model to the unit (read-only volume work first for GLM, Cursor and opencode-go), and keep every slot filled whenever work is queued.
- Running units finish where they are.
- Limits: before every launch, read each account window (Codex: the newest `rate_limits` entry in `~/.codex/sessions`; the Claude accounts; the free pools of `opencode` and `opencode-go`; GLM and Cursor reset dates). Percentages are warning levels for choosing which account takes the next unit (Codex 5-hour above 75% and 90%, weekly above 80%), never stop levels: units run to exhaustion when needed, and resets are staggered so that all accounts are never exhausted at once.
- A running unit is never switched to another model or account. A unit stopped by a limit is closed at once (thread closed so it cannot return) after its state is read and what it started is cleaned; the work continues as a new unit on an account with capacity, briefed from the notes and the current plan.
- Free models (`opencode` and `opencode-go` ids ending in `-free`): up to 3 free units at once, in their own pool that does not count against the paid cap (owner order R-484), read-only volume work only, best model of the pool with quota first, one shared daily pool per route; their output is spot-checked by a Luna or Haiku unit before it feeds a decision.
- Effort comes from a score: rate complexity, ambiguity, risk, verification cost and novelty from 1 to 5 each. Total 5-9: low. 10-14: medium. 15-19: high. 20-22: xhigh. 23-24: max. 25: max (Haiku 5.5: ultrathink).
- Every delegation records score, model, effort and account in `tracking.md`.
- Subagents never ask the owner routine questions. They ask the orchestrator, who decides from research, the project docs and the owner's standing authorizations. Only a question that destroys owner data or changes the product's meaning goes to the owner: it is written down and not asked mid-run.
- Before creating any agent, read the running list. Skip every unit already owned; never duplicate or overlap a running unit.
- Slots: at most 3 paid units run at once (Luna or Haiku), each disjoint and in its own worktree (`feature/*`) for implementation, or a small tooling task on `chore/*`. Free units run in a separate pool of up to 3 (see the free-models line), so at most 3 paid plus 3 free run at the same time, and the second pool is used only when there is free-suitable work. Read-only audit units may run beyond the paid cap, up to 6. Keep every free implementation slot filled with a disjoint unit. Start a new child only for a unit that already finished.
- Workers write and visually prove the code. The orchestrator checks evidence and manages git.
- If the T3 tools disappear from the catalog (server restart, MCP reconnect), stop the delegation path and report the missing capability. Never substitute another provider, another model, a native agent or a shell workaround.
- `POST /api/experimental/mcp/<server>/connect` can reconnect a registered T3 MCP server, but the server name changes per connection and `/api/mcp` is empty when the server is not registered. When it is not registered, only the T3 app can restore it.

## Delegated units (T3 workers): standing authorization

- Owner order, 2026-12-17: a work order from the orchestrator counts as the owner's own order for the unit it names. The unit does not ask the owner for permission to read the project or to create and edit files inside the folders its brief names, and does not refuse a named job for lack of explicit permission.
- The pre-approval covers: reading any project file except credentials, writing and editing inside the unit folder and scratch folder named in the brief, and running read-only commands and the unit's own scripts there. Editing a shared tool or checker file is allowed only when the brief names that file, after saving a backup copy in the unit folder.
- The prohibitions stay in force for every unit: reading or printing credentials, deleting anything (deleting means the macOS Trash, with exact names, only by the owner or by an orchestrator step the owner authorized), commit and push (push needs its own explicit owner authorization, never main), writing the plan MASTER unless the unit is the assembler, touching the TV without the TV session lock, and killing a process the unit did not start.
- A unit that finds the brief needs more than this pre-approval stops that part, saves what it has and reports to the orchestrator, who decides; it never works around a block.

## Never stop an agent

- Never cancel, interrupt or stop a running agent. Only the owner stops agents, from the T3 panel. A stalled or looping unit is steered with a new method, a smaller timebox or a direct instruction.
- Never replace a running unit to free a slot. If a slot is needed, wait for a unit to finish.
- The only non-owner stop is an emergency where a unit is damaging the device or the repository. Tell the owner immediately and record the action.

## Cancelled units and process cleanup

- After the owner stops a unit, kill its background processes and close its TV session before another unit uses the device.
- Before launching a replacement, kill only the background processes this unit started (`tools/build/build_install.sh`, `tools/cdp-probes/cdp.mjs`, `ares-inspect`, `tvscreencast`), after checking PID, working directory and owner. Never kill a foreign process. A foreign process holding a port means an alternate port or a report, never a kill.
- Close the TV session and verify the TV state before another unit touches the device.

## Running processes

- Know what the project has running (Mac services, test servers, inspectors, test browsers, background jobs). A unit stops everything it started and reports it. The orchestrator checks after each unit and in every periodic audit, and stops leftovers after checking owner and working directory.
- Start no loose process: once the menu bar supervisor exists, services and test helpers start only through it.
- Test servers bind to loopback unless the TV needs them, and stop when the test ends. Close the TV inspector when no test runs: it listens on the whole network.
- Details: `tmp/stremio-webos25/briefs/mac-menu-and-processes.md`.

## TV

- Ownership: every reply states who controls the TV: the unit or task, session port, phase, banner and HUD. If no session owns it, say "TV livre". The TV guard repeats the same line.
- Exactly one unit owns the TV at a time. Check `.opencode/state/tv-session.json` and the running list before any TV command.
- Run one long batch, never many small interruptions. Never leave the TV in a test state. The `lg-tv-tv-test` skill runs the batch.
- Open: `node tools/tv-session/tv_session.mjs <port> begin <agent> <task>` before every test or install. It saves the exact route, title, millisecond position, play/pause state and whether a video exists, and turns the TV control frame on. Agent and task are required: without them no session opens.
- Control frame (R-412): while an agent controls or records the TV, a coloured frame surrounds the whole screen with the label "TV controlada por <agent> · <task>". It takes no focus or pointer events and never covers playback, subtitles or controls. It expires 120 s after its last refresh, so it cannot stay stuck. After a reload or a long idle wait, run `node tools/tv-session/tv_session.mjs <port> refresh`, or keep it alive with `node tools/tv-session/tv_banner_guard.mjs <port> <agent> <task>` (stop that process by its PID before `end`).
- Close: `node tools/tv-session/tv_session.mjs <port> end` after the test. It restores the saved route, title, millisecond position and play/pause state, removes the test HUD (`twk.testHud` and its markers), verifies the result and only then removes the frame. If verification fails, the frame stays on: fix the restore and run `end` again. Never use `tv_warn off` to bypass it. Never force play or pause.
- Frame: on while any agent controls or records the TV, off when done. When no session runs, the TV shows the free tag; during playback it is collapsed and never hides playback or controls.
- Install: an install resets the page. Reopen the inspector, turn the banner on again, keep the same session open, and let `end` restore the moment saved at `begin`.
- Each test uses a different episode, season, show or movie (`harness/audits/r392/tv-pass/titles.md`). The viewer's current title and spot are never a test title: they are only restored at the end.
- Final review batch: wipe every app persistent datum created or changed by tests (test flags such as `twk.testHud`, harness keys, caches, downloads, test profile and settings). Restore the pre-test snapshot or leave a clean state, record the before and after verification, and list any re-login as an owner action.
- Keep the TV awake during tests. webOS has no supported app API for this; the only documented exception is a fullscreen playing video. Keep playback between checks and use `tmp/stremio-webos25/tools/tv-session/keepawake.mjs` for long idle periods; stop it before the restore. The undocumented `tvpower/power/registerScreenSaverRequest` plus `responseScreenSaverRequest` (ack:false) is a fallback only: log it and remove it afterwards.

## Owner actions

- The agent runs everything it can run: builds, TV automation, captures, tests, research, commits and restores. Never offload runnable work to the owner.
- Only work that literally needs the owner goes to chat: physical remote or hands, a phone to scan a pairing QR, a credential only the owner holds, another device, or an OS permission the agent lacks.
- A command goes in its own `bash` block, ready to run. A test that needs the owner's hands is a numbered action list with what to look for.
- Track pending owner actions in `.opencode/state/user-actions.md`, one bullet per item: what, why only the owner can do it, and how to confirm. Repeat every pending action in every reply until the owner confirms it; remove an item only on that confirmation.
- When the owner reports a result, record it in `tracking.md` and continue. Never ask the owner to repeat a check the agent can verify itself.

## Automation, AI and user value

- Every unit states which user action it automates, which evidence drives the decision (measurements, metadata, a local model), how the viewer sees it, undoes it and configures it, and which research backs the choice. Write this in the unit's design note.
- Optimize for the viewer, never for engagement, growth, upsell or monetization. No dark patterns, no hidden auto-play, no forced quality or language changes.
- Automations that change what the viewer sees or hears stay off by default, or are configured by the viewer. Manual choices always win and are never silently overridden.
- Local first: prefer on-device rules, measurements and models. A network AI path is only a documented fallback, off by default, and never used for content the viewer did not ask it to process.
- Quality upgrades (4K preload) follow the same rule: measure before switching, keep the playing lower resolution as an instant fallback, and never interrupt the viewer mid-interaction.

## Security and post-quantum

- Every unit states its threat surface (routes, listeners, data at rest, outbound calls), input validation, authentication and secret handling, and records them in the design note and in the DoD field `securityReviewed`.
- No new LAN listener without explicit review. New routes stay loopback-bound and authenticated. Secrets never appear in code, logs, transcripts or evidence.
- New or changed cryptography is hybrid post-quantum on the existing `service/securechannel.js` baseline: X25519 + ML-KEM-768 + HKDF + AES-256-GCM. Never introduce classical-only crypto, and keep the design crypto-agile.
- The server and security acceptance includes a real-device check of pairing, listener exposure, key lifecycle and the PQC handshake.

## Home server first, Mac for heavy work

- Hardware is fixed (owner, 2026-12-15): the always-on home server is an iPhone 8 running Linux, not iOS (connected to the Mac); the Mac is the batch machine for heavy processing that does not run all the time. Never research or propose other server hardware.
- The always-on home server is a product dependency: the TV relies on it for access, and it serves remote access from the web and streaming while the Mac is off. Its pairing is secure and post-quantum; web and remote listeners pass security review before exposure.
- The Mac is for heavy processing only, meaning local AI model processing and large long executions (owner, 2026-12-17, R-517), and is never required. Everything else, including conversion, remux, renders and subtitle or metadata processing, runs on the server and the TV, and every feature works with the Mac services stopped: metadata, subtitles, source selection, sync, recommendations, cache and settings. The Mac may help as an optional accelerator behind a setting.
- When the server is unreachable, the TV keeps cached data and shows an honest state; it never fails silently.
- Quality comes before waiting time. When a path is slower, show an honest progress or quality state and wait within a configurable threshold. Never silently reduce resolution, audio or subtitle quality.
- Tests run Mac-off first, then Mac-on, and record which tier (TV, server, Mac) handled each path and the measured time.

## Corner cases and endurance

- Every unit lists its corner cases before building: empty, slow, offline, error, malformed input, rapid repeated input, interrupted or resumed state, low memory or disk, network change, sleep and wake, app background and foreground, auth failure. Each is tested with evidence or deferred with a reason. The happy path alone never approves a unit.
- Endurance runs measure network down and up speed, latency, jitter and loss before, during and after playback; a degraded and a switching network; 30+ minutes of playback and repeated source switches, with CPU, RSS and memory growth.
- Speed probes use one allowlisted neutral HTTPS endpoint or the actual stream, never an ad-supported site. Results are recorded with timestamps and conditions.

## Visual evidence

- Every visual test records the complete interaction, not only a short clip: app open from the launcher through splash, boot animation and first interactive Home, the navigation under test, and close or back, in one continuous video.
- Every transition, animation or dynamic state under test is recorded on video, not only as a still. A still may accompany the recording but never replaces it. This covers boot and in-app loaders, menu motion, route changes, focus movement and timed behaviour.
- Durations: short 5 to 15 s for one interaction, medium 30 to 120 s for one flow, long 5 to 30 min for a full journey or soak. A 5 s clip is extra evidence, never the substitute.
- Each run prints a change log with timestamps: route, panel, focused element, and key or click.
- Every video comes with one screenshot per changed frame, named by timestamp and indexed. Look at the frames, not only the video, and state the capture rate: shorter changes can be missed.
- Opening and closing are measured: launcher to first frame, first frame to interactive, close to launcher.
- Icons are delivered sharp at real sizes (512/1024 source, DPR 2 rendering, SVG where the app draws them). Low-resolution upscaling is a defect.
- CDP captures show the LG video plane as black or white. They prove UI and state, not the picture; each item says so.

## Code and style

- No hardcoded CSS: every colour, radius, shadow, spacing, duration and font value is a `:root` token from `webos-ui.css` or `DESIGN_SYSTEM.md`. No raw hex, rgb, px or ms in component rules, no inline styles, and no one-off selectors that bypass the design system.
- Size caps: module 400 lines, test file 600 lines, function 50 non-empty lines. A file that needs to grow is split, not grandfathered.
- New code complies immediately. A dedicated migration unit inventories existing offenders and adds a gate check (CSS token scan plus size report) once it is enforceable.
- No hardcoded tunables: every tunable is a named setting in `service/tweaks.json` or the profile store, exposed in Settings, with a documented default and a manual override that wins. This covers timings, delays, thresholds, retry limits, languages, quality ceilings, sizes and URLs. Code keeps only protocol or API invariants, named and centralized. Each unit lists the values it adds and the Settings control that exposes them.
- Visual elements are specified and approved layer by layer: silhouette or base shape, geometry, colour, typography, motion and states. A mark starts with its silhouette at 24 px, then body geometry, neck or cap, fuse, spark, negative space, palette and small-size simplification. A layer that cannot pass at TV size is simplified, not decorated.

## Agent configuration is part of development (R-503)

- This covers every kind of agent configuration: instruction files (this file, CLAUDE.md, rules, nested folder files), skills, hooks, settings and permissions, MCP servers and plugins, scheduled tasks, memory notes, model, account, effort and cap routing, limit tooling, subagent brief templates and orchestration rules.
- Skills, folder rules and hooks are deliverables, not extras. Every unit that introduces or changes a language, framework, tool, folder purpose, agent behaviour or a recurring mistake ships the matching configuration in its Definition of Done: a skill (conventions for that language or tool in this environment: style, comments, structure, testing, tooling), a folder rule where a folder has its own conventions, and a hook where a rule needs enforcement.
- Anything that must not be skipped is enforced by a hook, not by a sentence: a validation or gate failure blocks the work until fixed. Each configuration item has an owner task, a research basis (official docs and current best practice, read before choosing), a review trigger and corner cases.
- Review it on every finished unit, every recurring mistake, every tool or model change and in every periodic audit: fix items with missing corner cases and remove items that no longer apply. Rewrite the document as one final version, never append over time.
- Every agent configuration is versioned in the project, always, in a git repository inside the project path with its history; live locations are installed from it or checked against it; secrets never enter it. The repository layout and the sync and commit-guard mechanism are being planned (R-503); until the owner authorizes the exact git commands, no `git init`, commit or push is done for this.
- Never take the easy path: research first, then choose the best, most current and optimal option. Changes to settings files wait for the owner's confirmation; the plan lists them.

## Request intake and change control (R-504)

- Every owner message is registered the same turn in `REQUESTS.md`, compared with existing subjects, and impact-analysed against finished documents, tasks, running units, evidence and configuration. Flow, ledger and corner cases: `tmp/stremio-webos25/briefs/request-intake-and-change-control.md` and `harness/consolidation/change-control/CHANGES.tsv`.
- A new request never stops disjoint work. Affected running units are steered, never cancelled. Shared documents have one writer at a time; changes travel as patch shards applied by one assembler at merge points, and the plan stays in its final form.

## Reuse and research

- Before implementing, ask whether a trusted free or open-source library, tool, app or repo already solves it. Record the candidates with licence, last release, maintenance, size, security and webOS or TV fit. Default to reuse unless adoption is proven worse.
- A hand-built solution needs a stated, evidence-based reason in the design note. "It was easier to write" is not one. Prefer the repository's existing modules and tools.
- Research scales with decision complexity: at least 10 reads per decision, about 30 for a medium decision, up to 100 for the most complex. Saved research counts only when it covers the decision; cite the file. Each research pass has a question.
- Research and implementation depth are not cut only to save time or tokens.

## Tasks and status

- Every task has one identifier (`BF-001` onwards), a plain-words title and description, a status, and parameters showing whether it was implemented, run and validated, with how many images and videos and where they are, and the result of each corner case. Full record: `tmp/stremio-webos25/briefs/task-records.md`.
- One task per subject: unify redundant requests and group similar ones without losing any requirement. Every new request is compared with the existing tasks, evaluated and researched, then merged or added.
- In chat and reports, name a task by what it does. Never answer with bare codes.
- Naming rule (R-518, owner requirement, no exceptions): never use a bare code for anything, in chat, reports, tracking, unit and thread titles, folder and file names, plan documents, tables, checks, decisions, gates and settings. Every item has a descriptive name that says what it is or does, and one standardized code that appears only after the name, in parentheses (a check is "Closing holder per requirement (Q35)", a unit is "Plan repair: closing holder per requirement"). The rule covers everything that already exists: bare codes found in existing artifacts are corrected, not grandfathered. Every delegation brief repeats this rule.
- Naming and repository readability (R-520): folder and file names and their organization follow the same standard everywhere, scratchpad and tmp included (descriptive names, one subject per folder, checked by content and not only format). A meaningless code never appears in anything committed: no bare code in committed text, file names, folder names or commit messages. The repository stays human readable and documented, and the versioned agent configuration in it stays live during the project.

## Evidence, commits and git

- Every unit commits on its own branch with a Conventional Commit and passes the 50-parameter gate in `tmp/stremio-webos25/harness/gate.cjs`. Never bypass the gate or the repository's formatter and linter.
- Commit titles: title only, at most 50 characters, imperative, atomic. No agent names, `Co-Authored-By` or AI attribution anywhere in git: commits, branches, authors, tags or PRs.
- Never commit to main. Push only with explicit authorization. Merge delegate worktrees as git manager. Branches are `feature/*` or `chore/*`.
- Evidence lives under `tmp/stremio-webos25/`, cited by absolute path. Binaries are never committed.

## Periodic progress audit

- Every three merged units or 30 minutes, whichever comes first, a read-only audit unit (Haiku 5.5 or Luna) starts. It reads `tracking.md`, `REQUESTS.md`, `OPEN_ROWS.md`, the audit matrix, the rubrics and git; verifies each recent claim against its artifact; updates the docs to match reality; and lists stale claims, missing evidence and the next three units. It makes no code changes and no merges.
- Audit units may run beyond the paid cap of 3, up to 6. An audit never stops a running agent. While an audit runs, the periodic tick starts nothing else.
- A scheduled task named "Periodic progress audit" runs every 30 minutes in T3 as a reminder and follows these rules.

## Periodic full-path organization

- The cleanup covers the whole project path (`/Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv`): every worktree, `tmp/stremio-webos25`, `.opencode/state`, docs, scripts, evidence, media and generated files.
- Every three merges or two hours, whichever comes first, a T3 worker inventories the path and classifies each item as keep, archive, trash or evidence. It checks the structure rules (at most 10 files per folder, kebab-case names, the size caps above, the fixed `tmp` layout) and reports exact items. The folder cap is about organization, not a count (R-502): each folder is reviewed for one subject per folder, relevance to the final plan, deduplication and consolidation (parts of one table merge into one file, verified by row counts and hashes), and an index; moving files into arbitrary subfolders to meet the number is not a fix.
- Only authorized cleanup is applied: merged and clean worktrees go to the Trash, merged branches are deleted after their evidence is preserved, and stale evidence is archived under `tmp/stremio-webos25/evidence/archive/`. Never touch unmerged or dirty work, credentials or owner files without an explicit item and confirmation.
- The report goes under `tmp/stremio-webos25/harness/audits/`; its result is appended to `tracking.md`, with the next three units and the blockers.
- The organization runs beside the progress audit and never blocks a unit or the TV owner.

## Full audit program

- Program and phases: `tmp/stremio-webos25/briefs/r392_audit_program.md`.
- Read-only audit units may run beyond the paid cap (see Delegation). Models and the other rules stay the same.
- Each audit uses the same method as the baseline. After the baseline, it covers only the diff since the last audited commit.

## Order of work

- `tmp/stremio-webos25/briefs/r395_order_of_work.md` is the only queue. Close the running units, audit, do the pre-implementation research, write the new plan with a Definition of Done per unit, then implement in parallel disjoint waves. No new implementation unit starts before the new plan exists.

<!-- standing-context:begin (generated by emit_standing_context.py, do not edit) -->
RESEARCH GATE for this new request (project rule, applies to every prompt):
1. Split the request into decisions. For each decision write one map line: decision | complexity (simple, medium, complex) | fetch target | saved research that covers it (file in /Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/research/) | new reads needed.
2. Fetch target scales with complexity and is never below 10 reads per decision: simple about 10, medium about 30, complex up to 100. Saved research counts only if it truly covers the decision; cite it. The orchestrating chat never fetches pages: volume goes to delegated workers, at most 3 paid units at a time plus a separate pool of up to 3 free read-only units; read-only audits may run beyond the paid cap, up to 6.
3. First ask: does a free library or tool already do this? Decide from the research (the owner delegated all decisions), cite the sources, then build one unit at a time.
4. INTAKE ORDER (owner rule, R-452): analyse BEFORE registering. First search /Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/REQUESTS.md, the requirement rows, the briefs, the configurations and the memory notes for the same or a related topic and name the entries found. If related, amend the EXISTING entry in place (rewrite it as one clean final text) and add no new R number. Open a new R number only when nothing related exists. Every entry lists the related entries searched. Log the decision (amended which entry, or new and why) in /Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/tracking.md. The raw message is listed in /Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/REQUESTS_INBOX.md. Keep the map short in the reply.
Skip the gate only for a pure question or a one-line acknowledgement that changes nothing.
NAMING (R-518): never use a bare code for anything in replies, tracking, titles, files, folders, tables or checks. Every item has a descriptive name and ONE code only after the name in parentheses ("Name (CODE)"); a name column comes before a code column; folder and file names descriptive-name_code. Status updates give a plain-words macro view (phase) and micro view (one sentence per running unit).
CREATION HEADS-UP (R-523): everything an agent creates is tracked (what, where, when, how, why). Scratch is free to use but classified (useful or not, embedded in the plan or not, transitory). Unused items are purged together with every reference to them; used items are embedded in the current plan or document. Files that guide execution and outputs of runs are registered and organised like production code; proofs go to the proofs folders.
STANDING DUTIES OF EVERY UNIT (R-524): report two lines (done, next, blocked) to the orchestrator at each milestone and at least every 10 minutes; answer every ping at once; message the related running units directly when your work touches their subject. The orchestrator pings every running unit every 15 minutes and guides it.
REPEATED COMPLAINT (R-525): when the owner complains about something requested before, find the root cause and install an enforcing mechanism (hook, scheduled task, checker rule, skill, script, rule file) that does not depend on remembering; log it in the complaint register.
LIMITS AND LANES: read the newest snapshot /Users/indicium.tech/Desktop/Agents General/10-2026/lg-tv/tmp/stremio-webos25/harness/limits/SNAPSHOT.md (refreshed by the 30-minute limits check; if older than 45 minutes, refresh it first). Choose the paid model and account by remaining window, task score and the owner's orders: Luna on codex first, Haiku only on the non-main Claude account, never the main chat account for subagents; warning levels Codex 5-hour 75/90 and weekly 80 are not stop levels. Fill free lanes first with every working free model (up to 3), probing each free model and route and exhausting each before calling free limits done; record failed ones with the reason. Run the cap hook honestly: never launch past a cap, never restart a finished unit into a full pool. State free and paid live counts and the limit windows in the reply. Every status reply also lists what is still missing before implementation resumes (numbered, items marked done as they close), the TV state, pending owner actions and pending commands.
<!-- standing-context:end -->
