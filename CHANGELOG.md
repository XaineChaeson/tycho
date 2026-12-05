# Changelog

All notable changes to Tycho are documented in this file.

> **Versioning note**:
> - **Unified Mainline Releases** use a single `v<major>.<minor>.<patch>` tag stream (e.g., `v0.2.29`), bundling both the Host/Node Server archive (`tycho.tar.gz`) and all cross-platform Desktop Thin-Shell installers. When `desktop/` is unchanged, CI verifies and carries forward the existing Desktop binaries transparently without triggering unnecessary desktop reinstall prompts.

## [Unreleased]

### Highlights (A Wiki grant decides the context, not what a turn may read — no ledger change)

- **Filtering the context and barring a read were one question; they are two now.** A project's Wiki grant still decides what enters **its** context — the resident injection, the default catalog, the default `search_wiki` — and what it may write, so the signal-to-noise ratio of a brief and its KV cache are exactly what they were. What no longer comes from the grant is an explicit on-demand read: a Router turn, a project's Lead and a Worker round reach the whole vault they are mounted on when they name the place themselves (a `projects/<room>/` prefix, `include_other_rooms`, or a `read_wiki` citation), and the target page's own `projects` frontmatter no longer refuses a read its caller asked for by name. The four default paths, the resident injection and every write are byte-for-byte what they were.
- **The one hard boundary left is where the turn came from.** The Host already stamps every inbound batch from the ledger (`projectMessageOriginOf`: `owner` / `internal` / `external`, `external` outranking the owner's own words, inherited across `message_project`); that stamp now also decides how far a Wiki read reaches. An `external` turn — a colleague `@`-ing the bot in a bound group chat, an external webhook — is mechanically narrowed to the shared directories and its own project's room, a wider request is refused by name rather than answered narrow, and the backlinks such a read returns are filtered the same way, so no title or path of another project's room can leak. The second boundary is physical and unchanged: a Wiki repository the project is not mounted on stays unreadable, unsarchable, unlistable and unwritable.
- **The v64 switch is retired, and the ledger keeps its bytes.** The `wiki_grant.read_all_rooms` column stays in the schema and in existing rows — no `DROP COLUMN`, no version bump: `SCHEMA_VERSION` stays `65`, `NODE_PROTOCOL` stays `7`, `package.json` stays `0.2`. The program no longer reads it, writes it or exposes it, rows holding `0` or `1` open and behave identically, and the Console's grant panel replaces the checkbox with three plain sentences: what the default scope is, that any trusted turn reads the vault on demand, and that writes stay inside the granted directories and the project's own room.

### Highlights (The usage report files a round without reading its input — Ledger 64 → 65)

- **Ledger 64 → 65: what a round is filed under is parsed once, where the round is written.** `run` gains four narrow columns — the role and tier the usage report groups by, and the executor a task card and the Router's list of resumable threads name — filled by one shared parse of the snapshot (`service/run-meta.ts`) that the write entry and the upgrade both call. The usage report and `listRecentResumableTasks` read those columns instead of `json_extract(run.snapshot_json, …)`, so summing a year of rounds no longer walks every round's recorded brief. Measured on a synthetic ledger of 300 rounds of 256 KB: `usageReport` p50 170 ms before, 1.16 ms after, with the two answers byte-identical over six windows.
- **The table is made again, because where a column sits is a performance decision.** SQLite keeps the tail of a record that does not fit in its page in overflow pages, so a column appended by `ALTER TABLE` — behind `snapshot_json` — is reached by walking that whole chain. The v65 step therefore rebuilds `run` with the small columns first and the recorded input last (the narrow columns sit before it), copies the rows in rowid order, remakes the indexes the new table lost and checks `PRAGMA foreign_key_check` before and after. A fresh ledger lays the same record out from the same definition (`RUN_TABLE_COLUMNS`). Measured over 200 rounds of 200 KB: the same query costs 22 ms with the columns appended after the snapshot against 0.05 ms with this order.
- **Nothing a round recorded moved.** `run.snapshot_json` is byte for byte what it was, the historical details, snapshot reads and session recovery read it exactly as before, and the only reader that changes behaviour is one that used to fail: a round whose snapshot is not JSON at all now leaves that round's dimensions empty and answers for the rest of the report, where one corrupt row used to fail the whole page. Opening a v64 ledger keeps `<dataDir>/ledger.before-v65.db`; `SCHEMA_VERSION` is `65` and `package.json`'s `version` stays `0.2`, `NODE_PROTOCOL` stays `7`.

### Highlights (Context view with a real injection preview, on-demand cross-room reads — Ledger 63 → 64)

- **The project Context tab says what a round is actually handed.** Alongside the effective Wiki and skills it now shows an **injection preview** for three roles: the Router, a chosen domain lead, or a Worker on a chosen machine with optional named on-demand skills. It reads `GET /api/projects/:id/context-preview`, which calls the very functions a round calls — `routerKnowledgeMaterial` for the Router or a lead, `fitWikiForRound` + `fitSkillsForRound` in the dispatcher's own order for a Worker — and returns per-block bytes against `router.materialKb` / `wiki.briefLimitKb`, a per-entry fitting report (whole text, catalog line, snapshot file, natively synced, clipped, not carried) and the real injected text to copy. The fitting functions return that report only when a caller asks for it, so a Run snapshot still records what was delivered rather than the budget it was fitted to.
- **The view reads more of what it already knew.** Every on-demand page of a vault is listed with its title, path and frozen-commit citation (and filtered by hand); a domain lead's own `*.md` prefix resolves to that page's title and citation; each managed or directory skill shows its source, bytes, write-up path and the machines it applies to **by host name**, together with each authorized machine's native-mirror state — already synced, or skipped because that machine keeps its own same-named directory (the reason travels; the machine's source text and absolute paths never do). A machine's skill report keeps its `skipped` half now, and a machine-local skill that collides with a managed one is flagged.
- **Ledger 63 → 64: an on-demand read of another project's room.** `wiki_grant.read_all_rooms` (default `0`) is the owner's explicit switch. `wikiProjectReachesPath` takes an `allowOtherRooms` option and `wikiPageReadableByProject` is its page half; `wikiPageVisibleToProject` keeps its strict meaning, so the resident injection, the default catalog and the default `search_wiki` are byte-for-byte what they were. With the switch on, a caller that names another project's room by hand — a `path_prefix` at `projects/`, `include_other_rooms`, or a `read_wiki` citation — is answered read-only; `write_wiki` never reads the switch and still refuses cross-room writes outright. The Console's grant dialog makes the directory scope an explicit choice — **per directory** (at least one prefix) or **whole shared vault** (an explicit empty prefix list, with the reach spelled out) — and flags an existing empty-prefix grant as covering the whole shared vault, so merely ticking `can_propose` with the prefix box empty can no longer widen a grant by accident. Opening a v63 ledger keeps `<dataDir>/ledger.before-v64.db`, adds the column in one transaction and rewrites no existing grant.
- **Two Wiki reads answered less than they knew.** `read_wiki` and the Console's page route answered `backlinks: []` whenever a commit was named, even the published one: one `computeBacklinks` helper now answers from the live index under the caller's own reach, and an eight-character citation of the indexed commit is that commit rather than "another commit" whose backlinks were dropped.
- **Dispatch: a preference is not a session, and a failed start is not a session.** The executor a Task prefers is read before session affinity: when the regular pick would take the preferred executor, the previous round's session is not continued (a preference that nothing in the pool can honour still leaves the session alone), and a round that ended `failed` with no receipt never has its `session_ref` reused.
- **Removed.** `ledger.effectiveContext` and `buildEffectiveContext` had no production caller; the Console reads the fitting report from the same functions a round uses.
- **Unchanged.** `NODE_PROTOCOL` stays `7` and `package.json` `version` stays `0.2`; the four Wiki tool names and their grants, the two-level visibility, patrol, CAS and human-locked protection, the per-round `tycho-wiki` MCP and the whole dispatch/settlement path keep working as before.

