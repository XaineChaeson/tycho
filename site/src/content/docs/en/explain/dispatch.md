---
title: "How dispatch chooses a machine"
description: "A machine supplies a native executor. A login supplies an identity and quota. The host combines them for each run within the project’s permissions."
---

A machine supplies a native executor. A login supplies an identity and quota. The host combines them for each run within the project’s permissions.

<span id="step-scope"></span>

## Scope comes first

The project determines which machines and logins are eligible. A managed login may travel to a compatible node. A machine-local login stays on its original machine. The node must be online and report the required capability. Repository work binds its source when the task is created.

<span id="step-tier"></span>

## Choose a tier and priority

Tasks default to standard. Use light for routine work. Each tier has P1, P2 and disabled slots. The host considers P2 when no P1 login is available. Inspect the run’s frozen dispatch input for the tier and login selected at that time.

<span id="step-router"></span>

## What the Router runs on

A project or domain lead that names no Router inherits the global setting; without one, the executor's own default applies. Which login, tier, directory and tool count the Router would run with is one derivation from the settings, the machine and the project's code source. The console and `get_project`, `get_dispatch_policy` and `list_leads` read that same derivation instead of each deciding for itself. A default source that is a folder on this host runs there; a repository source, a folder on another machine, or no source at all runs in an empty directory, and the answer says which of the three it was. Reading these fields starts nothing.

<span id="step-cooldown"></span>

## Quota cooldown

A measured zero, a missing reading and a cooling login mean different things. In Accounts & Nodes check the subscription and route of the reading. Quota exhaustion can wait or move to another available login. An authentication failure needs a new sign-in.

[Connect a node](/tycho/en/how/connect-machine/) · [Diagnose waiting work](/tycho/en/how/diagnose/)
