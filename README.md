# Tycho (`tycho-native`)

Clean-room TypeScript implementation of **Tycho 3.0**: a lightweight control plane, durable delivery hub, MCP/Git-Wiki collaboration layer, and bilingual Web/PWA console for native AI coding harnesses (`Codex`, `Antigravity / agy`, `Claude Code`, `DSH`, `ACP`).

- **Architecture**: See [DESIGN.md](DESIGN.md) for the core model, SQLite schema, adapter contract, and cutover/rollback design.
- **2.9.44 Parity**: See [PARITY.md](PARITY.md) for the honest capability-by-capability verification matrix and remaining live pre-cutover gates.

---

## Requirements

- **Node.js** `>= 24.12.0` (native TypeScript execution & built-in `node:sqlite`)
- **Git** (for Git Wiki vaults, workspace transfer, and bundle backups)
- **Chromium / Edge** (only required for browser Playwright tests via `TYCHO_BROWSER`)

---

## Quickstart (Isolated Local Setup)

Install dependencies and build the Web Console bundle:

```powershell
npm.cmd ci
node node_modules/typescript/bin/tsc --noEmit
node build.ts
```

Initialize an isolated config directory (generates `host.json` and `node.json` with fresh local secrets; default loopback port `38167`):

```powershell
$dir = Join-Path $env:TEMP 'tycho-dev'
node src/cli/main.ts init $dir
```

Start the Host and AgentNode in two terminals, then mint a one-time console login link:

```powershell
# Terminal 1 — Host daemon (acquires host.pid.json, handles graceful drain on SIGINT/SIGTERM)
node src/cli/main.ts host (Join-Path $dir 'host.json')

# Terminal 2 — Local AgentNode daemon
node src/cli/main.ts node (Join-Path $dir 'node.json')

# Terminal 3 — Check status & mint one-time browser login URL
node src/cli/main.ts status $dir --json
node src/cli/main.ts open $dir
```

> Never store real console keys, node tokens, gateway API keys, or IM secrets in source control, chat logs, or backups. Secrets live exclusively in `0o600` files under `<data>/secrets/`.

---

## Unified `tycho` CLI Reference

Invoke the full CLI via `node src/cli/main.ts <command> [options]` (the root [main.ts](main.ts) entry also remains supported for `init`, `host`, `node`, and `import44`):

| Command | Purpose |
| --- | --- |
| `init [dir]` | Create a fresh isolated `host.json` & `node.json` pair |
| `host <cfg>` / `run [dir]` | Start Host with PID lockfile and graceful drain on shutdown |
| `status [dir] [--json]` | Inspect Host/Node lockfiles and live `/api/health` + `/api/maintenance` |
| `stop [dir] [--node\|--all]` | Gracefully drain and stop Host and/or Node daemon |
| `open [dir] [--remember] [--json]` | Mint a one-time `GET /login?token=...` console login URL |
| `node <cfg>` | Start an AgentNode daemon from a config file |
| `node join <url> [--dir <dir>]` | Pair a new node using the 6-digit admission code flow |
| `node status [dir]` / `node leave [dir]` | Check local node daemon status or stop and remove `node.json` |
| `mcp <install\|status\|remove\|serve>` | Install/manage persistent harness MCP config or run stdio bridge |
| `wiki-mcp <install\|status\|remove\|serve>` | Manage or run dedicated Git Wiki MCP stdio bridge |
| `wiki <list\|log\|revert\|push\|lint> [--data <dir>]` | Offline/local Git Wiki vault inspection and maintenance |
| `backup <dataDir> <destDir>` | Create a SHA-256 & `git bundle verify` online backup (excludes `secrets/`) |
| `backup verify <backupDir>` | Verify backup marker, SQLite integrity, file hashes, and wiki bundles |
| `restore --from <backupDir> --to <dataDir>` | Verify and atomically restore into conservative review mode (rules paused) |
| `doctor <dataDir> [--storage]` | Check SQLite integrity, schema version, orphans, wikis, secrets, and disk usage |
| `service <install\|uninstall\|start\|stop\|status> [--dry-run]` | Render/manage `systemd --user`, `LaunchAgent`, or Windows Task Scheduler specs |
| `update --from <path> [--app-root <dir>]` / `rollback` | Verify SHA-256 release manifest and atomically switch `current`/`previous` |
| `import44 <src> <dest> [--files-root <dir>]` | Read-only migration from a 2.9.44 schema v73 backup into a new directory |
| `export-delta <nativeDataDir> <destDir> [--since-seq <n>]` | Export post-cutover DB writes, files, and Git Wiki commits (read-only, zero secrets); also `export-delta verify <deltaDir>` |
| `rollback-drill <legacyDir> <nativeDataDir> <outDir>` | Stage a verified rollback copy merging post-cutover delta without mutating source |
| `version` / `--help` | Print `TYCHO_VERSION` or CLI usage |

Standalone install scripts live in [install/install.sh](install/install.sh) (POSIX) and [install/install.ps1](install/install.ps1) (PowerShell) with SHA-256 verification and atomic release switching.

---

## Driver maintenance over MCP