### Highlights (Single-Track Git Markdown Wiki, Four Unified Wiki Tools — Ledger 60 → 61)

- **One store of knowledge (ledger 61).** Knowledge is a Git Markdown Wiki under `<dataDir>/wiki/`: created with zero configuration on first use, optionally bound to a remote, read at a commit the project is granted, written through a directory-level `write_policy` (longest matching prefix wins) and page-scoped CAS, with `## My Notes` and human-locked sections protected, a lint/patrol pass, one-click `Revert` of a committed revision, and `git bundle` backups. Skills stay orthogonal: `<dataDir>/skills/<slug>/SKILL.md` plus a ledger binding, and Git-backed skill sources of their own.
<!-- historical -->
  The SQLite library is gone: `knowledge`, `knowledge_revision`, `knowledge_proposal`, `knowledge_evidence` and `knowledge_client` are dropped, together with `cross_project_ref` and `task.knowledge_json`; the retired MCP/KB tool names were `get_working_context`, `search_library`, `read_library`, `propose_learning`, `propose_wiki_update`, `list_project_refs`, `read_project_ref` and `curate_knowledge`.
<!-- /historical -->
- **Four tools replace nine.** `list_wiki`, `search_wiki`, `read_wiki` and `write_wiki` (`service/library.ts`, grants `read` / `write`) serve the Router, a project's Lead and the per-round `tycho-knowledge` MCP. The Console splits the old page into a knowledge base at `/wiki` (vaults, write policy, page reader, pending revisions, change stream with `Revert`) and a skills page at `/skills` (host directory bindings plus Git skill sources).
- **Upgrade from v60.** `Db` keeps `<dataDir>/ledger.before-v61.db` and runs the in-ledger step: page scope and write policy become vault/page columns, entries the offline export left behind are written into the Wiki and committed, each project's own room `projects/<project>/` is opened, lead prefixes are mapped to page paths, retired knowledge Tasks close, and the old rulings and non-terminal proposals the one store cannot carry are audited as `migration.legacy_decisions_uncarried` / `migration.knowledge_proposals_uncarried`. Run `node scripts/migrate-knowledge-to-wiki.ts` offline first (`--dry-run`, `--map`, optional `--merge <id>=<path>`); a write failure there or in the in-ledger step fails closed and rolls the step back, and rollback means restoring the pre-upgrade ledger (v60 cannot open a v61 one). See the [upgrade guide](docs/guide/operations.md) and the [design retrospective (中文)](docs/notes/2026-12-03-wiki-unification.md).

