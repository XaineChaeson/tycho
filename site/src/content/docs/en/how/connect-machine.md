---
title: "Connect a machine and choose its login"
description: "Start on the computer that will do the work. It needs a route to the host and an installed native executor."
---

Start on the computer that will do the work. It needs a route to the host and an installed native executor.

<span id="step-join"></span>

## Join from the machine

Run `tycho node join --to https://your-tycho-host` as the ordinary user who owns the executor. For a host on the same machine use `http://127.0.0.1:8787`. Enter the node’s six-digit code in the signed-in console. In **Accounts & Nodes → Machine Nodes** verify the machine is online and reports its executors.

<span id="step-login"></span>

## Check the account separately

Choose the machine and open its executor row to sign in locally, or select a managed account allowed in this project. Verify the route, tier and available slots. Use `tycho node service install` on a persistent machine to arrange startup.

<span id="step-pool"></span>

Open the quota control in the sidebar or mobile navigation to see each account’s executor, coverage, dispatch slot and active runs. When tiers differ, both slots appear. Select an account name for details or **Adjust slots** to edit global priorities.

### Change a managed account’s model and reasoning effort

In **Accounts & Nodes → Accounts**, open the managed account. Under **Tiers**, choose the model and reasoning effort for the light and standard tiers, then select **Save**. **Saved** means the host confirmed the settings. Machine and quota details refresh in the background. New runs use the new tiers at dispatch, and active runs keep their recorded settings.

If the host rejects the save, use the message at the bottom of the drawer to correct your draft. If the outcome is unclear, choose **Check save result**. You can retry when the host still shows the previous settings. If the settings have since changed, review the current settings before editing again.

## Diagnose zero output capacity

In **Accounts & Nodes → Machines**, read the output warning. Nodes running as a service record the same cause on the `node_output phase=inventory` line in `node.log`. For example, `ENOTDIR` means a component of the scanned path is a file. Capacity returns after the next successful scan. Ordinary Finder and Windows desktop metadata can stay in place. A damaged lease or legacy output without ownership evidence still needs investigation.

Once the whole work has been closed for `retention.endedDays`, native nodes verify processes, workspace leases and pending output. Pinned and warm resumable threads keep their working state. A cold thread that can still resume keeps its checkout and native session. Only `cache/`, `plugins/cache/` and `models_cache.json` in its task-specific Codex home are reclaimed. For explicitly archived, abandoned or non-resumable tasks, the node removes that home along with the code copy. Run artifacts and execution records have separate lifecycles.

## Replace a reinstalled machine and clean up stale registrations

After reinstalling a permanent machine, enroll the new installation with `tycho node join` so it has its own verified registration. Tycho never merges machines by hostname or display name, and never copies machine-local logins, credentials, external isolation trust, directory contents, or `controller` access automatically.

In **Accounts & Nodes → Machine Nodes**, open **Manage** on the old permanent machine and choose **Replace machine** (or, for an already-retired machine still referenced by projects, use **Replace registration** or **Safe cleanup** under **Stale machine registrations**):

1. **Pick the enrolled replacement machine**: Tycho scans every affected project's machine scope, default and secondary folder sources, old local-login references, independent placement handoffs, and unfinished tasks, then verifies each mapped target directory live on the new machine. If a path moved or is missing, edit it or browse directories on the target machine in place.
2. **Keep scope, placement, and default sources explicit**: For a project where the old machine was the sole allowed machine, standalone retirement defaults to staying restricted rather than opening the project to all machines—widening requires explicit owner confirmation. Removing a default source (including the last remaining default source) also requires explicit confirmation. Router/lead placement and `controller` local access are never mutated here; any placement still referencing the old machine blocks retirement until updated separately via `agent.placement.set` L2 in **Execution & Models**. In an agent's **Sources & Machines** settings, when other valid machines remain, you can also select **Clear retired registrations** directly without widening scope.
3. **Respect active work, explicit task logins, and offline reality**: Active runs, node-reported runs, pending lead stops, or un-disposed pending outputs block retirement until resolved. Unfinished tasks pinned to an old machine-local login keep their `login_id` rather than silently switching identity, waiting until you pick a new login. When the old machine is offline, retirement revokes its registration only and never pretends to stop remote processes.
4. **Confirm atomically**: Cancelling or a failed preview leaves all state untouched, and any form edit immediately invalidates prior preview and confirmation checkboxes. Confirming updates scopes, folder sources, and eligible unfinished task bindings in one transaction while preserving historical run and task attribution on the old registration. A revoked registration cannot be restored automatically by rolling back code; re-enroll if needed. If state changes after preview, click **Re-verify** and confirm again.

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
