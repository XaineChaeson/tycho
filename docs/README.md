# Tycho 文档中心

- 想在自己电脑 90 秒跑通 → [5 分钟快速上手](guide/quickstart.md)
- 想部署在公网云服务器 24×7 串联多台电脑与手机 → [部署拓扑与公网云服务器](guide/remote-access.md)

[在线文档站](https://xainechaeson.github.io/tycho/docs/) 对应 v0.2.62（账本 v60）。任务默认 `standard`，例行工作可选 `light`；用 `/` 选技能，`@` 引用上下文。对代码或报告开启独立复核时，用 `review_focus` 指定重点。[退役 Role 的架构反思](notes/2026-12-03-role-retirement.md)记录了单机工作交回原生 Harness 的依据，以及哪些决定仍须由控制面核实。

在控制台打开「定时」可查看跨智能体的下次触发时间。进入「智能体 → 定时」可编辑规则、核对未来三次触发或立即唤醒预约任务。

在命令面板中搜索 `dispatch.presets` 可直接编辑派发预设。机器接入与额度核对见[账号池、档位与执行机器](guide/accounts-and-nodes.md)。

手机上可以直接打开高级系统参数，并从收件箱右上角选择智能体。[查看 360px 实机界面](assets/wave2b-03-mobile-360.png)

## 使用指南

| 文档 | 内容 |
| --- | --- |
| [5 分钟快速上手](guide/quickstart.md) | 安装、登录控制台、接入本机节点到跑通首条任务 |
| [部署拓扑与公网云服务器](guide/remote-access.md) | 公网 VPS + Nginx HTTPS、Tailscale、NAT 反向隧道（含 WSS `:443`） |
| [核心架构与安全边界](guide/architecture.md) | SQLite 账本、项目总控、主动外连节点与真实信任边界 |
| [账号池、档位与执行机器](guide/accounts-and-nodes.md) | 集中托管 vs 单机登录、轻量与标准档、P1/P2 路由派发、统一剩余额度与多机 CLI 升级 |
| [扩展与插件开发指南](guide/extensibility.md) | 自定义 IM 双向签名协议、HMAC Webhook、额度探针插件与主题包 |
| [IM 通道与事件触发器](guide/channels-and-triggers.md) | 企微、个人微信、飞书、Cron、内部生命周期事件与播报群 |
| [知识库、领域 Wiki、技能分发与 MCP](guide/knowledge-and-skills.md) | 按项目名浏览知识库，在「上下文」核对项目可用的 Wiki 和技能 |
| [多端客户端与手机 PWA](clients.md) | 3.6 MB Win/macOS/Linux 桌面薄壳与 iOS/Android 全屏 PWA |
| [生产运维手册](guide/operations.md) | 开机自启、自动备份与恢复、安全升级回退、双实例隔离 |

## 精确参考（源码自动生成）

| 文档 | 说明 |
| --- | --- |
| [CLI 命令参考](reference/cli.md) | 自动提取自 `cli/main.ts` 与 `node/cli.ts` |
| [全量配置项参考](reference/settings.md) | 自动提取自 `service/settings.ts` |
| [故障排查手册](reference/troubleshooting.md) | 按阶段分类的排错表与 `tycho doctor` |
| [本机额度探针插件规范](quota-plugins.md) | `~/.tycho/quota-probes/` 协议与样例 |
| [执行器自动升级器](executor-updaters.md) | 多机空闲升级原生 CLI 的机制 |

## 贡献与档案

- [贡献指南](../CONTRIBUTING.md) · [安全政策](../SECURITY.md) · [变更日志](../CHANGELOG.md)
- [维护者架构设计档案 (`docs/design/`)](design/terminal-architecture.md)

文档维护者可查阅[代码改动与必同步页面](../CONTRIBUTING.md#keep-the-website-and-readme-in-sync)，在本地复现 PR 的检查。