### Highlights (Intra-Project Task Contracts retired — Ledger 62 → 63)

- **One store, one context tab.** Knowledge stays a single Git Markdown Wiki; skills stay `<dataDir>/skills/<slug>/SKILL.md` plus their ledger bindings. The project tab is just the read-only context view of that project — effective Wiki plus skills — and is now **Context** (「上下文」) at the same `#/projects/:id/collaboration` URL. `GET /api/projects/:id/collaboration` keeps serving that view.
- **Ledger 62 → 63.** Opening a v62 ledger keeps `<dataDir>/ledger.before-v63.db` and runs one step in a single transaction; a failure rolls the step back and leaves the ledger as it was, and rollback means restoring the pre-upgrade ledger.
<!-- historical -->
  The step marks `message` rows with `channel='internal' AND external_id LIKE 'contract:%' AND state='received'` as `ignored`, so a notice of the retired vocabulary never reaches a turn, and records the retirement in the ledger's change log. Then it drops the `task_contract` table and its three indexes `task_contract_by_project`, `task_contract_by_producer` and `task_contract_by_consumer`. Removed from the server: `service/collaboration.ts`; the five orchestration MCP tools `create_task_contract`, `list_task_contracts`, `deliver_task_contract`, `block_task_contract` and `clarify_task_contract`; the five HTTP endpoints `POST /api/projects/:id/contracts`, `POST /api/projects/:id/contracts/:contractId/deliver`, `POST /api/projects/:id/contracts/:contractId/block`, `POST /api/projects/:id/contracts/:contractId/clarify` and `DELETE /api/projects/:id/contracts/:contractId`; the ledger's contract wake listener/reconciler and the `messages.taken` / `messages.beforeTake` contract mounts; the dispatcher/snapshot contract injection and the brief's contract section; and the Console contract panel (create / deliver / block / clarify / delete).
<!-- /historical -->
- **Unchanged.** `NODE_PROTOCOL` stays 7 and `package.json` `version` stays `0.2`; the Wiki, skills, two-level visibility, patrol, CAS and human-locked protection and the per-round MCP keep working as before.

## [0.2.62] - 2026-12-03

- **Dispatch and acceptance (ledger 60).** Tasks default to `standard`; use `light` for lower-cost work. A Skill and the native harness can carry a local workflow through implementation and testing. Request independent review when a second executor should check a frozen product, and set `review_focus` to name the evidence to inspect.
- **Scheduling and diagnostics.** Committed events wake the dispatcher to place batches. Eligible failures before work starts can switch logins once per revision. Settlement checks project grants, the review verdict when required, and owner acceptance. The Usage page exposes a read-only performance report.
- **Inputs and source access.** Use `/` for skills and `@` for project context in Console chat. For managed GitHub access, nodes fetch over HTTPS with askpass. Review workers start after the managed credential has been removed.
- **Upgrade from v59.** Back up the ledger before migration. Historical run snapshots retain the inputs actually used. See the [upgrade guide](docs/guide/operations.md) and the [design retrospective (中文)](docs/notes/2026-12-03-role-retirement.md).

## [0.2.31] - 2026-11-30

