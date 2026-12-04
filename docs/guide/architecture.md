# 核心架构与安全边界

在开始批量接入机器和账号之前，花 3 分钟理解 Tycho 的四个组成部分和真实信任边界，后面几乎不会踩坑。

<p align="center">
  <img src="../assets/diagram-architecture.png" alt="Tycho 系统架构图" width="100%" />
</p>

## 核心心智模型

从提交目标到读取回执，一项任务经过以下组件。

1. **主机（Host）**：运行 `tycho run` 的那台电脑，持有唯一的 **SQLite 账本（`ledger.db`）**、密钥目录（`secrets/`）、Web 控制台、HTTP/SSE 服务以及调度器。
2. **项目总控（Project Router）**：挂在主机上的对话大脑（每个项目独立上下文），负责听懂你的目标、查看上下文、选择机器、算力池与技能，并向你汇报需要决定的事项。
3. **执行节点（Worker Node）**：任何运行 `tycho node` 的机器（可以是主机自己，也可以是远程 Linux / Mac / Windows）。节点**主动外连**主机长轮询领活，主机绝不 SSH 反向连入节点。
4. **原生执行器（Executors）**：安装在执行节点上的 `Claude Code`、`Codex`、`Gemini (agy)`、`dsh`。Tycho 通过轻量适配器启动它们、采集结构化事件流并沉淀结果，**不重造 Agent 循环**。

