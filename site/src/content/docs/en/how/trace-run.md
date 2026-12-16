---
title: "Trace a run from graph to receipt"
description: "Start with one task title in Dispatch or in an agent’s Threads tab. Use the same title to move between relationships, time and the delivered file."
---

Start with one task title in Dispatch or in an agent’s Threads tab. Use the same title to move between relationships, time and the delivered file.

Open **List** to see the tasks already in scope. Status updates appear in place. While earlier tasks are still visible, a banner counts new arrivals. Choose **Merge into list** when you finish reading. Older tasks you load appear at the end automatically.

If the last task leaves the list, new arrivals appear immediately. You can keep the previous task’s details open to check its receipt. Changing projects or filters starts a fresh list for that scope.

In **Dispatch → List**, press Tab from a task title to **Accept**, then Enter to open the confirmation. Focus starts on **Cancel**. Press Esc or choose **Cancel** to return to the same button without submitting. If scrolling, filtering or a live update removes the button, focus stays in the list without scrolling back. Press Tab to continue from the first visible button. If the list disappears, the scope changes or access is revoked, focus returns to the selected view tab. An expired session takes you to sign-in.

On a phone, tap a task title in the Dispatch list to open its details. Status and quick actions sit below the title. The timeline ruler stays above the scrolling lanes. For long histories, scroll the round selector horizontally below the status.

## Read a Codex lead reply

Select the step count to see public updates and tool activity. The reply can grow in several parts. Once the turn finishes, **Quote** uses the confirmed reply. Open the same topic in **Chat history** to read it again.

If the connection breaks or the node cannot identify a final answer, the chat may show an unfinished draft or a request awaiting verification. Check the steps and any changes already made before retrying. Opening history sends no new request. You cannot quote an unfinished reply. If Tycho reports before dispatch that the hosting node cannot distinguish progress from an answer, upgrade that node first.

## Check a tool call

In a project or lead chat, select the step count next to a reply and expand a tool row. If the lead checked tasks twice, open each call to compare inputs, outputs and elapsed times. Choose **Load more calls** for a longer list. Progress text can appear before any tool call.

If a completion update was missed, opening the tool row to read the saved result updates both the reply and composer indicators. The call stays finished when you collapse the steps. Other calls can still be running, and the final reply arrives separately.

Live updates carry summaries. Opening the steps fetches saved results with redaction and size limits applied. Saved calls load in pages of 20. Open a recent live step directly to fetch its result without paging through older calls. A failed read, denied access and a missing record have separate messages. If a page fails to load, **Retry** reads that page again without running the tool. After the turn ends, reopen the step count to check committed changes and acknowledgments separately. Missing outputs cannot be reconstructed.

Expand individual calls in a task’s live stream too. Errors, file changes and retries reported by the executor stay with the run. Switching models keeps you in the same topic or task thread.

## Read formulas in replies

In the offline demo, find the chat with the **load test results** attachment and send `Retry formula`. The reply shows text until the closing delimiter arrives. The sum then shows the total delay for six retries. The next fraction deliberately omits an argument so you can see its source. Reloading resets the demo.

In a regular chat, reload to read the final reply again. To copy the formula source from a short reply, choose **Quote** under the whole reply, expand the excerpt and copy the text. Check the end first because long excerpts are truncated.

Use `\(x_t\)` or `$x_t$` for inline math. Start a long formula on a new line. You can scroll sideways within the formula on narrow screens. The delimiters can also span several lines.

```text
First calculate the average amplitude over the last 20 days.
\[
Amp20=\frac{1}{20}\sum_{t=1}^{20} \left(\frac{High_t}{Low_t}-1\right)
\]
```

You can also write `\[x_t^2\]` on one line, put `$$` on separate lines above and below the formula, or use a `math` code fence. Plain `[x_t]` stays text. Use inline code or a plain code block to show the source. Escape dollar signs in prices such as `\$5` and `\$10` to avoid pairing them as math delimiters.

In `这是典型的**条件排序（Conditional Sort）**应用。`, the entire term “条件排序（Conditional Sort）” appears in bold. After either `）` or `)`, the closing `**` can touch the next Han character. This works in live replies, final answers and history. To copy the original asterisks and math delimiters, quote the reply, expand the quote and copy its text.

## Check the topic before sending

Use the model button beside a project chat, domain chat or task follow-up. **Pick effort** expands a model. Choose an effort to save both together. Choose **Default effort** to leave the effort unspecified when available. If only explicit levels appear, choose one. Models without effort controls save on click. Closing the panel discards unconfirmed changes.

When a lead runs on the host, Tycho can check an authorized managed login, the host command and a current catalog even without a node registration. If verification fails, check the host installation, account and project scope, then check again. A remote target needs its own report.