### Highlights (Usage Page White-Screen Fix, Full Page Audit & Account-Level Quota Grouping)
- **Root-Cause Fix for White-Screen on Spend (`消耗`) & Global Segmented Controls**:
  - Fixed a subtle layout bug where `<input type="radio" className="sr-only">` inside `Segmented` (`console/src/components/ui/segmented.tsx`) lacked a `relative` containing block on `<label>` and `[data-scroll]` (`console/src/components/page-scroll.tsx`), allowing focus to target `y > 1200px` inside `<main className="overflow-hidden">` (`console/src/components/shell.tsx`) and programmatically scroll `<main>` past the entire page into an unrecoverable white void.
  - Applied triple defense-in-depth: pinned every `Segmented` radio input at `top-0 left-0` inside a `relative` `<label htmlFor={id}>`, added `relative` to `PageScroll` and all `sr-only` file-input wrappers, and switched `<main>` to `overflow-clip` so `<main>` can never become a programmatic scroll container.
- **Full Usage Page (`#/usage`) Stability & UX Polish**:
  - Kept the previous window's Spend report (`placeholderData: keepPreviousData`) and Competence panel (`console/src/components/competence-panel.tsx`) rendered at subtle reduced opacity while switching `7 天` / `30 天` / `90 天`, eliminating layout collapse and scroll jumps during network fetches.
  - Replaced the empty `$1` blank chart when clicking `标价折算` on unpriced executors (Codex / dsh / Gemini) with a clear explanation card and one-click「切回 Token 视图」action; reset chart hover bounds on range/metric switches, prevented x-axis tick collisions, and enabled keyboard-focusable horizontal scroll wrappers on tables.
  - Rolled server-verified alias machine logins cleanly into their primary account under `按账号` spend view and eliminated duplicate「已合并 N 处同订阅登录」clutter beneath merged multi-machine account cards.
- **Account-Level Quota Grouping for `agy` (`gemini`) & `dsh` (Zero Per-Machine Noise, Distinct Accounts Preserved)**:
  - Added local non-secret identity extraction (`Adapter.localIdentity`) for `gemini` (`adapters/gemini.ts`: masked email + one-way SHA-256 `quotaOwner` from `~/.gemini/antigravity-cli/antigravity-oauth-token` / `google_accounts.json`) and `dsh` (`adapters/dsh-machine-quota.ts`: one-way SHA-256 `quotaOwner` per active route/credential), wired into `node/executors.ts` and merged cleanly with `identityTalk` (`planLabel`).
  - Upgraded `service/http.ts` `groupLogins()` to 2-pass account grouping: Pass 1 groups by verified `organizationId` / `quotaOwner` / `accountLabel+routeLabel` (hard invariant: distinct explicit accounts never merge); Pass 2 bridges unlabeled OS-keyring-locked or offline machines (e.g. Windows `agy` DPAPI) via exact non-expired rolling quota-cycle `resets_at` second + route + non-conflicting plan, while keeping accounts with different reset cycles or `resets_at: null` strictly separate.

## [0.2.30] - 2026-11-30

### Highlights (Legacy Desktop Client Seamless Upgrade Bridge via Host `/api/desktop/latest`)
- **Host-Proxied Unified Desktop Update Bridge**:
  - Upgraded `service/host-update.ts` (`desktopLatestManifest()` & `resolveDesktopDownload()`) and `service/http.ts` (`GET /api/desktop/latest` & `GET /api/desktop/download/:name`) so unified `v*` GitHub Release desktop binaries and verified SHA-256 digests are automatically bridged through the Host (with on-demand verified caching under `<TYCHO_DATA>/desktop-releases/cache/`).
  - Enables all existing `v0.2.0`–`v0.2.3` desktop clients (which only searched `app-v*` tags directly on GitHub) and intranet clients to discover and 1-click upgrade smoothly to Desktop Shell `v0.2.4` via their connected Host without manual download.

## [0.2.29] - 2026-11-30

