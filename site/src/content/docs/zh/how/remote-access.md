---
title: "从外网接入并放行设备"
description: "先用一台可信浏览器配置公网来源，再放行新设备。对内管理监听保留在回环地址。"
---

先用一台可信浏览器配置公网来源，再放行新设备。对内管理监听保留在回环地址。

<span id="step-bootstrap"></span>

## 从可信通道登录

在主机执行 `tycho open --print`。若是云主机，在自己的电脑保持以下 SSH 转发，把生成链接的来源换成 `http://127.0.0.1:18788`，保留登录片段并只在自己浏览器打开。保持已登录设备可用。

```sh
ssh -N -L 127.0.0.1:18788:127.0.0.1:8787 user@your-host
```

<span id="step-proxy"></span>

## 配置公网安全反代

在「系统 → 连接与渠道 → 远程接入」把 http.publicUrl 设为自己的 HTTPS 来源，把 http.reverseProxyPort 设为空闲端口，例如 8789。保存后运行 tycho stop、tycho service start，再用 tycho doctor 核对。由同机 Nginx 终止 TLS，转到 127.0.0.1:8789，覆盖 X-Forwarded-For 为来访地址，关闭代理缓冲以保留流式回复。

<span id="step-device"></span>

## 核对六位码，放行新设备

用新浏览器打开公网 HTTPS 地址。在已登录设备的「系统 → 设备与安全」找到对应申请，输入新浏览器显示的六位码放行。等待页进入控制台后即可使用。节点接入另有自己的申请。

<span id="step-gateway"></span>

## 内网与 SSH 门牌

私有组网应把监听与防火墙限于可信设备。主机在 NAT 后可用 SSH 门牌的专用 gateway.localPort。调整公网设置时保留可信的本机入口。

[查监听默认值](/tycho/zh/reference/settings/) · [连接手机或桌面端](/tycho/zh/how/clients/)

[NGINX / SSH · 完整部署配置](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/guide/remote-access.md)
