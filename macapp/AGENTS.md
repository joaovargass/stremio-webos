# Mac app shell instructions

These rules apply to code under `stremio-webos/macapp/`.

## Runtime and security

- This folder is a thin Tauri v2 WKWebView shell named Cinder. It loads the Theater from the home-server Node host (`service/node-host.js`) at a configurable http or https URL. Default: `http://127.0.0.1:8080/`.
- Set `CINDER_HOME_SERVER_URL` to change the origin. Reject any scheme other than `http` and `https`. Load that origin with `WebviewUrl::External` only.
- Grant the remote page no Tauri IPC. `src-tauri/capabilities/default.json` must stay local, with empty permissions and no `remote` block.
- The retry page in `dist/` is a local asset. It must not fetch, load remote scripts, or call Tauri APIs.
- Do not spawn the Node server from this app. Do not add a sidecar, a LAN listener, or a keychain write.
- App Transport Security exceptions in `src-tauri/Info.plist` cover loopback only (`127.0.0.1` and `localhost`). To allow a LAN home server over HTTP, add that IP (or a CIDR range on macOS 14+) under `NSExceptionDomains` with `NSExceptionAllowsInsecureHTTPLoads`, then set `CINDER_HOME_SERVER_URL` to that origin. Do not add a wildcard or a port in that key.

## Configuration and code shape

- Keep the official Tauri v2 layout: `dist/` for the retry page, `src-tauri/` for Rust, `tauri.conf.json`, capabilities, icons, and Info.plist.
- Window title is Cinder. Minimum size is 960x600. Release builds ship without webview devtools.
- App icon is generated from `app/icon.png` (`cargo tauri icon`).
- Max 400 lines per file, 50 non-empty lines per function.
- Build with `make macapp-build`. SDKs stay under `~/.local/share/target-sdks/` (`CARGO_HOME`, `RUSTUP_HOME`). Objects go to `/private/tmp/macapp-target`. Signing identity is `-` (ad-hoc). Never `open` the `.app` from a unit: the owner's Mac must not lose focus.

## Checks

- `cargo tauri build --debug --bundles app` with the Makefile env produces `Cinder.app`.
- `codesign -dv` on that bundle shows ad-hoc. `plutil -p` of its Info.plist shows the ATS keys and `CFBundleName` Cinder.
- `Cinder.app/Contents/MacOS/cinder --print-config` (or the debug binary in `CARGO_TARGET_DIR`) prints the resolved URL and empty remote capabilities, then exits before creating a window.
