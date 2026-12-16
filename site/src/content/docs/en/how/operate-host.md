---
title: "Maintain and recover the host"
description: "Keep an operating host, a complete backup and a way to inspect pending work. Check all three before changing the installed version."
---

Keep an operating host, a complete backup and a way to inspect pending work. Check all three before changing the installed version.

<span id="patch-175"></span>

## Upgrade from v1.7.4 to v1.7.5

Desktop stays at 0.2.8. The release plan calls for verifying and reusing all five installers from v1.7.4. If you already run 0.2.8, refresh the Console after the Host upgrade. No Desktop reinstall is needed.

Ledger 72 and node protocol 7 stay unchanged. No migration is needed. Verify the original installation attempt and receipt, official package digest, complete backup and rollback space. Once authorized, hand off without waiting for all projects to go idle. Independently supervised Workers keep running. Handoff starts immediately by default. A positive drain timeout applies only to local lead turns active at handoff. Confirm the old Host has exited before switching.

Compare `tycho version` and `tycho status`, then check each node’s reported version. Reconcile original runs, outputs, sessions and queued inputs. If delivery is uncertain, check the original topic without resending.

Before rolling back to v1.7.4, stop the service and confirm the new Host, leads and installers have exited. Save a separate copy of the current data directory and snapshot objects. Reconcile installation and run receipts, outstanding operations and new writes. Once compatibility is confirmed, switch only the program and start the verified v1.7.4 Host once with the current ledger, snapshots and sessions. Never overwrite new writes with an old backup. Stop and investigate any gaps first.

<span id="patch-174"></span>

## Upgrade from v1.7.3 to v1.7.4

Upgrading from v1.7.3 keeps ledger 72 and node protocol 7. No migration is required. Desktop moves from 0.2.6 to 0.2.8.

Check the official digest, prior install receipt, full backup and space for unpacking, verification and rollback on each volume. Once authorized, hand off while independent Workers run. Update the host first and verify the running version with `tycho version` and `tycho status`. Then install Desktop for your platform from the same release. Verify the original node registration. Confirm the first link to an existing CLI node without enrolling it again.

Check the version each node reports. Busy nodes may need to finish local work before updating. Verify `phased_reply: 1` before using remote phased replies. Check the original runs, output and queued messages. Verify uncertain delivery in the original topic before taking further action. A nonzero exit with a receipt leaves the task on hold. Queued follow-ups do not trigger a retry. Check forwarded requests against the original device. Before rollback, reconcile shorter diagnostic tails, frozen output reservations and pending receipts.

Before rolling back to v1.7.3, stop the host, confirm that the new host, leads and installers have exited, and save a separate copy of current data and snapshot objects. Reconcile installation and run receipts, pending merges, phased replies, device links and project permissions. Check the model, effort and attachments of each queued message. If the old version cannot honor a choice or you lack proof of authorization, delivery or compatibility, stop and investigate. Do not substitute defaults or resend the message. Start the old host once with the current ledger, snapshots and sessions. Never overwrite new writes with an earlier backup. Resolve discrepancies before restarting.

<span id="patch-173"></span>

## Upgrade from v1.7.2 to v1.7.3

Ledger 72, node protocol 7 and Desktop 0.2.6 stay the same, with no migration required. Reconcile any prior installation receipt, verify the program and full data backup, and check the official archive’s SHA-256. Start the managed upgrade once authorized; projects, messages, Workers and nodes do not need to be idle. The stable update takes an online ledger and snapshot object backup. The outgoing v1.7.2 host applies its previous shutdown wait before handoff. From v1.7.3 onward, `release.drainTimeoutMs` defaults to zero while keeping saved values, and a positive value waits only for local lead turns active at handoff. The installer confirms the old host has exited before switching, while independently supervised Workers continue running.

After switching, compare `tycho version` and `tycho status`, reload the console, and verify existing sessions, original runs, pending outputs and receipts. Check unverified inputs and committed actions in the original topic before sending follow-ups. Managed nodes follow on their own, and supported online clients also offer **Update now** and **Retry update** in **Accounts & Machines → Machine Nodes**.

Before returning to v1.7.2, stop the host and confirm related processes have exited. Save a separate copy of the current data directory, reconcile installation and run receipts, then switch back to the v1.7.2 program and start it once with the current ledger, snapshots and sessions. Never overwrite post-upgrade writes with an earlier backup. If records differ, preserve both copies and reconcile them first.

<span id="patch-172"></span>

