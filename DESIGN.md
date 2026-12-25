# Tycho 3.0 Architecture (`tycho-native`)

Tycho 3.0 is a clean-room TypeScript rewrite of Tycho 2.9.44 (`ea8758d2`, 542,578 LOC) built from an empty directory under a strict **< 60,000 total LOC** discipline (product + tests). It uses Node.js 24+ native TypeScript execution, `node:sqlite`, `ws`, `esbuild`, and zero runtime dependency on legacy Tycho.

---

## 1. Core Architectural Thesis

Tycho 3.0 separates **ownership** strictly across three boundaries:

```mermaid
flowchart LR
  UI["Web Console / PWA / Desktop Shell (src/web)"] -->|"HTTPS + SSE + Ed25519 Origin"| Host["Host Control Plane (src/host + src/modules)"]
  IM["WeCom / Weixin iLink / Webhooks (src/modules/im)"] -->|"Signed Inbound + Reply Codes"| Host
  MCP["External Clients via stdio/HTTP MCP (src/modules/mcp*)"] -->|"Scoped Token"| Host
  Host -->|"SQLite WAL + FTS5 + Atomic Backup"| DB[("host.db + files + Git Wikis")]
  Host <-->|"WS /link + Versioned Protocol"| Node["AgentNode Daemon (src/node)"]
  Node -->|"HarnessAdapter Contract"| Drivers["Native Harnesses: Codex / Agy / Claude / DSH / ACP (src/drivers)"]
  Drivers <-->|"Native Thread + Queue + Approvals"| Native["Independent Local Native Sessions"]
```

1. **Native harnesses own execution**: Thread lifecycle, turn queues, model/effort/permission controls, and native tool approvals stay inside Codex, Antigravity (`agy`), Claude Code, DSH, or ACP. Tycho never wraps them in a competing orchestrator or re-implements their execution loops.
2. **Host owns durable delivery, authorization, and state projection**: `Host` (`src/host/`) records user messages, delivery receipts, outbox jobs, in-flight markers, project/machine scopes, schedules, MCP tokens, Wiki/Skill grants, IM bindings, and console/desktop auth in a single relational SQLite database (`host.db`).
3. **Nodes own local processes**: `AgentNode` (`src/node/`) manages local `Native` instances per topic, executes approved cross-machine operations, captures/prepares Git workspace transfers, mirrors personal skills safely, and reports native events back over WebSocket (`/link`).
4. **Clients are pure projections**: The Web Console (`src/web/`) projects native events, timeline folds, receipts, drafts, and module state over HTTP + SSE without embedding harness-specific state machines.

### Core Invariants

- **Directory ≠ Thread**: Multiple projects or topics can share one working directory while binding distinct native threads.
- **No blind replay on unknown state**: A job with an unconfirmed or unknown outcome keeps its original request ID and is surfaced as `unconfirmed`—never re-issued with a new ID.
- **Zero provider or machine leakage in Core**: Harness quirks, CLI flags, login parsers, and control schemas live strictly inside `src/drivers/*`.
- **Independent native sessions never stop for Tycho maintenance**: Draining or upgrading Tycho waits only for Tycho-initiated writes, deliveries, transfers, and operations; live native Desktop/CLI sessions continue uninterrupted.

---

## 2. Layered `src/` Directory Map

