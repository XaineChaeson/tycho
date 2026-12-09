---
title: 查找发行版本
description: 获取主机、节点与桌面安装包，并核对当前运行版本的变更。
---

从 GitHub Releases 选择一个明确的标签。发行页列出主机与节点压缩包、各平台安装脚本、桌面壳安装包和校验清单。桌面壳有自己的版本号，核对下载项的平台与架构后再安装。

## 核对正在使用的版本

在终端运行 `tycho version` 查看已安装版本，再用 `tycho status` 比较正在运行的服务。打开变更记录，按对应版本标题查看行为变化；升级前检查该版本的迁移与恢复说明。

[下载正式发行包](https://github.com/XaineChaeson/tycho/releases/tag/v1.3.0) · [按版本查看变更](https://github.com/XaineChaeson/tycho/blob/v1.3.0/CHANGELOG.md)

[Tycho v1.3.0 发布和校验清单](https://github.com/XaineChaeson/tycho/releases/tag/v1.3.0)

v1.3.0 可沿彩色括号泳道核对分支耗时、比较不同角色收到的上下文，以及撤销收件箱批处理。[追一轮执行](../../how/trace-run/)

[按日期查看原始设计笔记](/tycho/history/) · [订阅中文文档](/tycho/zh/feed.xml)
