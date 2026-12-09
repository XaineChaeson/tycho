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

[处理例外](/tycho/zh/how/inbox/) · [排障](/tycho/zh/how/diagnose/) · [核对发布附件](/tycho/zh/notes/releases/)

![系统分区与通知偏好。](/tycho/screens/v1.3/zh/system.webp)