### Highlights (Unified Version & Update Center + Single Mainline Release Pipeline — Ledger 53, Zero Migration)
- **Clickable Top-Left Version Pill & Unified「版本与更新中心」(`VersionUpdateDialog`)**:
  - Turned the top-left sidebar version badge (`0.2.28` / `↑ v0.2.29`) in `console/src/components/shell.tsx` into a permanent clickable trigger and added a top-level **「版本与更新」** action in the Settings header (`console/src/pages/settings.tsx`) — no more hunting deep inside「设置 › 上线」to check for updates.
  - Built `console/src/components/version-update-dialog.tsx` on native top-layer `<dialog>` (`showModal()`, `closedby="any"` + pointer-bounds fallback, modal `overscroll-behavior: contain`) consolidating:
    1. **Tycho Host (Single Primary Version)**: live version, immediate check, release notes, SHA-256 verification, and 2-step safe one-click upgrade (nested native `<dialog>` confirmation stacking cleanly in Top Layer);
    2. **Execution Nodes**: live sync summary (`N/N 已与主机同步` / pending auto-sync / failed nodes) with per-machine version list and 1-click jump to Machines;
    3. **Desktop Thin-Shell**: calm shell runtime status & 1-click shell update inside Tauri Desktop (`tycho-desktop://check-update` / `install-update` + live `tycho-desktop-update` bridge event), or direct platform download chips in Web Browser.
- **Unified Mainline GitHub Release Pipeline (Plan A — Eliminates `v*` vs `app-v*` Split)**:
  - Upgraded `.github/workflows/server-release.yml` with a `plan` job comparing `git rev-parse HEAD:desktop` against the previous release's `desktop-manifest.json`: rebuilds Windows / macOS / Linux Tauri installers in parallel only when `desktop/` changes; otherwise downloads, SHA-256 verifies, and carries forward the 5 unchanged desktop binaries straight into the unified `v0.2.x` Latest Release with unified `SHA256SUMS` / `SHA256SUMS.txt`.
  - Upgraded `service/host-update.ts` (`pickLatestDesktopRelease()`) and `desktop/src-tauri/src/updater.rs` (`resolve_github_update()`, bumped to Desktop Shell `v0.2.4`) to extract desktop shell semver from unified `v*` release asset filenames (`Tycho-<shell_ver>-...`) while preserving full backward compatibility with legacy `app-v*` releases — carrying unchanged desktop binaries into future `v0.2.x` releases never triggers false desktop reinstall prompts.

## [0.2.28] - 2026-11-30

### Highlights (Burn-Rate Load Balancing, Verified Multi-Account Slots, Tycho Self-Configuration Engine & Parameter UI Redesign — Ledger 53, Zero Migration)
- **Smart Burn-Rate-Aware Load Balancing & Per-Machine Concurrency Cap**:
  - Upgraded `pickLogin` & `dispatcher` scheduling inside P1 / P2 priority slots to weigh active session count alongside **burn-rate scarcity** (`quotaPressureOf()` in `shared/dispatch-slots.ts`), factoring in window usage, reset horizon (`resets_at`), and quota kind (`subscription` vs `unlimited` vs `payg` vs `unknown`). Soon-to-reset abundant subscriptions (e.g. Gemini 5h/7d) are consumed ahead of scarce long-horizon quotas (e.g. Codex 7d near limit) and ahead of unknown/pay-as-you-go accounts (fixing the previous `usage ?? 0` bias).
  - Changed `quota.warnPercent` default from `100` → **`85`** so P1 accounts above 85% automatically spill over to healthy P2 accounts, and continuation affinity (`resumableAffinity()`) yields when the pinned login exceeds `warnPercent` and a fresh alternative is available.
  - Added `dispatch.maxRunsPerMachine` (default `0` = unlimited, UI label **「单机最大并行会话数」**) enforced in `runner/runner.ts` (`findMachine()`).
  - Split unverified/distinct multi-machine logins (e.g. multiple `agy/gemini` machines without verified identity) into independently slottable rows in `DispatchSlotsPanel`, with backward-compatible fallback inheritance from legacy `executor:<exec>` keys.
- **Tycho Self-Configuration Engine & Router MCP Tools (Project & Global Scope)**:
  - Added `service/config-proposals.ts` with a strict security allowlist (`AGENT_TUNABLE_SETTINGS` — never touching secrets, tokens, ports, host URLs, gateways, IM channels, `router.cli`, permissions, or `config.agentAutoApply` itself), supporting 5 structured change kinds (`global_setting`, `global_dispatch_slots`, `project_dispatch_slots`, `project_router`, `login_max_runs`) with deduplication, `before → after` diffs, 1-click **Approve / Reject / Revert**, and optional `config.agentAutoApply` autopilot (default `false`).
  - Added 3 Router MCP tools (`get_dispatch_policy`, `propose_config_change`, `list_config_proposals`) and HTTP endpoints (`GET /api/config-proposals`, `POST /api/config-proposals/:id/{approve,reject,revert}`, `PUT /api/logins/:id/max-runs`).
  - Added `<ConfigProposalsCard />` to the top of both **Settings** and **Accounts › Dispatch Policy** for one-click approval and rollback.
