# Limits snapshot reader

The CLI stays in `limits_snapshot.py`; provider readers live in `limits_providers.py`, probe ledger handling in `limits_probes.py`, snapshot and Markdown rendering in `limits_render.py`, and parser selftests in `limits_selftest.py`.

Run one mode per call: `python3 -B limits_snapshot.py --json`, `--md` (prints the top table), or `--line` (hook summary). All three are read-only apart from the paid-provider reads they perform. `--write` refreshes the configured snapshot (`harness/limits/SNAPSHOT.md`), including its top table, Free lanes table and Probe results table.

## Modes and flags

- `--probe`: paid-provider checks only, the Cursor CLI status and the GLM quota read. It appends `source: cli` rows to the ledger. It never probes a free model.
- `--record-probe ROUTE MODEL STATUS [--reason TEXT] [--probed-at LOCAL_ISO_TIMESTAMP]`: records one free-model result from a T3 probe unit. STATUS is `ok`, `failed` or `limit-hit`. Example: `python3 -B limits_snapshot.py --record-probe opencode example-free failed --reason 'Account authentication is unavailable'`.
- `--thread-id ID` or `T3_ORCHESTRATOR_THREAD_ID`: overrides the configured orchestrator thread for live child counts.

## Free-model rule

- The tool never probes free models (ids ending `-free`). Only T3 probe units launched by the orchestrator record free-model results, with `--record-probe`.
- A successful CLI check never marks a free model as working. CLI rows (`source: cli`) stay in the ledger, but the Free lanes table ignores them.
- Free lanes shows the newest row with `source: "T3 probe unit"` per route and model. A model with no such row shows `not probed by a T3 unit yet`.
- Ledger model ids may carry the route prefix (`opencode/hy4-flash-free`) or not (`hy4-flash-free`). Only the route's own prefix is stripped before matching.
- `flint-v1.1-free` and `iceman-contributor-free` show `fails: account privacy setting (not retried)` until a T3 row exists for them.
- Probe results are sorted by time, oldest first.

## Probe records

`--probe` and `--record-probe` write `probesPath` (`harness/limits/probes.json`). Each record holds `route`, `provider_instance`, `model`, `status` (`ok`, `limit-hit` or `failed`), a secret-free `message_summary`, `reset`, the local `probed_at` time, and `source` (`cli` or `T3 probe unit`).

## GLM quota and route

- Endpoint: `https://api.z.ai/api/monitor/usage/quota/limit`. It sends one request with `Authorization: Bearer …`. TLS verification is on and the timeout is 10 seconds, the task acceptance maximum.
- Each entry in `data.limits` is one row. Its label comes from `type`, `unit` and `number`. Percent used comes from `percentage`. The reset comes from `nextResetTime` (epoch milliseconds) and is shown in local time. A missing field shows `n/a`.
- `unrecognized response keys` appears only when the response has no entries. It lists the top-level key names, never values.
- Observed on 2026-12-16 (one real call, HTTP 200): top-level keys `code`, `data`, `msg`, `success`; `data` holds `level` and `limits`; each entry holds `type`, `unit`, `number`, `usage`, `currentValue`, `remaining`, `percentage` and `nextResetTime`.
- Route state: the newest probe of each GLM model recorded by a T3 instance (route name containing `glm`, any `provider_instance` other than `api.z.ai`), each shown with its reason as recorded. The GLM Agent row reads `available` when the quota read answers and at least one model probe is ok, `failed` otherwise, `unknown` with no probe; one failed model never hides a working one.
- Keychain state, from the three `security find-*` queries on the login keychain (service `lg-tv-zai-api-key`, then the two fallbacks). The value is never printed:
  - `key found`: return code 0 with a value.
  - `key not stored in the login keychain`: return code 44.
  - `keychain access needs approval`: return code 36, 51 or 128, or an authorization-denied or user-canceled message.
  - `keychain error (return code N)`: any other code. Return code 0 with an empty value reads `keychain returned an empty value`.
- Test overrides: `GLM_API_KEY_OVERRIDE` replaces the keychain key (the keychain is not read). `GLM_QUOTA_URL_OVERRIDE` replaces the quota URL, so a leak test can point at an unreachable local host. Never put a real key in a test run.

