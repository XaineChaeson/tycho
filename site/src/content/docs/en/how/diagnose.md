---
title: "Diagnose a stalled task"
description: "Start with the waiting reason on the affected task. Compare its selected login, machine and last run before changing anything."
---

Start with the waiting reason on the affected task. Compare its selected login, machine and last run before changing anything.

<span id="step-host"></span>

## The host or its lead stopped

Run `tycho status` and `tycho doctor` as the installing user. Check the active data directory, ports and installed release. If the console works but the lead has stopped, repair the bound login or executable and restart the lead. Queued messages remain in the ledger.

<span id="step-login"></span>

## An account is cooling or rejected

Read the login’s quota window, cooldown and last authentication result. Restore a rejected credential through the appropriate login on its owner machine. A missing quota sample is unknown. If another project uses all shared slots, global occupancy can be full while local occupancy is zero.

<span id="step-node"></span>

## A node went away

Check **Machine Nodes** or **Compute Pools** for connectivity, version, active runs and pending output. Let the host reconcile an uncertain run before reassigning it. Open the blocked task or inspect the node’s retained files for unknown output. Preserve the matching report and run evidence while investigating.

[Quota and placement](/tycho/en/explain/dispatch/) · [Restore a backup](/tycho/en/how/operate-host/)

The task card in the chat sidebar and its detail view show the dispatch reason, such as a missing executor, an offline machine or a concurrency limit. Ordinary waits keep a short queue label. An upgrade appears only when a node reports an older protocol version.
