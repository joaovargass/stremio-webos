# Service instructions

These rules apply to code under `stremio-webos/service/`.

## Runtime and security

- Keep the service UI bound to `127.0.0.1:8080`. Its routes can change settings and read logs, so do not expose them to the LAN.
- Do not put secrets or tokens in code, logs, or configuration. Developer Mode renewal may read the path in `tweaks.json`; never print or log its token or URL query.
- Give every inbound request, outbound request, and child process a finite timeout. Bound request bodies and child output where applicable; release resources when a deadline expires.
- Do not add network writes to other hosts. Preserve only documented server/LAN routes and their existing destination validation; keep other network operations read-only.
- Validate route inputs at the boundary. Log through `servicelog.js`, using safe summaries and never raw secret-bearing inputs.

## Configuration and code shape

- Put tweak defaults in `tweaks.json`; read and wire them through `launch.js` and the frontend settings flow. Do not add hardcoded tunable defaults.
- Keep each file at or below 400 lines, each function at or below 50 non-empty lines, and nesting at or below 3 levels. Split new work before crossing a limit.
- Do not hand-edit generated `server.js` or `www/` build artifacts. Change their source and regenerate through the established build.
- Do not add a dependency without an owner-visible note explaining why the existing code or tools are insufficient.

## Checks

- Run `node --check` on each changed JavaScript file. This proves syntax only; use the project's applicable checks for behavior.
- Check the deployed webOS Node runtime before relying on runtime-specific APIs.
