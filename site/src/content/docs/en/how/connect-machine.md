---
title: "Connect a machine and choose its login"
description: "Start on the computer that will do the work. It needs a route to the host. Check its executor and login after it joins."
---

Start on the computer that will do the work. It needs a route to the host. Check its executor and login after it joins.

<span id="step-join"></span>

## When a machine rejoins under the same name

Check the machine, project permissions and folder binding. A task with only a name on record waits. Once you verify the target, clear the pin, save, then select the machine again. Editing the title preserves the old registration. Earlier runs keep their original target.

## Join from the machine

Desktop reuses one verified node for the same OS user and Host address. A standalone CLI node requires no runtime download, new admission or second process. Only when no node exists, choose **Join this computer as a node** to prepare the runtime as needed and approve the six-digit code. Declining leaves chat available. Dispatch still checks project access, folders, sign-in and quota.

When the composer shows “Device revoked”, the console refreshes device status and any open device list. Even if only Desktop reports the revocation, a late response to an earlier request cannot show the device as authorized again.

Run `tycho node join --to https://your-tycho-host` as the ordinary user who owns the executor. For a host on the same machine use `http://127.0.0.1:8787`. Enter the node’s six-digit code in the signed-in console. In **Accounts & Nodes → Machine Nodes** verify the machine is online and reports its executors.

<span id="step-login"></span>

## Check the account separately

Choose the machine and open its executor row to sign in locally, or select a managed account allowed in this project. Verify the route, tier and available slots. Use `tycho node service install` on a persistent machine to arrange startup.

When you add an account, the console lists the sign-in methods offered by the host. If the host withdraws the selected method, the console closes the key field and clears the unsent key. Choose a method again and check the target machine before reentering the key.

<span id="step-pool"></span>

Open the quota control in the sidebar or mobile navigation to see each account’s executor, coverage, dispatch slot and active runs. When tiers differ, both slots appear. Select an account name for details or **Adjust slots** to edit global priorities.

### Change a managed account’s model and reasoning effort

In **Accounts & Nodes → Accounts**, open the managed account. Under **Tiers**, choose the model and reasoning effort for the light and standard tiers, then select **Save**. **Saved** means the host confirmed the settings. Machine and quota details refresh in the background. New runs use the new tiers at dispatch, and active runs keep their recorded settings.

If the host rejects the save, use the message at the bottom of the drawer to correct your draft. If the outcome is unclear, choose **Check save result**. You can retry when the host still shows the previous settings. If the settings have since changed, review the current settings before editing again.

## Diagnose zero output capacity

In **Accounts & Nodes → Machines**, read the output warning. Nodes running as a service record the same cause on the `node_output phase=inventory` line in `node.log`. For example, `ENOTDIR` means a component of the scanned path is a file. Capacity returns after the next successful scan. Ordinary Finder and Windows desktop metadata can stay in place. A damaged lease or legacy output without ownership evidence still needs investigation.

Once the whole work has been closed for `retention.endedDays`, native nodes verify processes, workspace leases and pending output. Pinned and warm resumable threads keep their working state. A cold thread that can still resume keeps its checkout and native session. Only `cache/`, `plugins/cache/` and `models_cache.json` in its task-specific Codex home are reclaimed. For explicitly archived, abandoned or non-resumable tasks, the node removes that home along with the code copy. Run artifacts and execution records have separate lifecycles.

## Replace a reinstalled machine and clean up stale registrations

Under **Accounts & Nodes → Accounts**, the host counts verified identities by subscription and route. Expand the members to check managed, local and pool logins and set each concurrency limit. If several managed logins share a quota, choose the login to edit in the details view. Unverified logins appear separately and count only toward logins. Permanent machines, pool nodes and temporary machines each show online and total counts. Draining nodes only count toward totals. Retired nodes are listed separately.

Select a name in the version table to find the matching registration. **View versions** takes you back. Even offline, the old machine offers replacement and **Retire only**. Check affected projects, folder and default sources, local logins, lead placements, running tasks and unsettled output. Retirement revokes the old registration and linked access. History and disk contents remain intact and the machine stays under your control.

