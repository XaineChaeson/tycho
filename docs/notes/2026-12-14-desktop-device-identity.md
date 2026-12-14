# 桌面端自动设备身份、Windows 应用内执行与逐消息「本机」来源

普通 Windows 用户只想装一个 Tycho 桌面端就能打开控制台、按需开启本机执行，并在对话里直接说「在本机跑一下测试」。过去的方案有两处硬缺口：第一，接入本地执行需要自己装 Node 24、跑安装脚本、开终端执行 `tycho node join` 再切去网页设置页输六位码；第二，服务端只知道消息来自「控制台会话」，不知道具体是哪台电脑发的——两台电脑在同一个话题里交替说「本机」时无法分辨，也不能保证浏览器或未授权设备不误落到 Host 或默认机器。

## 为什么不用主机名、Cookie 或第二套机器表

我们把「安装身份」「会话绑定」「节点机器」「项目授权」和「消息来源」拆开，基于[账本 v72](../design/ledger-v72.md) 原生结构落地（`desktop_client` 表与 `desktop_no_rebind` 触发器、`message.origin_json`、`input.origin_json`、`task.machine_uid`），不建第二套机器清单：

1. **三方零密文绑定、单向撤销与安全卡治理（`service/ledger-desktop-store.ts`、`service/desktop-devices.ts`、`service/http-desktop-device.ts`、`service/config-actions/cards-direct.ts`、`desktop/src-tauri/src/device.rs`）**：原生桌面进程按「操作系统用户 × 主机 Origin」在 `~/.tycho/desktop-devices/` 持久生成 `install_id` 与 256 位 `install_secret`（Windows 调 CNG `BCryptGenRandom` 并经 CurrentUser DPAPI + Origin 熵加密落盘，Unix 读 `/dev/urandom` 并设 `0600`）。首次绑定发送 `install_secret` 与 HMAC-SHA256 `proof`，后续重连与全部特权接口仅发 HMAC `proof`；绑定登记直接持久化在 v72 `desktop_client` 表（经 `ledger.desktopStore` 读写，无 200 条静默截断，重启一致，所有 `/api/desktop/*` 路由统一经 `desktopDeviceRoutes` 挂载），默认**仅控制台**，拒绝覆盖已绑其他安装的会话（`409 SESSION_ALREADY_BOUND`）、拒绝绑定算力池节点（`400 POOL_NODE_NOT_PERSONAL_DEVICE`）并对绑定接口限频（`429 RATE_LIMITED`）。远程撤销路由（`POST /api/desktop/devices/:id/revoke`）在 `service/config-route-manifest.ts` 归入 `manage_console_sessions` 安全卡治理（与「系统 → 设备与安全」共用同一单向原子撤销服务，控制台卡片 `SessionForm` 支持展示与单向撤销已绑定桌面端），永久置 `revoked_at`、吊销所有关联控制台会话（同步清除 `auth` 内存缓存、断开 SSE 与清理自撤销 Cookie）并作废绑定节点的 `token_hash`（`left_reason='revoked'`）；旧 `install_id` 由 SQLite `desktop_no_rebind` 触发器与应用层双重永拒复活（`403 DEVICE_REVOKED`），须在弹窗经 `tycho-desktop://reset-identity` 重置本机身份后作为新设备重配；并经 `ledger.desktopStore.listByMachineUid` 与 `desktopDevices.{listForMachineUid,revokeForMachineUid}` 向机器退役/替换流程（如 `#226`）提供联动复用钩子。
2. **Windows 应用内私有运行时与跨主机/CLI 物理隔离（`desktop/src-tauri/src/node_runtime.rs`）**：用户显式点击「允许本机执行」后，桌面端全程在 `CREATE_NO_WINDOW` 下检查私有 Node 24（缺失时对照官方 `SHASUMS256.txt` 校验并经 `System32\tar.exe` 仅解包私有 `node.exe`）与经 SHA-256 校验的 Tycho 发布包，以 `TYCHO_NO_MODIFY_PATH=1` 调用 `install-self` 安装到 `%USERPROFILE%\.tycho\app`。桌面端自有托管节点完全隔离在 `<baseDataDir>/desktop-nodes/<sha256(origin)>/`（持久化 `managed-node.json`），绝不覆写、删令牌或误停 `<baseDataDir>/nodes/*` 下的独立 CLI 节点或其他主机的节点；重试仅在明确 HTTP `401`/`403` 时清理自有托管 `token`，瞬时网络/5xx 失败与外部复用节点（`reuse_external: true`）绝不删令牌。
3. **逐消息固化、真派发硬执行（`create_task(run_on_origin)`）与当前桌面权限重验（`service/message-origin.ts`、`service/tools.ts`、`service/router-chat-recovery.ts`、`service/dispatcher.ts`）**：收件事务把已验证来源快照直接写入 v72 `message.origin_json` 与 `input.origin_json`（仅对 `origin_json IS NULL` 的历史旧行只读回退 `change.detail_json`，新行零旁路），消息正文原文不变，后续消息不覆盖旧消息。单轮混合多来源 Steer 回合由 `forwardedOriginOf` 显式标为 `mixed`（`machine_uid: undefined`）绝不串台；`create_task` 提供最小可选布尔参数 `run_on_origin`，在套用负责人默认机器/算力池**之前**只从受信任回合上下文 `ctx.messageId` / `ctx.messageIds` 核验当前 `desktop_client` 现行本机执行权限与项目授权（未授权返 `ORIGIN_MACHINE_NOT_AUTHORIZED`、混合/仅控制台/离线/已撤销或替换均零建单拒绝且绝不回退默认机或 Host；关闭某桌面本机执行后，其历史消息立即降级为 `console_only` 但不影响独立 CLI 节点显式派发）。任务按 v72 原生 `task.machine_uid` 与 `matchesTaskPin` 校验固定机，`ledger.createRun` 由 `dispatcher` 注入真实 `isMachineConnected` 不再硬编码在线；重启恢复历史回注经 `resolveOriginForProject` 按 `desktop_client` 与 `machine_uid` 实时重验，绝不照抄陈旧 `machine_name` 回退同名新机。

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

