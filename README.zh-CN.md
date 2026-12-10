# Tycho

Tycho 是自己托管的常驻智能体。在对话里请它写文件、记住偏好、定提醒。需要用机器做事时，同一个智能体可以把工作派成可续接的线程，由原生执行器执行，回来时有报告可查。

[跑通第一轮](https://xainechaeson.github.io/tycho/zh/tutorial/first-run/) · [打开离线控制台演示](https://xainechaeson.github.io/tycho/demo/?lang=zh) · [阅读使用文档](https://xainechaeson.github.io/tycho/zh/docs/) · [English](README.md)

![v1.3 派发图中选中的构建任务及其独立复核](site/public/screens/v1.3/zh/dispatch.webp)

## 快速上手

以平时使用的普通用户安装。macOS 或 Linux 在终端运行：

```sh
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
```

Windows 在 PowerShell 中运行：

```powershell
irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex
```

新开终端，先运行 `tycho version`，再用 `tycho run --open` 打开控制台。跟着[首轮教程](https://xainechaeson.github.io/tycho/zh/tutorial/first-run/)登录、接入节点、核对文件和回执。手机或桌面端要从外网连接，可按[远程放行指南](https://xainechaeson.github.io/tycho/zh/how/remote-access/)配置 HTTPS。

## 谁接着做

主机把来件、要求和结果记入 SQLite。项目负责人可以直接回答，也可以选可用的机器和登录派活，节点上的原生执行器负责执行。关闭浏览器后主机和节点继续工作。回来打开智能体的「线程」，可以核对某一轮的报告和独立复核结论。

| 决定 | 去哪里核对 |
| --- | --- |
| 优先使用指定执行器 | 传入 `prefer_executor`，先在本档 P1、P2 依次寻找可用且低于额度阈值的匹配登录。没有匹配时按原顺序派发，停用项始终排除。 |
| 调整项目机器与系统配置 | 请负责人检索可配置动作、提交结构化的「变更前 → 变更后」配置提案，或针对凭据与交互登录发起零密文操作卡。目录覆盖项目与分管（资料、派发槽位、负责人绑定、机器范围、登录、代码来源、授权、暂停/归档、文件）、知识（技能绑定、技能源、Wiki 知识库与授权）、渠道（触发器、群聊绑定、入站来源）与算力（账号与凭据轮换、算力池、按脱敏 `secretRef` 绑定的云线路、机器备注与目录命令、执行器更新、任务派发）；分管只能提议本项目允许的那部分。提案里出现密钥原文或明文云密钥会被拒绝并改走对应安全卡，改动权限模式一律 L2，交互类安全卡必须由服务端实查流程真的完成才允许结束——签发出来的算力池令牌或入站签名密钥只在一次 `no-store` 响应里出现，不落任何记录。在对话流或收件箱中核对并批准提案（移出最后一台机器会恢复“不限常驻机器”），生效后可展开摘要卡回滚。 |
| 选择预算 | 任务默认 `standard`，例行工作可选 `light`。 |
| 调整账号调度 | 在账号行直接改两档槽位和并发上限；多项策略可在「调度槽位」一起应用。 |
| 核实验收 | 跨执行器独立复核默认关闭。需要独立结论时，为对应修订或产物开启复核。 |
| 回读已验证的经验 | 在「记忆」查看接收者的启动上下文、沿引用读 Git Wiki 修订，或在并排预览抽屉里维护私有页。 |
| 处理待办与异常 | 在「收件箱」或对话流中用统一的触感决策卡与吸底操作栏回复阻塞问题，以紧凑只读摘要卡回看已决记录（清晰区分主人拒绝与系统自动失效的配置提案），在队列底部的独立操作栏内稍后提醒或批量确认收讫（不遮挡列表行），并单独抽查 AI 已代办项。 |
| 追问回复中的一段话 | 在对话中选中那段文字。点选区旁的「引用」即可带入草稿，点「临时追问」可单独提问。 |
| 查看未关闭派发与历史 | 打开派发页或智能体「线程」默认仅聚焦未关闭线程（派发图、泳道与列表三视图联动），顶栏提供「未关闭｜最近 48h｜全部」三段切换，零活跃时居中提示并支持一键查看最近已完成；根节点与多子父节点纵向居中对称扇出（短图在画布内纵横居中），8 项及以上子任务默认折成批次卡可原地展开，切换「全部」后可在列表底部继续翻页加载更早历史。 |
| 组织智能体与定制图标 | 在侧栏新建可折叠分组、拖拽或经 `...` 菜单调整分组与智能体顺序（解散分组不删智能体）；在智能体设置或侧栏菜单为每个智能体挑选极简图标、Emoji 或缩写与 8 色 OKLCH 徽标配色，配置持久化到主机并跨端同步。 |
| 追踪实时线程与多轮执行流 | 在对话右侧抽屉或线程页顶栏查看显式生命周期状态轨、锚定受阻原因条、当前归属、运行中实时脉搏、可点击切轮的返工/复核回路与交付锚点；多轮任务的实时执行流按「初始派发 / 续跑指令 / 拍板答复 / 复核返工」清晰分段，支持就地展开指令与按需加载历史步骤，并在流尾展示待下一轮接棒的排队输入。 |
| 缩放预览截图与交付图 | 点击对话附件图、Markdown 嵌图、文件台图片或任务交付实拍，均进入同一套共享缩放灯箱：手机端支持双指捏合（`1×–5×`）、双击 `1× ↔ 2.5×` 与带边界约束的单指拖移且不穿透底层滚动；桌面端同步支持滚轮、拖拽与 `+`/`-`/`0`/`Esc` 快捷键，悬浮控制条按钮热区 `≥ 40px`。 |

## 使用文档

[沿派发图查交付](https://xainechaeson.github.io/tycho/zh/how/trace-run/) · [账号与机器](https://xainechaeson.github.io/tycho/zh/how/connect-machine/) · [备份与恢复](https://xainechaeson.github.io/tycho/zh/how/operate-host/) · [命令和配置参考](https://xainechaeson.github.io/tycho/zh/reference/)

[发行版本](https://github.com/XaineChaeson/tycho/releases) · [安全披露](SECURITY.md) · [参与贡献](CONTRIBUTING.md) · [架构设计](docs/design/terminal-architecture.md) · [MIT 许可证](LICENSE)