After reinstalling a permanent machine, enroll the new installation with `tycho node join` so it has its own verified registration. Tycho never merges machines by hostname or display name, and never copies machine-local logins, credentials, external isolation trust, desktop device bindings, directory contents, or `controller` access automatically.

In **Accounts & Nodes → Machine Nodes**, find the old permanent machine and choose **Replace machine** (or, for an already-retired machine still referenced by projects, use **Replace registration** or **Safe cleanup** under **Stale machine registrations**):

1. **Pick the enrolled replacement machine**: Tycho scans every affected project's machine scope, default and secondary folder sources, old local-login references, independent placement handoffs, and unfinished tasks, then verifies each mapped target directory live on the new machine. If a path moved or is missing, edit it or browse directories on the target machine in place.
2. **Keep scope, placement, and default sources explicit**: Any project machine-scope change (`replace`, `remove`, or explicit `widen_all`) is never overwritten directly on submit—use **Request L2 scope approval** in the dialog and approve each `project.machines.update` L2 proposal before confirming the remaining folder/task replacement or retirement. For a project where the old machine was the sole allowed machine, standalone retirement defaults to staying restricted rather than opening the project to all machines. Removing a default source (including the last remaining default source) also requires explicit confirmation. Router/lead placement (`readonly` and `controller`) is never mutated here; any placement still referencing the old machine blocks retirement until updated separately via `agent.placement.set` L2 in **Execution & Models**. Retiring an old registration also clears dangling old-machine router logins and revokes only that old UID's desktop client bindings (blocking if desktop revocation is unavailable, never touching same-name new machines or kept live machines). If an already-deleted old UID still has active desktop client bindings—even after its last project reference was moved—it stays visible in **Stale machine registrations** and replacement blocks until you explicitly clean up those bindings in **Retire / clean up**. In an agent's **Sources & Machines** settings, when other valid machines remain, you can also select **Clear retired registrations** directly without widening scope.
3. **Respect active work, explicit task logins, unverified pins, and offline reality**: Active runs, node-reported runs, pending lead stops, or un-disposed pending outputs block retirement until resolved. Legacy name-only task pins without a verified registration UID are never auto-repinned or re-authorized by name and stay untouched until manually cleared and re-pinned. Unfinished tasks pinned to an old machine-local login keep their `login_id` rather than silently switching identity, waiting until you pick a new login. When the old machine is offline, retirement revokes its registration only and never pretends to stop remote processes.
4. **Confirm atomically**: Cancelling or a failed preview leaves all project, machine, and task state untouched, and any form edit immediately invalidates prior preview and confirmation checkboxes. Confirming submits only the persisted preview `plan_id` and `idempotency_key`, updating folder sources and verified task bindings in one transaction after any separate L2 approvals while preserving historical run and task attribution on the old registration. A revoked registration cannot be restored automatically by rolling back code; re-enroll if needed. If state changes after preview, click **Re-verify** and confirm again.

## Park or wake a pool

In **Accounts & Nodes → Compute Pools**, inspect active or retiring instances, pending operations and the redacted provider binding; retained, superseded, and destroyed historical instances stay collapsed under **Historical instances (N)** at the bottom of each pool. One remote instance (`--external-id`) has one live registration, so a container that restarts keeps its readable name instead of piling up ghosts. Reconciling asks the provider about every instance of the pool and shows what it last confirmed; an instance is recorded as destroyed only when the provider says it is gone and nothing on that node is still open — a provider that cannot be reached or does not answer is left as unknown, never as destroyed. The host also does this on its own: at startup and on every retention pass it reconciles each pool that has a provider configured, even when no operation is pending, and a pool without one is never asked. If a state is unknown, reconcile it first. Parking requires idle work, cleared dependencies and outputs, and no imminent scheduled need. An idle compatible node can stay quiet. Retiring a node and confirming an external instance was destroyed are separate records. A one-shot container (`--one-shot`) enrolls as ephemeral by default, and deleting a pool leaves its former members an ending the cleanup can still find.

[How dispatch chooses](/tycho/en/explain/dispatch/) · [Read a stalled run](/tycho/en/how/diagnose/)

