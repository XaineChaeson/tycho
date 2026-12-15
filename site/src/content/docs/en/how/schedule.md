---
title: "Schedule work and verify its next wake-up"
description: "A rule delivers a message to an agent. The lead decides what to do when it receives it. You can check a future reminder before leaving your desk."
---

A rule delivers a message to an agent. The lead decides what to do when it receives it. You can check a future reminder before leaving your desk.

<span id="step-rule"></span>

## Create a reminder

Tell the agent “Remind me at 09:00 tomorrow to read the build report.” Give the time zone. Open the agent’s Schedule tab, inspect the enabled rule, recipient and next firing time. For a recurring duty choose a cron or interval rule and check the upcoming occurrences.

<span id="step-wake"></span>

## Revisit a continuing thread

Check the reason and local time in the chat companion. A task may still queue after waking. Resuming early clears the appointment. Check the thread for the current state. Find the appointment in the agent’s Schedule view. Check the task title and next wake-up; use the wake action when you intend to resume now. Global Schedule shows upcoming work across agents. After it fires, inspect the delivered message and the resulting thread or reply.

<span id="step-events"></span>

## Use a lifecycle event

For work tied to a task change, choose the event and target project in a trigger instead of guessing a clock time. Preview the match and check the recorded firing after the event. Disable the rule when the responsibility ends.

<span id="step-broadcast"></span>

## Announce a firing to a bound group chat

A trigger can also carry its message into the IM groups bound to the project. Turn on broadcast in the rule and pick the group bindings; with none picked the firing reaches every bound group. The same choice is available to an agent as `broadcast_groups` and `broadcast_group_ids` on `create_trigger` and `update_trigger`. Nothing is broadcast until the group binding exists, so bind the chat first.

[Message sources](/tycho/en/how/receive-messages/) · [Set quiet hours](/tycho/en/how/operate-host/)

![Scheduled rules and the next wake-up in the release console](/tycho/screens/v1.3/en/schedule.webp)
