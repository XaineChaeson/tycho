---
title: Run your first thread
description: Start Tycho locally, ask your agent to write a note in chat, then delegate a machine check to a native executor.
---

You will finish with two things you can open again: a project file written in chat and a machine report returned by a thread. Use a Mac, Windows or Linux machine that can stay on, with your usual non-administrator account. Install and sign in to a native executor that can act as a lead, such as Claude Code or Codex. Check that you can start a conversation with it in your terminal.

<span id="step-host"></span>

## Start the host

On macOS or Linux, run the release installer in a terminal.

```sh
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
```

On Windows, use PowerShell.

```powershell
irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex
```

Open a fresh terminal after installation. Check the version and start the console.

```sh
tycho version
tycho run --open
```

Complete sign-in in the browser. Keep that terminal running. Open a second terminal and connect this machine as a worker node.

```sh
tycho node join --to http://127.0.0.1:8787
```

In **Accounts & Nodes → Machines & Pools**, confirm the machine is online and the executor is ready. If the lead is stopped, select a signed-in account with lead support in the system's lead settings and restart the lead. Create an agent from the sidebar and give it a name. If you bind a working directory, use an empty one reserved for this exercise.

<span id="step-file"></span>

## Ask for a file in chat

Open your agent's **Chat** tab and send this request.

> Write today's goal, “Run my first machine check,” to the project file first-note.md. Do this directly in chat and tell me the filename.

When the agent replies, open **Files** in the same agent. Read `first-note.md` and check the goal. You can also ask the agent to set a reminder. Open **Schedule** to confirm its next firing time and time zone.

<span id="step-thread"></span>

## Delegate a thread

Return to the same conversation and ask for work that needs the executor on your machine.

> Delegate a thread to check the operating system name and current time on my machine. Return both observed values in the receipt.

Open **Threads** and select the check. Find the task in the dispatch graph, then select its run in the swimlane timeline to inspect the machine, executor and start time. Open the returned report and compare the two values with your machine. If the task is waiting for acceptance, review the report and confirm it.

Close the browser tab while keeping the host and node processes running. Use `tycho open` to return to the console and find the report in the same thread. Your earlier note is in the agent's **Files** tab.

[Create a personal assistant](../personal-assistant/) · [Trace a run](../../how/trace-run/)