## Upgrade from v1.7.1 to v1.7.2

Ledger 72, node protocol 7 and Desktop 0.2.6 stay the same. No migration is needed. Pause intake, drain active work, reconcile installation and run receipts, and back up the program and full data directory. Verify the official archive’s SHA-256 before upgrading. Compare `tycho version` with `tycho status`, reload the console and check an existing session, past runs and a new follow-up.

Before returning to v1.7.1, drain work again, stop the host and confirm the related processes have exited. Save a separate copy of the current data directory and reconcile installation and run receipts. Switch back to the old program and start it once with the current ledger, snapshots and sessions. Never overwrite new writes with an earlier backup. If records differ, preserve both copies and reconcile them first.

<span id="patch-171"></span>

## Upgrade from v1.7.0 to v1.7.1

Both versions use ledger 72 and node protocol 7. Reconcile any prior installation, verify the program and full data backup, and check the official archive’s SHA-256. Start the managed upgrade once authorized. Projects, messages, Workers and nodes can still be busy. The stable update takes an online ledger and snapshot object backup. The outgoing host controls shutdown. Both tagged versions allow up to five minutes for lead turns by default, or no wait if already set to zero.

From v1.7.3 onward, `release.drainTimeoutMs` defaults to zero. Saved values still apply. A positive value gives only local lead turns active at handoff time a chance to finish. The installer confirms the old host has exited before switching. Independently supervised Workers keep running. Compare `tycho version` and `tycho status`, verify the installation attempt, original run, output and receipt, then check uncertain messages and committed actions in the original topic before following up.

To return to v1.7.0, stop the host, confirm it exited and save a copy of the current data directory. Reconcile run and installation receipts. Switch the program back to v1.7.0 and start it once with the current ledger, snapshots and sessions. Never overwrite later writes with an older backup. If anything is unclear, preserve the data and reconcile it first.

<span id="step-system"></span>

## Rehearse a host upgrade

**Upgrading from v1.6.5 to v1.7.0 moves the ledger from 71 to 72.** Pause intake. Check active runs, pending output, queued inputs, stop requests and installation receipts. Stop the host and back up the program and full data directory, including snapshot objects, secrets and the wiki. Rehearse with an offline copy from stable v71. Experimental v72 databases may have a different structure.

Keep the copy and an empty rehearsal directory separate, both outside the data directory. Run this command from the v1.7.0 source root. Continue only if the verdict is `GO`.

`node scripts/rehearse-ledger-v71.ts --source /offline/ledger.db --workdir /trial`

**Manual upgrade.** Download the official v1.7.0 archive. Replace `<SHA256>` with its digest from `SHA256SUMS`. Run this command once you authorize migration.

`tycho update --from ./tycho.tar.gz --expect-version 1.7.0 --expect-sha256 <SHA256> --allow-ledger-migration`

Start the installed service with `tycho service start` or run `tycho run` in the foreground. The first writable open saves `ledger.before-v72.db` before migration. Compare `tycho version` with `tycho status`. Check earlier tasks, receipts and one new input. Protocol 7 still applies. Older nodes cannot perform new actions without the required capabilities. Verify online nodes after they update and check offline nodes when they reconnect.

**Before rollback, stop the host and preserve the new ledger and snapshot objects.** Older hosts refuse v72. Only if there are no later writes or pending receipts and external state agrees, validate the full pre-upgrade backup with v1.6.5 in a separate empty directory before switching. If anything changed or remains uncertain, keep the new ledger and reconcile with compatible software. Never overwrite it with an older backup.

## Find a system setting

Search System, or select Overview, Connections & channels, Devices & security, Notifications, Updates & backups or Advanced parameters. On the host run `tycho service install` for automatic startup and `tycho status` to confirm. On a Linux user service enable lingering if it must survive logout.

## When a lock is busy

Only one host or restore command can use a data directory at a time. The installer and each node client have separate locks. If a takeover is in progress, check `tycho status` and the processes on the original machine. If startup succeeded, leave it running. If the takeover stopped, confirm the process has exited before retrying once. Preserve incomplete or unidentified locks for investigation. On Linux, missing boot IDs prevent Tycho from confirming that a live PID changed owners. Check damaged machine IDs on the original machine. New macOS locks use UTC. Tycho keeps older locks with local timestamps while the PID is in use. Leave the system time zone unchanged. If local identity cannot be verified, approve the node with its six-digit code.

