---
title: Contribute to Tycho
description: Prepare a change, find its tests and open a pull request.
---

Use the repository's contributing guide to install the development dependencies. The root project contains the server and CLI. The console has its own frontend project. For a documentation change, identify the entry point readers actually use and check both languages.

Linux backup rotation tests require Python 3 and full Git history. CI checks open files in separate loopback and PID namespaces and restores a synthetic copy with the original v1.7.0 program from the local checkout. Missing source fails the check. Tests never fetch it over the network.

<span id="step-prepare"></span>

## Prepare a pull request

Start a bug fix with a failing test that reproduces it. Update the relevant user instructions in the same pull request when behavior changes. Run the corresponding tests, type checks and documentation checks. In the pull request, describe what you verified and how someone else can repeat it.

```sh
npm test
npm run typecheck
npm run docs:check
```

[Development setup and complete checklist](https://github.com/XaineChaeson/tycho/blob/v1.3.0/CONTRIBUTING.md) · [Repository maintenance conventions (Chinese)](https://github.com/XaineChaeson/tycho/blob/v1.3.0/AGENTS.md)

[Tycho v1.3.0 release and checksums](https://github.com/XaineChaeson/tycho/releases/tag/v1.3.0)