In **Accounts**, inspect quota and expand an account to see its machines. Use **Adjust slots** to edit its light and standard priorities, then apply the draft. Open **Machine Nodes** to compare Harness versions and select eligible updates.

Choose **Check remote state** in the pool header. Each observed member shows the provider’s state and latest confirmation time, including members under **Historical instances**. In System Settings, **Retired pool node history (days)** controls cleanup and defaults to 3 days; the same window clears the pool’s ended compute operations and confirmed-destroyed instances, while runs, tasks, changes and usage are never removed. Set it to zero to retain history indefinitely.

## Upgrade executors

Check for updates in the **Machine Nodes** version table. Upgrade one machine from its row, or use the executor column to queue updates for eligible machines on older versions. Confirm the machines and target version. Offline machines are excluded. The queue survives a Host restart.

An independent Codex installation can upgrade while Claude is running and taking new work. If they share an npm prefix, the table shows who is using it. The upgrade continues automatically when the location is free. Older clients, custom commands and unknown locations wait for the whole node.

After a disconnect or timeout, the Host checks the receipt and version on the original node. Leave the request in place. If the client cannot recover a receipt or the installer may still be running, keep the logs and check processes and the CLI version on that node.

If a machine shows runs to verify, check the node, process and receipt in the task's run details. A shared record from a settled run on another node clears once the reporting node confirms it has no matching process. Other eligible machines can still upgrade. Host recovery, an unconfirmed backup restore, or an unreadable ledger temporarily pauses executor upgrades across the fleet. Verify a backup restore in **System**.

Executor upgrades update the CLI installed on a node. Manage the Tycho Host version in **System**. Managed nodes follow the Host release through their own update process.

### Update dsh

Open **Machine Nodes** to see whether Tycho can update the installed dsh. The built-in updater verifies the official npm global installation, updates it in place from `@deepseek-ai/dsh@latest`, and reads back the active CLI version. The publisher may point `latest` to a release candidate. To opt into a separate preview tag, configure a machine-local updater.