When upgrading from an older macOS Console, leave the original service running. The installer verifies it at handoff and again before shutdown. If the old version shows a pending check, follow that attempt. Keep the lock in place and let the installer stop the service.

Keep the adjacent `.reclaim` file in place. Use local storage that supports exclusive creation and SQLite file locking. Stop the relevant processes before rolling back so different versions never race to take over.

<span id="step-quiet"></span>

## Set quiet hours

In Notifications choose start, end and UTC offset. A window such as 23:00–08:00 crosses midnight. Check the preview for a routine notification and an urgent one. Urgent delivery can bypass quiet hours only when the event and the policy both allow it.

<span id="step-backup"></span>

## Take the complete backup

In System → Updates & backups, select **Check backup space** for a read-only view of volumes and ledger copies. Each volume and hard-linked file is counted once. Keep the newest daily backup, all daily backups on or after the retention cutoff date and the three most recent pre-upgrade copies. Older copies are only candidates for removal. The preview grants no permission to delete them. Keep copies if recovery or delivery evidence is missing. Do not subtract potential savings from the space required for an upgrade. Preserve migration safeguards, handoff references, unique data and dependent snapshot objects.

The offline demo lists two pre-upgrade copies and one migration safeguard. Without a confirmed rollback set, the amount you can reclaim stays unknown.

Only allocated space for identified ledger files is included. Manual recovery points and other dependencies may be missing. Without proof of an independent restorable copy, reclaimable space remains unknown. Check permissions, mounts and installation records, then select **Check again**.

In Updates & backups check the last successful backup and its location. Copy the entire dated directory with ledger.db, backup.json, snapshot-objects and any Wiki bundles. Keep secrets separately using your normal secure backup procedure. Test the copy in an isolated data directory.

<span id="backup-rotation"></span>

## Which copies survive rotation

A successful daily backup triggers a check. With 14 days of retention, a copy made on the 1st stays through the 15th and first becomes eligible on the 16th. A managed Host upgrade backup keeps at least the latest three. Linux requires a local publication record, matching ledger and companion bytes in the new recovery point, and no unresolved work. Upgrade copies also require the same original version, a successful handoff and no current rollback reference. Legacy, moved, linked, busy and unverifiable copies stay. Other platforms skip expiry.

Without a separate external receipt for each copy, expiry only produces a preview, even with no hold, an empty outbox and a successful upgrade handoff. The audit field `digest` identifies the publication. Only a trusted delivery operator who has verified that both sync and delivery are complete or explicitly unnecessary can supply a short-lived receipt for that digest in `backup-rotation/` under the data directory. The Host issues none by default. Receipts cannot enable a policy or expand its scope. Expiry, withdrawal or replacement of a receipt during rotation stops removal. Staged files await verification. Withdraw earlier receipts before starting new external work.

The operator publishes `<digest>.external.json` atomically as a regular file owned by the service account, mode 0600, with one link and at most 1024 bytes. Use compact JSON with exactly these fields in order, `version`, `digest`, `sync`, `delivery`, `confirmedAt`, `validUntil`. Use the number 1 for the version and the exact audit digest. Each status must be `complete` or `not_required`. The latter requires a verified absence of that dependency. Use UTC ISO timestamps with milliseconds and a trailing Z. Validity lasts at most 24 hours from confirmation. The Host checks when planning, before and after staging and before each removal. Missing evidence yields a null estimate and counts toward `externalUnknown` in the rescan.

Use local directories managed exclusively by the service account. Before external upload, sync, relocation or a restore exercise, create an empty `backup-rotation.hold` in the data directory and let any active rotation stop. Expiry switches to preview. Repeating a backup on the same day still replaces that day's copy. Have the owner remove the hold only after external dependencies clear. The next successful backup checks again. Giving up a recovery point outside the policy requires separate explicit owner confirmation.

Read `backup-rotation/audit.jsonl` under the data directory by batch for retention reasons, planned allocation, unlinked bytes, available space changes and the next check. Other writes affect the difference. Keep interrupted `.retiring` entries and receipts together. Reconcile any intent missing a result. From a source checkout run `node scripts/rotation-preview.ts <report> <budget-in-bytes>` with `daily-latest.json` or `upgrade-latest.json` from the same directory. This compares the recorded class only. Account for shared upgrade objects separately. Incomplete inventories have unknown capacity. Reserve the full peak for installation, verification and rollback.

<span id="step-restore"></span>

## Restore and reconcile

