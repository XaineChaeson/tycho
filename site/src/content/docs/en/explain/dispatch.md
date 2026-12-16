---
title: "How dispatch chooses a machine"
description: "A machine supplies a native executor. A login supplies an identity and quota. The host combines them for each run within the project’s permissions."
---

A machine supplies a native executor. A login supplies an identity and quota. The host combines them for each run within the project’s permissions.

<span id="step-scope"></span>

A machine name can be reused. Dispatch also checks the registration recorded on the task. Each queued input keeps the choice made at acceptance. Changing the default affects future inputs. Missing probe data from an older node cannot establish that a tool is absent or authorize repair.

The permission summary describes configuration. If the executor or mode is unconfirmed, do not assume that the task can run without approval. Check the account settings, project grants and permissions on the target machine.

## Scope comes first

Desktop checks this computer for a node at sign-in and reconnect. An authorized link to the original node works immediately. For the first link or after unlinking, choose **Use this node for “this computer”** once. You can dismiss the dialog and continue chatting and managing tasks. Work queued for the sending device checks its registration and permission again before starting. Disabling execution, unlinking or revoking the device prevents fallback to a connected CLI node. To switch machines, create a new task and select the destination.

Check the original device and directories before replacement. Preview again if the bound devices change, even when their count stays the same. Project membership and agent placement need separate approvals. A reused name carries over no credentials, trust or control privileges.

The project determines which machines and logins are eligible. A managed login may travel to a compatible node. A machine-local login stays on its original machine. The node must be online and report the required capability. Repository work binds its source when the task is created. A reinstalled permanent machine gets a new registration UID and never inherits old project scopes by name; retiring a project's sole allowed machine stays fail-closed until the owner explicitly replaces or cleans it up in **Machine Nodes**.

### How “this machine” resolves per message

When the Host accepts a chat message or a Worker follow-up input, it immutably records the server-verified Desktop installation and linked `machine.uid` of that specific sender while preserving the message text verbatim. Later messages never overwrite earlier ones. If two Desktop devices alternate in the same topic saying “this machine”, each message resolves to its own sender; if a single steer turn mixes messages from different origins, Tycho marks the turn explicitly as `mixed` instead of reusing the head message's device. Whenever an explicit `@machine` or `@pool` target is named, the explicit target always wins.

A verified origin is strictly a sender fact—never an execution authorization. When the sending device is console-only, not authorized for this project, offline, or its original registration was revoked or replaced by a same-name machine—or when the message came from mixed origins, a browser, phone, IM channel, historical record, or trigger—Tycho never falls back to the Host, a default machine, or a same-name replacement. Instead it surfaces the exact status and guides in-place opt-in, authorization, or explicit machine selection, and both recovery and pre-dispatch checks re-verify live connectivity, active `machine_uid`, and project authorization.

### Why agents on the same machine can offer different subscriptions

Switch agents in the sidebar. Check the binding in **Settings → Execution & Models**, then check the machine scope in **Sources & Machines**. Seeing a machine in the list does not grant access to its logins. A project can retain a login even if its current machine scope prevents using it.

