---
title: "Who keeps working when the browser closes?"
description: "The owner sets the goal. The project lead can answer in chat or open a thread when work needs a machine. Both paths belong to the same agent."
---

The owner sets the goal. The project lead can answer in chat or open a thread when work needs a machine. Both paths belong to the same agent.

<span id="step-chat"></span>

## A conversation can finish the job

Ask the lead to write a project note, remember how you like reports, or arrange a reminder. Inspect the file, preference or next scheduled time in the agent workspace. A personal assistant can work directly without a domain lead.

<span id="step-thread"></span>

## A thread owns a continuing assignment

A thread holds one goal and its revisions. The host records the dispatch intent and chooses an eligible login and node. The native executor runs there. A pinned thread remains available for another turn. The lead can delegate a child task or commission an independent review.

To find an earlier delivery, open Dispatch or Threads, select **All**, and load older entries at the bottom of the list. On refresh the host keeps recent completions and pinned threads per project. It checks other threads still within the resumption window in batches for a usable session. Older entries remain in history.

## Continue after opening a PR

Commit on the managed `tycho/thread/…` branch. For example, run `git push origin HEAD:refs/heads/fix/example` and select `fix/example` as the PR head. Verify the remote tip and report `fix/example` in `branch` and the full commit ID in `commit`. The node automatically queries the remote branch with the local checkout’s name, so both receipt fields matter when names differ.

If a Worker switched branches, the node checks the task, authorization, worktree registration and previous run’s completion. It can restore a clean tree when the Worker created the branch from the starting commit, the commits form a continuous sequence, and the registered branch is free and can fast-forward. Only the registered ref and HEAD change. The temporary branch, index and files stay intact.

For a pre-existing branch, divergent history, uncommitted work, missing evidence from an older node or Git without `symref-update`, check the source preparation message. Preserve both tips and files, wait for the old process to exit and verify ownership before manual recovery. Legacy checkouts and project folders keep their original paths.

<span id="step-ledger"></span>

## Return to the recorded run

Closing the browser leaves the host and node processes running. Reopen Threads, select the task and its run, then read the report. If a process or machine vanished, the host reconciles the old execution before assigning a replacement. An uncertain outcome stays visible until there is evidence.

[Trace one run](/tycho/en/how/trace-run/) · [Inspect delivery evidence](/tycho/en/explain/evidence/)
