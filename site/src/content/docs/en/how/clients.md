---
title: "Return on desktop or phone"
description: "Your browser and desktop app connect to the same host. Use the agent and thread title to resume where you left off."
---

Your browser and desktop app connect to the same host. Use the agent and thread title to resume where you left off.

<span id="step-desktop"></span>

## Install a desktop shell

Open the release assets, select the Windows, macOS or Linux installer for your architecture, then point the shell at your existing host. Check the installed host and shell versions separately. The shell uses the same device approval as the web console.

After sign-in, Tycho Desktop automatically creates a per-OS-user, per-Host installation identity and binds it to your active console session (protecting the local secret with Windows DPAPI at rest and authenticating reconnects and privileged requests with HMAC proofs) in **console-only** mode by default. Chat and management work normally without executing anything locally or expanding project, directory, or login permissions. Reconnects, shell upgrades, and computer renames deduplicate automatically, while a fresh reinstall with the same computer name starts with zero inherited trust.

Desktop checks this computer for a node at sign-in and reconnect. An authorized link to the original node works immediately. For the first link or after unlinking, choose **Use this node for “this computer”** once. You can dismiss the dialog and continue chatting and managing tasks.

Desktop reuses one verified node for the same OS user and Host address. A standalone CLI node requires no runtime download, new admission or second process. If you sent a request for “this computer” before linking the node, send it again after confirming the link. Only when no node exists, choose **Join this computer as a node** to prepare the runtime as needed and approve the six-digit code. Declining leaves chat available. Dispatch still checks project access, folders, sign-in and quota.

**Unlink this computer** keeps Desktop signed in. Revoking a device in System ends linked sessions and invalidates Desktop-managed node credentials. Verified independent CLI nodes keep running. Recheck older links in the updated app or unlink first if ownership is uncertain. A revoked installation must be explicitly reset and paired again.

When two computers share a topic, “this computer” refers to the sender of each message. If its node goes offline, the other computer cannot take over that request. Restarting Desktop or signing in again cannot restore a revoked link. Earlier requests from that device will not move to the other computer.

<span id="step-mobile"></span>

## Read and quote a live reply

Open the HTTPS console and approve this browser. On iOS use Safari’s Share → Add to Home Screen. On Android use the browser’s install action.

The six agent tabs wrap when space runs short. In Chat, use the panel icon at the top right or press `Ctrl+Alt+B` (`⌘+Option+B` on Mac) to toggle the companion. On a narrow screen, `Esc` closes the overlay and returns focus to the button. In landscape, scroll the center column to reach the controls below the message box.

Open **Wiki** to switch vaults in the header. With just one vault, its name appears in place of the selector. Long names shorten to keep **Add vault** in reach.

Scroll up while the reply streams. Select text in a single message by touching and holding on a phone or dragging on desktop. The toolbar stays beside the visible selection as you scroll or the messages reflow. Press Esc to dismiss the toolbar and keep the selection.

Choose **Quote** to add the passage to your draft, or **Side Ask** to ask about it separately. On a phone, Enter adds a line and Send submits the message.

In the current conversation or a past topic, scroll to the top and choose **Load earlier messages**. The message you were reading stays in place when earlier messages arrive.

<span id="step-companion"></span>

## Answer pending decisions

The count at the top of chat covers the current lead. Scroll the titles sideways and select one to jump to its card. Choose an answer and select **Submit reply**. If loading stops partway through, select **Retry** to check again.

When other leads have pending decisions, a second count includes the main agent and all its leads. **Open Inbox** shows pending decisions for that agent. The global inbox also counts other agents, deliveries and exceptions.

If a task is waiting for a machine upgrade, select **Review upgrade** on its task card. Waiting for an upgrade does not add to the pending decision count.

## Check tasks and files in chat

The machine name and **View machine** or **Review upgrade** form one link. If a long name wraps, select either line to open that machine. Select the task title to open the original task.

For **Waiting for output capacity**, select **View machine** to inspect the node. In its writable conversation, choose **Draft unpin request** for a pinned repository task or **Draft reassignment request** for an unpinned task when available. Review and send the draft. The lead checks permissions, login, source and alternate capacity. After unpinning, let dispatch continue on the original task. Resolve origin device, fixed folder and existing worktree constraints on the original machine.

For **Waiting for node upgrade**, choose **Review upgrade** beside the machine name to see versions, automatic updates and blockers. Opening the page does not start an update. If **Update now** appears, check the machine and target version before confirming on that row. Use **Retry update** after resolving a confirmed failure. Open the title to inspect the thread. If **Draft reassignment request** appears, it prepares a draft with a task reference for you to review and send. It preserves existing drafts. Check for folder, login or session restrictions under the task.

The **Live Threads** count combines **Needs your attention** and **Active & Waiting**. The main chat includes work across leads. Select a lead to see just that lead’s tasks. Five running tasks and one technical issue count as six, even when their parents have already finished.

Expand **Completed work** and select a title to inspect a finished or archived task. A previous pause won’t bring back **Resume** while details load. Once they load, select R1 or R2 to review that run. If a child is paused, open that child for the reason and available actions. Pinned completions stay in **Pinned Threads**. Unsnoozing a task only changes where it appears.

Look under each task title in **Live Threads**. A purple clock marks a scheduled wake. **Scheduled** shows the browser’s local date and time with the UTC offset at that instant. The next line explains who wakes the task and why. **Wake time reached** means the system has yet to confirm progress. If the time is unconfirmed, open the thread to check before dispatching again.