Use `get_driver_status` with an optional `machine_id` to read the Host's last snapshot for paired machines in the project. The response includes online status, driver IDs, versions and recent upgrade states. A missing `target_version` means there is no cached upstream reference. This call never starts a process or refreshes a registry. It is available to read-only project connections. Wiki connections have no driver tools. A node connection can select an eligible project with `project_id`.

For a writable connection, call `request_driver_update` once per machine and driver. Use a stable `request_id` for retries.

```json
{"machine_id":"build-worker","driver_id":"codex","request_id":"upgrade-build-worker-01"}
```

- A pending request appears in **Inbox → Cross-machine operations**. One approval covers the displayed built-in updater, any supported fallback to the user directory and verification. The updater follows its latest release channel. A displayed upstream version is a reference. If the recorded plan, version or identity changes, submit a new request.
- An automatic request needs an explicit machine entry in the project or its parent, a matching enabled idle-window policy, a fresh upstream version ahead of the installed one and no active failure cooldown. An empty adapter list authorizes no tools. Custom updater scripts require manual review.
- Read the receipt with `get_driver_status` and the same `request_id`. Reusing the ID returns the existing request, including a rejection. Pending approvals expire after 15 minutes. Revoking the grant blocks subsequent dispatches, including retries after a busy response. It cannot undo an installation already started.
- `exec_node` still requires individual approval. Neither driver tool accepts shell arguments or permission changes. MCP read-only hints help clients distinguish queries from mutations. Client-side approval settings still apply.

## Build, Typecheck & Tests

```powershell
# Typecheck + bundle Web Console into dist/
node node_modules/typescript/bin/tsc --noEmit
node build.ts

# Run full test suite (Windows PowerShell 5.1)
$env:TYCHO_BROWSER = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
$env:TYCHO_CODEX_TEST_BIN = (Get-Command codex.cmd).Source
$env:TYCHO_TEST_CODEX = $env:TYCHO_CODEX_TEST_BIN
node --test --test-concurrency=1 tests/*.test.ts
```

- **Full Single-Candidate Verification**: **48 test files — 116/116 pass, 0 fail, 0 skip** (including real local `codex.cmd`, `agy 1.6.4`, `dsh 0.2.2-rc.5`, Edge Playwright, full 57-table v73 migration [tests/v73-full-migration.test.ts](tests/v73-full-migration.test.ts), and Acceptance #8 live rollback drill [tests/cutover-rollback-m5.test.ts](tests/cutover-rollback-m5.test.ts)).
- Setting `TYCHO_BROWSER` enables all Playwright browser suites (`console`, `console-m4`, `browser`, `desktop`, `web-p0`, `web-m1`, `i18n-m3`, `legacy-continuity`).
- Setting `TYCHO_CODEX_TEST_BIN` and `TYCHO_TEST_CODEX` enables real local `codex app-server` integration tests (including `codex`, `codex-m1`, `legacy-continuity`, and `cutover-rollback-m5`) against an isolated mock Responses provider.
- All automated tests run against temp directories and loopback ports—never touching user home directories or live production services.

---

## v73 Migration & Rollback Drill Runbook

Always rehearse against an **offline copy** of a 2.9.44 backup (`ledger.db`, `files/`, and `wikis/*.bundle`):

```powershell
# 1. Read-only import into a fresh native data directory (source is never mutated)
node src/cli/main.ts import44 C:\path\to\backup\ledger.db C:\path\to\native-stage

# 2. Verify migrated data health and storage layout
node src/cli/main.ts doctor C:\path\to\native-stage --storage

# 3. Review import gaps (unbound topics, suspended schedules, required secret re-entry)
#    Schedules start paused and outbox/inflight start empty by design.

# 4. After testing post-cutover writes, verify lossless delta export & staged rollback
node src/cli/main.ts export-delta C:\path\to\native-stage C:\path\to\delta-out
node src/cli/main.ts rollback-drill C:\path\to\backup C:\path\to\native-stage C:\path\to\rollback-stage
```

Before any real production cutover, complete every item in [PARITY.md § 3](PARITY.md#3-remaining-pre-cutover-live-acceptance-items).

---

## Codebase Size & Discipline

| Codebase | Scope | Files | Physical LOC | vs. 2.9.44 / Cap |
| --- | --- | ---: | ---: | --- |
| Legacy Tycho 2.9.44 (`ea8758d2`) | Product (274,354) + Tests (268,224) | — | 542,578 | Baseline |
| Tycho 3.0 Product (`src/` + `install/` + `build.ts` + `main.ts`) | Product | 92 | 29,394 | **-89.29%** vs. 2.9.44 |
| Tycho 3.0 Tests (`tests/`) | Tests & Helpers | 51 | 12,657 | **-95.28%** vs. 2.9.44 |
| **Tycho 3.0 Total (`measure.py`)** | **Product + Tests** | **143** | **42,051** | **-92.25%** vs. 2.9.44 (**70.08%** of cap; **17,949 headroom**) |
| **Hard Architecture Cap** | **Product + Tests Total** | — | **< 60,000** | Enforced |

The < 60,000 LOC cap is maintained through architectural clarity—delegating execution to native harnesses and avoiding redundant orchestrator layers—never by minifying source, stripping tests, or outsourcing runtime work back to legacy code.
