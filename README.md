<div align="center">
  <img src="assets/tycho-logo.svg" alt="Tycho" width="48" height="48" />
  <h1>Tycho</h1>
  <p><strong>A self-hosted control plane for your native AI coding agents.</strong></p>
  <p>
    <a href="https://xainechaeson.github.io/tycho/">Website</a> ·
    <a href="docs/README.md">Documentation</a> ·
    <a href="https://github.com/XaineChaeson/tycho/releases">Releases</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="LICENSE">MIT</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/preview-console.png" alt="Tycho dispatch graph showing threads and independent review" width="100%" />
</p>

Tycho orchestrates the CLI agents you already use and pay for — **Claude Code**, **OpenAI Codex**, **Gemini (`agy`)**, and **DeepSeek (`dsh`)** — across your workstation, Linux servers, and mobile devices, backed by a single zero-dependency SQLite ledger.

Create a personal assistant with a name and optional standing instructions. Edit its project Wiki page under **Responsibilities & preferences** in agent settings. In **System**, search for a setting or open Notifications to set quiet hours, the time zone and urgent exceptions.

---


On a touch phone, press Enter for a new line and tap **Send** when the message is ready. An external keyboard can send with Ctrl+Enter or ⌘+Enter. On desktop, Enter sends and Shift+Enter adds a line.

In an agent conversation, follow the current tool and elapsed time above the composer. Open a completed reply’s step count to inspect its trajectory. The sidebar keeps Dispatch, Inbox and Schedule at the top, groups agents by category, and puts archived agents at the end of the list.

Check account quota from the sidebar or phone header. A cooling account without a quota reading shows its cooldown status. A measured zero stays visible as 0%. Preview documents directly in chat. Each agent’s Memory shows its private and authorized shared pages. Use Library for vaults and Skills for the skill directory. The Inbox badge counts items that need your attention. Review agent decisions separately, snooze selected items, or search past decisions in History. Open **Dispatch brief and run input** in a task to compare its current instructions with the inputs saved for a particular run.

In **Accounts & Nodes → Machines & Pools**, each machine lists its installed executors and versions. Open **Manage machine** to reconnect a login, test the connection, or inspect a blocked removal. A notice about unassigned output links to that machine’s tasks.

Open **Dispatch** and hover over a task to trace its upstream and downstream work. In the swimlanes, brackets span the branch from start to finish. Colored segments show individual runs, with cumulative runtime on the right. On a phone, a review card names the thread that dispatched it and the task it reviews. **Schedule** shows upcoming rules and wake-ups across agents. Saving a copied rule opens its own details, even when the original has the same name. On a phone, the header opens account quotas in one tap. Select a passage in a message and tap **Quote** above the composer. Quoted passages and chat drafts survive a reload in the same browser tab and are kept separately for each topic.

Each agent has Chat, Threads, Schedule, Files, Memory and Settings. The dispatch graph, live thread rows and task details show the model reported for the run. Before a model is reported, **Tier model** identifies the model configured at dispatch. Switch the timeline’s activity window to see idle breaks. On mobile you can scroll back while a reply streams and keep your reading position.

## Why Tycho

**Tycho (ledger v68) schedules work asynchronously across machines and logins, and records what was delivered.** A Worker can investigate, edit, run CI and revise in one native harness session. Its tools, subagents and Skill pipeline share the working context.

