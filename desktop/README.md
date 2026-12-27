# Tycho 3.0 Desktop

Lightweight **Tauri v2** desktop shell for Tycho 3.0, reusing the OS WebView (Windows WebView2 / macOS WKWebView / Linux WebKitGTK) and binding cleanly to Tycho 3.0's Ed25519 desktop bridge and CLI runtime.

## Features

- **Tycho 3.0 Bridge (`window.__TYCHO_DESKTOP__`)**: Injects Ed25519-signed request headers (`X-Tycho-Desktop-Id`, `X-Tycho-Desktop-Ts`, `X-Tycho-Desktop-Sig`), native OS notifications, tray badge counts, local node status, external URL handling, and update/rollback controls.
- **Per-Origin Ed25519 Identity**: Generates and stores an isolated Ed25519 keypair per Host origin (Windows DPAPI encrypted at rest; Unix `0o600`), compatible with `/api/desktop/{status,bind,clients,revoke,node,verify-origin,ping}` and immutable revocation tombstones.
- **Managed Local Host/Node**: Integrates with Tycho 3.0 CLI (`run`, `node`, `status`, `stop`, `update`, `rollback`) and `~/.tycho/{host,node}.pid.json` lockfiles (default loopback `http://127.0.0.1:38167`).
- **System Tray, Hotkey & Single Instance**: Close-to-tray background persistence, `Alt + Shift + T` global toggle shortcut, single-instance focus handoff, and atomic self-update with rollback protection.

## Development & Verification

```powershell
cd desktop/src-tauri
cargo check
cargo test
cargo build --release
```

Release binary output: `desktop/src-tauri/target/release/tycho-desktop.exe`.