Open the companion in Chat. In **Live Threads**, choose a task title for details. On a touchscreen, tap the bell beside a task to snooze it. Expand **Snoozed** and tap the bell again to bring it back. Under **Recent files**, choose @ beside a file to attach it to your draft.

Press `Ctrl+Alt+B` (`⌘+Option+B` on Mac) to toggle the companion. With a tab focused, use Left and Right to switch tabs, then Tab to reach Close. Snoozing or restoring a task with the keyboard returns focus to **Live Threads**. When composing text in **Recent files**, press Esc to cancel the candidate and keep typing in the same search box. Your previous text stays in place. Press `Ctrl+K` (`⌘+K` on Mac) from the search box to open the command palette. Esc during composition keeps the palette open too. Once composition ends, press Esc once to close just the palette and continue your file search. Press Esc inside the companion or choose Close to return focus to the opener.

<span id="step-chat-history"></span>

## Resume your draft after reading history

Open the model button by the composer. Browse executors and pick a model. Reopen the menu to choose a supported reasoning effort. The selection applies from your next new message onward. Choose **Follow default** to clear it.

The button shows the topic choice. Check the turn receipt for the current reply. Open the list for choices available to your next message.

- **Refresh machine report** requests a new report from the target. **Refresh account models** reloads the account catalog. The picker updates when the result arrives.
- **Check again** reads existing records. Wait for an offline machine to reconnect. For sign-in or version issues, open **Accounts & Nodes**. For missing access, check the login and placement in the agent or lead settings, then return and check again.
- Press Esc to close the picker. Checking preserves the selection, draft, history and queued inputs. Choose **Follow default** only to clear a manual choice.

Try a simulated refresh in the Frontend lead’s chat in the offline demo.

Scroll up in the same chat after a change of executor, login or native context. Jumping to the latest message only scrolls. Your draft and delivery target stay in place.

During a handoff, the lead checks task progress and tool acknowledgments separately. A queued task with an unconfirmed acknowledgment is already on record. The previous lead may have missed the tool response. Open the original task to check its progress before submitting again.

Open **Chat history** by mouse or with Tab and Enter. Browse by date or search for a message and jump to it. Independent topics open read-only. Use **Back to current chat** to resume your draft. Refresh, Back and Forward preserve history navigation. **Earlier records** contains messages without a known topic.

If you started another topic just to switch executors, preview the old topic and its message count. Choose **Link to current topic** to include it in chronological order and make recent exchanges available during recovery. **Unlink topic** in the same preview removes the association. The original records remain intact. To start independently, choose **New chat** and confirm.

## Switch agents on a phone

Open navigation at the top left and tap an agent’s name. On short screens, scroll down past the last agent to reach the management links. Use the close button at the top, tap outside the drawer or press Esc to dismiss it.

Rotate your phone while creating a group or agent to continue editing the same draft. Esc closes the form first. If the sidebar is now visible, focus returns to the corresponding create button. If you started in the sidebar and switched to the phone layout, focus returns to the navigation button.

## Organize sidebar groups and agent icons

Create collapsible groups from the **Agents** header in the sidebar, or open any agent’s `...` menu to pin, move up/down, or move into a group. On desktop you can also drag agents within a group, across groups, or reorder groups directly. Deleting a group always asks for confirmation and safely returns its agents to Ungrouped without deleting any agent or data.

Click an agent’s avatar card under **General & Appearance** in Settings—or choose **Icon & color** from the sidebar `...` menu—to pick a curated minimal icon, a single emoji, or a 1–2 character monogram paired with 8 WCAG-verified OKLCH badge colors. Agent Settings shares the same left-navigation + single-column layout as **System** (adapting to a horizontally scrollable pill bar on phones), keeping unsaved drafts and dirty indicators intact as you move between sections. Groups, collapse state, custom order, and badge appearance persist on the host and stay in sync across desktop and phone.

Drop an agent on the insertion line to reorder it, or inside a highlighted group to move it there. Use the folder button beside **Agents** to create your first group.

## Repair a conversation login

If a saved login is unavailable at the current location, its name stays selected with a warning. In the agent’s **Execution & Models** section or the lead editor, choose an available login or **Restore inheritance**, then save.

## Read a long skill

Open **Skills** and select a skill. Scroll its text while keeping your place in the directory. Scroll sideways inside a wide table to see the remaining columns. If you switch to **Git sources** and back, the skill you selected stays open.

<span id="step-files"></span>

## Open the attachment again

In the same agent open Files, select the image or PDF and inspect the original. In chat type @ to pick a recent file. On a narrow screen return from the file tree to the document after selecting an entry.

[Approve the device](/tycho/en/how/remote-access/) · [Download v1.3.0](/tycho/en/notes/releases/)

![A conversation in the phone layout.](/tycho/screens/v1.3/en/mobile-chat.webp)

## Switch locations on a phone

In **Execution & Models**, choose the account and location in either order. **Follow subscription** lists each verified identity once per executor. Check the short suffix on identical names, or use **Pin a login** to stay on the original machine. If the target needs both steps, choose **Install and Authorize** once. After Tycho verifies the installation, you confirm sign-in yourself. A usable managed login needs no separate local sign-in.

On a phone, all seven sections appear at the top of agent settings. Open **Execution & Models** for the controller, or **Sub-Leads & Channels** to edit a lead. After you pin a login, check the original machine name below the account field when available. If the label starts with **Unavailable**, check the machine and location before choosing another login or restoring inheritance.

You can install and authorize while keeping account inheritance. The controller follows global settings. A lead uses the project controller’s account first. Check the source, subscription name and target machine before you proceed. Saving keeps inheritance in effect.