After a normal restart, check the original task timeline in the console. Messages for a lead whose old process is still present stay queued. Once the process is gone, restart the lead to verify it again. All local leads wait if the process table cannot be read.

If a message is unverified after ledger writes resume, open the original project and select the router or domain lead that handled it. Check committed actions and their results before sending further instructions. The host won’t resend the interrupted message automatically. Once checks pass, a lead can continue with its queue without interrupting a busy router.

Stop the host with `tycho stop`. Run `tycho restore --from <backup-directory>`, then `tycho service start`. If an object or bundle fails verification, supply the matching complete backup. After startup examine every queued item, continue or abandon it, then resume dispatch when the inventory matches reality.

<span id="step-upgrade"></span>

## Upgrade with a recovery point

Check the release notes and pre-upgrade backup before updating in System. After restart compare `tycho version`, service status and an existing thread. For an older ledger follow its exact migration instructions. A program downgrade alone cannot restore the old schema. Desktop device binding, in-app local execution, and per-message origin records live in ledger schema 72 (upgrading from v71 saves `ledger.before-v72.db`); older Host binaries refuse to open a v72 ledger, while a newer Desktop client degrades cleanly to console-only mode against an older Host.

Use Desktop 0.2.8 with a Host that verifies node proofs. Update the Host first. When preparing a managed node on macOS, Desktop checks `node/bin/node` under the installation prefix, then the older `node/node` location and PATH for a compatible version. Ledger v72 and node protocol 7 stay unchanged. The CLI defaults to `~/.tycho/host`. If the service uses `--data-dir` or a custom `TYCHO_DATA`, give the desktop process the same `TYCHO_DATA`. A graphical launcher may not inherit terminal settings. Match scheme, hostname and port. Verify aliases or migrated addresses before reconnecting. Choose **Check again** before attempting another join.

In an isolated upgrade test, link each desktop client to its own CLI node. In one topic on the same Host, send local tasks from A, B and A in order. After B sends, disconnect A’s node and check that B cannot take over A’s request. Reconnect A’s node before sending from A again. Alternating two separate profiles on one computer tests client identity. Cross-machine verification requires separate computers. Match each request to its original registration, one execution marker and one receipt. Revoke A, exit Desktop completely and restart with the same profile. Check that A stays unlinked, no node is added and B receives only its own tasks. Both independent CLI nodes should stay online.

**Switching between v1.6.2 and v1.6.3**

1. Stop accepting new work, let active turns finish and verify a full backup. If an upgrade is pending, check the original attempt. Leave the lock in place and wait before starting another installer.
2. Upgrade the Host first, then check node versions. For an older macOS Console upgrade, leave the service running for the installer to verify and stop. For a manual switch, stop the affected processes first so different versions never compete for the same lock.
3. Drain work and back up again before returning to v1.6.2. Confirm the new Host, lead processes and installers have exited. Verify the installation record and ledger schema 71. Keep the current ledger, sessions and adjacent `.reclaim` files. The old version lacks the new protection against competing starts. Start it once and check `tycho status`, existing sessions and task receipts.

**Switching between v1.6.1 and v1.6.2**

1. Stop accepting new tasks and inputs. Let inputs with explicit model, effort or route choices finish, then pause dispatch. If a launch acknowledgment is missing, check the original run. Wait for confirmation before switching versions or dispatching again.
2. Inspect interrupted messages separately for each project router and domain lead. Check committed operations against their actual results. Preserve the records and avoid bulk retries. Verify a full backup, upgrade the Host first and check node versions. Refresh the Console and compare requested and confirmed settings in the task receipt.
3. Repeat the checks and backup before returning to v1.6.1. Confirm that the new Host and lead processes have exited. Verify the installation record and ledger schema 71. Switch back to the old program and keep the current ledger and sessions. The old routing and recovery issues may recur. Pause affected routes and inspect each lead’s queue.
4. If you paused dispatch for this change, verify the running Host, node versions and outstanding work. Choose **Resume dispatch** and reopen intake only when it is safe to proceed.

## Keep chatting after changing a lead’s login or model

Use the model button by the composer in a chat or task thread to choose an available executor, model and reasoning effort. Your choice applies to new messages until you choose **Follow default**. Queued messages, other chats and shared logins keep their settings. Changing machines or executors keeps the same topic.