In a chat with a project or domain lead, **Follow default** means the next message uses the default settings, even if the default model has the same name as your previous choice. The button displays any model or effort you explicitly chose. If it says **Unconfirmed**, check the topic or reopen the picker. To see what actually ran, read the receipt on that message.

Changing the model keeps your draft in the current topic. If another tab switches the topic model before you click **Send**, Tycho rejects the stale send safely, preserves your draft, attachments, and references without auto-resending under the newer model, and offers **Refresh & review** so you can inspect the updated model before sending again. Starting a new topic opens an empty composer with **Follow default**. Open the previous topic in **Chat history** to see its receipts and unsent draft.

<span id="step-graph"></span>

## Follow the edges

Choose the dispatch graph, then select the build task. Each root and multi-child parent stays vertically centered across its subtree with symmetrical upward and downward branches, and shorter graphs center within the canvas. Graph, Swimlanes, and List share one task-fact, scope, filter, and ordering pipeline and default to **Open** (non-closed) threads, with virtualized list and large swimlane rows keeping project switches and filtering responsive while preserving each view’s native order and counts; a centered empty state shows the last-48h completion count and a one-click jump when nothing is open, and the top-bar **Open | Last 48h | All** switcher (synced with Filters) opens recent completions or footer pagination under List view. When a parent has 8 or more subtasks, click its collapsed batch card to expand or fold the group in place. Follow its parent and review edges. A review edge exists when the ledger binds a review to a source task. Look at the highlighted neighbors to tell which artifact the reviewer received.

<span id="step-timeline"></span>

## Find a task from usage

In **Accounts & Machines → Usage & Performance → Spend**, select the period, agent and account. Choose **View all tasks** beside the top ten. Each page lists 20 tasks by reported tokens, with more runs first for ties. Changing filters starts a new list. If the ranking changes between pages, a notice explains why the list restarted. Select a task to open its details. Use browser Back to find that task again, or **Back to ranking** to return to the filtered overview.

