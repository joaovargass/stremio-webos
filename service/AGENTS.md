# Service instructions

These rules apply to code under `stremio-webos/service/`.

## Runtime and security

- Keep the service UI bound to `127.0.0.1:8080` by default. Its routes can change settings and read logs, so LAN exposure stays off unless the viewer turns on network access in Settings and confirms it with a second OK.
- The bind is validated in `bind-host.js` (a strict IPv4 literal or `::1`, never a name; an invalid value keeps loopback). The viewer's choice is stored by `bind-choice-store.js` and read once, before the listener starts. An operator setting in the `BOMBAFLIX_TWEAKS` overlay wins over it. Never rebind a running listener from a setting.
- Settings can change the bind keys only from a trusted loopback request; the service refuses them from any other peer. Add no other path that widens the listener.
- Developer Mode renewal may read the token path in `tweaks.json`; never print or log the token or its URL query.
- Give every inbound request, outbound request, and child process a finite timeout. Bound request bodies and child output where applicable; release resources when a deadline expires.
- Do not add network writes to other hosts. Preserve only documented server/LAN routes and their existing destination validation; keep other network operations read-only.
- Validate route inputs at the boundary. Log through `servicelog.js`, using safe summaries and never raw secret-bearing inputs.

## Configuration and code shape

- Put tweak defaults in `tweaks.json`; read and wire them through `launch.js` and the frontend settings flow. When set, `BOMBAFLIX_TWEAKS` is a JSON file merged over `tweaks.json` by `mergeDefaults` (off-TV host ports and flags; leave unset on the TV).
- Do not hand-edit generated `server.js` or `www/` build artifacts. Change their source and regenerate through the established build.
- Do not add a dependency without an owner-visible note explaining why the existing code or tools are insufficient.

## Checks

- Run `node --check` on each changed JavaScript file. This proves syntax only; use the project's applicable checks for behavior.
- Check the deployed webOS Node runtime before relying on runtime-specific APIs.