| When you need to… | What happens |
| --- | --- |
| Set a budget | Tasks default to `standard`. Choose `light` for routine work. Set the model and effort per executor in **Settings → Executor defaults**. Managed, machine-local and pool logins inherit each tier unless you override it. |
| Inspect an agent’s context | Open the agent’s **Memory** tab and select its lead, a domain lead, or a Worker on a specific machine. Inspect resident Wiki text, on-demand entries, skill delivery and the assembled prompt. |
| Change shared Wiki access | In **Wiki → Access**, select an agent and set read or write access in the directory tree. Check the page counts before saving. |
| Choose how to dispatch tasks from a message | Open **Dispatch Intent** in the agent chat composer, choose a preset or preferred executor, then send. Ordinary tasks created for that batch use the choices recorded at send time. The executor preference applies within the eligible slot. |
| Give a Worker context | In project chat, type `/` for skills or `@` for authorized Wiki pages, files, tasks, machines and pools. |
| Reuse a Worker for recurring work | A lead can set `pin_thread: true` on `create_task` or `update_task`. The thread stays visible in recovery and `continue_task` can reuse its native session when available. |
| Retry a machine-hosted lead | If its machine never received the turn, the lead keeps the message and retries automatically. Open that lead in project chat to retry now. Other leads keep working. |
| Retry a turn the provider dropped | When a lead turn hits a transient provider failure (for example `There was a network issue connecting to the server`, or a 503) and the turn committed nothing, Tycho tries it again at 3s → 10s → 25s, up to three times, dropping the half-written draft and rebuilding a clean context. Only after those tries are spent does the message settle as unfinished, and the notice says why. A turn that committed anything is never replayed: the Retry button appears on an unfinished card only while nothing was committed. |
| Check a machine | Open Machines to see Host-managed coverage, unmanaged online service hints, and local CLI sign-in separately. Pool action counts only track upgrade failures and protocol mismatches (compatible non-auto-updating drift stays low-noise), member unfinished tasks exclude `running` with direct links, and retired instances can be confirmed destroyed or marked retained. CLI update counts use the permanent-machine matrix. |
| Keep an external instance after retirement | Pass `keep_external: true` to `retire_pool_node`. Tycho records retention when the node deregisters. For an already retired node, use `confirm_machine_retained`. |
| Park or wake compute-pool resources | Bind a vendor-neutral provider on a pool (`node_pool.provider_binding_json`; diagnostics expose only `describeBinding()` redacted summaries, never `secretRef`, and unregistered vendor kinds report `unsupported_kind` instead of faking success). Operate it directly in the Console under **Accounts & Nodes → Machines & Pools** (`#/compute?tab=machines`) with redacted provider summaries, live instance states, open operations, native `<dialog>` confirmations (default focus on Cancel), and localized dual-gate refusal details (plus restrained status hints on `#/dispatch` only when configured), backed by `GET /api/pools/:id/compute` and `POST /api/pools/:id/compute/{park,wake,reconcile}` over the transactional lifecycle engine (`compute_instance` + `compute_operation` with single-open-operation uniqueness). `queued` intents commit before external provider calls (zero SQLite lock across `await`), `confirmed` settlements apply atomic instance revision CAS, restarts reconcile open operations via provider `status()` only, and both park and destroy enforce real ledger occupancy gates (active runs, dependent tasks/remote contexts, pending outputs, imminent scheduled wakes; destroy also requires explicit authorization + rebuildable evidence). Machine retirement (`retire_pool_node`, `keep_external`, `confirm_machine_retained`, `confirm_machine_destroyed`) stays decoupled and never fabricates provider confirmations. |
| Check an independent result | Cross-executor review is off by default. Enable it for a pinned code change, file or non-code report, and use `review_focus` to name the risk or evidence to check. A fresh session excludes executors that helped make the product. |
| Settle a decision | An answer takes effect as soon as the ledger takes it: the card confirms where it stands, without a page-wide re-read, and the Decision Board moves on to the next waiting decision. Once a task is complete or abandoned, its question cards are read-only. A late answer returns HTTP 409. |
| Hand off a delivery | The ledger checks the bound revision, the required verdict and the acceptance grant; a decision only the owner may make stays pending. Merging and releasing are each handled by the project's own grants. |
| Cross-project messaging | Project Routers use `message_project` to collaborate directly on the same host without setup. Owner and internal requests use the receiving project’s own grants. External inbound requests are read-only and cannot call `message_project`. Replies return to the sending project’s inbox, inherit origin, and wake its Router. |
| Guard against runaway loops | Signed inbound events and messages are accepted transactionally with idempotency (duplicates spend zero rate quota; payload conflicts return `409`; explicit body roots are ignored). Tool discovery and execution enforce batch-wide `external > owner > internal` origin, `project ∩ lead` grants, monotonic global/project/lead/restore pause epochs, and a dual hard circuit breaker (60s rate limits of 30 per root chain / 120 per scope+origin, plus 5 settled technical failures in 10m with a single bound half-open probe). Host settles `external` Runs internally while preserving `external` provenance on follow-ups. |
| Isolate external execution | External requests are routed before any process starts via `authorizeExecution`: external writes or cross-domain session reuse are `denied`; default external reads run through `host_typed_query_only` in an empty directory (never exposing project code directories or host credentials); requests requiring native tools need Host-configured `external_isolation_trust` (`PUT /api/machines/:id`), a matching current-boot `startupProbe` reported over optional v7 `isolation` fields (`NODE_PROTOCOL = 7`), an adapter explicitly declaring `isolation.supported: true`, and a verified OS sandbox backend. Built-in adapters and platforms without a measured OS sandbox honestly report `supported: false` and degrade to `host_typed_query_only` or `suspend_unisolated` rather than launching an unisolated native process. |
| Isolate writable Git repo threads | New writable Git repository bindings allocate a per-thread linked worktree under an auth-domain managed clone (`node/thread-worktree.ts`, optional `workspace.json` under `NODE_PROTOCOL = 7`), leased to the real watch PID and released with `keep` on exit or failure so later rounds hot-reuse it while capturing pre/post HEAD and bounded diff in the same real cwd. Existing threads with legacy dirty checkouts stay on their original path untouched; independent review keeps its isolated per-round clone with credential teardown; folders and no-source tasks stay unchanged. Node restarts inspect PID start identity before conservatively pruning provably stale leases, retention checks active leases and workspace identity before removal, and the dispatcher verifies `origin`, workspace directory/binding key, and generation before resuming a native session. |
| Route notifications reliably | Logical notifications classify through `service/notification-routing.ts` and persist via `service/ledger-notification-store.ts`, while `service/outbox.ts` and `service/outbox-sender.ts` remain the sole physical delivery path. Blocking requests take priority, `ready_delivery` follows `notifyOwner`, `node_unverified_offline` follows `blocksActiveWork`, quiet hours evaluate cross-midnight local minutes (`push.quietHoursUtcOffsetMinutes`) with double-allowed urgent bypass (`event.urgent` and `push.quietHoursAllowUrgentBypass`), each breaker-open epoch interrupts at most once, duplicate keys replay idempotently while payload mismatches raise conflicts, and single-transaction batch commits settle channels independently without auto-resending or re-keying `unknown` outcomes. Legacy `route_status IS NULL` rows, reminders, daily briefs, and result supplements continue draining seamlessly. |
| Consolidate evidence-backed knowledge | `service/wiki-consolidation.ts` wires `service/consolidation.ts` and `service/ledger-consolidation-store.ts` (preserving two-phase SQL keyset pagination and transparent `Db.reopen()` rebinding) into three trigger boundaries: the maintenance timer (`wiki.consolidationIntervalMs` / `wiki.consolidationBatchLimit`, advancing the nightly cursor only when an entire page is terminal), Host-observable `SessionHost` context rebuild (`pre_compact`), and transactional `concludeThread` archive intents (`pre_archive`). Only structured conclusions (owner decisions, corroborated adopted Runs, and explicit task feedback) are distilled into project rooms, enforcing room isolation, `## My Notes` / `<!-- tycho:human-locked -->` protection, external taint checks, and single-thread cursor isolation. All Git writes execute outside SQLite transactions through `wiki.submitUpdate` with page-level CAS and `operation_key` crash reconciliation (never blindly retrying `indeterminate` writes), `wiki.revertCommit` atomically registers reverted digests to prevent revival across modes and restarts, consolidation failures never block archiving or context rebuilds, and the read-only Wiki patrol worker remains report-only. |
| Rehearse a v66 → v67 upgrade | Run `node scripts/rehearse-ledger-v67.ts --source <offline-v66-copy.db> --workdir <empty-isolated-dir>` against an offline copy outside `~/.tycho` and `TYCHO_DATA`. It refuses live or in-place paths, verifies all 14 GO/NO-GO gates (schema isomorphism, ordered column SHA-256 fidelity, `ledger.before-v67.db` rollback, Wiki convergence idempotency, peak disk, lock time, and narrow-read latency), and outputs a redacted JSON/Markdown report. Live worker continuity across Host restarts and §11 fault recovery are verified by `tests/upgrade-live-worker.test.ts`. |
| Keep a queue moving | Committed events wake batch dispatch across eligible projects and logins. A proven pre-start failure can switch to another eligible login in the same pool once per revision, and so can a round that lost the network inside its startup window with nothing to show for it (no tool call, no usage, no receipt). Either way the login it left sits out briefly — 2 minutes doubling to a 10-minute ceiling — without idling the other machines of the same subscription. |
| Upgrade the desktop app | Releases with a changed desktop tree require a higher three-part shell version. Host-only releases can reuse the verified desktop installers. |
| Move a backup | New rounds share frozen attachment bytes by SHA-256. Copy the whole backup directory, including `snapshot-objects/` when present. Older snapshots with embedded attachments still restore. If a round references these objects, automatic rollback requires Host 1.2.0 or later. To return to an older Host, stop it and restore a compatible pre-upgrade backup. |
| Diagnose a Host stall | Start the Host with `NODE_DEBUG=tycho-host-timing` to log the category and duration of monitored synchronous operations over 500 ms. Compare those entries with `host_event_loop_lag_ms`. |
| Recover an interrupted operation | Concurrent Host update requests start one upgrade. After a restart, the Host checks a pending sleep with the compute provider, and replaying a wake with the original operation ID and parameters returns the recorded operation. When dsh rejects thinking-mode history, an ordinary task can retry once per revision if Tycho verifies that the round ended before doing any work and a healthy candidate is available. See the [operations guide](docs/guide/operations.md). |
| Find a delay | In **Usage → Performance** (`/compute?tab=usage`), inspect queue, execution, review and wait times alongside task splitting and attributable rework. Usage and timing reports read ledger snapshots in background threads so the console can handle other requests during aggregation. |

