# Samsung shell instructions

These rules apply to code under `stremio-webos/samsung/`.

## Runtime and security

- Keep this widget as a local start page. Tizen Device APIs exist only on the packaged page; the Stremio client loads in a full-screen iframe from the stored LAN URL.
- Feature-detect `window.tizen` before every Tizen call. The shell must run in a plain browser without throwing.
- Give every fetch a finite timeout. Guard `AbortController` (Chromium 63 has none) the same way `service/webos-shared.js` does.
- Store the server URL in `localStorage` with try/catch. Corrupt values must not throw. Accept only `http:` or `https:` URLs, never credentials, `javascript:`, or `file:`. First boot with no stored or last-good URL opens the address keypad and does not probe a loopback default.
- Do not eval remote strings, load external scripts, or add inline event attributes. Log no secrets and forward nothing sensitive.
- Bound the CSP meta tag so it allows the iframe and LAN fetch and nothing else.

## Configuration and code shape

- Keep ES5 on the TV path: `var`, `function`, no optional chaining or nullish coalescing.
- Max 400 lines per file, 50 non-empty lines per function, nesting 3.
- CSS values live in `:root` tokens in `shell.css`. No inline styles.
- `index.html` loads `shell.js` then `shell-keys.js`. State, probe, iframe load, the ready handshake and the liveness watchdog live in `shell.js`. Key registration, the Samsung-to-webOS key map, the `postMessage` bridge, Back de-duplication and the retry keypad live in `shell-keys.js`.
- The iframe origin is pinned once from the configured URL. Only `shell-ready`, `shell-alive` and `shell-key-ack` from that origin and from the frame window are trusted; a navigation to another origin is never re-pinned.
- Liveness: the bridge posts `shell-alive` every 2 s; the shell returns to the retry screen after 10 s without one. The first `shell-ready` must arrive within the ready timeout. A probe response only proves the port is open; the frame stays hidden behind a visible "Connecting" line until ready.
- Any key on the retry screen stops the auto-retry countdown. Key messages carry `phase` (`down`, `up` or `tap`); Back is always a `tap` and is never forwarded twice.
- Shell and bridge deploy together: the message protocol changed.

## Checks

- Run `node --check` on each changed JavaScript file.
- `make check-profiles` must report 0 findings for samsung-m63 on `samsung/`.