## Sources and unknowns

- Codex: the newest usable `limit_id: codex` event in rollout JSONL files under the configured sessions directory, requiring non-null primary and secondary windows. A reset that has passed is reported as `window reopened, use unmeasured`.
- Claude accounts (owner standing order, how to read them): each account has a wrapper command in `~/.local/bin`, documented in `~/.config/README.md` ("Contas Claude"). `claude-personal` is the gmail account (T3 instance claudePro_gmail), `claude-indicium-personal` is the second indicium.tech account (claudePro_indicium), `claude-work` is the work account (T3 instance claudeAgent, kept reserved); the account of the active main chat changes, is read from the thread at each launch and never runs subagents. Run `<command> -p "/usage"` from the main chat, one account at a time; it prints "Current session: N% used ... resets ..." and "Current week (all models): N% used ... resets ...". The tool runs exactly those commands (settings keys claudeAccounts, claudeUsageArgs, claudeUsageTimeoutSeconds) and parses those two lines. Never use T3 tools for this and never read the wrappers' credentials; the wrappers only unset provider variables and set the profile directory.
- Cursor: the CLI's documented `/usage` command could not return a usage summary because the Pro account had reached its monthly limit; its error reports a reset on 2026-12-19. The detailed account usage page requires the signed-in browser session, so the snapshot records the dashboard step instead of guessing remaining quota.
- GLM schema evidence: Z.AI's [Usage Query Plugin documentation](https://docs.z.ai/devpack/extension/usage-query-plugin) confirms Coding Plan usage queries but does not document this endpoint's response schema or authorization format. The official [plugin source](https://github.com/zai-org/zai-coding-plugins/blob/main/plugins/glm-plan-usage/skills/usage-query-skill/scripts/query-usage.mjs) uses a bare token and identifies `TOKENS_LIMIT` and `TIME_LIMIT` entries. Community observations from [pi-usage source](https://github.com/mtrojnar/pi-usage), [ai-usagebar vendor endpoint notes](https://github.com/akitaonrails/ai-usagebar/blob/main/docs/vendor-endpoints.md), [agentic-usage-meter qualification](https://github.com/prime-radiant-inc/agentic-usage-meter/blob/main/docs/provider-qualification.md), [dsh-quota-panel README](https://github.com/wenzetan/dsh-quota-panel), and [opencode-usage-monitor README](https://github.com/Mark1708/opencode-usage-monitor) describe 5-hour and weekly token windows, plus monthly MCP tool-call limits. Treat all schema details as community-observed and subject to change; the parser shows every entry it finds rather than filtering by type.
- OpenCode: model IDs come from `opencode models`, filtered by the `-free` suffix. `opencode stats --days 0 --models --json` exposes today's local tokens per model and route; that is usage, not route quota or reset data. Go plan meters come from the local CLI server operation, which returns the signed-in Console workspace allowance without making a model call. The provider documents the rolling, weekly, and monthly Go meters in [OpenCode Go](https://opencode.ai/docs/console/go#usage).
- Live children: the T3 SQLite database is opened read-only (`mode=ro`). The count mirrors subagent_cap.py: app-owned children, deduplicated, terminal, settled and stale rows excluded, and provider `opencode` counted free.

## Settings and threat surface

`settings.json` holds source paths, CLI arguments, command timeouts, the Cursor provider blocker, the thread ID, caps, the stale-child threshold, and the probe ledger path. CLI subprocesses use argv (no shell) and time out. One HTTPS client (`urllib`) reads the GLM quota endpoint; the tool adds no listener and no dependency and makes no model calls. The OpenCode Go read is delegated to the authenticated local `opencode` CLI server, which contacts its provider through the existing sign-in. Cursor remains blocked on its browser-only surface. T3 is read-only; the snapshot is written only by `--write`. Output never includes credentials, headers or transcript content.

The 50-parameter gate examines staged paths inside the stremio-webos Git repository. This tool and its snapshot are under the outer project tmp/ tree, outside that repository, so this folder is not a staged path checked by that gate.
