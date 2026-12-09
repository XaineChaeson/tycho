---
title: "Extension contracts"
description: "Pick the interface that owns your integration. Use a test source, sample login or disposable node when verifying the contract."
---

Pick the interface that owns your integration. Use a test source, sample login or disposable node when verifying the contract.

<span id="step-bridge"></span>

## Message bridge and signed inbound

A bridge sends a signed POST to `/inbound/<sourceId>`. Use the timestamp, event ID, project and raw request bytes in the versioned protocol linked below. Record the accepted fire ID. Poll GET `/inbound/<sourceId>/result/<fireId>` with the source signature. Only a reply explicitly published to that source can be returned to its topic.

<span id="step-quota"></span>

## Quota probes

Place an executor-named script in ~/.tycho/quota-probes/. It reads JSON on stdin and writes one JSON result on stdout, with mode merge or replace and a windows array. For a percentage window used is a fraction from 0 to 1. Keep provider credentials on the machine.

<span id="step-updater"></span>

## Executor updaters

A machine-local ~/.tycho/executor-updaters.json can specify argv, optional env and timeoutMs for an executor, or disabled to decline remote updates. Arguments are passed directly to the executable. Re-probe the installed version after an update.

[Connect a channel](/tycho/en/how/receive-messages/) · [Distribute a skill](/tycho/en/how/share-knowledge/)

[tycho-v1](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/guide/extensibility.md) · [Quota probe JSON](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/quota-plugins.md) · [executor-updaters.json](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/executor-updaters.md)

<span id="step-themes"></span>

## Theme packages

Place a compatible theme JSON file in the host data directory’s themes folder and select it in the console. Machine skills use the Skills catalog and their own scope.
