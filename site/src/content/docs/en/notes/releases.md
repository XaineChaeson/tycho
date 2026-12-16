---
title: Find a release
description: Get the host, node or desktop package and check what changed in the version you run.
---

Select a tag on GitHub Releases. Its assets include the host and node archive, installation scripts, desktop packages and checksum lists. The desktop shell has its own version number. Match the package to your operating system and architecture.

## Check the version you run

Use `tycho version` to read the installed version, then `tycho status` to inspect the running service. Find the matching heading in the changelog for behavior changes. Check its migration and recovery instructions before upgrading.

[Download the latest stable release](https://github.com/XaineChaeson/tycho/releases/latest) · [Browse changes by version](https://github.com/XaineChaeson/tycho/blob/main/CHANGELOG.md)

[View all GitHub releases and checksums](https://github.com/XaineChaeson/tycho/releases)

[The dispatch authorization study (Chinese)](/tycho/history/dispatch-authority/) covers revocation, replays and migration in an isolated candidate.

## v1.7.5

Dispatch and agent Threads use the same filtered tasks in the graph, swimlanes and list. **Open** excludes completed and abandoned tasks individually. If only a grandchild needs verification, all three views count one task. The graph flags an upstream task outside the filter. To trace the chain, clear search and member filters, choose **Last 48h** or **All**, and load more history as needed.

The graph groups eight or more direct children by default. The summary includes running tasks and tasks awaiting verification further down the chain. If one parent, eight children and one grandchild all match and belong to one owner, the owner’s count stays at ten when you expand the group. The list total includes collapsed tasks. Group headings count top-level items separately.

Review links follow the recorded task. A handoff preserves the parent link. A queued task’s pinned machine may differ from the previous run’s machine. Select the title to check the login, executor and machine for each run. A normal process exit with a waiting or failed receipt still shows waiting or failed. Filtering and folding never reassign, retry or settle work.

Release maintainers can supply missing installers only after the original run ends, every attempt cancels the same desktop jobs without a runner or any steps, and all other required checks pass. Verify approved builds against independent hashes and check the frozen source and inventory before resuming.

Desktop stays at 0.2.8. The release plan calls for verifying and reusing all five installers from v1.7.4. If you already run 0.2.8, refresh the Console after the Host upgrade. No Desktop reinstall is needed. No migration is needed from v1.7.4. [Upgrade and roll back while keeping new writes](/tycho/en/how/operate-host/#patch-175)

## v1.7.4

In project chats, domain chats and task follow-ups, choose a model and its reasoning effort together. If **Default effort** is missing from the list, pick a level. The host checks each login against the target machine. Your choice applies to new messages. Queued messages keep their original settings.

Accounts group by verified identity, subscription and route. Logins identified only by organization stay separate. Replace or retire a machine from its row. Usage lists tasks beyond the top ten and flags runs with missing reports.

The Accounts page and quota popover use the same readings and count shared quota once. Check automatic dispatch separately for each tier. When adding a dsh account in chat, name a managed account authorized for the project to prefill the gateway address, protocol and models. Verify the route and enter a new key. Changing routes requires confirmation again.

Codex leads keep progress separate from the final answer and isolate drafts across retries. Reopen a conversation to check the full answer. Pending decisions span history pages. Replies render paired inline and display math.

Live threads count each task by its own status. A finished parent stays finished while a child runs or pauses. Completed runs no longer offer **Resume**. Dispatch diagnostics separate the original instructions and choices from the forecast for the next run.

Project leads, domain leads and Workers share the same project and machine permissions for team skills. They read manuals and reference cards at the version selected for the turn. If a Windows task lacks a command-line executor, request installation from dispatch diagnostics. Automatic recovery resumes that task once, only if you selected it and the original machine passes a fresh check after a successful repair.

When a delivery worker exits with a nonzero code and leaves a receipt, Tycho keeps the receipt and holds the task. Queued follow-ups do not trigger a retry. Check the original commit, remote branch and external actions before continuing.

In run diagnostics, compare the frozen speed setting (`tier_speed`) with speeds reported in usage events (`reported_speeds`). Reasoning effort does not establish speed or eligibility. Acceleration stays off without eligibility. Check the provider’s bill for charges.

Under low memory, the host slows or pauses new local starts while existing conversations and node polling continue. With a tight output budget, light runs can keep a shorter diagnostic tail and still reserve the full result allowance.

The project storage preview shows old checkouts, pending deliveries and eligible caches across machines. It explains what must be kept and never deletes files.

When the project lead forwards one desktop request verbatim to a domain lead in the same project, “this computer” still means the sending device. Tycho checks access at task creation and before each run. Follow-ups from another device keep the original target. Loss of access blocks execution. The brief separates your words, corrections and attachment IDs from the lead’s explanation and suggested approach.

Compare startup and resume context in the Memory view. Leads can page through large indexes by version. Nodes can reuse verified snapshot files for the same task and registration within the authorized scope. Each run keeps a complete snapshot. If a lead stops during startup, only requests confirmed as unstarted stay queued. Check uncertain delivery in the original topic.

Bold text ending in a closing parenthesis stays bold before a Chinese character as replies stream in. The quote and side question toolbar follows the visible selection as messages reflow or scroll.

Use `tycho doctor --storage` for a read-only inventory. Supply a plan to estimate verification and rollback shortfalls per volume. Linux keeps the boundary day for daily backups and at least the latest three upgrade copies. Uncertain recovery, sync or delivery evidence keeps a copy in place. To resume an interrupted release, verify the original authorization, candidate run and package digest.

Upgrade nodes that share a managed clone together. Eligible remote PR and MR merges can skip a local checkout.

Desktop 0.2.8 checks the local node at sign-in and reconnect. Confirm the first link to reuse an independent CLI node. Revoking the device leaves that node running. Tasks queued for the original sending device cannot silently switch machines.

Upgrading from v1.7.3 keeps ledger 72 and node protocol 7. No migration is required. All five desktop artifacts require a fresh build. Update the Host first, then update Desktop from 0.2.6 to 0.2.8 and verify the device against its original node registration. [Upgrade and roll back while preserving new writes](/tycho/en/how/operate-host/#patch-174)

## v1.7.3

**Direct managed handoff and node follow-up.** Managed same-ledger upgrades start handoff once authorized without waiting for the whole site to go idle. `release.drainTimeoutMs` now defaults to `0` while keeping saved settings; a positive value waits only for local lead turns active at handoff. Independently supervised Workers continue across a host restart, and uncertain in-flight inputs stay unverified in the original topic without automatic replay. Nodes drain in-flight read receipts before swapping, the host leaves a poll gap for older clients, and install-failure backoff counts from the failure time rather than slipping on reconnect. In **Accounts & Machines → Machine Nodes**, supported managed clients with automatic updates enabled offer **Update now** and **Retry update** bound to the original registration, version, target, one-shot ticket and deadline.

**Clear wait reasons and safe next steps in live threads.** Chat cards, the companion panel, thread details and dispatch share wait explanations: scheduled wakes show browser local time, UTC offset and wake reason without claiming execution before confirmation; node version waits show current and target versions plus follow-up progress, jump to the verified machine registration (blocking renamed re-registration or revoked access), and offer draft-only reassignment requests; output-buffer capacity waits separate fixed and automatic targets and offer draft-only unpin requests for eligible repository tasks. Technical waits stay separate from owner decisions, approvals are not double-counted, and parent threads awaiting replies keep their expand control.

Upgrading from v1.7.2 keeps ledger 72, node protocol 7 and Desktop 0.2.6 with no migration. [Read how to upgrade to v1.7.3 and preserve new writes on rollback](/tycho/en/how/operate-host/#patch-173).

## v1.7.2

**Team, dispatch and history.** In the foreground, the team view requests a refresh on the next frame after a change. Long dispatch lists and swimlanes render rows near the viewport. The host batches placement and report queries for past runs. Fewer queries may leave full page load time unchanged.

**Find a task on your phone.** The dispatch list places status and quick actions below each title. The timeline ruler stays visible as you scroll through lanes. In a long history, swipe the selector below the status to choose a round.

**Quick actions.** Losing access or changing scope closes pending confirmations. A submitted action may still take effect. Reopen the task and check the receipt before retrying.

Upgrading from v1.7.1 requires no migration. [Keep new writes during an upgrade or rollback](/tycho/en/how/operate-host/#patch-172).

## v1.7.1

**Reading task lists and long threads.** The host checks why tasks are on hold in batches and reuses lookups within a single request. Each follow-up keeps its original device details. After you revoke access, reopening the task checks permissions again. Dispatch also rechecks access.

**From v1.7.0.** Ledger 72, node protocol 7 and Desktop 0.2.6 stay the same. [Preserve new writes during upgrade and rollback](/tycho/en/how/operate-host/#patch-171).

## v1.7.0

**Changes apply to future inputs.** Chat and task inputs keep the selection accepted with each request. If another window changes it, review the new choice before sending again. Your draft and attachments stay in place. Late replies from an earlier attempt cannot replace the final answer.

**Run work on the sending computer.** Desktop 0.2.6 separates sign-in from local execution permission. Revoking a device or replacing its registration prevents dispatch to a machine with the same name. Check uncertain repair receipts on the original node to avoid a second installation.

**Upgrading from v1.6.5.** [Rehearse ledger 71 → 72](/tycho/en/how/operate-host/#step-system) and keep the full backup with its snapshot objects. Older hosts cannot open the new ledger.

## v1.6.5

**Reuse a ZIP from an earlier task.** Even if the task was later abandoned and the original machine retired, an authorized lead can [save a registered file and attach it by ID](/tycho/en/how/trace-run/#reuse-file) while the Host still has it. Pick the successful run and full path to distinguish files with the same name. The copy survives cleanup of the original. A missing or changed copy puts the new task on hold before launch.

**Review decisions and tasks.** Press E to mark AI decisions as read. You have five seconds to undo. If the refresh stops, retrying only reads the list again. Dispatch and thread lists show existing tasks on first load. They offer to merge new tasks only while earlier rows are still visible.

**Select Inbox rows with the keyboard.** Tab to a checkbox and press Space. If the bulk action bar would cover the row or its focus ring, the list scrolls just enough to show both. Tapping the checkbox on a touchscreen leaves the list in place.

**Use touch and keyboard controls.** Agent and global Wiki headers wrap on narrow screens. On touchscreens, tap the mute button directly in the companion panel. Use the arrow keys to switch tabs. Open the command palette from file search and press Esc to return to the search box. During text composition, Esc leaves the palette open.

**Upgrading from v1.6.4.** [Check pending upgrades, drain work and back up](/tycho/en/how/operate-host/#step-upgrade). Ledger schema 71, node protocol 7 and Desktop 0.2.5 are unchanged. Drain tasks that rely on imported files before returning to v1.6.4, which does not enforce required copies. Confirm shutdown and verify the installation record and ledger. Keep the current ledger, project files, sessions and adjacent `.reclaim` files. Start the old version once.

## v1.6.4

**Keep editing a task follow-up.** Switch between the side panel and full screen without losing the cursor or selection. Press Esc to close the model picker, then Tab to return to the draft. If you already clicked another control, it keeps focus. [Try replacing a selection](/tycho/en/how/trace-run/#follow-up)

**Upgrading from v1.6.3.** [Check pending upgrades, drain work and back up](/tycho/en/how/operate-host/#step-upgrade). Ledger schema 71, node protocol 7 and Desktop 0.2.5 are unchanged. No migration is required. Before returning to v1.6.3, confirm shutdown and verify the installation record and ledger. Keep the current ledger, sessions and adjacent `.reclaim` files. Start the old version once.

## v1.6.3

**Restarting after a crash.** Only one process can take over a stale lock at a time. It reads the lock again to check that the original owner has exited. If a takeover is already in progress, check `tycho status` before retrying. Delayed cleanup releases only its own claim. If ownership is uncertain, Tycho keeps the lock for inspection on the original machine. [Process lock fix #202](https://github.com/XaineChaeson/tycho/pull/202)

**Upgrading from v1.6.2.** [Check pending upgrades and back up](/tycho/en/how/operate-host/#step-upgrade). New macOS locks record start times in UTC. When upgrading from an older macOS Console, the installer verifies the original service at handoff and again before shutdown. Ledger schema 71, node protocol 7 and Desktop 0.2.5 remain unchanged. No migration is required. Stop affected processes before rollback and keep the adjacent `.reclaim` files.

## v1.6.2

**Worker model selection.** When a login appears more than once, the Host checks each entry’s model, effort and target machine in order. A later entry can match even if the first one fails. When you see **Pick effort**, choose an effort to save both settings. On a phone the close button stays visible as you scroll. Closing without choosing keeps your last selection. The Host rechecks the choice saved for this run before launch, even if you changed it for later inputs. [How dispatch works](/tycho/en/explain/dispatch/)

**Domain lead recovery.** Once ledger writes recover and checks finish, a lead can take its next message while the project router is still busy. Active turns finish normally. Interrupted messages remain available for inspection without automatic replay.

**Test coverage.** [Dispatch tests](https://github.com/XaineChaeson/tycho/pull/197) used a temporary ledger and a simulated node. Each of six cases started once, covering inherited and overridden tiers with default dispatch, ordered routes and explicit choices. [Recovery tests](https://github.com/XaineChaeson/tycho/pull/199) varied the activity of a router and two leads across two test projects. [Test safeguards](https://github.com/XaineChaeson/tycho/pull/200) cover default paths in both the initial and system account home directories even when a child starts with an empty environment. These checks measured behavior only.

**Upgrading from v1.6.1.** [Check work in progress and back up](/tycho/en/how/operate-host/#step-upgrade). Upgrade the Host first, then check node versions. Ledger schema 71, node protocol 7 and Desktop 0.2.5 remain unchanged. No migration is required.

## v1.6.1

When you open agent settings, group or reorder projects, or rename a category, the Host reads the machine inventory and login states once per full list response. It checks access separately for each project and reads fresh data on the next request. The sidebar summary still skips the machine inventory.

[The final comparison](https://github.com/XaineChaeson/tycho/pull/196) used 100 test projects on one Mac with v1.6.0 and `8dd4d7aa`. Each cell shows the median and 95th percentile in milliseconds.

| Measurement | v1.6.0 | With this change |
| --- | ---: | ---: |
| Full list over loopback HTTP, 40 requests per version | 73.20 / 86.24 | 38.47 / 54.18 |
| Settings data ready in Edge, 32 runs per version | 467.3 / 564.5 | 388.8 / 515.8 |

Machine reads per full list request fell from 600 to 1. The browser also waits for other requests. Switching between cached projects and opening the mobile drawer showed no consistent improvement.

**Upgrading from v1.6.0.** [Back up and check work in progress](/tycho/en/how/operate-host/). Upgrade the Host first, then check node versions and existing sessions. Ledger schema 71 and node protocol 7 require no migration. Desktop stays at 0.2.5. To return to v1.6.0, drain work, confirm the new Host and agent processes have exited and verify the installation record and ledger compatibility. Switch back to the previous program and keep the current ledger and sessions.

## v1.6.0

- **Choose a model in chat.** Select an available executor, model and reasoning effort for the current topic or task. Tycho saves the choice with each input and leaves running turns alone. Receipts distinguish requested settings from confirmed ones. Preview, link or unlink a closed topic for the same project and lead. Messages and receipts stay in their original topic. Speed selection remains unavailable.
- **Switch accounts.** The Router and leads can follow a verified subscription. Each turn rechecks access and machine capabilities. A pinned machine login stays on its machine. After quota exhaustion, Tycho can continue an input once on another eligible account if it verifies that no side effects occurred.
- **Resume after a restart.** The Host checks machines, pools and leads independently so unrelated work can proceed. It checks the original run when launch is uncertain and holds notifications whose delivery is unknown.
- **Updates and Wiki.** Interrupted executor updates use receipts from the original node. The built-in dsh updater supports verified official global npm installations only. Follow individual Wiki patrols, consolidation runs and scheduled writes to their commits and reverts.
- **Managed gateway checks.** With local Host approval, a designated node can check fixed phrases on both tiers in isolation. The candidate receives no account credentials. Production preview remains disabled and dsh remains available for Worker tasks only.

**Upgrading from v1.5.0.** Back up first. Update the Host with `tycho update --from <verified-archive>`, then check `tycho version`, `tycho status` and the Console. Ledger schema 71 and node protocol 7 are unchanged. No migration is needed. Let managed nodes follow when idle. Nodes on v1.5.0 cannot switch versions with active Workers. The desktop shell stays at 0.2.5.

**Before a planned return to v1.5.0**, stop intake, drain accepted inputs and node tasks, disable automatic updates and reconcile pending operations. Unlink topics, clear chat and task choices and back up the ledger. The older version cannot interpret these choices or take over the new update queue.

## v1.5.0

Upgrade the Host from v1.4.2 using the verified release archive with `tycho update --from <archive>`. Run `tycho version` and `tycho status`, open the Console, then let managed nodes follow the Host. Both versions use ledger schema 71 and node protocol 7. Your existing ledger opens directly. The desktop shell version is 0.2.5.

- **Choose accounts for one task.** Ask the lead to list permitted logins and expand their models and efforts. Specify the logins in fallback order. Dispatch checks the route again and queues the task if none qualifies. Tasks without a route keep their usual dispatch slots. The chat sidebar shows the recorded reason a task is waiting.
- **Continue a quota-limited chat.** With an inherited login and an eligible independent backup, a lead can continue the same input once in the same chat using a new native session. This includes existing Host Gemini chats with a confirmed model quota reset. A pinned login waits for its quota. A brief rate limit alone triggers no transfer. If the turn may already have acted, inspect its history before retrying.
- **Discover tools in context.** The lead sees tools available for the project's configured capabilities and its permissions. It can ask for a login's model catalog or a machine's local skills when needed.
- **Review Wiki writes after upgrading.** Automatic consolidation starts disabled. To allow periodic, context-rebuild and pre-archive writes, open **Wiki → Patrol & Remote → Configure consolidation**. Structural patrol has its own settings. A project can keep its retention policy in its Wiki room and run it from chat or a scheduled prompt. [Wiki guide](../../how/share-knowledge/)

## v1.4.2

v1.4.2 is the first public maintenance release after v1.4.0. Upgrade directly using the same ledger (schema 71) and node protocol (7). It includes everything prepared for the unpublished v1.4.1 (PRs #153–#159) and the fixes in PRs #160–#162.

Scroll up in the main chat or a past conversation to load older messages without losing your place. Drag agents to reorder them in the sidebar, where the create-group control stays visible. Project and lead settings now flag a saved login that is no longer available.

Nodes skip ordinary hidden files at the output root and desktop metadata such as `.DS_Store` during output inventory. If the check fails, the machine page and node log show a redacted reason. Cleanup preserves sessions for resumable cold threads by pruning only disposable Codex caches. Archived, abandoned or non-resumable tasks can release their whole task-specific `codex-home` once safe. The retention sweep uses the host clock, including at the default three-day boundary. [Read the v1.4.2 changelog](https://github.com/XaineChaeson/tycho/blob/main/CHANGELOG.md#142---2026-12-11)

### Also included from v1.4.1

Chat keeps pending actions in the footer. Find a settled proposal or secure card receipt at its closing time in the original conversation or in Inbox history. Wiki links show page titles and open the cited section. Patrol and consolidation show their last run even after a restart.

The quick quota panel shows quota, dispatch priority for each tier and running work. Open an account or adjust its slots from the panel. The Router, leads and Console use the same machine, login and working directory, and a queued task shows what is holding it up. macOS nodes discover `dsh` inside DeepSeek Harness.app, and long offline machine names wrap in the account status column.

The host automatically checks one-shot container state with the provider. Eligible retired registrations, settled operations and destroyed-instance records have a default three-day retention period. Maintenance adds a v71 upgrade rehearsal, and the Gemini test waits for the diagnostic banner on stderr. [Read the full changelog entry](https://github.com/XaineChaeson/tycho/blob/main/CHANGELOG.md#141---2026-12-11)

## Earlier releases

v1.4.0 puts every configuration change on one registry behind three agent primitives: `list_config_actions` answers the directory or one action's exact schema and current value, `propose_config_change` submits a structured before → after proposal, and `request_action_card` opens a zero-secret owner card for credentials and interactive sign-in flows. All 17 cards now have real backends — a minted pool token or inbound signing key is shown once and stored nowhere — a raw credential is refused and redirected to the card that takes it, and L2 changes never apply by themselves. The Router and each sub-lead now place the same way, from the four fields the project itself carries, with the owner's `controller` grant always L2 and an internet inbound turn read-only whatever the placement says. A pool instance holds one live registration per `(pool_id, external_id)`, enforced by the ledger, and reconciliation asks the provider about every instance that has not been destroyed, writing `destroyed` only when nothing is unfinished and reporting `unknown` otherwise. Upgrading from 1.3.3 runs `v68 → v71` step by step, converging the duplicate registrations it finds; each step keeps its own pre-upgrade copy to roll back to. Console work lands with it: the configuration card and secure card renderers, the shared placement fields, and pool observations beside each instance. [Trace a run](../../how/trace-run/)

v1.3.3 runs the Router on one derived answer — which login and tier, which directory and how many tools, the same thing the Console and `get_project`, `get_dispatch_policy` and `list_leads` read — and gives an agent that never picked a badge a stable non-gray colour, with a manual choice (gray included) always winning. Every history read takes a limit and a resumable cursor, so inbox history, decisions and task facts continue page by page; when the same external instance enrolls into a pool again, the registrations it replaced converge into **superseded**, kept apart from destroyed and deliberately retained ones, while a registration with a round still running is left alone. `agy`'s refused request is now its own error kind, and a session it refused heals once instead of staying poisoned — a turn that already acted is only invalidated and honestly marked unverified. The Console moves to a crisp light and layered dark surface system guarded by a real-token contrast and layering gate, renders every AI-written body as Markdown behind a gate against bare prose, adds an Execution & Models section that shows the effective runtime and the conversation account and tier, splits System parameters into everyday and advanced, folds pool history and decided proposals by default, drops the chat dispatch-intent form, and renames “New topic” to “New chat” everywhere. [Trace a run](../../how/trace-run/)

v1.3.2 delivers an Accounts & Nodes workspace rebuilt as five full-width single-focus tabs (semantic three-colour quota health bars on a shared severity threshold, merged multi-machine accounts expanded in a full-width grid sub-row, destroyed pool tombstones collapsed by default, and six-hue OKLCH usage charts), plus a single-column Console everywhere: Agent Settings and System share one left navigation, and schedule forms, Wiki Patrol and the project Context inspector no longer split into hard 50/50 columns. [Trace a run](../../how/trace-run/)

In v1.3.1 you can rely on reboot-safe node self-healing, verified Linux quota probe cleanup, cross-slot executor preference, project machine approvals, automatic closure of stale config proposals, and a full Console polish (centered dispatch graph and default open filter, unified account and machine inspector, persisted sidebar groups and agent badges, redesigned approval and proposal cards, explicit live thread cockpit and multi-round stream boundaries, and a shared 2.5× touch-zoom lightbox).

In v1.3.0 you can trace a branch across colored swimlanes, compare the context sent to different recipients, and undo an inbox batch action.

[Read the original design notes (Chinese)](/tycho/history/) · [Subscribe to the English manual](/tycho/en/feed.xml)

## Why accounts and machines have separate controls

In an isolated Edge session with a 390 × 844 mobile viewport and a 20 px minimum font, we gave one project 39 machine logins representing nine synthetic identities, a worker-only login and an inheritance option. The v1.6.0 selector listed 50 options, including both subscriptions and their members. The revised selector listed 11, covering nine subscriptions, inheritance and one saved pin requiring attention.

With individual members behind **Pin a login**, switching locations leaves one question to check. Can that machine use the selected identity? This experiment counts choices. Authorization latency and execution speed require separate measurements.