- **真实 Windows CI（GitHub Actions `windows-latest`）**：新增 `desktop-windows` 作业，在真实 Windows 上运行 `cargo test`（覆盖 `BCryptGenRandom`、`System32\tar.exe`、`CREATE_NO_WINDOW`、`reg.exe MachineGuid` 及本地回环私有 Node 24 + Tycho 发布包无 PATH 冷安装集成测试）、`cargo build --release` 产出桌面二进制，并运行 Node 24 `desktop-device-binding.test.ts`、`message-origin-routing.test.ts`、`desktop-origin-security-contracts.test.ts`、`origin-dispatch-governance.test.ts` 与 `migration-v72.test.ts`。
- **真实浏览器与模拟边界**：本地 macOS 机器无 `rustc` 与真实 Windows WebView2 图形会话，因此真实浏览器 E2E（`console/e2e/desktop-device-origin.spec.ts`、`console/e2e/config-parity.spec.ts`）与 `390×844` / `1440×900` / `1920×1080` 亮暗色 `ui-visual-gate` 巡检在 Microsoft Edge + 真实隔离 Host 上通过注入与 Rust 等价的受限 WebView 桥接钩子完成。

## 复测与回退

运行 `npm test -- tests/origin-dispatch-governance.test.ts tests/desktop-origin-security-contracts.test.ts tests/desktop-device-binding.test.ts tests/message-origin-routing.test.ts tests/migration-v72.test.ts`、`node tests/fixtures/contracts/verify-contracts.mjs`、`npm run test:console` 与 `cd console && npx playwright test e2e/desktop-device-origin.spec.ts e2e/config-parity.spec.ts` 可在纯回环隔离环境下复现全部契约、真派发链路、安全卡治理与浏览器路径。全部新数据落账 v72 原生表列（`desktop_client`、`message.origin_json`、`input.origin_json`、`task.machine_uid`）；从 v71 升级前请保留完整备份与 `ledger.before-v72.db`，回退到 v71 旧程序前须停服、另存新库并仅在独立空目录用匹配旧程序验证旧副本（禁止用旧程序直开 v72 库），新桌面端连接未升级的旧 Host 遇 `404` 时自动保持兼容的仅控制台模式。
