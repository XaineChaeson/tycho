---
title: "Connect a machine and choose its login"
description: "Start on the computer that will do the work. It needs a route to the host and an installed native executor."
---

Start on the computer that will do the work. It needs a route to the host and an installed native executor.

<span id="step-join"></span>

## Join from the machine

Run `tycho node join --to https://your-tycho-host` as the ordinary user who owns the executor. For a host on the same machine use `http://127.0.0.1:8787`. Enter the node’s six-digit code in the signed-in console. In Accounts & Nodes → Machines & Pools verify the machine is online and reports its executors.

<span id="step-login"></span>

## Check the account separately

Choose the machine and open its executor row to sign in locally, or select a managed account allowed in this project. Verify the route, tier and available slots. Use `tycho node service install` on a persistent machine to arrange startup.

<span id="step-pool"></span>

## Park or wake a pool

Open the pool detail and inspect instance state, pending operations and the redacted provider binding. If a state is unknown, reconcile it first. Parking requires idle work, cleared dependencies and outputs, and no imminent scheduled need. An idle compatible node can stay quiet. Retiring a node and confirming an external instance was destroyed are separate records.

[How dispatch chooses](/tycho/en/explain/dispatch/) · [Read a stalled run](/tycho/en/how/diagnose/)

In Accounts and Scheduling, change either tier’s slot or a single login’s concurrency limit directly in its row. Open the account to edit its name, route, or member settings. Wide screens also show how accounts are distributed across slots. For a batch of changes, open Dispatch Slots and select Apply. Cancel the leave prompt to keep editing your draft.
