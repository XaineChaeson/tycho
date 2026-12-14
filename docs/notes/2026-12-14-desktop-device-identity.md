# 桌面端自动设备身份、Windows 应用内执行与逐消息「本机」来源

普通 Windows 用户只想装一个 Tycho 桌面端就能打开控制台、按需开启本机执行，并在对话里直接说「在本机跑一下测试」。过去的方案有两处硬缺口：第一，接入本地执行需要自己装 Node 24、跑安装脚本、开终端执行 `tycho node join` 再切去网页设置页输六位码；第二，服务端只知道消息来自「控制台会话」，不知道具体是哪台电脑发的——两台电脑在同一个话题里交替说「本机」时无法分辨，也不能保证浏览器或未授权设备不误落到 Host 或默认机器。

## 为什么不用主机名、Cookie 或第二套机器表

我们把「安装身份」「会话绑定」「节点机器」「项目授权」和「消息来源」拆开，不增加账本表结构（仍停留在 v71，可直接回退），也不建第二套机器清单：

1. **三方零密文绑定（`service/desktop-devices.ts`、`desktop/src-tauri/src/device.rs`）**：原生桌面进程按「操作系统用户 × 主机 Origin」在 `~/.tycho/desktop-devices/` 持久生成 `install_id` 与 256 位 `install_secret`（Windows 调 CNG `BCryptGenRandom`，Unix 读 `/dev/urandom`）。登录后 WebView 只向 Host 申请一次性 60 秒 `ticket` 并经白名单 `tycho-desktop://bind` 交由原生进程直连 `/api/desktop/bind/complete`。`install_secret`、`join_secret` 与 `node_token` 全程不进入 WebView JS 或日志；绑定后默认**仅控制台**，不创建机器、不扩展任何项目或目录权限。
2. **Windows 应用内私有运行时（`desktop/src-tauri/src/node_runtime.rs`）**：用户显式点击「允许本机执行」后，桌面端全程在 `CREATE_NO_WINDOW` 下检查私有 Node 24（缺失时对照官方 `SHASUMS256.txt` 校验并经 `System32\tar.exe` 仅解包私有 `node.exe`）与经 SHA-256 校验的 Tycho 发布包，以 `TYCHO_NO_MODIFY_PATH=1` 调用 `install-self` 安装到 `%USERPROFILE%\.tycho\app`。随后复用既有 `/api/node/join` 六位码放行并在弹窗中原地确认（或凭本地活 `node_token` 原地复用已有节点，零重复机器）。
3. **逐消息固化与派发前强核验（`service/message-origin.ts`、`service/dispatcher.ts`）**：收件事务把已验证来源快照写入 `change.detail_json`（`message.receive` / `input.add` / `task.continue` / `task.rework`），后续消息不覆盖旧消息。总控、分管、热改向、恢复重建、Worker `context.json`/`followup.md` 及 SSE 实时帧各自按实时账本与在线态解析。显式 `@machine` / `machine_id` 始终优先；非就绪来源（仅控制台、未授权项目、离线、原登记失效、浏览器、IM、历史、触发器）一律禁止回退到 Host、默认机器或同名替换机。任务显式指定 `machine_uid` 时落盘 `task.machine_pin`，派发前复验 `machine.uid` 仍活跃且在项目范围内。

## 同机回环对照与负对照

在同机隔离临时 SQLite 账本与真实 HTTP 服务上（macOS arm64，Node 24.22.3，5 组配对样本，不含外网下载耗时），对比「旧手工 CLI + 浏览器会话」与「新桌面端自动绑定 + 应用内启用 + 逐消息来源」：

| 指标 | 旧手工 CLI + 浏览器基线 | 新桌面端应用内路径 | 变化 |
| --- | ---: | ---: | --- |
| 人工操作步骤（含终端/全局 Node/切页放行/澄清目标） | 7 步 | 2 步 | -71.4% |
| 单轮控制面 HTTP 请求 | 7 次 | 10 次 | +3 次（绑定/票据/关联） |
| 首次反馈延迟 p50 / p95（本地回环） | 0.99 / 2.55 ms | 1.43 / 2.31 ms | +0.44 ms（p50） |
| 端到端就绪延迟 p50 / p95（本地回环） | 2.99 / 8.40 ms | 4.25 / 6.26 ms | +1.26 ms（p50） |
| 「本机」服务端自动核验率 | 0/5（0%） | 5/5（100%） | +100% |
| 「本机」歧义/需追问次数 | 5/5 | 0/5 | -100% |
| 失败次数 | 0 | 0 | 持平 |

全部 7 项负对照均按预期收口：重放一次性绑定票据返回 `401`；伪造 `install_secret` 返回 `403`；浏览器伪造 `X-Tycho-Device-Id` 与请求体 `sender_origin` 仍按 `browser` 落账；拒绝六位放行后仅控制台聊天返回 `201` 正常继续；未授权项目返回 `console_only` / `unauthorized_project` 且不扩权；原机器删除并出现同名新机后派发前拒绝落到接替机。

## 真实 Windows CI 与跨端验证边界

- **真实 Windows CI（GitHub Actions `windows-latest`）**：新增 `desktop-windows` 作业，在真实 Windows 上运行 `cargo test`（覆盖 `BCryptGenRandom`、`System32\tar.exe`、`CREATE_NO_WINDOW`、`reg.exe MachineGuid` 及本地回环私有 Node 24 + Tycho 发布包无 PATH 冷安装集成测试）、`cargo build --release` 产出桌面二进制，并运行 Node 24 `desktop-device-binding.test.ts` 与 `message-origin-routing.test.ts`。
- **真实浏览器与模拟边界**：本地 macOS 机器无 `rustc` 与真实 Windows WebView2 图形会话，因此真实浏览器 E2E（`console/e2e/desktop-device-origin.spec.ts`）与 `390×844` / `1440×900` / `1920×1080` 亮暗色 `ui-visual-gate` 巡检在 Microsoft Edge + 真实隔离 Host 上通过注入与 Rust 等价的受限 WebView 桥接钩子完成。

## 复测与回退

运行 `npm test -- tests/desktop-device-binding.test.ts tests/message-origin-routing.test.ts`、`npm run test:console` 与 `cd console && npx playwright test e2e/desktop-device-origin.spec.ts` 可复现全部契约与浏览器路径。全部新数据存储在既有 v71 的 `setting` 与 `change.detail_json` 中，无 DDL 迁移；回退 Host 程序无需迁移账本，新桌面端连接旧 Host 遇 `404` 时自动保持兼容的仅控制台模式。