If Tycho needs a fresh native session, it brings up to 12 messages in complete exchanges from the current topic, usually the last six exchanges. This uses at most 12 KiB and a quarter of the recovery budget. Active tasks, their linked requests and pending decisions remain available in the ledger. Load earlier messages at the top of the chat. Open the context inspector in **Memory** to see what a fresh session would receive. **Usage & Performance** shows models reported by executors.

If the lead proposed five items and your “yes” hit a quota error, stay in that topic. Ask the lead to list the five items and check for cancellations and tasks already created. The lead can retrieve long answers in chunks. Starting a new topic leaves the earlier conversation behind and keeps existing tasks and decisions.

## When a chat runs out of quota

A project router or domain lead can continue on the Host or its assigned machine. To enable failover, use an inherited login and enable an independently funded login in the project’s P1 or P2 slots for that tier. Machine logins stay on their own machine. The executor must support lead turns. Logins verified to share a subscription and route share its quota. A lead with an explicit login waits for that login to recover.

When the executor confirms exhaustion, Tycho records a cooldown against the login that ran. An eligible message can be attempted once on another login in the same chat. The history, attachment references and original input stay in the ledger. The new login opens a fresh native session from the recovery material. Its native session ID, private model context and temporary process state cannot transfer between accounts.

If a tool ran, an operation committed or delivery of a steer is uncertain, inspect the turn before manually retrying. If no backup qualifies, check project authorization, tier slots and machine compatibility. Gemini can trigger failover when it reports an exhausted model allowance with a reset interval. A bare HTTP 429, a per-minute limit or temporary server capacity pressure keeps the current login. Upgrade the Host first, then its nodes. A node that cannot report native tool activity leaves an interrupted quota turn available for inspection.

[Handle exceptions](/tycho/en/how/inbox/) · [Troubleshoot](/tycho/en/how/diagnose/) · [Check release artifacts](/tycho/en/notes/releases/)

![System navigation and notification preferences.](/tycho/screens/v1.3/en/system.webp)

## Authorize a release and Host upgrade

From a trusted Tycho checkout, run one command as the operating-system user managing the target Host. Supply the authorized stable version, full main commit, scope and target. **Choose one command.** Use the second directly when the approval covers publication and a local upgrade. A fixed release workstation can handle publication alone.

```sh
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish --target github
# Publish and upgrade this Host
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish-deploy --target "$ABSOLUTE_HOST_DATA"
```

Use the canonical absolute data directory of a service-managed Host. Include `--allow-ledger-migration` in the authorization if the schema advances. The local GitHub CLI login needs Actions read/dispatch and release write access. The private deployment address, Host credentials and data path stay on the deployment machine.

The command waits for CI and Docs Pages on that main commit. Server Release packs a candidate, exercises a fresh install and an upgrade from the previous stable release, and verifies the desktop assets. The command publishes those bytes and compares the official downloads against the frozen SHA-256 digests. Deployment verifies the ledger copy and snapshot objects and triggers a backup if configured. The installer confirms the old Host has exited before switching and checks health and rollback eligibility. The command checks historical projects, tasks, messages and run receipts. The terminal prints JSON. The Host keeps its deployment record under `host-updates/promotion/`. Offline, manual-update and failed nodes appear separately.

1. **Before starting**, verify the clean checkout against the approved commit, version, managed installation, full backup and previous program. Record active tasks, turns and outstanding receipts. Compatible upgrades on the same schema can proceed with work in flight. Rehearse migrations separately. After staging, allow space for the uncompressed tar on the program volume and another ledger copy on the data volume. Add both on a shared volume. Leave extra room for live writes beyond this preflight estimate.
2. **After an interruption**, repeat the original command as the same user on the same machine. Keep `~/.tycho-release/<version>/`. Its `release.json` records approval and timings. Check `dispatch.json` for the candidate. If acknowledgement is missing, look up the original run. After fixing a failure, rerun only failed jobs on that run. Resuming checks the published tag and all assets again. Stop on a digest or authorization mismatch or an unproven legacy target. After publication alone succeeds, a separate local upgrade authorization can reuse that checkpoint.
3. **If installation is uncertain**, match the attempt in `host-updates/promotion/<version>.attempt.json` to `release-intent.json` and `release.json` under the data directory and `install.lock` and `current` under the installation prefix. Never resend or delete the lock. Preserve new writes before rollback and reconcile any uncertainty. On success, check the digest, historical counts and node groups in `last-result.json`. Capture the exit code, stdout and stderr. Report publication, running Host and outstanding nodes separately. The command has no automatic restart or push notification.