- **Parameter Naming Audit & Parameter Adjustment UI Redesign**:
  - Audited and renamed unintuitive labels across Settings, Accounts, and Docs (`同时最多几轮执行` → **「最大并行会话数」**, `用量到百分之多少就靠后` → **「高额度自动切流阈值（%）」**, `单次执行时限` → **「单轮最大执行时长」**, etc.).
  - Promoted **「最大并行会话数」** out of collapsed「更多设置」in the account editor with quick-select preset chips (`不限 / 1 / 2 / 3 / 5`), and added a unified **Live Balancing Cockpit** (`.tycho-range` `quota.warnPercent` slider + presets, `dispatch.maxRunsPerMachine` presets, and inline per-account concurrency selectors) directly inside **Accounts › Dispatch Policy** (`DispatchSlotsPanel`).
  - Redesigned **Settings** (`console/src/pages/settings.tsx`): separated ~114 parameters into **Essential (`advanced: false`)** vs collapsible native `<details class="tycho-disclosure">` **「高级 / 底层引擎参数」** (preserving Ctrl+F find-in-page and auto-expanding on overrides/search), hid retired legacy linear-dispatch keys when `dispatch_slots` is active with a direct link to the Dispatch Policy cockpit, and upgraded `quota.warnPercent` & `dispatch.maxRunsPerMachine` to modern range/preset controls.

## [0.2.27] - 2026-11-29

### Highlights (Host One-Click Safe Upgrade, Project Ordering & Drag Reorder, Instant Force Delete, Multi-Account Quota Separation — Ledger 53)
- **Host Automatic Update Check & Console Safe One-Click Upgrade**:
  - Added `service/host-update.ts` and `host.updateCheckIntervalMs` (group `上线`, default `6h`, `0` disables): periodically checks GitHub Releases for stable server tags (`v<major>.<minor>.<patch>` with `tycho.tar.gz`), strictly filtering out desktop `app-v*` tags, drafts, and prereleases.
  - Added `GET /api/host/update`, `POST /api/host/update/check`, and `POST /api/host/update/apply?confirm=1` with strict SHA-256 verification, tarball `package.json` manifest inspection, mandatory verified pre-upgrade ledger backup, explicit red second confirmation when advancing `SCHEMA_VERSION` (`--allow-ledger-migration`), and out-of-cgroup handoff to `tycho update --automatic` (graceful Router drain + health window + automatic rollback).
  - Added **Host Version & One-Click Upgrade** card in **Settings › Release** (`HostUpdateCard`) plus a non-intrusive `↑ vX.Y.Z` sidebar update badge when a newer stable Host release is available.
- **Project Ordering (Newest on Top) & Drag-and-Drop Reorder (Ledger 53)**:
  - Added `project.sort_order` (Schema `52 → 53`, backfilling existing projects newest-first `ORDER BY created_at DESC, rowid DESC`), inserting every newly created project at the top (`MIN(sort_order) - 10`) while keeping pinned projects anchored above.
  - Added `POST /api/projects/reorder` (bucket-preserving slot reorder) and sidebar HTML5 drag-and-drop + Up/Down menu reorder within Pinned, each Category, and Uncategorized.
- **Fixed 30-Minute Router Idle Delete Delay & Added One-Step Instant Force Delete**:
  - Fixed a bug where archiving a project left its idle Router process alive (`router_context.live_at IS NOT NULL`) for 30 minutes (`router.idleMs`), blocking immediate project deletion. Archiving now releases the project's Router immediately via `session.releaseProject()`.
  - Added `DELETE /api/projects/:id { force: true }` (`ledger.listProjectActiveRuns` + bounded 2.5s best-effort `runner.interrupt`/`abandon` + atomic `ledger.forceEndProjectRuns`) and Console one-click **「立即中断并删除项目」** so projects with failed/stranded child runs on offline nodes can be ended and deleted in one step.
- **Fixed Multi-Account Quota Collapse Across Machines (e.g. Multiple `agy` / Gemini Accounts)**:
  - Fixed `/api/quota`, `Usage`, `AccountQuotaPopover`, and `Accounts` collapsing multiple distinct machine logins under the same executor when `account_label` was empty or unverified. Enforced a strict verified-identity invariant: logins merge ONLY when server-confirmed `login_groups` (`organizationId`/`quotaOwner`) or identical non-empty `(account_label, route_label)` proves they share one account; otherwise each account renders with its own independent remaining balance and distinct count badge (e.g. `Gemini(2)`).
