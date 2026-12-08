# Tycho 客户端分发与使用指南

Tycho 采用 **「服务端统一承载 控制台 工作台 + 3.6 MB 原生薄壳 / 手机全屏 PWA」** 架构：打开默认 `/` 即直达 控制台（自适应 1–2 层侧栏智能体树、全局派发态势中心与算力控制面板），所有界面、工作流与功能升级均由 Tycho 服务端实时下发，客户端只需极少更新。

要为这次交办选派发方式，在智能体对话框点「派发意图」，选一个预设，也可单独选择偏好执行器。两项都选时，单独选的执行器优先。核对输入框里列出的条件后发送。若发送时提示预设已不存在，重新选择或移除该条件，再发送原问题。

在对话顶栏切换线程会保留当前分管。宽屏可用顶栏按钮开关伴随栏，拖动分隔线可调宽，双击恢复初始宽度。实时线程列出模型与机器；手机顶栏一击可查额度，上翻后流式更新会保留阅读位置。手机上点任务可打开全宽详情，关闭后回到原来的任务。


<p align="center">
  <img src="./assets/preview-clients.png" alt="控制台 在宽屏与移动端视口下的自适应布局" width="100%" />
</p>

> [!TIP]
> **一站式统一发布**：从 `v0.2.29` 起，GitHub 仓库右侧默认的 **[Latest Release](https://github.com/XaineChaeson/tycho/releases/latest)** 同时提供 **Tycho 主机 / 节点服务端包**（`tycho.tar.gz`、`install.sh`、`install.ps1`）以及 **Windows / macOS / Linux 全平台桌面薄壳安装包**（未改动桌面代码时自动经 SHA-256 校验携带最新桌面壳，不再拆分 `app-v*` 独立发布）。在控制台左上角点击版本号即可打开 **「版本与更新中心」** 查看主机、节点与桌面外壳状态或直达下载。

## 平台支持矩阵与直接下载

| 平台 | 推荐形态 | 直接下载（[GitHub Latest Release](https://github.com/XaineChaeson/tycho/releases/latest)） | 特点 |
| --- | --- | --- | --- |
| **Windows 10/11** | **Portable 单文件 `.exe`** 或 **NSIS 安装包** | `Tycho-*-windows-x64-portable.exe` · `Tycho-*-windows-x64-setup.exe` | Tauri v2 薄壳，复用系统 WebView2，支持系统托盘、单实例、`Alt+Shift+T` 全局呼出、一键自更新与后台告警通知 |
| **macOS (M 系列 / Intel)** | **Universal `.dmg`** | `Tycho-*-macos-universal.dmg` | 通用二进制，复用系统 WKWebView |
| **Linux (x64)** | **`.deb`** 或 **`.AppImage`** | `Tycho-*-linux-amd64.deb` · `Tycho-*-linux-x86_64.AppImage` | 复用系统 WebKitGTK；AppImage 免安装且支持一键替换更新 |
| **iOS / iPadOS** | **PWA（添加到主屏幕）** | Safari 打开你的 Tycho 控制台 | 全屏独立窗口、适配刘海/灵动岛安全区、免 App Store 审核、随服务端实时更新 |
| **Android** | **PWA（安装应用）** | Chrome / Edge 打开你的 Tycho 控制台 | 独立图标与全屏窗口、零安装包维护、随服务端实时更新 |

校验文件：[SHA256SUMS.txt](https://github.com/XaineChaeson/tycho/releases/latest/download/SHA256SUMS.txt)（同时包含服务端与桌面端全部产物摘要）

## 桌面端安装说明

### Windows
- **免安装便携版（推荐）**：下载 `Tycho-*-windows-x64-portable.exe`，放到任意目录双击即可运行。
- **安装包版**：下载 `Tycho-*-windows-x64-setup.exe`，自动创建开始菜单与桌面快捷方式。
- 点击「连接本机」默认连接主机默认端口 **`http://127.0.0.1:8787`**；配置保存在 `~/.tycho/desktop.json`（仅持久化服务器 Origin，不落盘一次性登录链接），更换或更新客户端可执行文件时服务器列表不会丢失。

### macOS

从同一个统一 `v*` 发布页下载 macOS 的 DMG 和 `SHA256SUMS.txt`，放在同一目录。在该目录运行下面的命令，确认下载的 DMG 文件名后显示 `OK`。

```bash
grep 'macos-universal\.dmg$' SHA256SUMS.txt | shasum -a 256 -c -
```

校验通过后，打开 DMG，将 `Tycho.app` 拖入「应用程序」，再从「应用程序」打开。若校验失败，请从对应发布页重新下载。如果 macOS 提示「已损坏」或「将损坏你的电脑」，请停止打开并向项目反馈版本和提示原文。

未经 Apple 公证的构建首次打开时，Gatekeeper 可能提示「Apple 无法验证“Tycho”是否包含……」或「无法验证开发者」。如果你信任已校验的版本，点「完成」，在 **系统设置 → 隐私与安全性** 中找到 Tycho，点 **「仍要打开」** 并确认。[Apple 官方说明](https://support.apple.com/zh-cn/102445)

遇到上述「无法验证」提示时，也可用终端移除 `Tycho.app` 的下载隔离标记，再打开应用。

```bash
xattr -dr com.apple.quarantine /Applications/Tycho.app
```

### Linux
- **AppImage（便携单文件）**：
  ```bash
  chmod +x Tycho-*-linux-x86_64.AppImage
  ./Tycho-*-linux-x86_64.AppImage
  ```
  使用应用内更新时，Tycho 会保留旧 AppImage，直到新版界面启动就绪。如果新版提前退出或超时，且文件仍是本次安装的版本，更新程序会恢复并启动旧版。
- **Debian / Ubuntu `.deb`**：
  ```bash
  sudo apt install ./Tycho-*-linux-amd64.deb
  ```

## 移动端（iOS / Android）安装为桌面应用（PWA）

移动端无需单独下载安装包，通过浏览器安装为独立 Web App（PWA）即可获得接近原生的全屏体验，且自动复用登录会话与 HTTPS/尾网连接：

### iOS / iPadOS（Safari）
1. 在 **Safari** 中打开你的 Tycho 控制台地址并完成登录。
2. 点击底部工具栏的 **「分享」** 按钮（方框向上箭头）。
3. 选择 **「添加到主屏幕」**，确认名称为 `Tycho` 后点击 **「添加」**。
4. 从主屏幕图标启动，即进入无浏览器地址栏的全屏独立模式（已自动适配顶部状态栏与底部横条安全区）。

### Android（Chrome / Edge）
1. 在 **Chrome** 或 **Edge** 中打开 Tycho 控制台地址并完成登录。
2. 点击浏览器地址栏或右上角菜单中的 **「安装应用」**（或 **「添加到主屏幕」**）。
3. 确认安装后即可在桌面与最近任务中作为独立应用启动。

> **说明**：内置的 Service Worker (`/sw.js`) 仅用于满足 PWA 安装规范，**不缓存** HTML、`/api/*` 接口或 SSE 事件流，保证任务状态永远实时且不会产生陈旧本地缓存。

## 维护者：统一主线发布（按需编译桌面外壳）

主机从统一发布读取桌面安装包，并继续通过同源 `/api/desktop/latest` 提供更新清单。

从 `v0.2.29` 起，服务端与桌面客户端统一经 `.github/workflows/server-release.yml` 在主线 `v0.2.x` 标签下发布，不再需要单独维护 `app-v*` 标签：

1. 若本次改动涉及 `desktop/` 原生代码，请按需递增 `desktop/src-tauri/tauri.conf.json` 与 `desktop/src-tauri/Cargo.toml` 中的外壳版本号；若未改动 `desktop/`，保持不变即可。
2. 推送主线标签 `v0.2.x`：
   ```bash
   git tag -a v0.2.29 -m "Tycho v0.2.29"
   git push origin main v0.2.29
   ```
3. CI 的 `plan` 作业会自动比对 `git rev-parse HEAD:desktop` 与上一版的 `desktop-manifest.json`：
   - **`desktop/` 有变化**：并行触发 Windows / macOS / Linux 三端 Tauri 编译与 `cargo test`，并将新桌面包随 `tycho.tar.gz` 一并发布进同一个 `v0.2.x` Latest Release。
   - **`desktop/` 无变化**：跳过耗时编译，直接从上一版下载全部 5 个桌面包并做严格 SHA-256 校验后原样附带进本次 `v0.2.x` Release；已有桌面端不会收到无意义的重复更新提示。
4. 如需仅试跑桌面编译而不发版，可在 **Actions → Desktop Release (Manual Dry-Run) → Run workflow** 中手动触发。