**Resume example** For a legacy checkpoint without authorization or a switch from publication alone to a local upgrade, the command compares `candidate.id` and `candidate.hashes["tycho.tar.gz"]` in `release.json` with `candidate` and `sha256` in `last-result.json`. Both records must contain the same positive safe integer and the same 64 lowercase hexadecimal digits. For example, if both identify run 42 but one digest is missing, the command stops. Keep the files for reconciliation. Do not fill in missing values or dispatch again.

**If the Host runs elsewhere**, finish `publish` on the release workstation. Save the commit and `sha256` from its JSON result. A machine without the frozen candidate will refuse an existing tag or release. On the authorized Host, download `tycho.tar.gz` and `SHA256SUMS` from that exact tag. Match the tag to the commit and the archive to both digests. Verify a complete backup and space for rollback. Reconcile any prior installation. Active turns can be handed off. For an unchanged ledger schema, run `tycho update --from ./tycho.tar.gz --expect-version "$VERSION" --expect-sha256 "$SHA256" --automatic` with the numeric version and the 64-digit lowercase hexadecimal digest.

Check `tycho version`, `tycho status`, recovery, an existing conversation, task receipts and node versions. Record the installation result separately. The publication checkpoint covers only the GitHub release. If the install was interrupted, reconcile the original attempt before taking further action.

### Completing desktop builds when no runner picked up the job

Server Release normally supplies `unified-release`. Use a supplement only after the original run has ended. Every attempt must show the same desktop jobs cancelled with no runner and zero steps. Authorization, planning, the other builds and the installation checks must have passed. Assembly and publication must have been skipped. The original run keeps its failure or cancellation. Stop if a build actually failed, work is pending, a required archive is missing or the original run recovered.

