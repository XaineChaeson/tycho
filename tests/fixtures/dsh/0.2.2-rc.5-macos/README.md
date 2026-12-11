# macOS application bundle

Captured on macOS from the installed application on 2026-12-11. The command wrote [version.stdout](version.stdout).

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" --version
```

With `PATH=/usr/bin`, the node locator found this executable after searching PATH. The user Applications path is covered by a simulated filesystem in the locator contract test.

[lead-protocol.json](lead-protocol.json) records the installed CLI's ACP and SDK replies and selected headless final lines from the [lead protocol probe](../../../../docs/spike/dsh-lead-protocol.md). The provider responses were injected by a loopback gateway. The headless session ID is replaced by a placeholder.

[headless-protocol.json](headless-protocol.json) holds selected turns from the [per-turn headless probe](../../../../docs/spike/dsh-lead-protocol.md). The desktop CLI and the official npm package of the same version produced matching results on the same Mac. The probe used Tycho's stdio proxy, a loopback model gateway and a simulated Host that wrote disposable markers.