| Layer | Directory | Responsibility |
| --- | --- | --- |
| **Contracts** | [src/contracts/](src/contracts/) | Pure TypeScript contracts (`native.ts`, `api.ts`, `protocol.ts`, `errors.ts`): `HarnessAdapter`, `NativeEvent`, `Control`, `TYCHO_VERSION`, structured `Fault` codes (`409 REVISION_CONFLICT`, `503 MAINTENANCE_PAUSED`, etc.). Zero runtime coupling to adapters or storage. |
| **Storage** | [src/store/](src/store/) | Versioned relational SQLite schema ([schema.ts](src/store/schema.ts)) and transactional store ([store.ts](src/store/store.ts)) with `PRAGMA user_version = 1`, WAL mode, `SAVEPOINT` nested transactions, post-commit hooks, and FTS5 trigram search. |
| **Host Core** | [src/host/](src/host/) | HTTP/SSE server ([server.ts](src/host/server.ts)), durable delivery hub ([hub.ts](src/host/hub.ts)), WebSocket node link with version negotiation ([node-link.ts](src/host/node-link.ts)), auth/passphrase/6-digit admissions ([auth.ts](src/host/auth.ts)), Ed25519 desktop bridge ([desktop-bridge.ts](src/host/desktop-bridge.ts)), scope enforcement ([scope.ts](src/host/scope.ts)), 3-state maintenance drain ([maintenance.ts](src/host/maintenance.ts)), SSE broker ([sse.ts](src/host/sse.ts)), admin/inspect routes ([routes/inspect.ts](src/host/routes/inspect.ts)). |
| **Agent Node** | [src/node/](src/node/) | Local daemon ([node.ts](src/node/node.ts)) owning `Native` instances, durable `node.db` dedupe (`seen_jobs`, `active_work`, `out_events`), filesystem/Git inspector ([inspector.ts](src/node/inspector.ts)), and personal skills mirror/rollback ([skills-sync.ts](src/node/skills-sync.ts)). |
| **Harness Drivers** | [src/drivers/](src/drivers/) | Dynamic adapter registry ([registry.ts](src/drivers/registry.ts)), shared stdio/JSON-RPC utilities ([stdio.ts](src/drivers/stdio.ts)), and isolated native adapters: [codex.ts](src/drivers/codex.ts) (+ `codex-rpc.ts`, `codex-controls.ts`, `codex-rollout.ts`), [agy.ts](src/drivers/agy.ts), [claude.ts](src/drivers/claude.ts), [dsh.ts](src/drivers/dsh.ts) (+ `dsh-headless.ts`), and [acp.ts](src/drivers/acp.ts). |
| **Domain Modules** | [src/modules/](src/modules/) | Pluggable Host routes & lifecycle hooks: work/schedules/mail/handoff ([work.ts](src/modules/work.ts)), continuity preview ([continuity.ts](src/modules/continuity.ts)), MCP HTTP + stdio CLI ([mcp.ts](src/modules/mcp.ts), [mcp-client.ts](src/modules/mcp-client.ts), [mcp-cli.ts](src/modules/mcp-cli.ts)), config proposals & revert ([proposals.ts](src/modules/proposals.ts)), security action cards ([action-cards.ts](src/modules/action-cards.ts)), identity/gateway/secrets ([identity/](src/modules/identity/)), cross-machine ops ([operations/](src/modules/operations/)), workspace handoff & transfer ([handoff.ts](src/modules/handoff.ts), [transfer/](src/modules/transfer/)), Git Wiki & ACL/lint ([wiki/](src/modules/wiki/)), personal skills ([skills/](src/modules/skills/)), IM channels & DND ([im/](src/modules/im/)), online backup & doctor ([backup.ts](src/modules/backup.ts)). |
| **Migration & Cutover** | [src/migration/](src/migration/) | Read-only 2.9.44 schema v73 importer ([legacy.ts](src/migration/legacy.ts) + [v73/identity.ts](src/migration/v73/identity.ts), [v73/wiki.ts](src/migration/v73/wiki.ts), [v73/skills-im.ts](src/migration/v73/skills-im.ts), [v73/work-state.ts](src/migration/v73/work-state.ts)) and post-cutover delta exporter / staged rollback engine ([delta.ts](src/migration/delta.ts)). |
| **CLI & Lifecycle** | [src/cli/](src/cli/) | Unified `tycho` CLI ([main.ts](src/cli/main.ts)), PID lockfiles & 6-digit node pairing ([pairing.ts](src/cli/pairing.ts)), OS service specs & atomic release updater ([service.ts](src/cli/service.ts)), plus installers ([install/](install/)). |
| **Web Console & PWA** | [src/web/](src/web/) | Zero-framework TypeScript console ([main.ts](src/web/main.ts), [chat.ts](src/web/chat.ts), [timeline.ts](src/web/timeline.ts), [content.ts](src/web/content.ts), [question.ts](src/web/question.ts), [desktop.ts](src/web/desktop.ts), [sw.ts](src/web/sw.ts), [i18n.ts](src/web/i18n.ts), [modules/](src/web/modules/)), bundled via [build.ts](build.ts). |

---

## 3. Relational SQLite Schema & Storage Discipline

