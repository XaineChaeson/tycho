# Changelog

All notable changes to Tycho are documented in this file.

> **Versioning note**:
> - **Unified Mainline Releases** use a single `v<major>.<minor>.<patch>` tag stream (e.g., `v0.2.29`), bundling both the Host/Node Server archive (`tycho.tar.gz`) and all cross-platform Desktop Thin-Shell installers. When `desktop/` is unchanged, CI verifies and carries forward the existing Desktop binaries transparently without triggering unnecessary desktop reinstall prompts.

## [Unreleased]

## [1.3.0] - 2026-12-09

### Console

- **Dispatch and threads.** The Console uses slate surfaces and indigo controls. Trace upstream and downstream tasks in the classic dispatch graph. In the swimlane view, colored brackets show the full span of a branch, solid bars mark individual runs, and the row total shows time spent running.
- **Chat and files.** On phones, select message text to quote it from the bar above the composer. Enter inserts a new line and the send button sends the message. Streamed replies and tool activity share the same left edge. Reference an original image directly from chat or pick a recent project file with `@`. The Files gallery shows thumbnails and lets you step through the filtered images.
- **Decisions and inbox.** Decision cards render Markdown and let you expand long answers in place. The inbox separates items waiting for you, decisions the AI handled, and searchable history. On desktop, J/K moves between items and X selects them. Snooze a selection or mark AI decisions as read, with five seconds to undo. Bulk receipt confirmation applies to the notifications listed in the confirmation dialog. Closed tasks keep their cards for reference and return HTTP 409 to late answers.
- **Agent memory and Wiki access.** Inspect the startup context for the project lead, a domain lead or a Worker on a chosen machine. See resident text, on-demand material, skill delivery and the assembled prompt. In the shared Wiki directory tree, choose among three grant levels, inspect inherited access and preview the affected page counts before saving.
- **System and personal assistants.** Search settings across six sections. In Notifications, set quiet hours, the time-zone offset and whether urgent events may interrupt. Create a direct personal assistant with a name and optional instructions. Edit its standing responsibilities and preferences later in the agent’s settings.
- **Machines, pools and skills.** Machine and pool views highlight conditions that need attention and keep routine status quiet. Quota and cost displays use reported readings. The Skills page restores the 1.2 directory and inline detail layout, with Git sources listed separately.

### Reliability and documentation

- Background Antigravity model and quota checks use noninteractive commands, avoiding OAuth pop-ups on macOS. Rejected credentials trigger backoff. Managed Codex quota checks verify that the probe process group has exited and surface an unconfirmed cleanup to the caller.
- The lead’s operating instructions and maintenance guides now agree on which work the lead can do directly and which changes need a task receipt. Console CI tests wait for lazy-loaded routes to be ready before checking their contents.
- A separately built bilingual Astro/Starlight documentation preview includes search, redirects for existing bookmarks and an offline Console demo that preserves the language chosen on entry. Pull requests build and check this preview alongside the existing Pages site.

## [1.2.0] - 2026-12-09

### Console

