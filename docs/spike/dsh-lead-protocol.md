# dsh 负责人协议实测

2026-12-12 在 macOS arm64 用已安装的 DeepSeek Harness `0.2.2-rc.5` 实测。四种 profile 都运行原版 CLI。模型端是回环地址上的替身网关，MCP 端只提供一个 echo 工具。CLI 使用临时目录和占位凭据。生产 Host、托管节点和现有账号未参与这次探测。

## 结果

| 入口 | 实测结果 | 对 Tycho 的影响 |
|---|---|---|
| `acp` 会话和档位 | 顺序提示带上前一轮的标记和 MCP 工具结果。关闭进程后，用相同目录及会话 ID 执行 `session/resume`，模型请求仍包含原标记。Worker 的 `agent-default-model` 档位补丁没有选中 ACP 的初始模型。显式调用 `session/set_config_option` 后，网关收到所选模型和 `high`，续接后沿用。 | 基本多轮成立。若接入，应独立核对 ACP 对模型和强度的确认。 |
| `acp` 取消和超时 | 网关接住请求并保持连接，同会话第二条提示被拒为 `-32602`。探测客户端到达自设时限后发送 `session/cancel`，收到 `cancelled`，网关确认原连接关闭，下一条提示成功。 | 同一会话可串行收发及取消。回合内插话仍不声明支持。 |
| `acp` 工具 | 网关看到空用户配置下的 28 个工具，包括 `write`、`bash` 和探测 MCP 的 echo。echo 确实被调用且结果回到下一次模型请求。初始化和创建会话的应答都没报告工具清单。 | MCP 能接通。默认配置未满足只给规定工具的条件。旧的逐插件停用实测只验证过当时的配置，不能证明别的 profile 或档位同样成立。 |
| `acp` 故障 | 网关用同一条消息分别返回 HTTP 401、402 和 429，CLI 对三次提示都给出 `-32603` 与同一条错误文字，没有 `data`。 | 无法依靠该回执区分需要重登、硬额度耗尽和临时限流。也不能依据这条错误认定模型请求未执行任何工作、自动接续到另一个账号。 |
| `sdk` 和 `sdk-minimal` | 两个 profile 均确认提示入队，网关收到在途请求。两者都把 `session/cancel` 拒为未知方法，原模型连接保持打开。结束进程仍可收尾。 | 入队确认只证明收到提示，协议缺少可单独取消这一轮的入口。整进程关闭加会话恢复是另一条路径，其副作用和恢复语义仍需单独验证。 |
| `headless` | 用 Tycho 的 Worker 启动和续接参数分别成功完成一轮和续接一轮。相同三组 HTTP 故障在 `final.reason.error` 均带有原生状态和不同的 `AUTH`、`QUOTA`、`RATE_LIMIT`；现有 Worker 分别读取为鉴权、额度和普通失败。 | 现有 Worker 接口保有区分故障所需的事实。headless 是每次提示启动一次，不是常驻负责人协议。 |

结论是保留 dsh 的 Worker 资格。总控和分管继续共用原有资格入口。本次没有在线上切换总控，也没有验证真实账号用完额度或在独立 Host 和托管 Mac 上运行 dsh 负责人。配额故障是受控注入，表中记录的是已安装 CLI 对这些响应的实际行为。

## 按轮启动 headless 的补充实测

同一台 macOS arm64 上，桌面内置 CLI 和在临时目录安装的官方 npm 包 `@deepseek-ai/dsh@0.2.2-rc.5` 得到一致结果。探测复用 Worker 的启动、续接和结果读取，stdio MCP 使用 Tycho 的工具代理。模型网关走回环，模拟 Host 只向临时文件登记操作。

- 正常挂载时工具结果能回到模型。配置 `failOnStartupError: true` 后，MCP 程序缺失与工具目录返回 403 两组仍各发出一次零工具模型请求，退出码为 0，终态为 `completed`。负责人启动前仍需核实必需工具和实际权限。 [同版本启动规则](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/boot/app-boot/README.md)
- 同会话的并发续接被原生写锁拒绝。工具操作提交后再中止，操作记录依然存在。SIGTERM 可退出 0 且缺少 `final`，SIGKILL 后的原生历史可显示工具结果未知。续接前需核对旧进程已退出，并向 Host 核对当轮已提交的操作。 [同版本 headless 接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/bundle/headless/README.md)
- 首个模型请求就失败和工具提交后再失败均可得到 `QUOTA`，现有 Worker 读取器两次均未给出 `beforeWork`。负责人的自动额度接续仍需要 Host 核实当轮没有副作用。

## 复现

从 Tycho 仓库根目录运行。可将参数替换为另一台 Mac 上已安装的 CLI 路径。

```sh
node docs/spike/dsh-lead-probe.mjs '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
node docs/spike/dsh-headless-probe.mjs '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
```

第二条命令也可传入临时目录中安装的同版官方 npm CLI。记录保留协议结果、工具名、历史标记和脱敏错误。 [ACP、SDK 和 Worker 实录](../../tests/fixtures/dsh/0.2.2-rc.5-macos/lead-protocol.json) · [按轮 headless 实录摘录](../../tests/fixtures/dsh/0.2.2-rc.5-macos/headless-protocol.json)

CLI 源码核对使用同一版本标签。 [ACP 回合结算](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/acp/acp/src/session.ts) · [SDK 协议类型](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/sdk/protocol/src/types.ts)

## 官方 0.3.0-rc.2 的 stdio 对照

2026-12-15，macOS arm64、Node 24.22.3。未改官方 npm 程序，在禁网沙箱内以独立临时目录启动。ACP 和 MCP 使用真实进程管道，Fetch 在内存中返回合成响应，仅允许无业务权限的 echo。托管桥在 initialize 后拒绝，未建会话。以下为独立客户端结果。

- 缺命令、初次列举被拒和恢复时列举被拒都在模型请求前停止。仅挂 echo、空表、再加一项和无 MCP 的侧问，首个请求分别携带 24、23、25 和 23 个工具。恢复、重连及提示前通知换表后都能看到替换项。重新列举失败时仍见旧表。
- 工具前后注入同一 402，两个错误对象字节相同。两种接口的 401、402、429 均为 -32603 且无 data。调用事件可证实已有活动。缺事件、取消或错误文字都无法证明没有副作用。
- 有无 MCP 专用编号都只收到相同的 completed 状态。工具拒绝或回包前断开仍可收到 end_turn。需要原生提供精确工具范围、结构化失败与活动证据、独立收讫通道。生产资格保持关闭。

运行 `npm test -- tests/dsh-stdio.test.ts tests/dsh-router-protocol.test.ts tests/dsh-lead-route.test.ts`。实录节选来自 `tests/fixtures/dsh/0.3.0-rc.2-macos/stdio.json`。越过握手的桥测试使用明确声明能力的替身。它只能复核本地映射和拒绝规则。