In the [offline demo](/tycho/demo/?lang=en#/compute?tab=usage), select **View all tasks → Next**. Open task 21 and use browser Back. Focus returns to that task. The demo reads packaged samples only. Filter combinations without a sample are unavailable.

“1 of 2 runs reported” means only one run contributed to the total. Add input, output, cache reads and cache writes for that run. Even a failed run can report usage. “Not reported” is distinct from a reported zero. Partial list prices cover only entries with prices. They cannot establish actual charges or quota percentages. Lead turns, quota reads and usage retained after project deletion have no task to open here.

## Compare wait and execution

Switch to the swimlane timeline. Parent and child tasks nest hierarchically in chronological waterfall order across shared dashed gridlines and a live `NOW` cursor. Colored brackets span each parent branch from its first to its last event, child rows show dashed causality lead-ins, accent-capped bars mark actual runs with start times, and dashed segments mark queued waiting. Hover or focus any graph card or lane to highlight its full causal lineage with bolder connectors and status borders while unrelated items step back to a quiet secondary surface that stays WCAG AA readable, and select a run segment to open that specific attempt.

## Check the original instructions and executor

Select a title in **Live Threads** in chat. Once the details load, choose R1 or R2 in the header. You can also select a segment in Swimlanes. Choose **Show prompt** in the live stream to check the revision, goal, acceptance criteria, follow-ups and attachment names at dispatch. If the second run changed March to April, the first still shows March. A retried input can appear in multiple snapshots. Check the status and receipt to see whether an attempt ran.

If R3 is retrying when you select R1, the header still shows the machine, model and elapsed time for R3. Check the receipt on the R1 card for its model. Viewing the R1 diff hides live steps until you return to the live stream. Close the inspector and select another task in chat to open its latest run.

**Dispatch brief and run inputs** shows the current revision first. For a short or missing summary, open that run’s frozen inputs. Headings in reference material never fill gaps. Changing the next follow-up’s model leaves past runs intact.

In **Diagnostics**, check the selected run’s executor preference, actual executor and selection rule. A switch with no recorded reason is labeled accordingly. The next prediction and candidate list reflect current conditions. They cannot establish which accounts lacked permission or quota at the time.

Try **Recheck retries after the canary** in the [offline demo](/tycho/demo/?lang=en). The scheduled check in the header applies to the next run. Open R1 and choose **Show prompt** to see `retry-baseline.csv`. In **Diagnostics**, R1 preferred Codex and ran on Claude in dispatch order. The record does not say why the preference was bypassed. R2 has no instruction summary or selection rule. Its missing details stay unknown even when the current task has a goal.

<span id="follow-up"></span>

## Add a follow-up to the same thread

Type “Check Friday’s logs” at the bottom of the live stream in task details. Select “Friday” and narrow the window until the panel fills the screen. Type “Saturday” to replace the selection. You can keep typing in place when you widen the window again. Each task keeps its own draft and model choice. The model picker and queued input cards label running or queued rounds and each frozen input separately from the next follow-up; if the task model changed elsewhere, submission preserves your draft and refreshes the latest choice before retrying. Resizing never sends it. If you just clicked **Send**, wait for that request to finish. There’s no need to send it again.

You can also resize the window with the model picker open. Press Esc to dismiss just the picker and return to its button, then Tab to continue typing. If you have already moved to the draft or another control, focus stays there.

<span id="reuse-file"></span>

## Give a historical ZIP to a new task

Ask the lead to save `results/sample.zip` from the second run of last week's benchmark and have a new task verify its length and SHA-256 without unpacking it. This works even if the task was later abandoned or its machine retired. Act before the host removes the original.

1. Find closed tasks with `list_tasks` and `states: ["done", "abandoned"]`. Use `get_task` to select a successful run and parse `registration` from its `artifacts_json`.
2. Pass only `from_artifact` to `write_project_file`. Include `task_id`, `run_id`, `registration_id` (the registration's `id`) and one file entry's full relative `name`, `bytes` and `sha256`. Check the returned `source`, `bytes` and `sha256`. Recheck any replacement registration. External read-only turns cannot import files.
3. Pass the returned `file.id` in `file_ids` on `create_task` or `continue_task`. The snapshot lists each ID, SHA-256 and path under `project-files/`. Later files with the same name get an ID suffix. Leads can look up the recorded `sha256` with `read_project_file` by ID.
4. A missing, changed or over-limit copy puts the task on hold. Use `get_task` to find the file ID in `task.reason`. Restore the exact copy and call `resume_task`. To replace a file, remove its reference from the scope with `update_task` and attach the new ID with `continue_task`.

Storage allows 15 MiB per file and 10 MiB for raster images. Dispatch defaults to 20 files and 10 MiB total. Split large batches. A single file over the dispatch limit can still be saved within storage limits. For larger files an authorized user can download the original from task details before cleanup. Pinning a project file does not extend the original's lifetime.

<span id="step-report"></span>

## Verify and share the selected run

Use the compact thread header to scan the explicit lifecycle rail, who currently holds the baton, and—while running—the latest action with heartbeat age. Blocked states (waiting for a decision, held, or abandoned) anchor directly beneath the affected stage with a direct unblock action instead of hiding the track. Switch between attempts and independent review verdicts from the round capsule strip, jump straight to PR, commit diff, or report anchors, and review structured approval answers rendered as Markdown under **Brief & round inputs**. When a task runs across multiple rounds, the live execution stream segments each turn with an explicit round header (**Initial dispatch**, **Follow-up**, **Decision reply**, or **Review rework**), an expandable two-line prompt preview, on-demand historical step loading, an **All rounds / Current round** switch, and a **Queued for next round** handoff block at the tail—clicking any round capsule scrolls straight to and expands that round. When you first preview an image or file in chat, a loading message appears without moving the conversation. While it loads, you can select an attachment in another message in the same conversation. Only the last selection opens. Press Esc while the attachment has focus to cancel the pending preview. Once the panel opens, press Esc once to return to that last attachment. Click any deliverable screenshot, chat image, or embedded Markdown image to inspect it in the shared zoom lightbox (`1×–5×` pinch or wheel zoom, double-tap `1× ↔ 2.5×`, bounded pan, and keyboard `+`/`-`/`0`/`Esc`). Open the run’s frozen input, formal report and registered artifacts. Verify the revision and reviewer verdict before acceptance. Copy the run link for a colleague with access. To find a future wake-up open Schedule in the same agent.

<span id="public-process"></span>

## Follow lead and Worker public steps in order

Project leads, remote domain leads, and Workers share one chronological process view. Expanding the live activity row or opening a settled reply’s trajectory sheet shows authorized public text chunks, native tool starts and completions, public progress, and API retries in exact execution order per attempt without letting long reply streams evict tools or repeating the final reply.

Native tool output bodies are never broadcast over SSE; live process polling fetches incrementally by cursor, tool outputs load on demand only when you expand a specific row, and revoking authorization immediately clears cached live steps, outputs, and collapsed headlines. Lead process traces are currently kept in a bounded in-memory Host store without disk persistence, so older, post-restart, or evicted turns report missing history honestly instead of fabricating steps.

[Understand review evidence](/tycho/en/explain/evidence/) · [Find the next wake-up](/tycho/en/how/schedule/)

![The highlighted build task and its review edge.](/tycho/screens/v1.3/en/dispatch.webp)

![Branch brackets and individual runs share a time scale.](/tycho/screens/v1.3/en/swimlanes.webp)
