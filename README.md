# Tycho

Tycho is a self-hosted, always-on agent. Ask it to write a file, remember a preference or set a reminder in chat. When a job needs a machine, the same agent can delegate a continuing thread to a native executor and collect a report for you.

[Run your first thread](https://xainechaeson.github.io/tycho/en/tutorial/first-run/) · [Try the offline Console demo](https://xainechaeson.github.io/tycho/demo/?lang=en) · [Read the manual](https://xainechaeson.github.io/tycho/en/docs/) · [简体中文](README.zh-CN.md)

![A selected build task and its independent review in the v1.3 dispatch graph](site/public/screens/v1.3/en/dispatch.webp)

[v1.6.5](https://xainechaeson.github.io/tycho/en/notes/releases/#v165) Reuse a ZIP after the original machine leaves the pool. Ask the lead to save it before Host cleanup and attach the copy by ID. Upgrading from v1.6.4 needs no ledger migration.

Upgrading from v1.5.0? See [v1.6.0 release notes](https://xainechaeson.github.io/tycho/en/notes/releases/#v160) for model selection in chat, account switching and upgrade precautions.

In **Execution & Models**, choose the account and location in either order. **Follow subscription** lists each verified identity once per executor. Check the short suffix on identical names, or use **Pin a login** to stay on the original machine. If the target needs both steps, choose **Install and Authorize** once. After Tycho verifies the installation, you confirm sign-in yourself. A usable managed login needs no separate local sign-in. Tap a machine name to select or clear it. Numbers show priority. Use Tab or Shift+Tab to review machine names. If a name is taller than the list, the checkbox stays in view. Scroll to read the rest. Check the number of unsaved changes at the bottom before applying them. The machine you just unchecked stays below the selected machines. Press Space to select it again. Use Tab or Shift+Tab to return to **Execution placement** and check the field name and value together. Tab to the installation button to highlight the selected machines. Check the name beside the button before pressing Enter. If the failure message is off screen, choose **View failed installation** to return to it. Changing machines updates the availability of a pinned login. Discard the old code if you cancel sign-in.

On a phone, scroll a long sign-in title to check the machine. Tap **Cancel sign-in** once. If you close the dialog before the outcome is clear, check the original machine before starting again.

On a phone, all seven sections appear at the top of agent settings. Open **Execution & Models** for the controller, or **Sub-Leads & Channels** to edit a lead.

The controller can inherit the global account. A lead uses the project controller’s account first. Check the source, account and machine before installing or authorizing. For an inherited standalone managed account, choose **Install Harness** if the tool is missing. No local sign-in is needed. Saving keeps the account and tier linked to their source.

If the original controls disappear, look below the list for the result by priority number. If you cannot see the whole result, tap **View this result** or Tab to the button and press Enter. You can scroll up without being pulled back. If installation was declined, check project access, login and tier. Recheck the target if a machine was registered again under the same name. If installation finished but authorization stopped, check the machine login. If the result is unclear, check installation history before trying again.

Watch progress beside the target machine. Wait for a confirmed failure before retrying manually. If you choose **Cancel Follow-up Authorization**, the submitted installation continues. When the outcome is unclear, **Check Again** reads the current status without sending another installation request or opening sign-in.

A verified subscription can still need a check on the target machine. If its report is old, incomplete or shows a probe error, wait for a new report and select **Check Again**. **Replace Local Sign-in** appears only for a confirmed different subscription.

The offline policy can move work to the Host only when every candidate is confirmed offline. If an online node lacks support for agent turns or the required access, messages wait. Update the node or select another approved machine. A pinned local login stays on its original machine.

On a phone, tap the top-left menu to switch agents. On short screens, scroll from the first link to the language switch while Close stays in reach. Rotating the screen keeps your draft when creating a group or agent.

On a phone, the six agent tabs wrap so you can reach **Settings** even with large text. Open the companion from the chat header or switch vaults at the top of **Wiki**.

Switch agents in the sidebar to compare their project settings. Even when projects share machines, the Host reads the machine inventory once per list request and checks access separately for each project.

Use the model button by the composer in a chat or task thread to choose an available executor, model and reasoning effort. Your choice applies to new messages until you choose **Follow default**. When you start a new topic with a project or domain lead, the button shows **Follow default**. The previous topic keeps its draft and execution receipts in history. Queued messages, other chats and shared logins keep their settings. Changing machines or executors keeps the same topic. Handoffs track task progress and tool acknowledgments separately. If acknowledgment is uncertain, check the original task before submitting again.

If model selection is unavailable in chat, open the picker to see why. Refresh the machine report or account models when offered. **Check again** reads existing records after a fix. Checking keeps your choice and draft and sends no message.

If you stop a remote project router or domain lead, the Host remembers the request across restarts. Until the original turn deadline, it can resend the stop to the same machine registration and turn. If it cannot verify that the process exited, the message stays unverified. Tycho does not replay it.

Release maintainers can authorize one exact main commit for publication or publication and a managed Host upgrade. [Release and deployment guide](https://xainechaeson.github.io/tycho/en/how/operate-host/#authorize-a-release-and-host-upgrade)

After an interrupted Host upgrade, check the original installation attempt. A compatible local macOS supervisor can switch clients while a Worker runs. Other environments wait for running work to finish.

On a managed `tycho/thread/…` branch, commit in place and use `git push origin HEAD:refs/heads/<remote-branch>` for a PR. Report the remote branch and full commit ID. The next round reuses the worktree. [How threads resume](https://xainechaeson.github.io/tycho/en/explain/threads/)

Pinned tasks follow a machine registration. Verify the target again if a machine rejoins under the same name. Queued inputs keep the choice recorded at acceptance. Before upgrading, [rehearse on an offline copy](docs/guide/operations.md) and preserve any later writes.

## Quickstart

Install as your usual user. On macOS or Linux run:

```sh
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
```

On Windows use PowerShell:

```powershell
irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex
```

Open a fresh terminal and run `tycho version`, then `tycho run --open`. The [first-run tutorial](https://xainechaeson.github.io/tycho/en/tutorial/first-run/) takes you through signing in, joining a node and checking the file and receipt. For a phone or desktop on another network, [approve the device over HTTPS](https://xainechaeson.github.io/tycho/en/how/remote-access/).

If two starts race after a crash, only one can take over the old lock. If Tycho reports a takeover in progress, check `tycho status` before retrying. When ownership is uncertain, Tycho keeps the lock and requires approval for local joins. For a Console upgrade from an older macOS installation, leave the original service running. The installer verifies the same instance at handoff and again before shutdown. [Check the original host](https://xainechaeson.github.io/tycho/en/how/operate-host/).

## Why Tycho

The host records incoming work, its instructions and results in SQLite. A project lead can answer directly or dispatch work across eligible machines and logins. Native executors run on the nodes. Closing the browser leaves the host and nodes working. Return to the agent’s Threads view to inspect a run, its report and any independent review.

In a project or lead chat, open the step count and expand a tool to see its input, saved output and elapsed time. Open a recent live step directly to read its result without paging through earlier calls. Once a call ends, both chat indicators reflect its confirmed status even after you collapse the steps. Use the step count again after the turn ends. Task threads show each invocation separately, even when several tools share a name.

DeepSeek Harness (dsh) is available for Worker tasks. Project and delegated lead conversations require a supported lead executor. [Dispatch and lead eligibility](https://xainechaeson.github.io/tycho/en/explain/dispatch/)

Maintainers can [check a managed gateway](https://xainechaeson.github.io/tycho/en/how/operate-host/#provider-probe) from a trusted host. The isolated program receives synthetic words only. Approval expires after three minutes or six requests.

| Decision | Where to look |
| --- | --- |
| Tasks waiting on an online machine | Check the machine’s capacity for pending output. Each run needs a reservation even when the machine and login have no concurrency limit. |
| A lead’s message is unverified after ledger writes resume | Each lead can take the next message while the project router is busy. Tycho won’t replay the interrupted message automatically. Check the original chat for committed actions. |
| Work still waiting after a restart | The host checks machines, pools and lead processes separately. Other projects can use available capacity. An unconfirmed start still occupies a slot. Check the original task timeline before taking action. |
| Check progress and files in chat | Open the companion and choose **Live Threads** or **Recent files**. On touchscreens, tap the bell beside a task to snooze it. Use the arrow keys on a tab. From file search, press Ctrl+K to open the command palette and Esc to return to your query. During text composition, Esc keeps the current window open and preserves your previous text. |
| Check runtime and waits | Execution & Models shows the effective login and working directory. Task cards in the chat sidebar show the known dispatch blocker. In the Wiki, Patrol & Remote shows each background job’s interval and last run. |
| Route a task | Ask the project lead to list permitted logins, expand their models and efforts, and pass the chosen account names to the task in fallback order. If a model shows **Pick effort**, choose an effort to save both together. On phones, the close button stays in view as you scroll. Close without choosing to keep your previous choice. A login may appear more than once. The host uses the first entry compatible with the chosen model, effort and target machine, then checks that entry again before launch. Tasks without a route keep the global slot order and optional executor preference. |
| Reuse a dispatch preset | The lead can look up saved names with `get_dispatch_policy`. The Console editor has been removed. Old bookmarks open Advanced parameters. |
| Refresh a lead template | Each new Router or domain lead process reads its template. Running processes keep their copy. A failed read falls back to the last valid copy for that role in the current Host process. |
| Run the project lead or a lead on a machine | Both carry the same four settings: where it runs (Host, or named machines with a queue-or-fall-back-to-Host rule while they are away) and what it may do there — read-only orchestration, or the owner’s `controller` grant to change files and run commands directly in that machine’s working directory. An agent may propose either, but handing out `controller` is always L2: it waits for your approval, says so in words in the diff, and reverts in one click. A turn that came in from the internet is read-only whatever the grant, and a machine whose client has not declared it hosts such turns makes the turn wait rather than run read-only. |
| Change a project’s machines & settings | Ask the lead to discover available configuration actions, submit a structured before → after proposal, or open a zero-secret owner action card for credentials and interactive sign-in flows. The directory covers the project and its leads (metadata, dispatch slots, Router binding, machine range, logins, sources, grants, pause/archive, files), knowledge (skill bindings, skill sources, Wiki vaults and grants), channels (triggers, IM group bindings, inbound sources) and compute (accounts and their credential rotations, pools, cloud bindings by redacted `secretRef`, machine notes and directory commands, executor updates, task dispatch); a domain lead may only propose what its project allows. A raw credential or cloud key in a proposal is refused and redirected to the card that takes it, a `permission_mode` change is always L2, and the interactive cards only complete once the server itself saw the flow finish — a minted pool token or inbound signing key is shown once in a `no-store` answer and stored nowhere. Handle all 17 owner action cards in chat or Inbox. To delete an object, enter its exact name. Keep an interactive card open while authorizing, then verify again if the service is still waiting. Review and approve proposals in chat or Inbox (removing the last machine allows any eligible permanent machine), and revert applied changes from the collapsed summary card. |
| Maintain project knowledge | In **Patrol & Remote**, open patrol settings or switch on automatic Wiki writes. The report checks structure. Each project can document what to retain in its room and run that policy from a scheduled prompt or chat. Expand **Run history** for patrols and consolidation, or a recent trigger in **Schedule** for that turn’s Wiki actions. Check the rule revision and skip reasons, compare changes and verify a revert. |
| Set a budget | Tasks default to `standard`. Choose `light` for routine work. |
| Keep chatting after changing the lead’s login or model | Select the model in chat. Change logins in **Execution & Models**. A fresh native session receives recent complete exchanges and outstanding work from the ledger. |
| Continue a chat after a login exhausts its quota | Leave the lead on an inherited login and enable an independent backup in the project’s dispatch slots. Eligible turns continue once in the same chat. A turn that already used a tool stays available for inspection. [Operations guide](docs/guide/accounts-and-nodes.md) |
| Compare dsh logins | A managed gateway and a local alias share the latest balance only when their gateway identities match. Check each tier separately. Switching to the official route uses its own wallet and priority. |
| Check account quota | Open the quota control in the sidebar or mobile navigation to see each account’s executor, coverage, dispatch slot and active runs. When tiers differ, both slots appear. Select an account name for details or **Adjust slots** to edit global priorities. |
| Change a managed account’s tier | Open the account in **Accounts & Nodes → Accounts**, choose the model and reasoning effort for each tier, and save. If the outcome is unclear, choose **Check save result** to read the host’s settings with your draft still open. |
| Adjust accounts, slots & pools | In **Accounts**, check quota and machine coverage, then edit the light and standard P1/P2/off slots in the same table. In **Machine Nodes**, compare Harness versions and queue updates for eligible nodes. A node with an unverified run shows its own hold. Shared records from settled runs on other nodes clear after the local process check. **Compute Pools** retains instance history and **Usage & Performance** shows consumption. |
| Reuse a ZIP from an earlier task | Ask the lead to [save the registered file](https://xainechaeson.github.io/tycho/en/how/trace-run/#reuse-file) from a specific successful run before cleanup, then attach its project file ID. The original node can be offline. A missing or changed copy puts the task on hold before launch. Storage allows 15 MiB per file. Dispatch defaults to 20 files and 10 MiB total. |
| Verify delivery | Cross-executor review is off by default. Enable it for a revision or artifact that needs an independent verdict. |
| Read a verified finding later | Inspect a recipient’s startup context in Memory, follow a Wiki link by page title to the cited page or section, or edit a private room page with live Markdown preview. |
| Check a notification after a restart | The host records each attempt before sending. If delivery is uncertain, that notice waits in Inbox while other channels continue. Check the original chat before forcing a resend. |
| Triage pending decisions | Open Inbox or chat to answer blocking questions with unified tactile decision cards and sticky detail actions, handle pending proposals and security cards at the end of chat, copy a one-time key before closing its box, search the queue with AA-readable placeholder text in both light and dark themes, and find receipts in their topic by decision time or in Inbox history, snooze or batch-confirm receipts from the dedicated non-occluding queue footer bar (keyboard selection keeps the focused checkbox, ring, and row visible without jumping already-visible items), and audit AI-handled items separately. |
| Read older chat messages | At the top of the current or a past conversation, choose **Load earlier messages**. To resume your draft, click **Back to current chat** or press Enter when the link has focus. |
| Spot-check AI decisions | On desktop, press E to mark checked items as read, or the current item if none are checked. Undo within five seconds. When the list returns, press E again. If a refresh stops, Retry reads again and leaves pending reads running. On mobile, use the list buttons. |
| Ask about part of a reply | Select the passage in chat. Choose **Quote** beside the selection to add it to your draft, or **Side Ask** to ask a separate question about it. |
| Scan open dispatches & history | Open Dispatch or an agent’s Threads tab to focus on open (non-closed) work across Graph, Swimlanes, and List—with a top-bar **Open \| Last 48h \| All** switcher, a zero-active empty state with one-click recent completions, vertically centered causal trees (short trees center in the canvas), in-place batch expansion for 8+ subtasks, and footer pagination under **All**. List shows existing tasks on first load. While you still have rows to read, choose **Merge into list** to bring in new tasks. If the list empties, new tasks appear automatically. The host keeps recent work per project and checks additional threads in batches to see which can resume. |
| Check machine availability | Open **System → Overview**. Previously connected offline nodes and empty on-demand pools appear in the full self-check. If dispatch is waiting for a machine or a probe failed, follow the link to inspect the affected resource. |
| Organize agents & badges | Create collapsible sidebar groups, reorder agents and groups via drag-and-drop or the row menu (dissolving a group keeps every agent), and configure each agent in a left-nav single-column Settings layout (top scrollable pills on mobile) across General & Appearance, Execution & Models, Role & Preferences, Sources & Machines, Dispatch & Grants, Sub-Leads & Channels, and Danger Zone—with 8 OKLCH badge colors and cross-section unsaved-draft protection synced through the host. An agent that never picked a badge gets a stable non-gray color derived from its own name, shown as automatic until you choose one (a manual choice, gray included, always wins). **Execution & Models** surfaces the effective runtime, conversation account/tier, and touch-friendly global router/slot jump links (`≥ 40px` on mobile), chat keeps selected main-agent and sub-lead pending count badges at AA contrast and folds long halted-controller diagnostics behind an on-demand disclosure so mobile transcripts stay readable, while System Settings keeps everyday standard parameters at the top level and folds low-level advanced knobs by default. |
| Add a follow-up | Type at the bottom of the task details. Your cursor and selection stay in place when you switch between the side panel and full screen. Press Esc to close the model picker, then Tab to return to the draft. |
| Track a live thread | Open the thread drawer in Chat or Threads to read the explicit lifecycle rail, anchored exception callouts, current owner, running pulse, clickable round and review loop capsules, deliverable anchors, and Markdown-formatted approval replies under Brief & round inputs. Multi-round streams separate each turn (`Initial dispatch`, `Follow-up`, `Decision reply`, `Review rework`) with expandable prompt previews, on-demand historical steps, and a queued handoff block at the tail. |
| Compare lead & Worker public steps | Project leads, remote domain leads, and Workers present authorized public text chunks, native tool starts/completions, progress, and retries in the same chronological order without duplicating the final reply. Native tool outputs load on demand only when expanded, and turns without saved process history report the gap instead of inventing steps. |
| Zoom screenshots & artifacts | The first time you preview a chat attachment, a loading message appears without moving the conversation. If you select another attachment in the conversation while it loads, only the last one opens. Press Esc to return to that attachment. Click any chat image, Markdown image, file preview, or task deliverable screenshot to open the shared dark-stage zoom lightbox with pinch zoom (`1×–5×`), double-tap `1× ↔ 2.5×`, bounded drag pan, scroll-wheel zoom, `+`/`-`/`0`/`Esc` shortcuts, and floating controls (`≥ 40px` touch targets). |

In **Execution & Models**, choose the agent’s machines in priority order, set its offline behavior and grant local operations. Select a security card in Inbox history to read its receipt immediately. Chat and Inbox handle security settings, passphrase changes and API key accounts. On a dsh account card, choose **DeepSeek Official** or enter a custom gateway’s address, protocol and models. Enter the API key in the card. Use **Check remote state** on a compute pool to refresh its member observations.

Tycho Desktop automatically identifies and binds each installation per Host and OS user after sign-in (with Windows DPAPI protection and HMAC challenge-response proofs), defaulting strictly to **console-only** mode; revoking a desktop installation is strictly one-way and immediately invalidates its bound sessions and linked local node token until local identity is explicitly reset. On Windows, opting into local execution inside the app prepares an isolated per-Host private Node 24 and Tycho runtime (never overwriting or stopping standalone CLI or other-Host nodes) and reuses standard 6-digit node admission or an existing local node in place. Project routers, domain leads, and Worker follow-up inputs resolve “this machine” per message from the server-verified origin (marking mixed-origin steer turns explicitly as `mixed`) while keeping explicit targets first; unenabled, unauthorized, offline, invalidated, browser, or IM origins never authorize targets or fall back to the Host, a default machine, or a same-name replacement. [Desktop clients and local origin](https://xainechaeson.github.io/tycho/en/how/clients/#step-desktop)

If a node has no output capacity, the Machines page and `node.log` show which inventory check failed. Desktop metadata such as `.DS_Store` is skipped. After retention expires, a cold, resumable Codex thread keeps its session while the node reclaims disposable caches.

In **Machine Nodes**, confirm the machines and target version. Queued CLI upgrades survive Host restarts. Independent installations can stay busy. Shared locations wait, and a lost response triggers a receipt check on the original node.

Built-in dsh updates follow `@deepseek-ai/dsh@latest` for verified npm global installations. Update the bundled CLI from DeepSeek Harness Desktop. [Node guide](https://xainechaeson.github.io/tycho/en/how/connect-machine/#update-dsh)

## Documentation

When you say “continue” after a lead change, the lead can look up the proposal behind a short reply, later corrections and attachment references in the same topic, even before a task exists. The lead checks committed actions and tool acknowledgements separately. [How the lead recovers context](https://xainechaeson.github.io/tycho/en/explain/memory/)

[Follow a dispatch](https://xainechaeson.github.io/tycho/en/how/trace-run/) · [Connect accounts and nodes](https://xainechaeson.github.io/tycho/en/how/connect-machine/) · [Back up and restore](https://xainechaeson.github.io/tycho/en/how/operate-host/) · [Command and settings reference](https://xainechaeson.github.io/tycho/en/reference/)

[Releases](https://github.com/XaineChaeson/tycho/releases) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Architecture](docs/design/terminal-architecture.md) · [MIT license](LICENSE)
