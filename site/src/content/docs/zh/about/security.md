---
title: 安全与私下披露
description: 了解原生执行器的权限边界，以及怎样向维护者私下报告安全问题。
---

<span id="step-trust"></span>

Tycho 主机保存账本并安排工作，节点上的原生执行器使用其操作系统账号允许的权限。用日常普通账号启动主机与节点。需要单独限制访问的项目，使用独立系统账号、容器、虚拟机或专用机器。

<span id="step-report"></span>

## 私下联系维护者

在 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 提交报告。写明受影响的组件、操作系统与 Tycho 版本，并提供能说明现象的最小步骤。附日志前移除凭据、私有仓库路径和个人地址。

[私下提交报告](https://github.com/XaineChaeson/tycho/security/advisories/new) · [支持版本与完整安全政策（英文）](https://github.com/XaineChaeson/tycho/blob/v1.3.0/SECURITY.md)

[Tycho v1.3.0 发布和校验清单](https://github.com/XaineChaeson/tycho/releases/tag/v1.3.0)