Tycho 3.0 eliminates 2.9.44's ad-hoc KV tunneling (`setting` blobs for primary entities) and untyped JSON buckets in favor of versioned relational tables in [src/store/schema.ts](src/store/schema.ts):

- **Three isolated databases** with `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, and `PRAGMA user_version = 1` (rejecting unsupported future versions with `SCHEMA_VERSION_UNSUPPORTED`):
  - **Host (`host.db`)**: 36 relational tables (`projects`, `machines`, `topics`, `events`, `receipts`, `outbox`, `inflight`, `pending_requests`, `files`, `browser_sessions`, `scopes`, `login_attempts`, `work_items`, `schedule_rules`, `schedule_fires`, `proposals`, `mail_messages`, `accounts`, `account_usage`, `operations`, `captures`, `transfers`, `wiki_vaults`, `skill_sources`, `skill_grants`, `im_channels`, `im_bindings`, `im_sources`, `im_fires`, `im_outbox`, `im_notices`, `im_ids`, `im_replies`, `im_quotes`, `im_seen`, `im_desks`), plus the `events_fts` FTS5 virtual table and bounded auxiliary `meta_kv`.
  - **Node (`node.db`)**: `out_events`, `seen_jobs`, `active_work`, `prepared_folders`, `topic_threads`.
  - **Ops (`ops.db`)**: `op_receipts` for idempotent cross-machine execution receipts.
- **Unique & partial indexes**: `idx_topics_native_binding` enforces unique `(node, driver, thread) WHERE thread IS NOT NULL`; `events.source` enforces idempotent event ingestion; `events_fts` (`fts5` with `trigram` tokenizer + `ai`/`ad`/`au` triggers) indexes `user` and `answer` bodies for fast CJK/Latin search.
- **Nested `SAVEPOINT` transactions & post-commit hooks**: `Store.write()` supports safe re-entrant transactions and runs SSE/observer callbacks strictly after outer commit (`store.after()`).
- **WAL checkpointing & secret isolation**: `Store.checkpoint()` runs `PRAGMA wal_checkpoint(TRUNCATE)` on drain pause and backup snapshots (`VACUUM INTO`). Plaintext credentials (`secrets/passphrase`, gateway keys, IM tokens, webhook HMAC keys) live **only** in `0o600` (+ Windows `icacls`) files under `<data>/secrets/`, never in `host.db` and never copied into backups or delta bundles.

---

## 4. Uniform `HarnessAdapter` Plugin Contract

All native tools implement `HarnessAdapter` ([src/contracts/native.ts](src/contracts/native.ts)) and register in [src/drivers/registry.ts](src/drivers/registry.ts):

```ts
export interface HarnessAdapter {
  readonly id: string
  readonly label: string
  open: DriverFactory
  discover(installed: InstalledDriver): Promise<DiscoverResult>
  parseStatus?(output: string, exit: number | null): Partial<DiscoverResult>
  signInArgs?(installed: InstalledDriver): string[] | undefined
  configureGateway?(installed: InstalledDriver, gateway: GatewaySpec): InstalledDriver
  listThreads?(installed: InstalledDriver, cwd?: string, limit?: number): Promise<ThreadSummary[]>
  previewThread?(installed: InstalledDriver, threadId: string, cwd?: string, limit?: number): Promise<ThreadPreview | null>
  normalizeUsage?(raw: unknown): Usage | undefined
}
```

- **Built-in adapters**: `codex`, `agy`, `acp`, `claude`, `dsh`.
- **Dual control model**: Each `Control` exposes `actual` (observed live native value) separately from `current` / next-turn selection, `scope` (`session` | `launch` | `turn`), `sticky` persistence warnings, and `requiresConfirm` / `risky` gates (e.g., Turbo mode requires explicit confirmation and is stripped from IM inputs).
- **Four distinct delivery states**: Node `ack`, native queue receipt, actual turn `start`, and terminal `end` are modeled as separate events so mid-turn drops or restarts never fabricate completion.

---

## 5. 3-State Maintenance Drain & Safe Cutover

Tycho's maintenance controller ([src/host/maintenance.ts](src/host/maintenance.ts)) coordinates clean shutdowns, backups, and upgrades without disturbing independent native sessions:

```mermaid
stateDiagram-v2
  [*] --> running
  running --> draining: "beginDrain (graceful)"
  running --> paused: "drain (when idle)"
  draining --> paused: "busy counts == 0 + WAL checkpoint"
  draining --> running: "resume"
  paused --> running: "resume"
