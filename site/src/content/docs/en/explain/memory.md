---
title: "How memory reaches a run"
description: "A Wiki page records what the project learned. A skill describes a repeatable procedure. Inspect the context of a specific recipient to see what it received."
---

A Wiki page records what the project learned. A skill describes a repeatable procedure. Inspect the context of a specific recipient to see what it received.

<span id="step-git"></span>

## Pages have a revision

The host stores Markdown in a Git Wiki. A citation names the vault, page and commit. The lead can read a cited version later even after edits. Project prefixes determine resident context and writing ownership. External inbound turns receive a narrower read scope.

In the Wiki reader and private room, follow a link by its page title. A section link reads “Page title · Section” and opens that heading. An explicit alias keeps the author’s wording. A dashed outline marks a missing page and shows its project name when available.

<span id="step-inspect"></span>

## Inspect context for one recipient

In the agent’s Memory tab choose the project lead, a domain lead or a Worker on a machine. Inspect resident page text, available on-demand references, skill delivery and the assembled prompt. Use the selected run’s snapshot to answer a historical question.

A fresh lead preview includes the complete exchanges from its current topic that fit the recovery budget. Select the project or domain lead you want to inspect.

A local lead receives recovery material before your request in a fresh context. If the process exits on its own before initialization and Tycho confirms the request never started, the lead stops and the message stays queued. Fix the reported problem and restart the lead. A failed write alone cannot establish delivery. Check completed actions before resending an unverified request.

Even before a task exists, the lead can trace a short reply back to a proposal. Up to another quarter of the recovery budget covers owner messages, quoted or preceding final answers, and committed operations. Explicit quotes and nearby answers have distinct labels. Neither grants permission. The lead checks later changes, withdrawals and recorded decisions. History stays out of the message queue.

The original message and the question behind a proposal retain references to files still registered in the project. The lead checks availability when reading a file. Task status and acknowledgement of a tool response are separate facts. If acknowledgement is unknown, the lead checks committed actions before dispatching work again.

The lead can page through the current topic from newest to oldest with `list_open_requests(evidence=true)` and `before`. Long messages can be read with `read_id` and `offset`. Pages are capped at 12 KiB. Credentials are masked before splitting the text. External inbound turns cannot read these conversations.

<span id="step-skills"></span>

## Check where a skill is available

Project leads, domain leads and Workers share the same team skill bindings. Save and enable a binding for the project and machine. Host sessions use the Host’s own registration. An unregistered Host can only see skills without machine restrictions. Start with the summary. Pass the current `skill_id` (such as `host:alpha`) and `version` to `read_skill` for the guide. Pass one of its `references` as `reference` for a card. A local skill with the same name cannot replace that ID.

For example, include `[Checklist](references/check.md)` in `SKILL.md`. Only explicitly cited UTF-8 Markdown or plain text cards directly under `references/` are eligible. Editing a card or revoking access invalidates the old version. The next turn checks a fresh catalog. External inbound turns cannot call this tool. Reading a guide grants no command or write access.

Enabled global skills can be projected into a machine’s native skill directory within machine scope. The preview lists local namesakes separately. Workers skip a second copy only when the executor link and mirror receipt match the current Host manifest. A mirror alone, a local namesake, a stale digest or a sync error keeps the team version available through the run. Project skills marked resident go into the Worker brief within its budget. On older nodes and bridges, or if the adapter lacks a reader or the brief cannot fit the version, the snapshot budget covers the guide and cited cards together. Earlier snapshots stay unchanged. If a required native entry disappears or a required reader fails to mount after the snapshot is frozen, the node stops before starting the Worker and reports the reason. Dispatch again to use the current access and delivery method. A change of method starts a fresh session.

[Grant a directory and inspect a commit](/tycho/en/how/share-knowledge/) · [Wiki grants](/tycho/en/reference/wiki/)

![Startup context for the selected recipient.](/tycho/screens/v1.3/en/context.webp)

The assembled prompt preserves the host’s original text, including native Chinese instructions. The surrounding inspector identifies the recipient and material in your console language.

## Why one run can show several actions

Structural patrol checks the index without a model. Consolidation checks evidence in each room and records a decision per candidate. Projects own their scheduled prompts. Each trigger keeps its rule revision across edits. When multiple inputs share a turn, the recorded actions belong to the batch. Missing calls and verified identical content appear separately.

## Reading a large index

In Memory, select a router or lead to compare startup, rebuild and warm resume sizes. The material limit covers recovery text and the index prefix together. System instructions, verified device details, messages and attachments are separate. A login change, lost session or resident edit can require a rebuild. The redacted preview assumes an owner turn and cannot confirm what a client read.

To page through a changed or oversized index, pass the version in the notice to `list_wiki` as `catalog_version`. Copy `next_offset` into `offset` until it returns null. If permissions or the version changed, restart with `catalog_version="current"`. Discard withdrawn entries.

For a Worker, select the task owner, target machine and executor. A lead’s preferred paths affect ordering only. If planned tools fail to mount, use the current brief and any attached project-only pages. Report missing bodies as unread. On resume check `followup.md` for changes and current access. Each round remains independently replayable even when the node reuses verified files.

## Check what reached the Worker

Suppose you ask for a read-only count on a specific machine. The lead suggests scanning the rows. The Worker can use an index if permitted. If you explicitly rule it out or the machine denies access, that restriction holds. A correction replaces only what you explicitly changed. The lead’s own read-only access does not change Worker permissions.

Check the dispatch section at the start of `brief.md` for message IDs, task revisions and change numbers. On resume, check `followup.md` too. Missing or redacted evidence grants no permission. Only files delivered this round have IDs in the evidence. Other attachments are counted.

Leads can put suggestions in `method_advice` on `create_task`, `update_task` and `continue_task`. A single trusted owner message in the current turn is forwarded by default. For multiple messages, select relevant IDs with `owner_message_ids`. Pass an empty array to withhold unrelated or private content. Select attachments separately with `file_ids` on creation or continuation.

For “check only on this computer,” send a separate desktop message to the delegated lead or ask the project lead to forward it verbatim. Keep private material out of that message. The project lead puts the full message in `instruction` on `route_to_lead`. The receiving lead handles that handoff alone in the same project and sets `run_on_origin=true` without naming a machine or pool. The brief retains the original message ID. A follow-up from another device records its own sender and leaves the execution target in place.

Paraphrases, batches, attachments and historical quotes cannot establish device identity. Console-only access, missing permission, disconnection or revocation blocks local dispatch without fallback. Check the desktop link and project access. If needed, send a fresh request from a linked device.