项目负责人和每个分管分别处理自己的消息队列。分管可以托管在指定节点上，消息和上下文记录仍归主机。节点尚未领到回合时，主机会重新排队；节点可能已经开工时，主机会继续核实原回合。两种情况都只影响这个分管。具体操作见[托管机器未收到分管消息时](operations.md#托管机器未收到分管消息时)。

### 原生执行器能力契约（`ADAPTERS`）

所有跨执行器通用能力（例如是否可作负责人 `canRoute`、是否支持负责人回合内实时插入 `routerSteer`）都必须在 `adapters/` 的 `Adapter` 契约中为全部 4 个执行器显式声明，由核心编排层（`service/`、`node/`）统一读取，禁止硬编码执行器名称；`npm run check:arch` 与共享一致性测试在 CI 中对此做机械门禁。

同一份契约里还有**宿主配置隔离**（`ambient: AmbientPolicy`，唯一应用处是 `adapters/ambient.ts` 的 `applyAmbientEnv`）：执行器会从它运行的那台机器上拿走什么，以及 tycho 替它钉住什么。执行器每次启动——Worker 的一轮、主机的负责人、机器托管的负责人回合、临时追问——都只经这一处构造环境与参数，所以宿主交互式配置（Codex Desktop 写下的 `service_tier = "ultrafast"`、`~/.claude/settings.json` 导出的 `MAX_THINKING_TOKENS` 一类）不会悄悄进入无人值守的一轮。声明里有四样东西：中性速度/计费档参数（Codex 在档位 `-c` 之前写 `service_tier="default"`，档位里显式写的值后写胜出）、要按大小写不敏感剥离的宿主环境变量（Claude；机器自己的登录与代理线路变量保留）、隔离配置目录的开关（Gemini `--gemini-dir`）、以及一份诚实的 `pinned`（钉住了什么、还有什么照旧生效——dsh 钉不住就直说）。四个执行器各自的依据与残余面见[仓库维护约束详解](../design/maintenance-contracts.md#节点与执行器)。

| 执行器 | 负责人模式（`canRoute`） | 回合内实时插入（`routerSteer`） | 协议依据 / 不支持原因 |
| --- | --- | --- | --- |
| `codex` | 支持 | 支持 | `codex app-server` 原生 `turn/steer`（绑定 `expectedTurnId`） |
| `gemini`（`agy`） | 支持 | 支持（`>= 1.5.0`） | `agy acp --stdio` 并发 `session/prompt`（`Lease.Steer` / `Lease.Superseded` 接管活跃回合） |
| `claude` | 支持 | 不支持（显式声明） | `claude -p --input-format stream-json` 拒绝 `control_request` `steer`（返回 `unsupported_request`），回合内 `user` 帧仅入串行队列或触发 `interrupt` 抢占；未消费消息自动保留在收件箱并通过 `[收件箱排队]` 提示尽快结束本轮 |
| `dsh` | 未开启 | 不支持（显式声明） | 当前仅用于 Worker（`--profile headless` 单次退出）；实测 `--profile acp` 亦无 steer 方法且显式拒绝并发 `session/prompt` |

每个适配器还各自声明它怎么读自己执行器报的 token 用量，把它规范成同一种形状（`Usage`）；主机在用量产生的地方记一次——Worker 每轮在结算里记，总控每回合在结果行到达时记（含机器托管的分管回合，随终态状态报回后记一次，同一个机器回合只记一次），问额度那一次也记。「用量」页只查询和聚合，不另存汇总、不估算。各执行器的口径与记录点见[用量与额度](../design/usage.md)。

对于开轮合并批次或回合内已确认吸收的实时插入（`steer`）消息，服务端统一基于最新有效 `message.take` 与 `processing` / `processed` 状态（校验同项目、同段、同分管及主消息状态）派生 `turn_message_id`，通过 `/api/messages`、`/api/projects/:id/conversation` 与 SSE `message` 事件共享；退队、拒收或超时 `unverified` 消息返回 `null`。控制台保持入站消息与审批卡原位，将同一回合的回复与任务卡锚定在当前页最后一条已确认可见输入之后；主消息滑出分页窗口但从属消息仍在页内时，`/api/messages` 的 `changes` 一并附带该回合主消息的提交记录。

## 一项任务怎样通过验收

一次性交付用 `create_task`。同一职责有后续工作时，负责人可在 `create_task` 或 `update_task` 传 `pin_thread: true` 置顶线程。下一次用 `continue_task` 把要求追加到原任务，原生会话可用时接着做，每轮给一份简明回执。`ready` 和 `done` 都能续接。置顶线程在恢复材料里排在普通可续接线程前面。

总控直管任务和每个分管各有置顶额度，默认 5 条。分管只管理本项目自己名下的线程。上下文过长时可用执行器原生压缩；需要换线程时，先用 `update_task(pin_thread: false)` 取消负责人设置的置顶，再对已完成的线程调用 `conclude_thread` 归档。主人在控制台置顶的线程由主人取消置顶。

一次同机改动可以在同一个原生会话中完成定位、修改、测试与修正。Skill 提供做法，Harness 按本机配置调用工具和内部 subagent。需要另一种操作系统或独立证据时，总控才有理由另派任务。

普通任务可以交回提交、PR、文件或正式报告。按需开启的跨模型独立复核会绑定任务修订、产物轮次与提交、文件散列或报告内容，在新会话中排除参与制作的执行器。没有合格的异源执行器时等待。复核回执给出 `pass`、`reject` 或 `cannot`。账本核对当前绑定、裁决、项目验收授权和 `owner_accept_required`，条件满足才自动验收。合入和上线各自受项目 grants 与主人拍板约束。

Host 读取登录时按档解析覆盖、执行器全局默认和适配器默认。派发与模型展示读同一个有效值，创建 Run 时重检并冻结。机器按既有快照字段启动。

设计依据见[派发档位与跨模型独立复核](../design/roles-and-tiers.md)。设计为何改变，见[退役 Role 的架构反思](../notes/2026-12-03-role-retirement.md)。

## 为什么采用「账本优先」？

Tycho 的所有状态变更遵循几条硬工程纪律：

- **先记账，再动外部世界**：发起一轮执行（Run）前先持久化意图；任何时刻断电、重启、网络抖动，重启后都会按账本逐条核实现场。
- **单活跃轮次与原子结算**：数据库唯一索引保证同一任务同时最多一个活跃 Run；回执结算在单个事务内完成。
- **不确定性如实报告**：节点失联、进程退出码未知、额度用完等情况全部明文展示，绝不悄悄重跑可能产生副作用的操作。
- **服务端零运行时依赖**：根目录 `package.json` 零 `dependencies`，基于 Node 24 原生 TypeScript + `node:sqlite` 运行，控制台前端构建产物随发布包一并交付。

## 数据目录与文件布局

程序与数据严格分离：

| 路径（默认） | 内容 | 升级/卸载时 |
| --- | --- | --- |
| `~/.tycho/app/` | 版本化程序目录（`versions/<ver>`、`current`、`bin/tycho`）及私有 Node 运行时 | 随升级替换 |
| `~/.tycho/host/ledger.db` | 主 SQLite 账本（含 WAL） | **永久保留** |
| `~/.tycho/host/secrets/` | 托管账号凭据、渠道密钥、登录会话密钥（属主只读，**不进自动备份**） | **永久保留** |
| `~/.tycho/host/releases/` | 已登记的任务产物副本（按保留期自动清理） | **永久保留** |
| `~/.tycho/host/skills/` | 主机技能正本（可按节点授权增量镜像到各机器） | **永久保留** |
| `~/.tycho/host/wiki/` | 默认本地 Git Wiki，由主机创建和备份 | **永久保留** |
| `~/.tycho/host/wikis/` | Host 托管的私有 Git 领域 Wiki 仓库副本（唯一事实源，自动同步与定期巡检） | **永久保留** |

通过环境变量 `TYCHO_DATA` 可自定义数据目录。在控制台打开项目的「知识与契约」可核对项目当前可读的 Wiki 与可用的技能。主机在「知识库」汇总待处理问题。报告标题说明检查范围，页面名可以点开读原文。项目房间的页面名附带项目名。详见[知识库、领域 Wiki、技能分发与 MCP](knowledge-and-skills.md)。

## 安全模型与信任边界

在把 Tycho 部署到多人环境或公网前，请清楚以下真实边界（详见 [SECURITY.md](../../SECURITY.md)）：

1. **OS 用户与机器本身是主要安全边界**：
   - Tycho 为支持无人值守执行编译、测试、Git 操作，会以原生能力运行执行器。
   - 普通 Worker 使用原生执行器的权限配置；系统复核有独立会话和产物绑定。文件访问的隔离边界由操作系统提供。请勿使用 `root` 或 Windows 管理员身份运行主机或节点，敏感隔离请依赖独立系统用户、容器或专用工作机。
2. **内外入口分离**：
   - 登录链接签发、本机停机与本机知识 MCP 仅绑定回环地址，对外公网监听不暴露这些接口。
   - 跨机或公网访问请务必走 HTTPS（Nginx / Caddy / Tailscale），并启用 `HttpOnly + SameSite=Strict + Secure` Cookie。
3. **凭据不落账本、不落备份**：
   - 所有 API Key、OAuth 令牌、企微 Secret 均独立存放在 `secrets/`，不写入账本也不随自动备份拷贝，输出日志流自动脱敏。
