# Executor CLI Updaters (`~/.tycho/executor-updaters.json`)

The **Machine Nodes** version table can queue remote upgrades for installed executor CLIs (such as `codex`, `claude`, `gemini` and `dsh`) on eligible permanent nodes. You can also schedule automatic updates. Tycho Host and node releases use the separate system update process.

The Host checks eligibility before queueing a request and checks again before sending a waiting job. A live node report or an active ledger run with an unknown process state holds upgrades on that machine. Host recovery, an unconfirmed backup restore and an unreadable ledger block sends fleet-wide. After verification, existing queued jobs can resume. Only work using an overlapping installation waits when both locations are known. For shared records, the Host clears a hold after the node reports only a local stop marker and a successful process scan with no match, and the ledger confirms that the run settled on another registered node.

## How Built-in Auto-Detection Works

When a machine receives an upgrade request, the node client follows these steps.

1. Reserves the installation before surveying Workers, hosted turns, sign-ins and installers. A shared npm prefix or unresolved scope waits for the occupant to finish. New starts check the same reservation.
2. Checks for a machine-local override in `~/.tycho/executor-updaters.json`.
3. Otherwise detects how the executor binary was installed:
   - **`codex`**: `brew upgrade codex`, `pnpm add -g @openai/codex@latest`, `bun add -g @openai/codex@latest`, or `npm install -g @openai/codex@latest`
   - **`claude`**: `brew`, `pnpm`, `bun`, `npm` (`@anthropic-ai/claude-code@latest`), or built-in `claude update` for standalone binaries
   - **`gemini`**: `brew` or `agy update`
   - **`dsh`**: updates a verified npm global installation in its existing prefix from npmjs.org using `@deepseek-ai/dsh@latest`. This includes a release candidate when the publisher assigns it to `latest`. Use a local override to opt into a preview tag or manage another distribution. Update the bundled CLI from DeepSeek Harness Desktop.
4. Re-probes executors immediately after upgrading so the Host receives the new CLI version and updated model catalog within seconds.

For a built-in dsh update, the node checks that the selected CLI still belongs to the original npm prefix and that `dsh --version` agrees with the installed package. If the prefix is unwritable, update the existing installation with its owner account.

## Zero-Cache-Leakage Hygiene

- Every built-in `npm install -g` invocation runs with `--no-audit --no-fund --prefer-online --cache <ephemeral-tmp-dir>`, and the temporary cache directory is unconditionally deleted in a `finally` block. Repeated upgrades accumulate **0 bytes** of extra npm `_cacache` garbage and never contend with the user's own `~/.npm` cache.
- Homebrew upgrades run with `HOMEBREW_NO_INSTALL_CLEANUP=0` so old cellars are pruned automatically.
- The ledger keeps open jobs and the latest 30 completed jobs with a redacted output tail of at most 3,072 characters. Custom command output stays out of receipts.

## Recovery and rollback

The Host records the machine registration, node identity, local plan fingerprint, version evidence and attempt before sending work. Built-in npm upgrades of Codex and Claude with a target use that exact package version. Other methods follow their local channel and check the target as a minimum. An approved install runs once, without changing to another prefix or retrying through another network route on failure. Package managers own in-place changes. Keep the previous distribution available if you need to restore it.

A disconnected Host checks the original node’s receipt after reconnect. A completed installer with a missing probe is checked again. If only an intent exists, verify the installer process and active CLI on the original machine. Keep its private `executor-updates` evidence directory. A legacy node uses whole-machine admission and cannot replay a lost receipt. Unresolved attempts stay on hold. Before reverting Tycho, disable scheduled updates and resolve outstanding attempts. The previous Host ignores this queue. Preserve both the ledger and node evidence.

## Machine-Local Overrides (`~/.tycho/executor-updaters.json`)

To use an internal mirror/registry, a private installer script, or disable remote updates on a specific machine, create `~/.tycho/executor-updaters.json` on that machine:

```json
{
  "codex": {
    "argv": ["npm", "install", "-g", "@openai/codex@latest", "--no-audit", "--no-fund"],
    "env": {
      "NPM_CONFIG_REGISTRY": "https://registry.example.com"
    },
    "timeoutMs": 180000
  },
  "dsh": {
    "argv": ["/usr/local/bin/update-dsh"]
  },
  "gemini": {
    "disabled": true
  }
}
```

### Fields

- `argv` (`string[]`, required unless `disabled: true`): exact executable and arguments (executed directly without shell interpolation).
- `env` (`Record<string, string>`, optional): extra environment variables merged on top of the node's lookup environment.
- `timeoutMs` (`number`, optional): command timeout in milliseconds (clamped to `5000..600000`, default `180000`).
- `disabled` (`boolean`, optional): when `true`, refuses remote updates for that executor on this machine.

## First installation on Windows

In **Accounts & Nodes → Machine Nodes** or a blocked task’s **Dispatch diagnostics**, select **Check again**. A connected permanent Windows node can check Codex CLI and Antigravity CLI (agy) before it can run any task. If a command is missing, verify the machine and tool, then confirm installation.

The node uses PowerShell as the current Windows user. No global npm is required. The default launchers are `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` and `%LOCALAPPDATA%\agy\bin\agy.exe`. The installer may change the user PATH. The node refreshes its environment and verifies the resolved command and version. Gemini uses `agy`, a separate tool from `gemini`.

Press Esc to cancel before confirming. Update older nodes and check again. For launch errors, timeouts or invalid versions, check the existing installation and permissions. For disabled or unsupported installs, review local settings. On disconnect, wait for the original node’s receipt. After a confirmed failure, check network and write access before checking again.
