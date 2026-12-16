---
title: "Diagnose a stalled task"
description: "Start with the waiting reason on the affected task. Compare its selected login, machine and last run before changing anything."
---

Start with the waiting reason on the affected task. Compare its selected login, machine and last run before changing anything.

<span id="browser-tests"></span>

## A repository browser check stops locally

Revisions with `scripts/browser-preflight.ts` stop Console E2E and site browser checks by default on local machines. Run `npm run docs:check` for source consistency and check the PR’s isolated CI for Playwright Chromium results. Inspect scripts in older checkouts first, as they may start Edge automatically.

Use Ego Lite in a separate task space for local web checks. Close only pages you opened. Use CUA Driver only for native controls or steps the web interface cannot complete. Stop on keychain, credential or permission prompts. Report missing tools and untested steps. Avoid downloads and personal profiles. Test a specific browser only when the user explicitly requests it for this run.

## A task is on hold despite a completion receipt

Check the original run’s exit code, receipt and adoption decision separately. Codex prints `Reading additional input from stdin...` when reading input. If that is the only message, the reason for a nonzero exit is unknown. A turn ending and a complete output capture alone cannot establish success.

- After a normal exit with an adopted completion receipt, an ordinary task awaits acceptance or continues with queued input.
- If the process exits with a nonzero code and reports done, failed or waiting, the task stays on hold. Use the commit and file references to investigate. The receipt does not authorize acceptance or an automatic retry, even with a queued follow-up. An independent review can switch logins after a quota or authentication failure and continue on the same frozen artifacts. Its earlier verdict has no effect.
- If the machine has yet to confirm the original run, wait for reconciliation after reconnect. If incomplete output put the task on hold, preserve the evidence and check pushed commits, PR status and other external actions. Resume the original task only after identifying the remaining work.

<span id="step-host"></span>

## The host or its lead stopped

Run `tycho status` and `tycho doctor` as the installing user. Check the active data directory, ports and installed release. If the console works but the lead has stopped, repair the bound login or executable and restart the lead. Queued messages remain in the ledger.

<span id="step-login"></span>

## An account is cooling or rejected

Read the login’s quota window, cooldown and last authentication result. Restore a rejected credential through the appropriate login on its owner machine. A missing quota sample is unknown. If another project uses all shared slots, global occupancy can be full while local occupancy is zero.

<span id="step-node"></span>

## A node went away

Under Accounts & Machines → Machine nodes, select **Show first** to reach the first warning. Expand the capacity line for the sample time, reservation and volumes. Leads can use `list_machines` for machines their project may use.

Ask your lead “Which files take up space on each machine, and what must we keep?” The lead calls `list_machines` with `{"storage_preview":true}` for tasks within the current project and lead scope. Nodes start at most one background survey per minute. Check each machine’s observation time (`at`) and status first. Offline machines, missing reports, future timestamps and samples over two minutes old provide no current estimate. Partial surveys show observations without totals. If a poll arrives late or repeats a sequence number in the same node session, the host keeps the newer output capacity and withholds the storage preview until a fresh report arrives.

| Finding | What to check |
| --- | --- |
| `retain` | Keep active work, recovery snapshots, deliverables awaiting confirmation and old output. |
| `candidate` | Only caches of accepted, standalone tasks past retention with archived threads and clear process and output checks qualify. The existing retention process rechecks eligibility. |
| `unknown` | Old checkouts, managed worktrees, shared links and unresolved dependencies may still matter. Names and age cannot establish safety. |

Even an empty output pool reserves space. When a full inventory confirms that only the root record and completed release records for this node remain, they still count against capacity and eligible caches can appear. A partial transfer, undelivered legacy output, a reservation from another registration or missing evidence prevents a candidate estimate. Older nodes without inventory evidence and files with unknown allocation also leave the estimate unknown.

Signed-in owners can use `GET /api/backup/space?project=PROJECT_ID` to compare project machines with daily backups, upgrade copies, rollback references and migration safeguards on the Host. These service-wide backup details stay out of the lead tool. Volume numbers apply to one machine and sample. Hard links count once per volume. Compare logical `bytes` with `allocated` blocks, which may be unknown on Windows. Machines can share storage. Never add machine reports, Host totals and output budgets together. Candidate allocation (`candidate_allocated`) cannot guarantee a space saving. A `null` value means unknown. The preview never removes files.

In the offline demo, compare the GPU machine’s low disk space with the Mac’s exhausted output budget. The readings are simulated.

- With 68 MiB available on the output disk and 113 MiB reserved per round, check the disk or switch machines even if the output budget covers six rounds. Existing reservations may consume further space. Available bytes exclude system reserves. Zero free inodes prevents file creation.
- If the disk has room but the budget cannot fit another round, wait for uploads and check legacy output and reservations. Keep output of unknown origin.
- Check directory traversal, read and write access for the node service user. Check read-only mounts and user quotas separately. For an unknown workspace lock owner, preserve the lock and lease and verify the original process and run.
- Wait for a new inventory after a disconnect or stale reading. Older nodes may report only the budget.

Check **Machine Nodes** or **Compute Pools** for connectivity, version, active runs and pending output. Let the host reconcile an uncertain run before reassigning it. Open the blocked task or inspect the node’s retained files for unknown output. Preserve the matching report and run evidence while investigating.

