---
title: "What a receipt proves"
description: "A report is useful when you can tie it to the instructions and files for one run. The host preserves that relationship across retries."
---

A report is useful when you can tie it to the instructions and files for one run. The host preserves that relationship across retries.

<span id="step-input"></span>

## Read the frozen input

Open the task, select a run and expand its frozen input. The current revision can already contain later edits. Compare the goal, attachments and acceptance criteria for the selected run before judging its result.

<span id="step-review"></span>

## Follow the review edge

Open the report and registered artifacts. An independent reviewer receives a frozen artifact and task revision on a different executor. Follow its review edge to the source task and check the verdict. Diagnostic output and partial live text have their own entries.

<span id="step-recovery"></span>

## Read uncertainty after a restart

The host records intent before launch, permits one active run per task and settles a result once. After a disconnect it reconciles the process, ledger and external state. A resumed worker first checks existing changes to avoid duplicating side effects.
## How upgrade receipts work

Approval, installer takeover, switching, health checks and rollback have separate evidence. Match the attempt ID because a version can be installed more than once. When a node switches clients during a run, its original watch still owns the output and exit record. The Host resumes both logs at their saved offsets and settles that run once.

[Read the graph and timeline](/tycho/en/how/trace-run/) · [Restore from backup](/tycho/en/how/operate-host/)
