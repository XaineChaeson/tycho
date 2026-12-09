---
title: "Maintain and recover the host"
description: "Keep an operating host, a complete backup and a way to inspect pending work. Check all three before changing the installed version."
---

Keep an operating host, a complete backup and a way to inspect pending work. Check all three before changing the installed version.

<span id="step-system"></span>

## Find a system setting

Search System, or select Overview, Connections & channels, Devices & security, Notifications, Updates & backups or Advanced parameters. On the host run `tycho service install` for automatic startup and `tycho status` to confirm. On a Linux user service enable lingering if it must survive logout.

<span id="step-quiet"></span>

## Set quiet hours

In Notifications choose start, end and UTC offset. A window such as 23:00–08:00 crosses midnight. Check the preview for a routine notification and an urgent one. Urgent delivery can bypass quiet hours only when the event and the policy both allow it.

<span id="step-backup"></span>

## Take the complete backup

In Updates & backups check the last successful backup and its location. Copy the entire dated directory with ledger.db, backup.json, snapshot-objects and any Wiki bundles. Keep secrets separately using your normal secure backup procedure. Test the copy in an isolated data directory.

<span id="step-restore"></span>

## Restore and reconcile

Stop the host with `tycho stop`. Run `tycho restore --from <backup-directory>`, then `tycho service start`. If an object or bundle fails verification, supply the matching complete backup. After startup examine every queued item, continue or abandon it, then resume dispatch when the inventory matches reality.

<span id="step-upgrade"></span>

## Upgrade with a recovery point

Check the release notes and pre-upgrade backup before updating in System. After restart compare `tycho version`, service status and an existing thread. For an older ledger follow its exact migration instructions. A program downgrade alone cannot restore the old schema.

[Handle exceptions](/tycho/en/how/inbox/) · [Troubleshoot](/tycho/en/how/diagnose/) · [Check release artifacts](/tycho/en/notes/releases/)

![System navigation and notification preferences.](/tycho/screens/v1.3/en/system.webp)