- **Interactive Multi-IM Bridge Simulator on Product Website**:
  - Added a zero-backend bilingual **Interactive Multi-IM Bridge Simulator** (WeCom WS / Personal WeChat iLink / Feishu `tycho-v1` HMAC) in Act 4 of the product landing site showcasing live message dispatch, approval cards, zero-token fast-path filtering, and Zero Console Leak isolation.

## [0.2.23] - 2026-11-29

### Highlights (Milestone: 4-Layer Knowledge, GitHub Domain LLM Wiki, Zero-Config MCP & Remaining-Quota Telemetry — Ledger 52)
- **Git-Backed Domain LLM Wiki (`v0.2.21` – `v0.2.23`, Ledger 50–52)**:
  - Host acts as single writer & single source of truth (`~/.tycho/host/wikis/<id>`): clones private GitHub/Git repositories with ephemeral `GIT_ASKPASS`, reads immutable commit-pinned Git objects (`git ls-tree` / `git show`, excluding `raw/`), and auto-pushes owner-approved revisions upstream.
  - Added two-level visibility & directory `path_prefixes` scoping (`granted_only` vs `all_projects` + `default_path_prefixes`, unioned with per-project `wiki_grant` prefixes, `pinned_commit`, and `can_propose`).
  - Added built-in Host-level zero-token periodic patrol (`wiki.patrolIntervalMs` default `6h`, `wiki.patrolSyncRemote` default `true`, plus manual `POST /api/wiki/patrol`) auditing remote sync, broken `[[wikilinks]]`, expired `review_after`, `disputed` / `deprecated` (`superseded_by`) pages, and L1 Guardrail conflicts.
<!-- historical -->
  - Enforced CAS optimistic locking (`base_commit` + `base_mutation_version`), secret-pattern rejection, and hard protection for `## My Notes` and `<!-- tycho:human-locked -->` blocks on all automated `propose_wiki_update` proposals.
<!-- /historical -->
  - Redesigned the Console **Knowledge › Domain Wiki** page with an editorial layered folder tree, single-H1 reading canvas, sticky H2/H3 table of contents, patrol status strip, and dedicated management sub-views.
- **Zero-Config Per-Run Knowledge MCP & Streamable HTTP MCP (`v0.2.21` – `v0.2.22`)**:
  - Automatically injects an ephemeral project-scoped `tycho-knowledge` MCP into dispatched Claude Code (`--mcp-config`) and Codex (`-c mcp_servers.tycho_knowledge...`) runs via a `0o600` `TYCHO_KNOWLEDGE_TOKEN_FILE` (revoked automatically when the run finishes, zero machine setup).
  - Added JSON-RPC 2.0 Streamable HTTP endpoints (`POST /api/knowledge/mcp/stream` and `/api/node/knowledge/mcp/stream`), zero-downtime token rotation, and client request telemetry.
- **L1 Native SQLite FTS5, Rule-First Governance, JSONL & Dotfiles Boundary (`v0.2.21`)**:
  - Added ephemeral `:memory:` SQLite FTS5 hybrid CJK/Latin retrieval with `search_phrases` aliases, RRF fusion, and snapshot deduplication without altering `ledger.db` tables.
  - Added zero-token rule-first pre-filtering (rejects synthetic error-only runs, merges near-duplicates without leaking write-only oracle state), versioned JSONL export/import with dry-run previews, and read-only L0 Dotfiles boundary auditing (`inspectDotfilesBoundary()`).
<!-- historical -->
- **L3 Cross-Project Collaboration (`v0.2.21`)**:
  - Added single-hop frozen SHA-256 cross-project read-only refs (`cross_project_ref`) and versioned intra-project producer→consumer task artifact contracts (`task_contract`) with bounded clarifications and coalesced wakeup guards.
<!-- /historical -->
- **Unified Remaining-Quota Telemetry & Console Ergonomics (`v0.2.18` – `v0.2.20`)**:
  - Unified all quota progress bars, Usage windows, Overview widgets, and account rail hints to **remaining percentage** (`剩余额度` / `剩 X%`) to eliminate mixed used-vs-remaining ambiguity (`v0.2.20`).
  - Removed the redundant top-level `Work` sidebar route in favor of Overview + per-project Work views, and added single-category project grouping (`category`) and pinning (`pinned`) (`v0.2.19`).
  - Stripped worker `service_tier` overrides, deduplicated native-synced skills from snapshots, tightened continuations, and fixed resumed Codex usage accounting (`v0.2.18`).

## [0.2.12] - 2026-11-27

