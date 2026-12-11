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

## Diagnose zero output capacity

In **Accounts & Nodes → Machines**, read the output warning. Nodes running as a service record the same cause on the `node_output phase=inventory` line in `node.log`. For example, `ENOTDIR` means a component of the scanned path is a file. Capacity returns after the next successful scan. Ordinary Finder and Windows desktop metadata can stay in place. A damaged lease or legacy output without ownership evidence still needs investigation.

Once the whole work has been closed for `retention.endedDays`, native nodes verify processes, workspace leases and pending output. Pinned and warm resumable threads keep their working state. A cold thread that can still resume keeps its checkout and native session. Only `cache/`, `plugins/cache/` and `models_cache.json` in its task-specific Codex home are reclaimed. For explicitly archived, abandoned or non-resumable tasks, the node removes that home along with the code copy. Run artifacts and execution records have separate lifecycles.

## Park or wake a pool

In **Accounts & Nodes → Compute Pools**, inspect active or retiring instances, pending operations and the redacted provider binding; retained, superseded, and destroyed historical instances stay collapsed under **Historical instances (N)** at the bottom of each pool. One remote instance (`--external-id`) has one live registration, so a container that restarts keeps its readable name instead of piling up ghosts. Reconciling asks the provider about every instance of the pool and shows what it last confirmed; an instance is recorded as destroyed only when the provider says it is gone and nothing on that node is still open — a provider that cannot be reached or does not answer is left as unknown, never as destroyed. The host also does this on its own: at startup and on every retention pass it reconciles each pool that has a provider configured, even when no operation is pending, and a pool without one is never asked. If a state is unknown, reconcile it first. Parking requires idle work, cleared dependencies and outputs, and no imminent scheduled need. An idle compatible node can stay quiet. Retiring a node and confirming an external instance was destroyed are separate records. A one-shot container (`--one-shot`) enrolls as ephemeral by default, and deleting a pool leaves its former members an ending the cleanup can still find.

[How dispatch chooses](/tycho/en/explain/dispatch/) · [Read a stalled run](/tycho/en/how/diagnose/)

In **Accounts & Quota**, scan color-coded 5h and 7d quota health bars, compact slot capsules, and concurrency caps across a full-width table that automatically adapts into structured cards on narrower containers and enlarges concurrency steppers for touch screens. Expand **Members & machines** to inspect every machine with unbroken hostnames in a full-width grid sub-row and adjust per-machine limits, or open the account drawer to edit its name, route, or slots. To orchestrate standard and light P1/P2/off priorities together, open **Dispatch Slots**—each row aligns its P1/P2/off switcher and unified concurrency cap in fixed columns, decided proposals stay folded by default, and **Apply** commits your draft. Cancel the leave prompt to keep editing. Under each agent’s **Execution & Models** section, global router account and tier links keep touch-friendly (`≥ 40px`) hit areas on mobile, while Chat keeps selected main-agent/sub-lead pending badges high-contrast and folds long halted-controller diagnostics behind an expandable disclosure on narrow screens.

Choose **Check remote state** in the pool header. Each observed member shows the provider’s state and latest confirmation time, including members under **Historical instances**. In System Settings, **Retired pool node history (days)** controls cleanup and defaults to 3 days; the same window clears the pool’s ended compute operations and confirmed-destroyed instances, while runs, tasks, changes and usage are never removed. Set it to zero to retain history indefinitely.

On macOS, nodes also look for dsh inside DeepSeek Harness.app in the system and user Applications folders.