The full self-check in System Overview distinguishes enrollment history, live node connections and probes recorded since the service started. Reconnect a previously enrolled offline node when you need it. An online node can still have no probe result. An on-demand pool keeps a login for each trusted executor and can remain empty while idle.

If a disconnected node holds unfinished runs, inspect their tasks and the node connection. When dispatch reports a login waiting for a machine, read the task’s wait reason, then check the node or pool members and their executors. Failed probes appear under issues. Candidates with no probe result are counted separately.

[Quota and placement](/tycho/en/explain/dispatch/) · [Restore a backup](/tycho/en/how/operate-host/)

An output capacity wait means a machine cannot yet reserve output space for a new run. Missing readings and unfinished inventories leave capacity unknown. Check inventory errors before interpreting zero. Zero on a valid report refers to the default reservation. A light run may still fit with a shorter diagnostic tail. For local starts, also check the host log for low memory warnings and recovery. Check physical disk space, concurrency and node versions separately. Once capacity returns, check the original task for a start.

For a node upgrade wait, compare each machine’s report with the host version. Check missing reports on the original node. If command receipt or independent supervision is unverified, keep the run directory, check the original receipt and wait for the run to finish. Do not resend while delivery is uncertain. If automatic updates are off or failed, verify the installation and release package. Refreshing reads the report only. If registration or access changed, return to the task. Confirm dispatch separately after versions match.

Check Live Threads in Chat and open the task title for details. A scheduled wake still depends on available machines and accounts. Resume a manual pause explicitly. If a machine goes offline, let the system verify the previous run. Check the original run before acting on an unverified receipt. Technical issues and recovery waits alone stay out of owner requests. Check Inbox for decisions, questions and acceptance. Each open decision appears once.

The task card in the chat sidebar and its detail view show the dispatch reason, such as a missing executor, an offline machine or a concurrency limit. Ordinary waits keep a short queue label. An upgrade appears only when a node reports an older protocol version.

## Layered diagnostics and authorized repair

When a task is blocked, the Host separates causes into four explicit layers rather than lumping unrelated failures together:

1. **Policy or dispatch (`policy_or_dispatch_error`)**: a paused project, missing grant, or no eligible login. Executor repair actions stay hidden.
2. **Repository source (`source_error`)**: git clone/fetch failures are sanitized and classified into `launch` (git cannot spawn), `timeout`, `exit` (non-zero exit code), and `unknown` (signal or other failure). Empty git output never guesses missing repository permissions, and source errors never trigger executor install cards. Blocked managed-worktree locks and leases also converge within bounded retries and report sanitized categories—`no_space`, `file_size_limit`, `read_only_fs`, `hardlink_unsupported`, `permission_denied`, `io_error`, `empty_lock`, `corrupt_lock` (including malformed `managed` or out-of-range timestamps), `non_regular_lock`, `read_error`, or `unknown_holder` (including live legacy metadata locks without process start identity)—without guessing permission issues from `EROFS`/`EIO`/`EBUSY`, read errors, full disks or unverified PIDs; confirm no watch or `git worktree` process is active on the node before manually clearing a pre-existing broken lock. If the metadata lock wait expires, `deadline` identifies where the wait ended (before takeover, after the published lock changed, or on retry). Only observed guard contention yields `guard_busy`. Leave the lock in place and try again later. If the final read fails, check the reported read error first.
3. **Executor environment (`executor_env_error`)**: node probes distinguish a genuinely missing CLI from missing runtime libraries (such as Windows `0xc0000135`), permission errors, probe timeouts, corrupted version outputs, or desktop-app-only installs (Windows standalone `.exe` targets also verify PE32+ console subsystem headers).
4. **Authentication (`auth_error`)**: directs you to re-authorize the affected account or machine login.

The Host also separates **owner pause (`owner_paused`)**, **technical block (`technical_blocked`)**, **environment wait (`env_waiting`)**, and **needs owner approval (`needs_owner_approval`)**: only items genuinely requiring an owner decision enter **Needs Your Action** in Inbox.

To install or repair an executor, confirm once in the Console to run a single controlled attempt through the online node (working without SSH or AI). Replaying the exact same `request_id` returns the original job read-only; mutating any parameter under the same `request_id` fails closed with `409 REQUEST_ID_CONFLICT` and zero side effects, concurrent attempts return `409 ATTEMPT_IN_PROGRESS`, and stale plans return `409 PLAN_STALE_OR_NOT_ELIGIBLE`—never showing a false submitted status. When the target node is offline or no trusted SSH helper is authorized, the Console shows copyable local minimal bootstrap commands (`local_minimal_bootstrap`) instead of exposing a remote shell. By default, repair does **not** resume held tasks automatically; only when you explicitly check **Auto-recover this held task once after recheck passes** (`auto_recover_on_recheck`) in the confirmation dialog—or approve an L2 proposal with that option explicitly enabled—and the server verifies exact authoritative hold-epoch equality plus positive target and `executor_env_error` origin proof will an eligible held task recover into the queue at most once after recheck passes. Cancelled, stale-revision, re-held, owner-paused, approval-pending, `source_error`, unrelated technical holds (such as receipt parse failures or non-zero exits), or non-opted-in tasks never start automatically.
