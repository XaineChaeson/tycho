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

The full self-check in System Overview distinguishes enrollment history, live node connections and probes recorded since the service started. Reconnect a previously enrolled offline node when you need it. An online node can still have no probe result. An on-demand pool keeps a login for each trusted executor and can remain empty while idle.

If a disconnected node holds unfinished runs, inspect their tasks and the node connection. When dispatch reports a login waiting for a machine, read the task’s wait reason, then check the node or pool members and their executors. Failed probes appear under issues. Candidates with no probe result are counted separately.

[Quota and placement](/tycho/en/explain/dispatch/) · [Restore a backup](/tycho/en/how/operate-host/)

The task card in the chat sidebar and its detail view show the dispatch reason, such as a missing executor, an offline machine or a concurrency limit. Ordinary waits keep a short queue label. An upgrade appears only when a node reports an older protocol version.