Use a clean full checkout of current main on the trusted release machine with GitHub CLI and tar. Linux also needs unzip. The product commit must be the tool commit or its ancestor, with changes limited to release tooling, related tests and documentation. Both commits need successful main CI and Docs Pages runs. Keep evidence and state outside the checkout. Follow the [release handbook](https://github.com/XaineChaeson/tycho/blob/main/docs/deploy.md) to prepare the managed originals, separate approval file and its independently approved SHA-256. These Bash commands target GitHub publication only.

```bash
args=(--version "$VERSION" --commit "$PRODUCT_SHA" --scope publish --target github
      --supplement "$ORIGINALS" --trust "$APPROVAL" --trust-sha256 "$APPROVAL_SHA256")
node scripts/promote-release.ts "${args[@]}" --verify-only
node scripts/promote-release.ts "${args[@]}" --stage-only
```

Verification uses temporary storage and leaves release state untouched. Staging takes the release lock and freezes provenance, notes and hashes for all 11 assets. Neither step dispatches, uploads, publishes or deploys. Compare both outputs, including `inventory` and `frozenSha256`. Save the approved fingerprint. Only after authorization, run the following command. Resume with the same arguments and originals.

```bash
node scripts/promote-release.ts "${args[@]}" --frozen-sha256 "$FROZEN_SHA256"
```

The tag targets the product commit. The tool fills only missing assets in its own draft, checks again before publication and downloads every official asset for verification. Preserve the original authorization, checkpoints and lock.

## Check an interrupted upgrade

Run `tycho status`. Keep `release-intent.json` and `release.json` in the data directory. Compare them with `current`, `install.json` and `install.lock` in the program directory. Match the installation, run and attempt. Approval alone leaves takeover unconfirmed. If the installer PID and start time match the lock, let it continue. A timeout gives no authority to remove the lock, run a second installer or overwrite the ledger.

The Host checks the handoff on startup and during maintenance. It can close an unclaimed attempt after the original Host exits, or record an installer that died before making changes. Once confirmed, you can request a new upgrade. A running candidate that reached the health check can verify its installation record, package, backup and health again to complete the receipt. If switching or rollback stopped partway or ownership is unclear, preserve the files and inspect the manager logs, live service and ledger version. After a schema migration, follow the backup restoration procedure for rollback.

## Update one node now

In Accounts & Machines → Machine Nodes, compare the node client version with the Host target. For a supported resident client with automatic updates enabled, select **Update now** and confirm the machine and versions. This runs the existing check early. It shares a check already in progress and only verifies handoff conditions if the target is ready. If confirmation expires, the registration changes or the node disconnects, refresh the row and verify the original attempt before proceeding.

After a failed install, automatic updates wait one check interval from the failure. Reconnecting to the same target preserves that deadline. To try again sooner, resolve the reported disk, package or installation issue and select **Retry update**. For an older client without this control, check the local supervisor, automatic updates and installation record. Keep the previous release and run directories while local work finishes. Outstanding commands include reads and manual checks until they report. Heartbeats and background version checks do not count. Wait for the target client to report its version. Queued tasks keep their original machine binding.

## When nodes accept new work

Managed nodes pause new work while switching. Existing runs and delivered commands can still report. Compatible nodes can accept work during the current retry interval if a package is missing or a download fails. Integrity failures, installation failures, incompatible protocols and missing compatibility evidence keep the pause in place. Normal dispatch resumes when the target version checks in.

On macOS a local supervisor running a resident client directly can keep a Worker running after verifying compatible releases, independent watch and Worker identities, output reservations and applicable workspace leases. Keep the old version directory, Node executable and `watch-pins`. On Linux, Windows, service-managed nodes or when evidence is incomplete, only that node waits for its own runs. Hosted lead turns, sign-ins, commands and uncertain acknowledgements need local reconciliation. An incompatible protocol blocks new work. Check offline nodes upon reconnection. Third-party CLI updates keep their own policies and installation locks.

## Recover executor upgrades

If a Windows installation receipt is missing, recheck the original machine. Investigate timeouts, permissions, missing runtimes or absent plans before trying again. Before rollback, reconcile outstanding installs and pending task recoveries and preserve the current ledger. Older hosts cannot verify the login set digest.

Confirm the restored ledger in **System**, then check [executor upgrades](/tycho/en/how/connect-machine/#upgrade-executors) in **Machine Nodes**. Preserve the original node data and installer receipts. Before reverting the Host, disable scheduled upgrades and account for queued and running installations. Older releases cannot resume the queue. Use the original distribution channel to roll back a third-party CLI.

Before rolling back to a version without chat choices, stop accepting new requests, let submitted messages finish, unlink topics, restore defaults and back up the ledger.

<span id="provider-probe"></span>

## Check a managed gateway and revoke approval

Use trusted releases with the probe command on both the host and the registered node. Run the isolated program as a separate restricted user with network access only to the probe listener on loopback. Keep host and node directories, logs and tokens private. Disable network debugging. Verify gateway ownership and transport protection first. Only private or loopback IPv4 addresses, the fixed `/v1` path and `openai-completions` are accepted. Connect the node to the host over HTTPS or same-machine loopback.

1. Run `node cli/provider-probe.ts inspect "$HOST_DATA" "$PROJECT" "$LOGIN" "$MACHINE_UID"` from the host installation. Check the project, login, registration, destination and both tier selections including effort. An alias cannot verify gateway ownership.
2. After approval run `node cli/provider-probe.ts approve "$HOST_DATA" "$PROJECT" "$LOGIN" "$MACHINE_UID" "$VERSION"` with the returned version. Keep the check ID.
3. In the trusted installation on the designated node run `node cli/provider-probe.ts relay "$NODE_DATA" "$PROJECT" "$ID"`. Give the reviewed isolated checker only the returned loopback URL and two words. The project router and delegated lead each get one initialization and two echo turns. Approval expires after six requests or three minutes.
4. To stop early run `node cli/provider-probe.ts cancel "$HOST_DATA" "$ID"` on the host. Stop the relay and remove the isolated environment. A host restart invalidates approval. A reservation without confirmation has an unknown outcome. Do not replay it. Rollback requires no login changes or ledger migration.

## Check bindings and pending installations before changing versions

Online older nodes may lack support for agent turns or local operations. Check the queue reason, update the node and verify its new report. Before rolling back, pause affected projects and verify pinned logins. Set the offline policy to queue for agents that must stay on their assigned machines. Older versions may mistake missing capability for disconnection.

Back up the ledger, configuration and secrets. Keep node data. Review project grants for logins and machines, especially pinned logins. Check the effective location in **Execution & Models** after upgrading. If an older node reports no installation method, update the node or install the official tool as the node user. Sign-in still requires your consent.

Before rollback, pause automatic updates and settle pending installations and authorizations. If delivery is uncertain, check the attempt and version on the original node before taking any further action. For a schema change, check backups and later writes as described above. After switching to compatible host and node programs, verify bindings and pending work before resuming dispatch. Changing programs cannot uninstall an executor or restore the previous local login. Protect newer tasks from being overwritten by an older backup.

**Install and Authorize** continues only in the original editor. After a Host restart, node disconnect or lost response, check the original installation and a fresh probe. If the tool is installed and sign-in is still needed, the owner can choose **Authorize on This Machine**. Never replay authorization from an installation record. If the editor already has a fresh report with the same install timestamp and version, it still reloads project permissions. The Host verifies the original connection and the single-use proof again.

After upgrading, open agent settings on a phone. Check that **Execution & Models** and **Sub-Leads & Channels** are directly accessible. Verify the inherited source or the pinned machine. If you still see the old horizontal strip, save any edits and reload the Console. This check requires no new installation or authorization. If cancellation and sign-in finish together, check the original machine again and discard the old code.

Check the sign-in close button and the code field above the phone keyboard. Progress notifications only prompt a fresh read. Polling continues if the stream drops. If you close before cancellation is confirmed, check the original machine before starting again.

Changing the upstream subscription or tier, or withdrawing project access during installation, stops follow-up authorization. Reload the editor if it lacks the inheritance source. Check the project settings and the original machine report. Installation may have finished. The owner can initiate sign-in again if needed.

Update the Host and Console together. If the old Host cannot confirm report freshness, update it before checking again. If **Install and Authorize** gets no reply, stay on the page and select **Check Again** to read the installation record too. Wait for a pending job. If no record matches, verify the original machine before taking any action. A success record alone cannot restart authorization.

## Estimate upgrade space

Run `tycho doctor --storage` on the target machine. Add `--daily-dir <absolute-directory>` for the configured daily backup directory. The command inspects metadata as the current user without opening databases, hashing files or contacting the Host. Use the installed CLI to locate the program volume. The scan covers up to 1,024 entries and ten levels across worktrees, execution caches, pending output, the ledger and upgrade files. It skips links. A truncated scan has no complete allocation total. Windows reports unknown allocation when block counts are unavailable.

Try this synthetic example from the repository root. It needs no installation or local inventory.

```sh
node scripts/demo-storage.ts | node cli/main.ts doctor --storage --stdin
```

The 40 GiB disk has 1 GiB reserved and 6 GiB available. The upgrade adds 5 GiB, verification needs 6 GiB and rollback needs 8 GiB. The volume’s `shortfall` is 2 GiB. Expand that volume or change the backup destination and measure again.

For a local estimate, pipe JSON containing only `plan` into `tycho doctor --storage --stdin`. Replace the example numbers with additional bytes for this attempt. Use 0 for confirmed reuse and `null` for unknown costs. Without a plan you get inventory only.

```json
{"plan":{"package":1073741824,"backup":2147483648,"daily":0,"unpack":1073741824,"migration":0,"writes":1073741824,"verify":1073741824,"restore":3221225472}}
```

Charge `package` to the release volume or, by default, the data volume. Count the upgrade copy and required objects in `backup`, the full daily set in `daily` and extraction in `unpack`, each on its own destination volume. The data volume carries the migration copy and concurrent writes (`migration`, `writes`). Use the larger of the verification and recovery increments (`verify`, `restore`) there. Include any verification files that survive into rollback in the recovery increment as well. Check `missing` for costs or destinations. A null value means unknown. Exit code 0 means the report was generated.

To evaluate one machine offline, include `sample` as in the demo. This skips local collection and excludes `--daily-dir`. Input is limited to 512 KiB. Supply a millisecond timestamp `at` within the past 120 seconds. Each of up to 16 volumes has a unique decimal string `device`, a `roles` array and byte counts for `total`, `reserved` and `available`. Assign each destination once using `data`, `release`, `upgrade`, `daily` or `versions`. Use `fault` set to `permission` for denied access and set `incomplete` to true if the inventory changed.

Supply up to 2,048 entries in `files`. The volume and file number `ino` identify physical files. Supply allocated bytes in `allocated` and logical length in `size`. Check `byKind` for usage, `shared` for hard links and `unattributed` for the rest of the used space. Only matching lengths and verified SHA-256 digests on distinct daily, upgrade, retry or migration copies on one volume contribute to logical `overlap`. Archive `members` (2,048 total) provide content evidence only. Same-volume copies cannot survive loss of that disk. Separate volumes may share hardware.

Review `points` for dates and retention reasons. Preserve handoffs, rollback chains, active work, sole copies and pending uploads. Check dependencies and companion files before relying on recovery. Both `reclaimable` and `nextCleanup` remain unknown. The preview does not reserve space, remove files or change retention.