- **Dispatch and threads.** Dispatch and each agent’s Threads page now share a graph, a swimlane timeline and a list. The graph follows recorded parent and independent-review links. Collapse idle stretches or focus on recent runs in the timeline. Thread rows and task details show the executor and machine. Reported model names take precedence, and a model from the frozen tier settings is labelled as such. On phones, review cards identify both tasks and the pause control works across its full width. [#97](https://github.com/XaineChaeson/tycho/pull/97) · [#102](https://github.com/XaineChaeson/tycho/pull/102)
- **Schedule.** The global Schedule page collects rules and scheduled wake-ups across agents. Open the owning agent to edit one. Copying a rule opens the saved copy, with its own review settings, review focus and owner acceptance requirement. Two rules with the same name can be enabled or disabled independently. [#97](https://github.com/XaineChaeson/tycho/pull/97) · [#102](https://github.com/XaineChaeson/tycho/pull/102)
- **Chat on phones.** Scroll back while a reply streams and your reading position holds. Main chat, side questions and task activity each remember their place. Draft text, references and attachments survive a refresh in the same browser tab, scoped to the agent, lead and topic. [#97](https://github.com/XaineChaeson/tycho/pull/97)
- **Accounts, machines and settings.** Quota is accessible from the phone header. A measured 0% and an account cooling down without a reading now have distinct displays. Machines show errors and the last successful reading when a refresh fails. Advanced settings keep drafts during search, old bookmarks open the right editor, and Webhook details expose the full address for copying. [#99](https://github.com/XaineChaeson/tycho/pull/99)

### Performance and storage

- **Live updates and cold loads.** The Host reads committed task and run changes for SSE, periodically reconciles missed changes and batches review reads. Between reconciliations, an idle subscription read zero ledger bytes (zero SQL queries) in tests with both one and 64 historical tasks. Reconnecting restores the message snapshot. Dispatch loads the selected language first and defers math, previews and inspectors. In the same-machine Edge cold-load measurement, transferred JS and CSS fell from 639,819 to 467,639 bytes (26.9%). [#95](https://github.com/XaineChaeson/tycho/pull/95) · [#99](https://github.com/XaineChaeson/tycho/pull/99)
- **Frozen attachments.** Runs share attachment content by SHA-256. In a five-round test, snapshots shrank from 7,571,628 to 8,398 bytes, plus 1,155,072 bytes of shared objects. Copy the entire backup including its object directory. Workers, the Console, project handover and restore can still read inline attachments. Ledger schema stays at 68 and node protocol at 7. [#95](https://github.com/XaineChaeson/tycho/pull/95)

### Security and reliability

- **Rollback and chat interruption.** If a failed upgrade wrote frozen attachment references, the installer checks that the previous Host can read them before rolling back. It preserves the ledger and objects when recovery requires the matching backup. Chat interrupts validate the complete scope before recording the request or stopping any driver. Credential check errors reach the caller, and project deletion checks that execution has stopped. [#95](https://github.com/XaineChaeson/tycho/pull/95) · [#101](https://github.com/XaineChaeson/tycho/pull/101)
- **Host, nodes and CLI.** Concurrent Host upgrades start once. After restart, pools reconcile pending provider operations and deduplicate replay. Eligible dsh tasks have a bounded recovery path for incompatible session history. Node self-update checks local worker ownership so stale markers on shared storage cannot indefinitely block an idle node. Upgrade jobs are isolated by installation, downloads and health checks bound the bytes they read, and restricted Workers can inspect service status with `tycho status --json`. [#95](https://github.com/XaineChaeson/tycho/pull/95) · [#96](https://github.com/XaineChaeson/tycho/pull/96)
- **Desktop 0.2.5.** Update checks follow the active connection. AppImage updates retain the old executable until the replacement starts, macOS shows the installation step after opening a DMG, and a damaged configuration is preserved for recovery. A changed desktop tree must now advance the numeric major, minor or patch beyond the last published shell. An identical tree and version can reuse all five checksum-verified installers. [#96](https://github.com/XaineChaeson/tycho/pull/96) · [#101](https://github.com/XaineChaeson/tycho/pull/101)

### Maintenance and deployment

- The ledger, HTTP service and node client now delegate run queries, response streaming and node transport to smaller modules. CI limits new checked runtime files to 800 source lines, ratchets existing exceptions and checks dependency cycles. Console typechecking catches unused variables and parameters. [#98](https://github.com/XaineChaeson/tycho/pull/98) · [#99](https://github.com/XaineChaeson/tycho/pull/99)
- The public Nginx guide covers the dedicated loopback listener, HTTPS setup and six-digit device approval. CI checks the documented access boundaries, Pages build and demo seed. Detailed maintenance rules moved into topic guides, bringing the root agent instructions below the 24 KB target. With the system Bash 3.2 fixes, the Wave 4 macOS Node suite recorded 4,790 passes, 79 skips and zero failures. [#100](https://github.com/XaineChaeson/tycho/pull/100)

## [1.1.0] - 2026-12-09

- **Work and dispatch.** Expand a parent task in either list to see its children, including completed ones. The execution timeline shows when each run queued, ran or went through review, with retries linked to the corresponding run. Schedule and event triggers now live in the owning agent’s settings. [Wave 3B](https://github.com/XaineChaeson/tycho/pull/93)
- **Compute and reporting.** Managed and machine-local logins share one account view. Even when seven machines share a subscription, selecting a member reads and saves that login’s overrides. The historical usage, performance and delivery quality panels are back, with account and agent filters applied across the reports.
- **Agent settings.** Each settings section keeps its own draft. Custom dispatch slots start with the inherited priorities for both tiers and save only the tiers edited. Removing the last allowed machine prompts for confirmation before widening access to all eligible resident machines.
- **System and device access.** System now groups health and updates, connections and channels, devices and security, and advanced settings. The 125 standard and advanced settings use readable units and structured editors where applicable. A signed-in owner can enter a new browser’s six-digit code, check the device and grant temporary or long-term access. Standard Webhooks sources require an explicit destination agent.

## [1.0.1] - 2026-12-09

- **Faster reads.** On the Wave 1 benchmark ledger, median task-detail latency fell from 127.68 ms to 11.85 ms (10.8×). Two message indexes are added in place on ledger 68. Message pages batch their reads, scoped SSE updates refresh the affected views, and the Host serves static text with Brotli or gzip. [Wave 1 measurements](https://github.com/XaineChaeson/tycho/pull/90)
- **Live conversations and dispatch briefs.** The main conversation streams Router tool activity as `router_step` events. Open the collapsed dispatch brief on a task to inspect its revision, attachments and source, then select a run to see its frozen inputs. [Wave 2](https://github.com/XaineChaeson/tycho/pull/91)
- **Quota and memory.** Account quota is always within reach in the navigation. Each agent’s memory view shows the context its grants allow. The global skill catalogue has its own page for managing skills and their Git sources.
- **Chat and mobile.** Chat and task follow-up inputs grow as you type. Preview draft or sent attachments in place, including PDFs in the bundled PDF.js reader. Use the arrow keys to switch attachments and Esc to close. Work, Wiki and diff views fit narrow screens, and inbox actions apply only to the visible selection after filtering. [Wave 3A](https://github.com/XaineChaeson/tycho/pull/92)

## [1.0.0] - 2026-12-08

### Console v1.0.0 — Default `/` workbench, Wave 3B pool controls & legacy shell retirement

- **Default `/` cutover to Console v1.0.0.** Opening `/` lands directly in `V1Shell` (`#/dispatch`) with permanent `data-ui="v1"` and canonical top-level routes (`#/dispatch`, `#/inbox`, `#/wiki`, `#/compute`, `#/system/:tab?`, and `#/agents/:id/{chat,work,files,wiki,settings}`), removing the temporary classic/preview switcher. Every `#/v1/*` preview bookmark and classic URL (`/projects/:id/*`, `/task/:id`, `/work/:id`, `/decisions`, `/machines`, `/accounts`, `/usage`, `/inbound`, `/skills`, `/settings/:place`, `/legacy`) redirects transparently via `<Navigate replace>` while preserving query parameters, aligned with `service/http.ts` `/v1*` 302 redirects.
- **Wave 3B compute-pool sleep / wake / reconcile controls.** `#/compute?tab=machines` integrates `PoolComputePanel` over `GET /api/pools/:id/compute` and `POST /api/pools/:id/compute/{park,wake,reconcile}`: displays redacted provider summaries (`describeBinding()` only, zero secret exposure), tracked instance states (`active`/`parked`/`starting`/`parking`/`unknown`), open operations, inline dual-gate park refusal reasons, native `<dialog>` confirmation with initial focus on Cancel, and localized `409 PARK_BLOCKED` / `ComputePoolErrorCode` feedback without raw ULIDs. `#/dispatch` adds a restrained status cue only when configured pools have parked, transitioning, or verifying instances.
- **Retired classic shell & legacy theme cleanup.** Promoted `console/src/v1/tokens.css` as the sole pure achromatic dark/light design token source (imported by `console/src/index.css` alongside `@theme inline` and custom breakpoints), removed unreachable classic pages, legacy shell chrome, and retired theme rules, and restored full account/machine auth and remote directory picker parity inside Console v1.0.0.
- **Interactive v1.0.0 Demo & documentation sync.** Upgraded `scripts/gen-demo-bundle.ts` and `scripts/build-docs-site.ts` so the zero-backend interactive Demo runs Console v1.0.0 with single-level (`养生小天才`) and two-level (`ty` / `cluster`) agents plus an interactive Wave 3B elastic GPU pool (`gpu-elastic`). Updated `docs/design/console.md`, `docs/clients.md`, `docs/guide/operations.md`, `README.md`, `README.zh-CN.md`, and Playwright E2E suites.

### Wave 2E kernel integration & release proof (ledger 66 → 67)

- **In-place v66 → v67 upgrade & single execution path** ([#67](https://github.com/XaineChaeson/tycho/pull/67), [#74](https://github.com/XaineChaeson/tycho/pull/74)). Keeps existing physical entity tables (`project`, `project_lead`, `task`, `run`), `task.skills_json`, and `run`'s narrow-columns-first layout (`run` adds zero physical columns), while adding `accepted_event`, `breaker_scope`, `consolidation_cursor`, `consolidation_attempt`, and `notification_batch`, incremental pause/approval/isolation/push routing columns, and a one-time transactional retirement of open task-unbound `deliver_project_message` approval cards (removing startup rescans). Retains `<dataDir>/ledger.before-v67.db` (`0600` on POSIX) before migrating; `tycho wiki migrate-v66` continues verifying and converging v67 ledgers and explicitly refuses unknown future versions (`> 67`). `NODE_PROTOCOL` stays 7.
- **Runtime policy, v7 isolation, thread worktrees, single physical outbox & evidence-backed Wiki consolidation** ([#66](https://github.com/XaineChaeson/tycho/pull/66), [#68](https://github.com/XaineChaeson/tycho/pull/68)–[#71](https://github.com/XaineChaeson/tycho/pull/71), [#75](https://github.com/XaineChaeson/tycho/pull/75)–[#84](https://github.com/XaineChaeson/tycho/pull/84)). Wires dispatch diagnostics (`GET /api/tasks/:id/dispatch-diagnostics`), file catalog pagination (`GET /api/projects/:id/file-catalog`), opt-in Console v1 preview, transactional event acceptance with monotonic pause epochs and dual hard circuit breakers, optional v7 execution isolation proofs with Host-owned trust records, per-thread linked Git worktrees for new writable repository bindings, logical notification routing over the sole physical `outbox` path, and evidence-backed Wiki consolidation across nightly, `pre_compact`, and `pre_archive` boundaries.
- **Hot-upgrade continuity tests & isolated-copy GO rehearsal (Wave 2E-10).** Adds `tests/upgrade-live-worker.test.ts` proving live worker continuity across a v66 → v67 Host restart with an old-protocol-shaped v7 node (single start, single adoption, `run_one_active` intact), mixed v7 bidirectional compatibility, start-confirmation disconnect / revision / late-result guards, and all seven `docs/design/phase1-design.md` §11 fault classes before and after commit. Adds `scripts/rehearse-ledger-v67.ts` requiring explicit `--source` and empty isolated `--workdir` paths (refusing `~/.tycho`, `TYCHO_DATA`, live data directories, and in-place mutation) to verify all 14 GO/NO-GO checks and report redacted disk, lock, and narrow-read measurements. See [Wave 2E integration & release proof (中文)](docs/notes/wave-2e-integration.md).

### Wiki direct write (ledger 65 → 66)

- **One track for Wiki knowledge.** A Wiki write is validated and then committed. The proposal queue, its approval endpoints and the per-directory write policy are gone; every write and every revert passes four hard guardrails — write ownership (`projects/<this project>/` plus the grant's `write_path_prefixes`, another project's room always refused), credential scanning, `## My Notes` / `<!-- tycho:human-locked -->` protection, and `external` inbound turns staying read-only. A vault with a remote pushes automatically (never forced) and verifies the remote ref; a vault without one commits locally and shows as local-only.
<!-- historical -->
  Ledger 66 drops the `wiki_proposal` table and its index, `wiki_vault.default_write_policy` / `write_rules_json` / `auto_push`, and `wiki_grant.can_propose` / `read_all_rooms`, replacing them with `wiki_grant.write_path_prefixes_json` and the new `wiki_commit` table.
<!-- /historical -->
- **Audit Feed and one-click revert.** Every commit records a `wiki_commit` row (actor, origin, summary, paths, parent, `reverts_sha`), paged by `(at, commit_sha)` and filterable by path. The Console shows the change list and reverts one in a click; a revert re-validates every page the original commit touched and appends a reverse commit instead of rewriting history. The official local CLI gains `tycho wiki list | log | revert | push`.
- **Ledger 65 → 66, lossless and crash-recoverable.** `tycho wiki migrate-v66 --dry-run` is an offline pre-flight that enumerates the old pending revisions in a redacted listing without touching the ledger or Git. Pending proposals are auto-committed where the v65 authorization and the CAS allow it, and otherwise kept in a protected journal or a `0600` redacted archive; the remote ref must be verified before the old table is dropped. The run then converges each affected vault's page index and published pointers to the commit it verified, so the default read answers the new tree without waiting for a patrol — and only forward: a vault that has published later commits keeps them. A tail interrupted by a crash is finished idempotently by a rerun, and a tail that cannot be finished is reported as `needs_convergence` with a non-zero exit code rather than as success. Rollback means restoring the `<dataDir>/ledger.before-v66.db` copy. `NODE_PROTOCOL` stays 7 and `package.json` version stays `0.2`.

### Projects, Wiki and skills

- **Cross-project messages** ([#50](https://github.com/XaineChaeson/tycho/pull/50), [#52](https://github.com/XaineChaeson/tycho/pull/52)). Projects on the same host can use `message_project` without setup. Owner and internal messages use the receiving project's grants. External messages allow read-only tools and `ask_user`. Replies return to the sending project, and past messages and closed approval cards remain readable.
- **Wiki publishing and Console** ([#51](https://github.com/XaineChaeson/tycho/pull/51)). Vaults publish eligible writes immediately and support one-click Revert in the change list. The per-directory write policy was retired in ledger 66 (see above). The Wiki reader and project Context use the wide layout for browsing and previewing pages, skills, and the material a round receives.
- **Wiki read scope** ([#54](https://github.com/XaineChaeson/tycho/pull/54)). Grant prefixes set the project's default context and write scope. Trusted turns can explicitly look up any page in a mounted vault. External inbound turns stay within the project's scope, including backlinks.
- **Managed skills** ([#53](https://github.com/XaineChaeson/tycho/pull/53)). Eligible global skills appear in native executor directories. Project-scoped skills and unconfirmed native projections travel with eligible rounds. Machine-local skills win on name collisions. Use chat references to communicate skill intent.

### Upgrades and MCP

- **Ledger 64 → 65** ([#48](https://github.com/XaineChaeson/tycho/pull/48)). Usage, resumable threads, and task cards read run metadata from narrow columns. The migration preserves each recorded snapshot and saves `ledger.before-v65.db`. An unreadable snapshot leaves that run's metadata empty and the report still opens. Restore the pre-upgrade ledger to roll back to v64.
- **MCP contracts** ([#49](https://github.com/XaineChaeson/tycho/pull/49)). Wiki reads recheck grants after loading a Git blob. `list_leads` returns editable defaults, and nullable enums export the allowed values and `null` consistently.

### Console and test maintenance

- The project Context preview describes the available Worker choices and shows entry titles. Long inline code wraps inside report drawers. The installed-browser smoke now checks a trigger's time and countdown in its row, then checks the stored schedule in its details. Removed unused helpers and one-off screenshot scripts.

## Earlier changes through v0.2.67

### Context and Wiki migration (Ledger 63 → 64)

- The Context tab introduced a live injection preview for the Router, domain leads and Workers. The v64 migration saved `ledger.before-v64.db` before adding a per-grant read option. For current upgrade instructions, see the [operations guide](docs/guide/operations.md).

- **Two Wiki reads answered less than they knew.** `read_wiki` and the Console's page route answered `backlinks: []` whenever a commit was named, even the published one: one `computeBacklinks` helper now answers from the live index under the caller's own reach, and an eight-character citation of the indexed commit is that commit rather than "another commit" whose backlinks were dropped.
- **Dispatch: a preference is not a session, and a failed start is not a session.** The executor a Task prefers is read before session affinity: when the regular pick would take the preferred executor, the previous round's session is not continued (a preference that nothing in the pool can honour still leaves the session alone), and a round that ended `failed` with no receipt never has its `session_ref` reused.

### Highlights (Single-Track Git Markdown Wiki, Four Unified Wiki Tools — Ledger 60 → 61)

<!-- historical -->
- **One store of knowledge (ledger 61).** Knowledge is a Git Markdown Wiki under `<dataDir>/wiki/`: created with zero configuration on first use, optionally bound to a remote, read at a commit the project is granted, written through a directory-level `write_policy` (longest matching prefix wins) and page-scoped CAS, with `## My Notes` and human-locked sections protected, a lint/patrol pass, one-click `Revert` of a committed revision, and `git bundle` backups. Skills stay orthogonal: `<dataDir>/skills/<slug>/SKILL.md` plus a ledger binding, and Git-backed skill sources of their own. The directory write policy and its `auto_push` switch were retired in ledger 66; see the `1.0.0` entry above.
<!-- /historical -->
<!-- historical -->
  The SQLite library is gone: `knowledge`, `knowledge_revision`, `knowledge_proposal`, `knowledge_evidence` and `knowledge_client` are dropped, together with `cross_project_ref` and `task.knowledge_json`; the retired MCP/KB tool names were `get_working_context`, `search_library`, `read_library`, `propose_learning`, `propose_wiki_update`, `list_project_refs`, `read_project_ref` and `curate_knowledge`.
<!-- /historical -->
<!-- historical -->
- **Four tools replace nine.** `list_wiki`, `search_wiki`, `read_wiki` and `write_wiki` (`service/library.ts`, grants `read` / `write`) serve the Router, a project's Lead and the per-round `tycho-knowledge` MCP. The Console splits the old page into a knowledge base at `/wiki` (vaults, write policy, page reader, pending revisions, change stream with `Revert`) and a skills page at `/skills` (host directory bindings plus Git skill sources).
- **Upgrade from v60.** `Db` keeps `<dataDir>/ledger.before-v61.db` and runs the in-ledger step: page scope and write policy become vault/page columns, entries the offline export left behind are written into the Wiki and committed, each project's own room `projects/<project>/` is opened, lead prefixes are mapped to page paths, retired knowledge Tasks close, and the old rulings and non-terminal proposals the one store cannot carry are audited as `migration.legacy_decisions_uncarried` / `migration.knowledge_proposals_uncarried`. Run `node scripts/migrate-knowledge-to-wiki.ts` offline first (`--dry-run`, `--map`, optional `--merge <id>=<path>`); a write failure there or in the in-ledger step fails closed and rolls the step back, and rollback means restoring the pre-upgrade ledger (v60 cannot open a v61 one). See the [upgrade guide](docs/guide/operations.md) and the [design retrospective (中文)](docs/notes/2026-12-03-wiki-unification.md).
<!-- /historical -->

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
<!-- historical -->
  - Host acts as single writer & single source of truth (`~/.tycho/host/wikis/<id>`): clones private GitHub/Git repositories with ephemeral `GIT_ASKPASS`, reads immutable commit-pinned Git objects (`git ls-tree` / `git show`, excluding `raw/`), and auto-pushes owner-approved revisions upstream.
  - Added two-level visibility & directory `path_prefixes` scoping (`granted_only` vs `all_projects` + `default_path_prefixes`, unioned with per-project `wiki_grant` prefixes, `pinned_commit`, and `can_propose`).
  - Added built-in Host-level zero-token periodic patrol (`wiki.patrolIntervalMs` default `6h`, `wiki.patrolSyncRemote` default `true`, plus manual `POST /api/wiki/patrol`) auditing remote sync, broken `[[wikilinks]]`, expired `review_after`, `disputed` / `deprecated` (`superseded_by`) pages, and L1 Guardrail conflicts.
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
