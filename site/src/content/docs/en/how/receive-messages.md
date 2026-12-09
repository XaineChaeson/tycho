---
title: "Receive requests from WeCom, WeChat or a webhook"
description: "Choose the source your team already uses. Bind a test conversation to a project, send one message and verify both the project record and the reply."
---

Choose the source your team already uses. Bind a test conversation to a project, send one message and verify both the project record and the reply.

<span id="step-wecom"></span>

## WeCom long connection

Create an API-mode bot with a persistent connection in WeCom. In System → Connections & channels enter its secret, recipient user ID and bot ID. Send a private message and choose a project. Verify the connected status and reply in that conversation. Group mentions can bind a group to its project.

<span id="step-weixin"></span>

## Personal WeChat

In the WeChat connection settings select Connect WeChat and scan the iLink QR code on the phone. In private chat send “我想换个项目”, choose the project number, then “固定当前项目”. Send one request and verify the conversation receives the delivery.

<span id="step-signed"></span>

## Signed inbound and bridges

Register an inbound source for the target project. Keep its signing secret in the sending service. Use the source’s connection details and the tycho-v1 protocol. The sender records the fire ID and polls for a public reply in the original topic. The Feishu bridge is a separate process; a custom bridge can use the same protocol.

[Message bridge contract](/tycho/en/reference/extensions/) · [Time and lifecycle triggers](/tycho/en/how/schedule/)
