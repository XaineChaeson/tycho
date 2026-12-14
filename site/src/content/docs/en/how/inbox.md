---
title: "Triage the inbox and undo a batch action"
description: "Use the inbox badge to find work that needs a person. Review an AI decision separately and look up settled decisions in History."
---

Use the inbox badge to find work that needs a person. Review an AI decision separately and look up settled decisions in History.

<span id="step-pending"></span>

## Answer a pending item

Open Needs you and inspect the request. Blocking questions, configuration proposals, and zero-secret action cards share the same card language across chat, Inbox, and Dispatch Slots: pick an option row or open **Other** on demand to enter a custom note, inspect a structured before → after diff before approving a configuration change, or complete a secret-bearing sign-in directly in your browser without exposing credentials to the agent. Detail actions stay pinned at the bottom of the inspector while you scroll long cards. Assign unclaimed messages to a named agent. Handle pending proposals and security cards at the end of chat. Each receipt appears as an expandable row among the messages in that topic, ordered by decision time. After starting a new topic, find earlier records in Inbox history or under handled proposals in Dispatch Slots.

L0 changes take effect immediately. Expand a summary to compare values and revert a reversible change. Review L1 and L2 diffs before approval. The card marks L2 changes as high risk. For a secure action, choose **Start action** and enter the details on that page. A completed card shows its receipt. After creating a pool or rotating a token or signing key, copy the secret from the box at the end of chat. Close the box to return the receipt to the timeline. After you leave or refresh, the receipt shows only the result.

Every action a card can offer is declared once in the configuration registry, so a Console route and an agent’s tool call reach the same implementation, the same schema and the same current value. A domain lead may propose only what its project allows. A raw credential or cloud key inside a proposal is refused rather than stored, and is sent to the card that takes it — a minted pool token or inbound signing key is shown once in a no-store answer and kept nowhere.

To delete an object, enter its displayed name exactly, including case and spaces. Start Claude, Codex, and machine sign-in from the card. WeChat and GitHub authorization opens in a new tab. Keep the card open and return to verify completion. If the server is still waiting, continue authorization and verify again before the ticket expires.

To add a dsh account, ask your agent in chat to open an account card. Start the card, name the account and choose **DeepSeek Official** or **Custom route**. For a custom gateway, enter its base URL, protocol and at least one model. Both tiers start with the first listed model. Enter the API key in the card, then choose **Create account**. You can reopen the account in **Accounts** to adjust the tiers and other route settings. When dispatching, choose the account and a node that can reach the gateway.

<span id="step-batch"></span>

## Select and undo

On desktop, use J/K to move and Enter to inspect. Press X to check an item or Shift-click to select a range. In **Handled by AI**, E marks the checked items as read. With nothing checked, E applies only to the current item. On mobile, check items and tap **Mark as read**. The toolbar stays below the queue and leaves the detail actions visible. When keyboard selection opens or grows the bar, the queue scrolls minimally to keep the focused checkbox, focus ring, and row visible without moving items that are already in view.

Read status syncs across devices. Choose **Undo** within five seconds and continue as soon as the list returns. Pressing E again during a save won’t mark the next item. If some decisions have changed, the notice shows how many were restored. If a refresh fails or stops, the previous list stays visible. **Retry** only reloads data. If the overview stops while approvals are still loading, Retry leaves the approval request running. Wait for the loading message to clear. Check the selection before pressing E again. You can keep reviewing refreshed approvals while the overview loads.

Snooze applies only in this browser. Check the exact list in the dialog before confirming a batch of receipts.

## Check an uncertain notification

Look for the notification in the original chat. For a long message, check the last part too. Choose **Confirm received** if it arrived. Use **Force resend** and confirm only if the entire message is missing. If only part arrived or you are unsure, leave it open. A resend can duplicate content.

<span id="step-history"></span>

## Find a prior decision

Each Inbox tab opens at the top of its queue. Search the queue or History by type, agent, or keyword (the search box placeholder stays legible at AA contrast in both light and dark themes while remaining distinct from typed text). Select a security card to read its receipt directly in the detail pane or phone drawer. For a recent AI decision open the recorded conclusion and correct it if needed. Verify the remaining badge reflects only pending owner actions.

[Inspect a delivery](/tycho/en/how/trace-run/) · [Quiet hours](/tycho/en/how/operate-host/)

![Pending exceptions, AI decisions and history.](/tycho/screens/v1.3/en/inbox.webp)