For a PR developed in a linked Git worktree, include its commit in the receipt so the reviewer checks that revision. Files under `artifacts/` keep their relative paths when registered, including subdirectories.

[Documentation site](https://xainechaeson.github.io/tycho/docs/) · [Why Tycho retired Role (中文)](docs/notes/2026-12-03-role-retirement.md) · [Why knowledge became one Git Wiki (中文)](docs/notes/2026-12-03-wiki-unification.md) · [Why the contract queue had to go with its code (中文)](docs/notes/2026-12-05-task-contract-retirement.md) · [Why cross-project messaging replaced the read-only ask (中文)](docs/notes/2026-12-06-project-messaging.md) · [Wave 2E integration & release proof (中文)](docs/notes/wave-2e-integration.md)

- **Bring your own CLIs & subscriptions** — Drives native `claude`, `codex`, `agy`, and `dsh` directly with their real tools, MCP servers, Git credentials, and subscriptions intact. Zero reimplemented agent loop; cross-executor capabilities (including mid-turn router steering on Codex `turn/steer` and Gemini `agy acp`, with explicit protocol declarations across all four adapters) are driven by the unified `ADAPTERS` contract rather than hardcoded executor checks. When a turn coalesces opening messages or absorbs confirmed mid-turn steered inputs, `/api/messages` and SSE project each input's confirmed `turn_message_id` from `message.take`, and the console anchors the turn's reply and task cards after its last confirmed visible input (keeping queued, requeued, and `unverified` messages unattached).
- **One durable SQLite ledger** — Zero backend runtime dependencies (Node 24 + `node:sqlite`). Intent is persisted before execution, one active Run per task is enforced by unique index, and restarts reconcile reality instead of guessing. What each executor reported using is recorded once where it was produced: a Worker round at settlement, a Router turn when its result arrives (a machine-hosted lead included), and a quota read on the login.
- **A round is filed without reading its input again (ledger v65)** — What a round was filed under — its role and tier, and the executor it ran on — is parsed once from the round's snapshot when the round is written, into narrow columns held beside its state, timing and machine. The usage report, the task cards and the Router's list of resumable threads answer from those columns, so a page that sums a year of rounds no longer walks every round's recorded brief; the brief itself is untouched and still read whole wherever the round is shown, resumed or archived.
- **Only the part that moved is read again (Wave 1 backend)** — every committed, audited transaction sends one `changed` frame naming the domains it touched and, when the whole 200 ms window shares one, the project/lead it belongs to; an unknown action or a window spanning several scopes falls back to a full refresh, so a refresh is never missed. Every Router tool call also streams a `router_step` (id equal to the `router_call.id`, only the redacted ≤4 KB request, never the result body), and one read carries the turn's step summary — including a turn that called a tool and committed nothing, which leaves the "committed nothing" retry judgement untouched. The rail, the work capsules, a lead switch and the file drawer each take a narrow projection (`projects?view=sidebar`, `tasks?top=1&view=summary`, `conversation?meta_only=1`, and the `ephemeral_count` a `file-catalog` answers): without them the default answers are byte-for-byte what they were. Each login, machine and deleted-login round executor is read once per request, static text is served brotli or gzip, and `dispatch.presets` is read back through the ordinary settings path, so a slot saved on the compute page reaches the chat page's dispatch intent at once. The ledger stays at v68, with two idempotent non-unique indexes added in place.
- **Compute pool health** — Machines and `list_pools` show each member’s Tycho version, update mode and managed HTTPS fetch capability. Installed resident clients follow the host when idle; unmanaged resident Linux nodes can hand their single-identity lock back to their own `systemd --user` node unit once idle via `tycho node service install --takeover` or the Console **Hand over to systemd** button (`handover_service`, zero arguments, never touches host units). Choose `--ephemeral` for short-lived pool containers whose runtime stays immutable, and pass `--sync-release-before-join` to align once against the host's SHA-256-verified release archive before `join` using the pool enrollment token (strictly read-only).
- **Multi-machine fleet without inbound SSH** — Worker machines join outbound via `tycho node join` over HTTP/HTTPS. Works across Localhost, a 24×7 Public Cloud VPS, Tailscale, or NAT-traversal reverse tunnels (including SSH-over-WebSocket `:443`).
- **Unified accounts pool & remaining-quota failover** — Group centralized managed accounts and per-machine local logins across the `light` and `standard` compute tiers with unified remaining-percentage 5h/7d telemetry, route-aware `P1 → P2` cooldown failover, project-level overrides, drop-in local quota plugins, and idle-safe fleet CLI upgrades. A Task can ask for a soft `prefer_executor`, tried first only inside the slot that already won and dropped in silence when nothing there can take the work. Task details show when that preference can take priority over remaining-quota balancing. DSH wallets and gateway quotas are shown for their own routes. A Task can also name a `preset` (`dispatch.presets`, empty by default) that expands to its tier and preference. A Console session on either the internal listener or the gateway can read the dispatch prediction and the task’s registered Runs at `GET /api/tasks/:id/dispatch-diagnostics`. Project tools report both global and project occupancy for each visible login.
- **Pluggable IMs & event triggers** — Chat from built-in WeCom (WebSocket), Personal WeChat (QR), Feishu bridge, or any custom IM via signed `tycho-v1` + thread readback; automate routers with IANA-TZ Cron, transactional ledger events (`ready` / `accepted` / `merged` / `released`), and signed webhooks.
- **One Git Markdown Wiki for knowledge, directory skills beside it** — Knowledge lives in a Git Markdown Wiki under the data directory (created with zero configuration; bind a private GitHub/Git remote when you want one), read at a commit each project is granted, and written on one track: a write is validated and then committed — no proposal queue, no approval, no per-directory policy. Four hard guardrails decide: write ownership (`projects/<this project>/` plus the grant's `write_path_prefixes`; another project's room is always refused), credential scanning, `## My Notes` / `<!-- tycho:human-locked -->` protection, and `external` inbound turns staying read-only. A vault with a remote pushes automatically (never forced) and verifies the remote ref; a vault without one commits locally and shows as local-only. The Console lists every commit in an **Audit Feed** and reverts one in a click, and the local CLI adds `tycho wiki list | log | revert | push`. `read_wiki` returns the original YAML and page metadata. Page updates preserve omitted frontmatter fields, including custom keys. Project rooms supply defaults, and patrol flags missing owner and scope on shared pages. Reading and context are two separate questions: a project's grant decides what enters **its** context — the resident injection, the default catalog, the default `search_wiki` — and what it may write, while a Router turn, a project's Lead and a Worker round reach the whole vault they are mounted on when they name a place themselves (a `projects/<room>/` prefix, `include_other_rooms`, or a citation). An external inbound turn — a bound group chat where a colleague `@`-s the bot — is narrowed back to the project's own directories, with its backlinks filtered the same way; a Wiki repository the project is not mounted on stays unreadable, unsarchable and unwritable. Skills stay orthogonal: a `<dataDir>/skills/<slug>/SKILL.md` directory with a ledger binding, plus Git-backed skill sources. Four tools — `list_wiki` / `search_wiki` / `read_wiki` / `write_wiki` — serve the Router, each project's Lead and a zero-config per-run `tycho-wiki` MCP.
- **MCP configuration round trips** — `list_leads` returns editable lead settings, including Wiki prefixes and the default compute pool. Nullable task arguments accept `null` to use an empty task directory or clear routing preferences.
- **Project files (ledger v62)** — Chat uploads (including unsent drafts), Worker screenshots and routine Worker documents appear under Temporary attachments for 7 days by default. Choose **Pin as project file** to keep one. Uploads from the file drawer and HTML/SVG deliverables stay in the project library. Signed-in clients can page through files, Run artifacts and formal reports at `GET /api/projects/:id/file-catalog` without fetching files from a node.
- **Project chat** — Keep drafting as soon as a send is confirmed. If the connection fails or a send times out before confirmation, the draft, attachments, and references stay available for retry. Chat and task follow-up fields grow as you type. In an attachment preview, use the arrow keys to browse and Esc to return to the opener.
- **Console as default `/` & lightweight multi-platform clients** — Delivered identically across the Web Console, a **3.6 MB Tauri Desktop app** (Win / macOS / Linux), and **iOS / Android full-screen PWA**. Opening `/` lands directly in Console (`#/dispatch`, `#/inbox`, `#/schedule`, `#/skills`, `#/wiki`, `#/compute`, `#/system`, and `#/agents/:id/{chat,work,schedule,files,wiki,settings}`), featuring cool slate surfaces and indigo controls (`console/src/v1/tokens.css`), a `48px` baseline across the entire shell, an adaptive 1–2 level Agent sidebar tree (flat direct personal assistants alongside expandable multi-lead teams), a global Dispatch center (unified `48px` header + default-collapsed `32px` quota ribbon, expandable parent and child tasks, run waterfall, and on-demand `dispatch-diagnostics` inspector), per-agent automation under Settings, historical usage and performance under Compute, pool sleep/wake/reconcile controls in `#/compute?tab=machines`, and an editorial three-pane Files & Artifacts workbench backed by `file-catalog` pagination. Every `#/v1/*` and classic bookmark redirects transparently while preserving query parameters.

When consecutive uploads fail before a Worker starts, Tycho schedules progressively later retries and resumes on a connected node. The task timeline shows a neutral exit 1 for recognized searches and comparisons. Test failures and explicit tool errors remain visible in diagnostics.

The `get_task` tool reads only the fields needed for round summaries, including receipts and report links.

---

## Quickstart

Prerequisite: at least one supported CLI installed and logged in (`codex`, `claude`, `agy`, or `dsh`). No root/Admin, Docker, or pre-installed Node required — the installer bundles an isolated Node 24 runtime when needed.

### Localhost (90 seconds)

```bash
# Install (Linux / macOS — Windows PowerShell: irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex)
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash

# Start Host on http://127.0.0.1:8787 and open the one-time login link
tycho run --open

# In a second terminal, connect this machine as a worker node (auto-approved on loopback)
tycho node join --to http://127.0.0.1:8787
```

Run `tycho update` to download and verify the latest stable release from GitHub. Nodes with automatic updates enabled switch versions when idle. Use `tycho status --json` to check the local Host and node services.

To remove the installed program and keep your data, run `tycho uninstall`. On Windows, the installer-provided Node may be removed after the command exits. See the [operations guide](docs/guide/operations.md#五卸载).

### Public Cloud Server / VPS (24×7 multi-machine hub)

```bash
# On a public Linux VPS (as a normal user, not root):
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
tycho service install           # systemd user service on 127.0.0.1:8787
loginctl enable-linger "$USER"  # keeps Host alive after SSH logout
tycho open --print              # prints a one-time login link
```

Bootstrap through a trusted local connection (or SSH local forwarding). In **System → Connections & channels → Remote access**, set `http.publicUrl` to the public HTTPS origin and `http.reverseProxyPort` to an unused port such as `8789`. Restart with `tycho stop && tycho service start`. Point same-host Nginx at `http://127.0.0.1:8789` with SSE buffering disabled. Open the HTTPS login page on the new device and enter its six-digit code in **System → Devices and security** on the signed-in device. SSH gateway deployments use their own `gateway.localPort`. See the [remote access guide](docs/guide/remote-access.md) for the SSH and TLS commands. Then join remote nodes:

```bash
tycho node join --to https://tycho.example.com
tycho node service install          # add --takeover to stop an idle manual client and start systemd now
```

<details>
<summary>Other deployment modes (Tailscale / LAN, NAT Reverse Tunnel &amp; WSS :443, Run from Source)</summary>

- **Tailscale / LAN**: Set `http.host = 0.0.0.0` (behind Tailnet/LAN firewall) and `http.publicUrl = https://<host>.tailnet.ts.net`, then restart Host.
- **NAT Reverse Tunnel (Doorplate / WSS `:443`)**: Host stays behind corporate/home NAT with zero inbound ports and connects outbound via OpenSSH or built-in RFC 6455 SSH-over-WebSocket `:443` through `HTTPS_PROXY`. See [docs/guide/remote-access.md](docs/guide/remote-access.md).
- **Run from source (Node >= 24.3)**:
  ```bash
  git clone https://github.com/XaineChaeson/tycho.git && cd tycho
  npm ci && npm --prefix console ci && npm run build:console
  npm start            # http://127.0.0.1:8787
  npm run login-link   # prints one-time login URL
  ```

</details>

---

## Architecture & Extensibility

<p align="center">
  <img src="docs/assets/diagram-architecture.png" alt="Tycho system architecture" width="100%" />
</p>

Run queries, HTTP event streams and page views, and node transport and run surveys live in dedicated modules. The ledger owns settlement, the HTTP entry point owns routing and authentication, and the node client owns polling and shutdown. CI runs `npm run check:arch` to cap new handwritten runtime files at 800 source lines (SLOC) and lower the ceilings for existing oversized files as they shrink. See the [architecture guide](docs/guide/architecture.md).

<details>
<summary>Accounts pool, compute tiers &amp; drop-in local quota probe plugins</summary>

<br />

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="Tycho unified accounts pool" width="100%" />
</p>

Drop a script into `~/.tycho/quota-probes/<executor>.mjs` on any node to report private gateway or internal billing budgets locally without exposing tokens to the Host:

```js
console.log(JSON.stringify({
  mode: 'merge',
  windows: [{ window: 'gateway_budget:corp:$180.00/$200', used: 0.1, resets_at: null }],
}));
```

Full spec: [docs/quota-plugins.md](docs/quota-plugins.md) · [docs/guide/accounts-and-nodes.md](docs/guide/accounts-and-nodes.md).

</details>

<details>
<summary>Per-executor host isolation (<code>Adapter.ambient</code>)</summary>

Every start of an executor — a Worker round, the Host Router, a machine-hosted lead turn, a Side Ask — is built from that executor's own declaration of what it would otherwise take from the machine, so an interactive setup never silently changes an unattended run:

- **Codex**: the CLI's session layer pins `service_tier="default"` and `features.fast_mode/ultrafast_mode=false` *before* the tier's own `-c` values (recorded on 0.172.0), so a desktop-app `service_tier = "ultrafast"` is overridden while a value you wrote explicitly in a tier still wins by coming later. A managed login's isolated `config.toml` also drops those keys, top-level and inside `[features]`.
- **Claude**: variables that silently rewrite the model, effort, thinking budget or rate-limit tier (`ANTHROPIC_MODEL`, `MAX_THINKING_TOKENS`, `CLAUDE_CODE_*_EFFORT`…) are removed case-insensitively; the machine's own login and routing variables (`ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`) are kept. `--bare`/`--restricted` are deliberately not used: they would take OAuth or the tools a round needs away with them.
- **Gemini**: `--gemini-dir` isolates a managed Router turn's configuration directory; the CLI has no speed or billing switch (its `--effort` is the tier's reasoning strength), and a tier may not write `modelProvider` itself. Background model checks use `agy models`, and quota checks require `agy usage --json` (1.5.22+). A sign-in error from the model check pauses quota reads. An authentication error confined to quota reads triggers a 30-minute cooldown. Start OAuth explicitly from the machine login screen.
- **dsh**: nothing can be pinned without taking the machine's own profile and login with it, and the declaration says so instead of pretending. Both route patches write `disabled: false`, because a machine profile that disabled a route stays disabled through a `config`-only patch (measured on 0.2.2-rc.5).

`require-adapter-ambient-policy` in `npm run check:arch` keeps every adapter declaring this, and `tests/executor-ambient-policy.test.ts` holds the entry points to it. See the [architecture guide](docs/guide/architecture.md).

</details>

<details>
<summary>Pluggable IM protocol (WeCom, WeChat, Feishu, Slack/Discord via <code>tycho-v1</code>)</summary>

- **Built-in**: WeCom (official WebSocket long-connection, group `@bot`, approval cards) and Personal WeChat (zero-dep iLink QR scan).
- **Open Custom IM Bridge**: Reference Feishu bridge in [integrations/feishu/README.md](integrations/feishu/README.md). Supports Group Fast/Slow Path (ignore chitchat, instant FAQ, escalate real work with ring-buffer group context) and strict reply isolation (bridges only read replies explicitly published via `reply_to_inbound_source`).
  ```text
  POST /inbound/<sourceId>                # HMAC-SHA256(secret, "v1\n<ts>\n<eventId>\n<projectId>\n" + rawBody)
  GET  /inbound/<sourceId>/result/<id>    # HMAC-SHA256(secret, "tycho-result-v1\nGET\n/inbound/<sourceId>/result/<id>\n<ts>\n")
  ```

</details>

<details>
<summary>Event &amp; trigger engine (Cron, transactional ledger events &amp; signed webhooks)</summary>

- **Cron / Interval / One-Shot**: 5-field cron with explicit IANA timezone and DST safety.
- **Internal Lifecycle Events**: Fired atomically inside the SQLite commit transaction (`ready`, `accepted`, `merged`, `released`).
- **Signed External Webhooks**: Built-in `github` (`X-Hub-Signature-256`) and generic `tycho-v1` HMAC webhooks with replay protection, key rotation, and IM group broadcasts.

</details>

<details>
<summary>Git Markdown Wiki, Directory Skills, Zero-Config MCP &amp; security model</summary>

- **Local Wiki and recovery**. The host initializes a Git Wiki in its data directory with zero configuration. With a remote bound, the host pushes each new commit (non-forced) and verifies the remote ref, catching up on pending publications in the background at startup; a vault without a remote commits locally and shows as local-only. The daily backup includes Git bundles for managed repositories. On POSIX, both the daily and pre-migration ledger copies use mode 0600. Upgrading to ledger 68 keeps `<dataDir>/ledger.before-v68.db` (or `ledger.before-v67.db` when upgrading from v66) for rollback, installs the Wave 3B compute-pool persistence tables (`compute_instance`, `compute_operation`, and `node_pool.provider_binding_json`) alongside the Wave 2E incremental schema, and keeps `tycho wiki migrate-v66` able to verify v67/v68 vaults while refusing unknown future versions (`> 68`). See the [operations guide](docs/guide/operations.md).
- **Read it at a commit, write it on one track**: Grant prefixes set the default context and write scope. Trusted turns can explicitly read any page in a mounted vault. External inbound turns stay within the project’s scope. A validated write commits at once, the Console’s Audit Feed reverts one in a click, and a vault without a remote shows as local-only. Patrols flag due reviews and broken links, and writes protect human-locked sections. See the [Wiki and skills guide](docs/guide/knowledge-and-skills.md).
- **Zero-Config Per-Run &amp; Streamable HTTP MCP**: Dispatched Claude Code &amp; Codex runs automatically receive an ephemeral project-scoped `tycho-wiki` MCP (`0o600` token file, revoked on run end). External sessions can connect over Streamable HTTP (`/api/wiki/mcp/stream`) or stdio (`tycho wiki-mcp --node`).
- **Directory skills &amp; Git skill sources**: the host projects eligible global skills into native executor directories on managed nodes. Local skills take precedence. Project-scoped skills and unconfirmed projections use per-round delivery. A Git-backed skill source syncs a repository's subpath into that directory on its own interval, and a skill that exists only on one machine is listed as that machine's own. The Host checks due sources in sequence and can serve chat and node requests while Git waits for a remote.
- **Operator console** — Overview, Decisions and Usage share a compact sidebar. Open a project to chat or track work; expand a task to inspect its evidence. On wide screens, the wiki shows its page tree, article, and section outline together. In Skills, choose a skill from the directory on the left to read its instructions and set which projects and machines can use it on the right. On phones, the directory appears above the selected skill. In chat, select **Reference this image** on a screenshot or choose a recent file with `@` to send the original as an attachment. Tool calls stay on the assistant’s side, and long decision answers expand in place. On phones, detail views open within the available width. See the [security model](SECURITY.md) for the OS user and machine boundary.

</details>

---

## Documentation

Build and preview the full static website & searchable docs locally with `npm run docs:site` (automatically deployed to GitHub Pages via [.github/workflows/docs-pages.yml](.github/workflows/docs-pages.yml) with zero server required).

| Guide | Reference |
| --- | --- |
| [5-Minute Quickstart](docs/guide/quickstart.md) | [CLI Reference (auto-generated)](docs/reference/cli.md) |
| [Deployment Topologies & Public VPS](docs/guide/remote-access.md) | [Settings Reference (auto-generated)](docs/reference/settings.md) |
| [Architecture & Trust Boundaries](docs/guide/architecture.md) | [Troubleshooting](docs/reference/troubleshooting.md) |
| [Accounts Pool, Tiers & Fleet](docs/guide/accounts-and-nodes.md) | [Quota Probe Plugins](docs/quota-plugins.md) |
| [Extensibility, IM Bridges & Plugins](docs/guide/extensibility.md) | [Executor Fleet Updaters](docs/executor-updaters.md) |
| [IM Channels & Event Triggers](docs/guide/channels-and-triggers.md) | [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) |
| [Knowledge Wiki, Skills & MCP](docs/guide/knowledge-and-skills.md) | [Changelog](CHANGELOG.md) |
| [Desktop (3.6 MB) & Mobile PWA](docs/clients.md) · [Operations](docs/guide/operations.md) | [MIT License](LICENSE) · [Third-Party Notices](THIRD_PARTY_NOTICES.txt) |

Two read-only console APIs show what a project’s lead or worker receives at startup and which shared Wiki directories are available for grants. The knowledge guide explains prompt layers, skill delivery and page counts. [Knowledge and skills](docs/guide/knowledge-and-skills.md)
