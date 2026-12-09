---
title: Security and private reporting
description: Understand native executor permissions and report a security issue privately.
---

The Tycho host keeps the ledger and assigns work. Native executors on each node run with the permissions of their operating-system account. Start the host and nodes as a regular user. For projects that require independent access boundaries, use separate OS accounts, containers, virtual machines or dedicated hardware.

## Contact the maintainers privately

Open **Security → Advisories → Report a vulnerability** in the GitHub repository. Include the affected component, operating system, Tycho version and the minimum steps needed to observe the issue. Remove credentials, private repository paths and personal addresses from any logs you attach.

[Report privately](https://github.com/XaineChaeson/tycho/security/advisories/new) · [Supported versions and security policy](https://github.com/XaineChaeson/tycho/blob/main/SECURITY.md)