### Highlights (Milestone: Route-Aware Priority Slots, Dynamic Discovery & Desktop Self-Updater)
- **Route-Aware Priority Slots & Project-Level Overrides**:
  - Replaced legacy linear dispatch ordering with tier-specific `P1 / P2 / off` priority slots supporting route-qualified logical keys (`executor:<executor>:<route>`, e.g., LAN gateway vs paid official API) with Least-Active → Quota-Aware load balancing inside P1 and strict failover to P2.
  - Unified project-level slot overrides in Project Settings (`putProject` `dispatch_slots`), consistent alias resolution across Accounts / Dispatch Policy / Project Settings, and automatic slot inheritance for covered same-identity machine logins.
- **100% Dynamic Model & Reasoning-Effort Discovery**:
  - Removed hardcoded model catalogs and effort allowlists in `dsh` and `gemini`: `dsh` dynamically parses `dsh --profile headless --dump-config-schema` alongside custom `cordis.patch.yml` providers; `gemini` (`agy`) dynamically parses `agy models` + `agy --help`.
  - Preserved 3-state reasoning efforts (`string[]` supported / `[]` explicitly unsupported / `undefined` unreported) across all 4 adapters and the console tier form, with inline mismatch warnings.
- **Closed-Loop Fleet CLI Updater & Machine Target Pinning (Ledger 48)**:
  - Self-contained user-local npm fallback (`~/.tycho/cli`) for read-only system prefixes (`EACCES`), proxy-stall direct retry with shared absolute deadline, concurrent-run update locking, and scheduled auto-update eligibility filtering for manual/desktop-bundled CLIs.
  - Added direct task target machine selection (`task.machine_id`), official Windows `agy` CLI install path discovery (`%LOCALAPPDATA%\agy\bin\agy.exe`), POSIX canonical-path checkout exclusion in `locate`, and same-identity `adoptMachineLogin` deduplication.
- **Desktop Thin-Shell Self-Updater (`app-v0.2.2`)**:
  - Built-in dual-source update checker (self-hosted `/api/desktop/latest` first with same-origin & SHA-256 verification, GitHub Releases `app-v*` paginated fallback) with one-click in-place Windows Portable / Linux AppImage replacement and NSIS / macOS DMG support.
  - Hardened update security: strict filename/semver validation, same-origin + no-HTTPS-downgrade checks, 512 MiB download cap, trusted-origin navigation guard, and allowlisted stream error handling on `/api/desktop/download/:name`.

<!-- historical -->

## [0.2.1] - 2026-11-26

### Highlights (Initial Public Release)
- **Zero-Dependency Native Agent Control Plane**:
  - Orchestrates native `claude`, `codex`, `agy` (Gemini), and `dsh` CLIs over one zero-dependency Node 24 + `node:sqlite` ledger with outbound worker fleet (`tycho node join`).
  - Unified `Provider × Masked Identity × Machine` accounts pool with 3 fixed tiers (`decide` / `execute` / `operate`), 5h/7d quota telemetry, P1→P2 failover, local quota probe plugins (`~/.tycho/quota-probes/`), and idle-safe fleet CLI upgrades.
  - Built-in WeCom WebSocket, Personal WeChat iLink QR, Feishu bridge, and open signed `tycho-v1` bidirectional IM protocol, plus Cron, transactional ledger lifecycle events, and GitHub / `tycho-v1` HMAC webhooks.
  - Cross-machine `SKILL.md` fleet mirror, scoped Knowledge MCP (`tycho knowledge-mcp`), and hot-reloadable JSON themes (`<dataDir>/themes/*.json`).
- **Multi-Platform Client Distribution & Mobile PWA (`app-v0.2.0`)**:
  - Lightweight 3.6 MB Tauri v2 desktop wrapper for Windows (Portable `.exe` & NSIS installer), macOS (Universal `.dmg`), and Linux (`.AppImage` & `.deb`) with origin-only URL persistence, launcher CSP, and default port `8787`.
  - Standalone mobile PWA support for iOS Safari & Android Chrome (`manifest.webmanifest`, icons, safe-area inset CSS, zero-cache Service Worker).
- **Open-Source Governance, Security & Documentation**:
  - MIT `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, Issue/PR templates, and `THIRD_PARTY_NOTICES.txt` bundled into release archives.
  - PR CI (`.github/workflows/ci.yml`), automated Server Release (`server-release.yml`), Desktop Release (`desktop-release.yml` with `make_latest: "false"`), and static Product Website + 17-page Docs Reader (`docs-pages.yml`).
  - Anonymous public HTTPS `tycho update` with `gh` fallback, SHA256 verification on one-line installers, Windows node token ACL tightening, and masked HTTP 500 error responses with `request_id`.

<!-- /historical -->