On macOS, nodes also look for dsh inside DeepSeek Harness.app in the system and user Applications folders. Update that bundled CLI from the desktop app. If Tycho cannot verify the installation source, use its original installer or configure a local updater. [Executor updater settings](/tycho/en/reference/extensions/#step-updater)

## Choose an account and machine for an agent or lead

In **Execution & Models**, choose the account and location in either order. **Follow subscription** lists each verified identity once per executor. Check the short suffix on identical names, or use **Pin a login** to stay on the original machine. If the target needs both steps, choose **Install and Authorize** once. After Tycho verifies the installation, you confirm sign-in yourself. A usable managed login needs no separate local sign-in. Tap a machine name to select or clear it. Numbers show priority. Use Tab or Shift+Tab to review machine names. If a name is taller than the list, the checkbox stays in view. Scroll to read the rest. Check the number of unsaved changes at the bottom before applying them. The machine you just unchecked stays below the selected machines. Press Space to select it again. Use Tab or Shift+Tab to return to **Execution placement** and check the field name and value together. Tab to the installation button to highlight the selected machines. Check the name beside the button before pressing Enter. Older settings may identify a machine by name. Reselecting it binds its registration ID on save, so the change count can increase even if the name looks the same.

After you pin a login, check the original machine name below the account field when available. If the label starts with **Unavailable**, check the machine and location before choosing another login or restoring inheritance. Adding or removing a machine updates the availability of a pinned login. Once cancellation is confirmed, the old code stays hidden. If sign-in finished on the machine at the same time, recheck its status.

On a phone, scroll the long title separately to check the full machine name. The close button stays at the top right. After submitting a code, wait for verification. Tap **Cancel sign-in** once to stop. If cancellation fails, retry in the open dialog. Closing it also requests cancellation of that attempt. Use a new code for the next sign-in.

The controller can inherit the global account. A lead uses the project controller’s account first. Check the source, account and machine before installing or authorizing. For an inherited standalone managed account, choose **Install Harness** if the tool is missing. No local sign-in is needed. Saving keeps the account and tier linked to their source.

If the original controls disappear, look below the list for the result by priority number. If you cannot see the whole result, tap **View this result** or Tab to the button and press Enter. You can scroll up without being pulled back. If installation was declined, check project access, login and tier. Recheck the target if a machine was registered again under the same name. If installation finished but authorization stopped, check the machine login. If the result is unclear, check installation history before trying again.

If installation fails while the focused message is partly visible, the page scrolls to show it. Moving focus away or scrolling the message entirely out of view keeps your place. In that case, choose **View failed installation** at the bottom to return to an off-screen message. Press Tab to reach the install button. Check the machine and the cause of the failure before retrying.

If the controller also inherits, the lead shows global settings as its source. Account and tier come from the same source. The project must allow the verified subscription or eligible standalone managed account selected upstream. Tycho checks the machine after installation. If the result is unclear, choose **Check Again**. Automatic dispatch still chooses an account per turn. Tycho checks availability each turn after you save. A local subscription login needs a confirmed identity for that turn. A subscription with both kinds of login can use a working managed login without a separate sign-in on every machine.

A verified subscription can still need a check on the target machine. If its report is old, incomplete or shows a probe error, wait for a new report and select **Check Again**. **Replace Local Sign-in** appears only for a confirmed different subscription. This check reads the latest report the Host has received. Before replacing a login, check who relies on it.

When running on machines, select at least one candidate to enable saving. After you clear a machine, it appears first among unchecked machines so you can select it again. The offline policy can move work to the Host only when every candidate is confirmed offline. If an online node lacks support for agent turns or the required access, messages wait. Update the node or select another approved machine. A pinned local login stays on its original machine.

1. Check the project allows this machine and login. For a restricted project, include the target login first.
2. Check the machine, executor and account. For a single missing step, choose **Install Harness** or **Authorize on This Machine**. If both are missing and the node supports the flow, choose **Install and Authorize**. The status beside the target first shows that the request is being submitted. It shows **Installing** once the Host reports installation in progress. **Cancel Follow-up Authorization** prevents the sign-in window from opening. The submitted installation continues. If remote installation is unavailable, install the official tool as the node user.
3. Keep the editor open and follow the sign-in prompt. After changing accounts or targets, refreshing the page or losing connectivity, recheck the machine. Rechecking reads the original attempt and version without resubmitting installation or sign-in. Retry manually after a confirmed failure.
4. Wait for a fresh report confirming the selected account. Save and check the effective runtime. If another account is signed in, check who uses it before choosing **Replace Local Sign-in**. Canceling keeps the current form selection.

## Windows has the desktop app but a task is blocked

1. Open machine management and check Codex CLI or Antigravity CLI (`agy`). A desktop installation alone is insufficient. A scheduled task can inherit an old PATH, so recheck first.
2. When the node confirms a missing command and offers a plan, choose **Install CLI**, select a project that permits the machine and confirm. The connected node can do this without a running worker. If the version check exits with an error, repair requires a verified installation location and a separate plan.
3. Check the version, login and dispatch diagnostics. Project grants control managed logins. Confirm personal sign-in separately. To resume a blocked task once, start from its diagnostics and opt in at confirmation. Cancelling the dialog submits nothing.

## Controlled repair and optional SSH assist

An online node can run read-only diagnostics, first-time install, or repair over its existing outbound channel without SSH or AI. When a target is offline or no trusted helper is configured, the console shows **Local minimal bootstrap** commands (`local_minimal_bootstrap`) rather than opening a remote shell or starting system services. Controlled SSH/SFTP assist is only permitted when explicit Host trust is granted via `GET/PUT /api/executors/assist/trust` or L2 proposal `executor.assist.trust`, both helper and target nodes are online project-authorized permanent nodes, the helper’s regular `executor-assist.json` file is non-symlink with `0600` permissions and `<= 7`-day expiry, the target Ed25519 host key fingerprint is pinned, and the action is within the closed allowlist (`readonly_probe`, `staged_verified_transfer`, `controlled_install_trigger`). The handshake splits cleanly across target `prepare` → helper `trigger` → target `consume`, re-validates both identities, project authorization, Host trust, and TTL before every step, and shares the exact same `(machine_uid, executor)` slot as direct repair.