The Host reads the machine inventory once per full list request and checks each project separately. Refresh an open page to see revoked access on the next read. [Project list measurements](https://github.com/XaineChaeson/tycho/blob/main/docs/notes/2026-12-13-project-list.md)

## When a login appears more than once

Use the model button beside a project chat, domain chat or task follow-up. **Pick effort** expands a model. Choose an effort to save both together. Choose **Default effort** to leave the effort unspecified when available. If only explicit levels appear, choose one. Models without effort controls save on click. Closing the panel discards unconfirmed changes. On a phone, scroll the list in task details. The close button stays above the list. Tap it to return focus to the model button. **Default effort** preserves a compatible route or same-model tier setting and otherwise leaves the choice to the model. **Model default** marks the value reported by the catalog. Choosing an effort does not change the dispatch tier or enable paid acceleration. If the task specifies a machine, the picker only offers combinations available there. A login local to a different machine stays there.

Suppose the first entry for a login requires low effort and the second requires high effort. Choosing high skips the first entry. Your choice applies to new inputs and leaves the shared login’s defaults intact. The host checks the selected entry again before launch. Revoked access or a stale probe blocks the start. If the launch acknowledgment is missing, the host checks the original run first. In the run history, distinguish your request from what the executor confirmed.

## Does higher effort change speed?

Reasoning effort controls how much reasoning the model does. Service speed depends on the executor, model, login and route. The model picker has no separate speed control. A login that can run tasks may lack permission to run a lead. Acceleration can consume extra credits. See [Codex speeds](https://learn.chatgpt.com/docs/agent-configuration/speed) and [Claude Code fast mode](https://code.claude.com/docs/en/fast-mode).

Download the run diagnostics from task details and compare two fields under `models`.

- `tier_speed` lists explicit settings in the frozen tier. Codex tasks request standard speed with both acceleration flags off by default. The tier can override individual keys. Setting `service_tier` alone leaves the flags off. Codex lead tiers accept only model and reasoning effort. Claude Code’s `fastMode` also records a setting.
- `reported_speeds` lists speeds in the available usage events. Tycho currently reads `usage.speed` from Claude Code results. For example, a tier with `fastMode: true` can still yield a report of `standard`. Missing fields mean the relevant evidence is unavailable. Check the provider’s bill for actual charges.

## Why an online machine can still be busy

Local router and domain lead processes share a limit of two starts per second with workers on the host. Below 512 MiB of available memory, the host logs a warning and allows one start per second. Below 256 MiB it queues new local starts until memory reaches 512 MiB. Missing readings keep an existing pause in effect or limit starts to one per second. Running processes can still receive messages and nodes keep polling. Other eligible machines can take unpinned work.

Each run needs space for logs and results before it starts. Even with unlimited concurrency for the machine and login, work waits if the machine cannot confirm enough space for another run. Check pending output and inventory status on the machine page. A running task keeps its reservation while it waits for tests. The host considers queued work again when the machine reports room.

The machine page counts reservations at the default size. When that size will not fit, light-tier tasks, reviews and authorized isolated external reads can retain just 1 MiB of diagnostics for a new run. Older diagnostic lines may be lost. Native result allowances, artifact files and existing reservations stay intact. For example, 32 MiB of logs and 16 MiB of results require about 113 MiB including staging and metadata. The shorter tail brings this to about 51 MiB, so a machine with 64 MiB left can still accept these runs. Machine and directory pins still apply.

The recorded reason reflects the last dispatch attempt. Current availability can change first. Projects take turns at equal priority. Within a project, tasks are ordered by creation time, so an older task returning to the queue can go first.

<span id="step-tier"></span>

## Choose a tier and priority

Tasks default to standard. Use light for routine work. Each tier has P1, P2 and disabled slots. The host considers P2 when no P1 login is available. Inspect the run’s frozen dispatch input for the tier and login selected at that time.

The Console no longer edits dispatch presets. Old bookmarks open Advanced parameters. A lead can still use `get_dispatch_policy` to look up saved presets. An explicit tier or executor preference takes precedence for that field.

### Why dsh may show two rows

A managed gateway and a machine-local gateway can use different names. The host compares identities derived from the executor, the gateway endpoint including its path, and the credential. Different accounts at one address stay separate. Rows also stay separate if the machine has yet to report its identity or its older identity cannot be compared with the managed one. Check again after the machine reconnects and reports.

The account list shows the route type and gateway balance. Select the account name to view or edit the full address. A verified gateway shows its most recent valid reading. Refresh prefers a readable managed account. If usage is unavailable, the previous reading keeps its original timestamp. Check light and standard separately. A tier using the official route uses that wallet and priority. Sharing a balance grants no additional project access. A local login still runs only on its own machine.

<span id="step-router"></span>

## What the Router runs on

When you rename a lead in agent settings, the current page reads the team again after saving. On another device, visible Chat, Threads and team settings pages refresh the list as soon as the first notification in a burst affects the team. If the page is already refreshing an existing list, for example after you click Save, it groups the first notification with later changes. This gives the save time to finish and still checks for a later rename or permission change. Background tabs keep their usual refresh schedule, and the console reads again after reconnecting. Changing project permissions also refreshes the permissions each lead inherits.

The Host counts work separately for the Router and each lead, including dormant leads. Pausing a project clears the pending message count on screen. Messages already received stay in the ledger. The Host reads grants again when checking which tools are available.

The host checks the registered executor’s permissions for tasks, reviews, lead conversations and side questions separately. It rechecks task permissions after machine selection and before launch. An unsupported side question stops without switching executors. Read-only leads must restrict local tools. Direct access on a remote machine requires your grant and support from both the executor and the node. External messages stay read-only. Native reads also require host trust, a fresh probe from the current boot and a verified sandbox. Missing isolation evidence blocks the native process.

DeepSeek Harness (dsh) is available for Worker tasks only. In isolated tests of `0.2.2-rc.5`, ACP returned the same error for simulated login, quota and rate-limit failures. Headless could report completion after a required tool server failed to start. Choose a lead-capable executor for project and delegated lead conversations on the Host or on managed machines. [Protocol recordings and reproduction](https://github.com/XaineChaeson/tycho/blob/main/docs/spike/dsh-lead-protocol.md)

In **Execution & Models**, check the login, tier and directory for the next turn. A domain lead inherits from its project, then the global setting. An explicitly selected machine login runs only on its own machine. When an inherited login is replaced, the page shows both identities and the reason. A hosted turn uses a project folder on that machine and displays its path. With no matching folder it uses an empty directory. Offline candidates follow the configured queue or host fallback policy.

Each new Router or domain lead process reads its own template. Running processes keep the version they received. If a read fails, the Host logs the failure and uses its last valid copy for that scope. Without a valid copy since Host startup, messages stay queued. Repair the template and restart the affected lead.

<span id="step-place"></span>

## Where the Router or a lead runs, and what it may do there

The project lead and every domain lead carry the same two settings, so there is no second mode to learn:

- **Placement.** `host` runs the turn on this host, as a process beside the Host. `machine` runs it on the named machines instead — the executor CLI itself runs there and reaches its own intranet, while the ledger, the tokens and the settlement stay here. While every named machine is away, `queue` leaves the message waiting in the ledger and says so, and `fallback_host` carries on on the host instead. A machine whose client has not declared it can host such a turn is not chosen: the turn waits rather than running somewhere the owner did not name.
- **Local access.** `readonly` is orchestration only: the turn plans, answers and dispatches, and changes no file and runs no command on the machine hosting it. `controller` is the owner's explicit grant to do both, directly in that turn's working directory, while every Tycho tool — creating a task, continuing a thread, answering an approval — stays available. The grant decides the machine-local half only; acceptance, merging and release still follow the project's grants.

Either setting may be proposed by an agent (`agent.placement.set`), and every placement change—both `readonly` and `controller`, for the project Router or any domain lead—is always L2: it never auto-applies, waits for the owner's approval, spells out in plain words when `controller` allows changing files and running commands on that machine, and reverts in one click. Two things the grant cannot do: a turn that arrived from the internet runs read-only whatever the placement says, and a machine whose client never declared the capability makes the turn wait instead of quietly downgrading it.

[Connect a node](/tycho/en/how/connect-machine/) · [Diagnose waiting work](/tycho/en/how/diagnose/)

## Switch models in a conversation

Use the model button by the composer in a chat or task thread to choose an available executor, model and reasoning effort. Your choice applies to new messages until you choose **Follow default**. Queued messages, running or locked queued rounds, other chats and shared logins keep their settings. Task details display the running or queued round and each queued input's frozen model separately from the next follow-up; approval answers and overrides lead the unblocking round, scheduled wakes never overwrite frozen selections or inject an empty round, and concurrent topic/task model changes or resume batch conflicts reject safely while keeping your draft, attachments, and references for explicit **Refresh & review** before resending. Changing machines or executors keeps the same topic.

Browsing an executor does not apply it. Login pins, subscription membership, explicit task routes and machine permissions still apply. If a catalog expires, access changes or no quota fallback supports the selected combination, refresh login and machine reports. Accepted messages wait for a compatible route even if you reset the default. When speed choices cannot be verified, the existing billing policy stays in effect.

Expand the receipt under a message to compare requested and confirmed values. Missing runtime evidence appears as **Unconfirmed**. Queued messages have yet to reach the executor.

## Quota cooldown

A measured zero, a missing reading and a cooling login mean different things. In Accounts & Nodes check the subscription and route of the reading. Quota exhaustion can wait or move to another available login. An authentication failure needs a new sign-in.

[Connect a node](/tycho/en/how/connect-machine/) · [Diagnose waiting work](/tycho/en/how/diagnose/)

A project lead can call `list_logins({include_models:true})` and supply an ordered `route` to `create_task`. Each entry names an account from that project, with an optional model and effort. The dispatcher checks readiness when assigning the run. A task without a route retains its existing slot policy.

Pass `tier` to query a particular tier (the default is `standard`). `can_route` identifies a login that can host a lead conversation. A dsh Worker can still execute an eligible task. The optional model flag `multimodal` is unknown when the provider has supplied no image-input evidence.

In **Execution & Models**, choose the account and location in either order. **Follow subscription** lists each verified identity once per executor. Check the short suffix on identical names, or use **Pin a login** to stay on the original machine. If the target needs both steps, choose **Install and Authorize** once. After Tycho verifies the installation, you confirm sign-in yourself. A usable managed login needs no separate local sign-in.

Project routers and domain leads check project grants, connectivity and node capabilities first. Among eligible machines with a usable login, they prefer the one holding the current context. Missing registration, revoked access or unknown connectivity cannot trigger Host fallback. External requests always run read-only.

Saving records the choice. Each turn checks project grants, location, route, tier, quota and node reports again. A matching label or quota window alone cannot authorize another login. Chat waits for an eligible member. A pinned local login waits for its original machine even when offline. Existing bindings remain in place and may need new identity evidence. Tasks retain their own login references and frozen inputs.

## Why some projects resume first

On restart, the host counts unfinished runs and checks machines and pools separately. A run waiting for a start acknowledgement still counts against its login and machine limits. Other authorized work can use available slots. The host checks capacity again before dispatch and when moving a failed upload to another machine. Revoking project access to the login during upload prevents the start.

When ledger writes resume, the host checks each message in progress against its project ID and domain lead ID. A missing lead ID identifies the project router. Active turns finish normally. Interrupted messages stay unverified and are never replayed automatically. Once recovery checks pass, a lead can take its next message while the router is still busy.

If you stop a remote project router or domain lead, the Host remembers the request across restarts. Until the original turn deadline, it can resend the stop to the same machine registration and turn. If it cannot verify that the process exited, the message stays unverified. Tycho does not replay it.

## What an isolated check can do

Project permissions determine which login and node can participate. A maintainer approves one short echo check on the host for that registration, managed login, route revision and both tiers. The node sends step numbers. The host constructs synthetic messages and keeps credentials and raw gateway replies on the trusted side. No candidate prompt, tool or workspace content reaches the gateway. Worker credential access and lead eligibility stay unchanged. [Review and revoke a check](../../how/operate-host/#provider-probe)

## Executor repair slots and single-use recovery

Task repair binds the set of permitted logins at confirmation. The host checks it again before delivery and after the probe. Replacing a login invalidates the old consent even when the new one supports the same CLI. Installing from the machine page never opts a task into recovery. Revoking desktop access, changing a login or placing the task on hold again invalidates consent. An unknown result triggers a status check on the original attempt. Resuming once requires both a successful receipt and a fresh check on that machine. If a newer check arrives before the receipt, the host evaluates it once success is recorded. An older healthy result cannot override a newer failure.

Each machine registration (`machine_uid`) and executor shares one unified authorized submission path, one mutual-exclusion slot, and durable full-intent `request_id` binding across Direct HTTP (`POST /api/executors/updates/run`), L2 proposals (`executor.updates.run`), and authorized two-node SSH/SFTP assist (surviving job completion and Host restarts). Replaying the exact same canonical intent returns the original job read-only with zero re-registration, consumption, or dispatch, whereas mutating any parameter under the same `request_id` (swapping tasks, toggling recovery, changing revision/epoch/mode/plan/assist) or hitting an unverifiable legacy record fails closed with `409 REQUEST_ID_CONFLICT` and zero side effects. Any competing request fails with `409 ATTEMPT_IN_PROGRESS`, and stale plans, version mismatches, or zero-queued outcomes fail explicitly with `409 PLAN_STALE_OR_NOT_ELIGIBLE` rather than returning a fake success. Unregistered, empty, prototype-inherited, or non-worker executor names always fail closed—they can neither report as signed in nor dispatch work.

- **Registration changes settle immediately**: when a machine re-registers under the same name with a new `machine_uid`, any reconciling job belonging to the superseded registration terminates immediately with `registration_changed` so it never deadlocks the replacement node.
- **Pre-send failure vs post-send unknown receipt**: revoking a queued attempt before delivery or receiving an explicit node refusal terminates cleanly as `failed` (`revoked` / `assist_failed`). Post-send unknown receipts enter `reconciling`, keep the slot locked, never re-send mutating steps, and cap automatic read-only status queries at 2 (`MAX_AUTO_STATUS_QUERIES = 2`), with offline polls burning zero budget until the node reconnects or the owner manually triggers **Check Again**.
- **Explicit opt-in v72 single-use recovery**: auto-recovery (`auto_recover_on_recheck`) is **off by default** on both Direct HTTP and L2 proposals. Only when explicitly enabled—and only after registration and consumption both verify project, task, revision, exact equality with the server-authoritative hold transition (`change.seq`, rejecting stale, future, unverifiable, or old intents after a same-revision re-hold), machine UID/node_id, executor, valid authorization, and positive proof that THIS hold was caused by this executor’s `executor_env_error` (rejecting receipt parse failures, non-zero exit codes, ambiguous technical holds, missing target evidence, or wrong-machine holds)—does the Host atomically consume v72 `task.recovery_json` and advance `recovery_consumed_epoch` on seven-field probe recheck so the held task recovers at most once. Cancelled, stale-revision, owner-paused, approval-pending, `source_error`, unrelated technical holds, or non-opted-in tasks start zero times, while ordinary `queued` tasks continue to wake normally.

## Multiple logins for one account

Under **Accounts & Nodes → Accounts**, the host counts verified identities by subscription and route. Expand the members to check managed, local and pool logins and set each concurrency limit. If several managed logins share a quota, choose the login to edit in the details view. Unverified logins appear separately and count only toward logins. Members of an organization can share quota. When only an organization ID is known, the accounts page and quota popover list each login separately. Project access and the Off setting apply to each login individually. Permanent machines, pool nodes and temporary machines each show online and total counts. Draining nodes only count toward totals. Retired nodes are listed separately. The number next to an executor in the quota control counts each shared quota once. A working login can have both tiers off. Choose **Adjust slots**, apply a change to either tier, then reopen the quota control to verify it. Tasks still depend on project grants, tier, machine and concurrency limits. Matching email labels, aliases, balances or reset times cannot establish a shared subscription. Free gateways and paid official routes stay separate. A task pinned to a local login waits for its original machine. Replacement never transfers the login.
