# 5 分钟快速上手

照着本文做完，你会在本机装好 Tycho 主机，把本机接入为执行节点，创建第一个项目，并亲眼看到原生执行器跑完你的第一条任务。

> [!TIP]
> 不需要 `root` / 管理员权限，不需要 Docker，也不需要预装 Node.js（安装脚本会自动准备隔离的 Node 24 运行时）。

## 准备清单

| 条件 | 验证方式 |
| --- | --- |
| 至少已安装并登录 1 个原生执行器 CLI（任选其一） | `codex --version` / `claude --version` / `agy --version` / `dsh --version` 有输出且可正常对话 |
| 普通日常用户权限（**不要用 `root` 或管理员**） | `whoami` 为你的日常登录用户 |

> **不需要预先安装 Node.js**：本机没有 `Node >= 24.3.0` 时，安装脚本会自动下载一份只给 Tycho 使用的私有 Node 24 运行时，不影响系统环境。

---

## 第 1 步：安装 Tycho

**Linux / macOS：**

```bash
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
```

**Windows（PowerShell）：**

```powershell
irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex
```

<details>
<summary>离线安装或手动校验安装包</summary>

从 [GitHub Releases](https://github.com/XaineChaeson/tycho/releases) 下载对应版本的 `tycho.tar.gz`、`install.sh`（或 `install.ps1`）与 `SHA256SUMS`，核对校验值后运行：

```bash
# Linux / macOS
(
  set -eu
  for file in install.sh tycho.tar.gz; do
    line=$(awk -v file="$file" '$2 == file && length($1) == 64 {print; n++} END {if (n != 1) exit 1}' SHA256SUMS)
    printf '%s\n' "$line" | shasum -a 256 -c -
  done
  bash install.sh --from tycho.tar.gz
)
```

```powershell
# Windows (PowerShell)
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -LiteralPath SHA256SUMS
foreach ($file in 'install.ps1', 'tycho.tar.gz') {
    $pattern = '^([0-9a-fA-F]{64})  ' + [regex]::Escape($file) + '$'
    $rows = @($manifest | Where-Object { $_ -match $pattern })
    if ($rows.Count -ne 1) { throw "清单缺项或重名：$file" }
    $expected = [regex]::Match($rows[0], $pattern).Groups[1].Value
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
        throw "摘要不符：$file"
    }
}
powershell -ExecutionPolicy Bypass -File install.ps1 -From tycho.tar.gz
exit $LASTEXITCODE
```

</details>

**成功标志**：终端打印 `tycho <版本> 已装到 ~/.tycho/app`。新开一个终端运行 `tycho version`，输出对应版本号。

- 程序文件在 `~/.tycho/app`，数据（账本、密钥、日志）在 `~/.tycho/host`。两者分离，升级和卸载都不会动你的数据。

---

## 第 2 步：启动主机并打开控制台

```bash
tycho run --open
```

如果默认的 `8787` 端口已被占用，本次可临时指定其他端口：

```bash
tycho run --port 8788 --open
```

**成功标志**：
1. 终端输出 `服务已启动。`、控制台地址 `http://127.0.0.1:8787` 以及一条一次性登录链接。
2. 浏览器自动打开登录页，点击 **「进入」** 即可登录控制台（会话默认保持 30 天）。

> 前台运行的终端需要保持打开；需要长期后台运行与开机自启时，完成第 4 步后执行 `tycho service install`（见[生产运维手册](operations.md)）。

---

## 第 3 步：把本机接入为执行节点

打开**第二个终端**，执行：

```bash
tycho node join --to http://127.0.0.1:8787
```

（若第 2 步改了端口，把 `8787` 换成实际端口。）

**成功标志**：
1. 本机回环接入无需人工输码，终端打印 `已加入` 并开始持续轮询。
2. 回到控制台 **「机器」** 页，看到本机状态为 **「在线」**，并列出本机探测到的执行器（Claude / Codex / Gemini / dsh）。
3. 切到 **「账号」** 页，本机已登录的执行器会自动出现为单机本地登录，并显示继承的档位。要集中调整模型或推理强度，打开「设置 → 执行器默认档位」。

> 如果你使用 Codex 作为项目总控，可到 **「设置 › 负责人」** 选择刚出现的 Codex 登录并点击 **「重启负责人」**。

---

## 第 4 步：跑通你的第一条任务

1. 点击侧栏智能体旁的 **+**，填写名字。要创建日常助手，可填写「希望它长期怎样帮你」，例如「每天下午帮我安排休息，答复简短」。要派代码任务，再展开添加代码来源。以后在智能体设置的「职责与偏好」修改常驻说明。
2. 进入项目对话页。第一次可直接沿用标准档（`standard`），在输入框发送下列指令。
   > 请派一条验证任务，报告执行机器的操作系统版本和当前时间。
3. 在当前项目页切到 **「工作」** 标签页（或前往左侧 **「总览」** 页），点击新出现的任务卡片。

![智能体设置在同一页显示已保存的常驻说明、Wiki 修订和生效授权](../assets/assistant-preferences.png)

**成功标志**：打开任务后能看到执行机器、轮次和回执。交付后若停在「待验收」，打开报告核对结果，再按项目授权验收。

在对话、旁问、引用回复和决策答复框里，手机上按回车换行，点发送或提交按钮完成。外接键盘可按 Ctrl+Enter 或 ⌘+Enter。桌面上按 Shift+Enter 换行，按 Enter 发送。已完成或已放弃任务的旧决策卡可以在对话、收件箱和任务详情中查阅。

切换分管时，输入框留在原位，等当前对话确认可写后恢复使用。消息确认送达后可以马上继续输入。若发送超时或连接失败且送达未确认，草稿、附件和引用会回到原分管的输入框。先查看对话记录，再决定是否重试。

在项目对话里粘贴图片或上传附件后，即使没有发送，也会出现在右栏「文件 → 临时附件」。要留下验收截图，打开该分组，在截图旁点「固定为项目文件」。它会进入默认文件列表，原来的消息仍可打开同一张图。长期使用的资料也可以直接从项目文件抽屉上传。

下次派活时，输入 `/` 按名称选一个适用技能，或输入 `@task` 搜索并选中刚完成的任务，把它作为上下文引用。也可以用 `@` 引用项目文件、知识、Wiki 页面、机器或算力池。选中的条目会显示在输入框中，服务在发送时按当前项目核对可见性。

需要第二个执行器把关时，在新建任务设置中勾选「跨模型独立复核」，填写复核重点（`review_focus`），例如「逐项核对报告与原始日志的时间戳」。默认关闭，单机上的检查可以直接交给原生 Harness。

如果 Worker 从项目工作目录另开 Git worktree 提交 PR，请让它在回执的 `commit` 项填写 PR 头提交号。主工作目录停在旧 HEAD 时，复核仍按回执提交核对。需要交回文件时，把文件放到本轮 `artifacts/` 下，并在回执中填写相对路径，例如 `screenshots/figure-1.png`。复核清单保留这个路径和文件摘要。

---

## 接下来推荐做什么？

- **设为后台常驻服务**：运行 `tycho service install`（主机）与 `tycho node service install`（本机节点）→ 详见 [生产运维手册](operations.md)
- **装上桌面客户端或手机全屏 PWA**：下载 3 MB 桌面壳或在手机浏览器「添加到主屏幕」→ 详见 [多端客户端指南](../clients.md)
- **接入第二台机器 / 配置多账号池与额度调度**：→ 详见 [账号池、档位与执行机器](accounts-and-nodes.md)
- **接入 GitHub 领域 Wiki 与跨机技能**：→ 详见 [知识库、领域 Wiki、技能分发与 MCP](knowledge-and-skills.md)
- **在外网安全访问**：→ 详见 [远程访问与公网门牌](remote-access.md)
