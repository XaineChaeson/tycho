---
title: "扩展接入协议"
description: "按接入对象选择接口，用测试来源、样例登录或临时节点先核对一次输入与输出。"
---

按接入对象选择接口，用测试来源、样例登录或临时节点先核对一次输入与输出。

<span id="step-bridge"></span>

## 消息桥与签名入站

桥接器向 `/inbound/<sourceId>` 发送签名 POST，按下方版本化协议处理时间戳、事件编号、项目和原始请求体。保存受理的触发编号，以来源签名向 GET `/inbound/<sourceId>/result/<fireId>` 回读。只有显式发布给原来源的公开答复可回到话题。

<span id="step-quota"></span>

## 本机额度探针

将按执行器命名的脚本放在 ~/.tycho/quota-probes/。它从 stdin 读 JSON，在 stdout 输出一份 JSON，含 merge 或 replace 模式和 windows 数组。百分比窗口的 used 取 0 到 1，供应商凭据留在机器。

<span id="step-updater"></span>

## 执行器更新器

机器上的 ~/.tycho/executor-updaters.json 可为执行器指定 argv、可选 env、timeoutMs，或用 disabled 禁止远程更新。参数直接传入可执行文件，更新后重新探测安装版本。

[接入渠道](/tycho/zh/how/receive-messages/) · [交付技能](/tycho/zh/how/share-knowledge/)

[tycho-v1](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/guide/extensibility.md) · [Quota probe JSON](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/quota-plugins.md) · [executor-updaters.json](https://github.com/XaineChaeson/tycho/blob/v1.3.0/docs/executor-updaters.md)

<span id="step-themes"></span>

## 主题包

将兼容的主题 JSON 放在主机数据目录的 themes 目录中，再从控制台选择主题。机器技能另从技能目录配置交付范围。
