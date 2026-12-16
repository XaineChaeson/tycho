---
title: "What a receipt proves"
description: "A report is useful when you can tie it to the instructions and files for one run. The host preserves that relationship across retries."
---

A report is useful when you can tie it to the instructions and files for one run. The host preserves that relationship across retries.

<span id="step-input"></span>

## Read the frozen input

Open the task, select a run and expand its frozen input. The current revision can already contain later edits. Compare the goal, attachments and acceptance criteria for the selected run before judging its result.

The host normally removes registered originals seven days after work ends. Before cleanup a lead can [save a file from a successful run in the same project](/tycho/en/how/trace-run/#reuse-file). The host checks the registration ID, full path, byte count and SHA-256 and records the source. Leads with access to project files can use the copy. Cleanup of the original leaves it intact. Retrying an import cannot restore a deleted copy.

All imports selected through `file_ids` must pass verification before the worker starts. Ordinary attachments and links in prose can still be skipped. Continuing a task adds files to its selection. Dispatch limits apply to the combined scope.

<span id="step-review"></span>

## Follow the review edge

Graph, Swimlanes and List count each task ID once. A tree summary describes the whole branch. Each row shows its own task’s state. Counts follow the current owner, while links between tasks follow recorded parent and review relationships. Process exit and receipt outcome are separate facts for each round.

Open the report and registered artifacts. An independent reviewer receives a frozen artifact and task revision on a different executor. Follow its review edge to the source task and check the verdict. Diagnostic output and partial live text have their own entries.

<span id="step-recovery"></span>

## Read uncertainty after a restart

The host and restore command share a lock. Because a process ID can be reused, Tycho also checks the machine and process start time when recorded. Older locks without a machine ID still use local checks. A damaged machine ID or incomplete start information for a live PID makes ownership uncertain. Tycho keeps the lock and requires approval for local joins. New macOS locks store UTC separately so older versions still protect a live PID. Console upgrades check the original installation, the approved attempt and a fresh response from the running service. A local timestamp alone cannot establish ownership. Only one process at a time can recheck and reclaim a stale lock. Each new acquisition has its own ID so a delayed cleanup leaves the next owner's lock intact. The installer and each node client apply the same rule to their own locks.

The host records intent before launch, permits one active run per task and settles a result once. After a disconnect it reconciles the process, ledger and external state. A resumed worker first checks existing changes to avoid duplicating side effects.
## How upgrade receipts work

Approval, installer takeover, switching, health checks and rollback have separate evidence. Match the attempt ID because a version can be installed more than once. When a node switches clients during a run, its original watch still owns the output and exit record. The Host resumes both logs at their saved offsets and settles that run once.

The host records each notification attempt before sending. Even if it stopped immediately after that write, the record alone cannot show whether the message went out. A saved Weixin receipt for the complete message lets the host record success after restart. Channel acceptance does not prove the recipient read the message. Notices without sufficient evidence wait in [Inbox](/tycho/en/how/inbox/) for you to check.

WeCom and Weixin each process their own queue. While one waits for a receipt, the other can send. After a definite refusal, the host backs off and retries according to your settings. Later notifications for that conversation wait their turn.

[Read the graph and timeline](/tycho/en/how/trace-run/) · [Restore from backup](/tycho/en/how/operate-host/)
