---
title: "维护主机、备份与恢复"
description: "升级前核对三件事：主机能正常启停，备份完整，恢复后能逐项清点未完成的工作。"
---

升级前核对三件事：主机能正常启停，备份完整，恢复后能逐项清点未完成的工作。

<span id="step-system"></span>

## 找到系统设置

可在「系统」搜索，也可进入概览、连接与渠道、设备与安全、通知、更新与备份、高级参数六个分区。主机用 `tycho service install` 安装自启服务，用 `tycho status` 核对。Linux 用户服务需在注销后运行时启用 linger。

<span id="step-quiet"></span>

## 设置夜间免打扰

在通知页选择起止和 UTC 偏移，例如 23:00 至次日 08:00。查看普通与紧急通知的示例。仅当事件本身紧急且策略允许例外，才会在免打扰时立即推送。

<span id="step-backup"></span>

## 保存一份完整备份

在更新与备份核对最近一次成功时间和位置。复制当天整个目录，包括 ledger.db、backup.json、snapshot-objects 和 Wiki bundle。凭据单独安全保管。用隔离数据目录试恢复。

<span id="step-restore"></span>

## 恢复并清点

用 `tycho stop` 停主机，运行 `tycho restore --from <备份目录>`，再 `tycho service start`。对象或 bundle 校验失败时补齐同一份备份。重启后逐项核实，选择继续或放弃，清点无误才恢复派发。

<span id="step-upgrade"></span>

## 留好回退点再升级

在系统更新前核对发布说明和升级前备份。重启后检查 `tycho version`、服务状态及一条既有线程。旧账本按对应版本迁移；回退跨 schema 升级时需恢复匹配的旧账本。

## 聊天途中用完额度

项目总控和分管在 Host 或托管机器上都按当前作用域的账号设置运行。要允许接续，负责人使用继承的登录，并在项目允许的登录中为对应档位启用有独立额度的 P1 或 P2 候补。机器登录限原机，执行器须支持负责人。确认共用订阅和线路的两个登录共享额度。显式固定登录的负责人等待该登录恢复。

执行器明确报告额度耗尽时，Tycho 记下实际登录的冷却。若本轮尚未调用工具、提交操作或留下送达不明的插话，原消息可以在同一聊天换登录接续一次。聊天记录、附件引用和本轮原文保留，新账号用账本恢复材料新开原生会话。原生会话 ID、未入账的模型上下文和临时进程状态无法跨账号迁移。

本轮已行动或缺少安全重试证据时，在原聊天核对轨迹和已提交操作，再决定是否手动重试。没有合适候补时，检查项目登录授权、档位、执行器和机器状态。Gemini 报告指定模型额度用尽并给出重置等待时间时，可触发接续。仅有 429、每分钟请求过多或服务暂满时，保留原登录。机器托管请先更新 Host，再让节点跟版；旧节点没有本轮原生工具活动证据时，Host 保留输入待核实。


[处理例外](/tycho/zh/how/inbox/) · [排障](/tycho/zh/how/diagnose/) · [核对发布附件](/tycho/zh/notes/releases/)

![系统分区与通知偏好。](/tycho/screens/v1.3/zh/system.webp)

## 授权发布与生产升级

在受信任部署机的 Tycho 源码检出中，以管理目标 Host 的系统用户运行下面的命令。填入一次授权的版本、完整主线提交、操作范围和目标。仅发布可在固定发布机运行。

```sh
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish --target github
# 发布并升级本机指定的 Host
node scripts/promote-release.ts --version "$VERSION" --commit "$SHA" --scope publish-deploy --target "$ABSOLUTE_HOST_DATA"
```

目标须是已由服务管理器托管的 Host 的真实绝对数据目录。账本版本前进还须在同一次授权加上 `--allow-ledger-migration`。部署机使用已有 GitHub CLI 登录，需能读取 Actions、派发 Server Release 和写入发行版。地址、数据路径和 Host 登录凭据只留在部署机。

程序等待指定主线提交的 CI、Docs Pages 通过，在 Server Release 构建候选包，用上一稳定版和全新安装验证它。它核验桌面资产，将相同字节发布到正式下载地址，再下载复核 SHA-256。部署前验证备份，安装器排空、换版并观察健康，最后核对历史项目、任务、消息和运行回执。终端 JSON 和数据目录下的 `host-updates/promotion/` 记录这次上线。跟版中的托管节点暂停接新任务，旧任务继续报告；节点报出目标版本后恢复派发。离线、手动跟版及失败节点在结果中单列。

中断后在同一操作机、同一用户下重跑原命令。保留 `~/.tycho-release/`（冻结资产和发布检查点）及 Host 的尝试记录。仅当冻结运行的检查失败且原因已排除时，在该运行重跑失败作业。已回退、同名资产冲突或安装意图缺少对应结果时，按具体错误核对 Host 的 `release.json` 和安装锁。已通过的发布可再用同一候选授权部署。