```

- **Tracked Tycho-owned busy counts**: `operations` (running cross-machine ops), `outbox`, `active` (in-flight turns), `transfers` (unconfirmed workspace transfers), `imOutbox` (`ready`/`unconfirmed`), `queries` (active node inspect probes), and `writers` (active HTTP POST writes).
- **Bypass routes during `draining`/`paused`**: `/api/maintenance`, `/api/logout`, `/api/login`, and `/api/admissions{,/claim}` remain accessible so operators can never lock themselves out.
- **Independent sessions excluded**: Native Desktop clients and passive observers are never blocked or terminated during drain.

---

## 6. Explicit 2.9.44 Bloat Cut List

Legacy Tycho 2.9.44 reached 542,578 LOC largely through parallel orchestration infrastructure that duplicated native harness capabilities. Tycho 3.0 **deliberately cuts** these subsystems (archiving their historical records read-only during v73 import where applicable):

- Legacy multi-layer task orchestrator, custom agent runner, and router state machine (`task` / `run` / `router_call` execution loops — replaced by native harness execution + lightweight Work/Continuity tracking).
- Automated Git worktree manager and background branch pool management (replaced by explicit on-demand Git workspace handoff & transfer in [src/modules/handoff.ts](src/modules/handoff.ts)).
- Account/key pooling, round-robin secret rotation proxies, and embedded telemetry/replay harnesses (replaced by per-machine native login + explicit custom gateway config in [src/modules/identity/](src/modules/identity/)).
- Automated SSH self-repair daemons and remote host mutators (replaced by explicit 6-digit node pairing + user-approved scoped operations in [src/modules/operations/](src/modules/operations/)).
- Unstructured `setting` JSON table as primary storage (replaced by typed relational tables in [src/store/schema.ts](src/store/schema.ts)).

---

## 7. Zero-Data-Loss v73 Cutover & Bidirectional Rollback

Cutover from 2.9.44 (schema v73 `ledger.db`) to 3.0 (`host.db`) is designed to be **non-destructive and reversible**:

1. **Read-only v73 import (`import44` via [legacy.ts](src/migration/legacy.ts) and [v73/identity.ts](src/migration/v73/identity.ts), [v73/wiki.ts](src/migration/v73/wiki.ts), [v73/skills-im.ts](src/migration/v73/skills-im.ts), [v73/work-state.ts](src/migration/v73/work-state.ts))**: Opens the 2.9.44 backup database strictly read-only (`{ readOnly: true }`, `PRAGMA query_only = on`) and writes into an atomically staged target directory. It migrates core projects/topics/messages/files plus domain data (accounts without plaintext secrets, Git Wiki bundles verified via `git bundle verify` + `git fsck --full`, skills/IM/webhooks/alarms/work/proposals/desktop tombstones), accounts for all 57 v73 tables (`36` migrated + `20` dropped-legacy + `sqlite_sequence`, `0` unaccounted), suspends legacy schedules (`enabled = 0`), sets `outbox = 0` and `inflight = 0` (never replaying historical turns), and records cutover watermarks in `meta_kv('migration', 'v73')`.
2. **Online verified backup & doctor (`src/modules/backup.ts`)**: Snapshots SQLite via `VACUUM INTO` + `PRAGMA quick_check`, hashes every attachment, bundles every Git Wiki via `git bundle create --all` + `git bundle verify`, excludes `secrets/`, and puts restored instances into conservative review mode (`schedule_rules.enabled = 0`, `meta_kv('restore', 'pending')`).
3. **Post-cutover delta export & staged rollback ([src/migration/delta.ts](src/migration/delta.ts))**: Reads `host.db` strictly read-only after cutover, exports all post-cutover events/receipts/work/operations/mail/files (SHA-256 verified) and new Git Wiki commits (verified bundles) with zero plaintext secrets, and applies them onto a fresh staged copy of the preserved 2.9.44 directory (`applyDeltaToStagedLegacy`)—ensuring neither the original 2.9.44 backup nor post-cutover work is ever lost.
