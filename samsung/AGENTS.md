# Samsung shell instructions

These rules apply to code under `stremio-webos/samsung/`.

## Runtime and security

- Keep this widget as a local start page. Tizen Device APIs exist only on the packaged page; the Stremio client loads in a full-screen iframe from the stored LAN URL.
- Feature-detect `window.tizen` before every Tizen call. The shell must run in a plain browser without throwing.
- Give every fetch a finite timeout. Guard `AbortController` (Chromium 63 has none) the same way `service/webos-shared.js` does.
- Store the server URL in `localStorage` with try/catch. Corrupt values must not throw. Accept only `http:` or `https:` URLs, never credentials, `javascript:`, or `file:`.
- Do not eval remote strings, load external scripts, or add inline event attributes. Log no secrets and forward nothing sensitive.
- Bound the CSP meta tag so it allows the iframe and LAN fetch and nothing else.

## Configuration and code shape

- Keep ES5 on the TV path: `var`, `function`, no optional chaining or nullish coalescing.
- Max 400 lines per file, 50 non-empty lines per function, nesting 3.
- CSS values live in `:root` tokens in `shell.css`. No inline styles.
- `index.html` loads `shell.js` then `shell-keys.js`. State, probe, iframe load and the ready handshake live in `shell.js`. Key registration, the Samsung-to-webOS key map, the origin-checked `postMessage` bridge (`shell-ready` and `shell-key-ack` from the iframe origin only), Back de-duplication and the retry keypad live in `shell-keys.js`. A keypad edit stops the auto-retry countdown.

## Checks

- Run `node --check` on each changed JavaScript file.
- `make check-profiles` must report 0 findings for samsung-m63 on `samsung/`.
