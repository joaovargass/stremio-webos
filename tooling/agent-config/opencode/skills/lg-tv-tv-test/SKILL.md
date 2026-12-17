---
name: lg-tv-tv-test
description: Run a batched visual test on the LG webOS TV for this project (banner, exact spot save/restore, install, inspector, screenshots and video, evidence). Use when a unit must be verified on the real TV.
---

# LG TV test batch

One long batch, never many small interruptions. Never leave the TV in a test state.

1. Open the session: read the inspector port from `tmp/stremio-webos25/inspect_current.port`, then run `node tools/tv-session/tv_session.mjs <port> begin <agent> <task>` (both required; the label reads "TV controlada por <agent> · <task>"). It records the exact route, title, millisecond position, play/pause state and whether a video exists, and turns the TV control frame on. The frame stays on for the whole batch. After a reload or a long idle wait run `node tools/tv-session/tv_session.mjs <port> refresh`; the frame expires 120 s after its last refresh. Never reuse a saved moment when the current route is not the player, and never run a check without an open session.
2. Install (only when code changed): `REPO=<worktree> DEVICE=tv bash tmp/stremio-webos25/tools/build/build_install.sh <version>`, then open a new inspector (`ares-inspect --device tv --app com.joaovargass.stremiodbg`), update `inspect_current.port`, and run `node tools/tv-session/tv_session.mjs <new-port> refresh` (an install resets the page). The session stays open.
3. Checks: navigate only through `window.__stremioHistory.navigate(...)`. Screenshot each state with `node tools/cdp-probes/cdpshot.mjs <port> shots/<name>.png`. Record the full interaction with `node tools/cdp-probes/tvscreencast.mjs <port> videos/<name>.webm <seconds> "<keys>"` (about 0.4 s per frame). Durations: one interaction 5 to 15 s, one flow 30 to 120 s, a soak 5 to 30 min. A still never replaces a video. Print a change log with timestamps (route, focused element, key or click). Read the PNGs and inspect them before claiming anything.
4. Close the session: `node tools/tv-session/tv_session.mjs <port> end`. It restores the exact moment recorded by `begin` (player: same route, title, millisecond position and play/pause state; Home: same route with no video), removes the test HUD (`twk.testHud` and its markers), verifies the result and only then removes the control frame. If it exits non-zero the frame stays on: fix the restore and run `end` again. Never use `tv_warn off` to bypass it.
5. Evidence: logs, PNGs and webm under `tmp/stremio-webos25/`, cited by absolute path in the rubric and recorded in `tracking.md`.

Rules: never change a setting unless the unit is about settings; preserve the viewer's data (ratings, history); no quality cap; if the app crashes, capture the error page, fix the root cause, rebuild and repeat the batch.
