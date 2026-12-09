---
title: 跑通第一轮
description: 在本机启动 Tycho，让同一个智能体直接写一份笔记，再把机器检查派给原生执行器。
---

这次你会拿到两样可以打开的东西：对话中写成的一份项目文件，以及派发线程交回的一份机器检查报告。准备一台能保持运行的 Mac、Windows 或 Linux 电脑，用日常登录的普通用户操作。先装好并登录一个能担任负责人的原生执行器，例如 Claude Code 或 Codex，在终端确认能正常对话。

<span id="step-host"></span>

## 启动本机主机

在 macOS 或 Linux 终端下载安装脚本。

```sh
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
```

Windows 使用 PowerShell。

```powershell
irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex
```

安装完成后打开新终端，查看版本并启动控制台。

```sh
tycho version
tycho run --open
```

在自动打开的登录页选择「进入」。保持这个终端运行，再开一个终端接入本机作为执行节点。

```sh
tycho node join --to http://127.0.0.1:8787
```

在「账号与机器」核对本机已在线、执行器已就绪。若负责人尚未运行，在系统的负责人设置中选取已登录且支持负责人的账号，重启负责人。打开侧栏的「新建智能体」，给它取个名字。若要绑定工作目录，请使用专门的空目录。

<span id="step-file"></span>

## 先请它直接写文件

进入智能体的「对话」，发送下面这句话。

> 请把今天的目标「跑通第一次机器检查」写进项目文件 first-note.md，然后告诉我文件名。这一步直接在对话中完成。

等智能体答复后，从同一智能体的「文件」打开 `first-note.md`，核对那行目标。以后也可以直接请它设一次提醒，再去「定时」检查下次触发时间和时区。

<span id="step-thread"></span>

## 再委派一条线程

回到刚才的对话，发一个需要在机器上实际执行的请求。

> 请派一条线程，在本机检查操作系统名称和当前时间，把两项实测结果写进回执。

打开该智能体的「线程」，选择这次检查。派发图显示任务的归属；切到泳道时间线，点开执行段可以确认本轮选用的机器、执行器和开始时间。收到回执后，打开报告核对操作系统和时间。若状态是待验收，由你阅读后确认。

可以关掉浏览器标签页，保持主机和节点进程运行。再次执行 `tycho open` 打开控制台，在同一条线程中找到这份报告。要找回刚才的笔记则进入同一智能体的「文件」。

[用两个问题建个人助手](../personal-assistant/) · [追一轮执行](../../how/trace-run/)
