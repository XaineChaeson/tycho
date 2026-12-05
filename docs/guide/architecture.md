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

通过 MCP 编辑分管配置时，先用 `list_leads` 读取知识前缀、默认代码来源、机器、算力池和休眠设置，再通过 `update_lead` 提交要改的字段。列表用 `[]` 表示空的知识前缀，用 `null` 表示未设置的默认目标或休眠天数。

在 `create_task` 和 `update_task` 中，`source` 传 `null` 会使用目标机器的默认空任务目录。`prefer_executor` 传 `null` 会撤销软偏好，`update_task` 的 `login_id` 和 `machine_id` 也可传 `null` 撤销固定。MCP schema 将 `null` 和合法的枚举字符串声明为可选值，服务端按同一份工具定义校验参数。

设计依据见[派发档位与跨模型独立复核](../design/roles-and-tiers.md)。设计为何改变，见[退役 Role 的架构反思](../notes/2026-12-03-role-retirement.md)。

## 跨项目通讯（`message_project`）

一个项目的负责人可以给另一个项目发一条消息，答复异步回到发起项目的收件箱。它不再是只读问询，而是项目之间普通的、有界的协作通道：默认全互通，但收件方能做什么由目标项目自己的策略、grants 和知识边界决定。

- **一个工具。** 项目总负责人与分管负责人都有 `message_project`（Worker 永远没有它）；发起方由 Host 从回合绑定的项目与分管派生，模型改不了。参数是目标项目（项目 ID，或与项目列表一字不差的名称，必填，不能填本项目）、正文（必填，UTF-8 最多 8192 字节）、可选摘要（最多 120 字）和可选的 `decision_id`——引用本项目已拍板的项目级决策时，账本核验后把只读原件摘要附在消息里，并注明仅供参考、非目标项目授权。
- **默认全互通，主人按项目收紧。** 策略是账本 `setting` 表里的 `project_messaging_policy`，形状 `{ enabled, maxHops, projects }`，默认 `{ enabled: true, maxHops: 3, projects: {} }`：没登记的项目一律 `open`，主人要写的是例外。它**不是** `service/settings.ts` 登记的可调项，不新增 schema、协议或账本版本（`SCHEMA_VERSION` 仍是 64）。旧只读问询留下的形状或损坏的 JSON 在入口一次性归一化为默认值，不报错。控制台在 **「设置 › 跨项目协作」** 读写它（`GET`/`PUT /api/settings/project-messaging`，响应 `{ policy, projects, hop_limit }`，只认控制台主人身份）。
- **四档项目级入站策略。** `open`（默认）收到就正常处理：问询、同步、任务转交都可以；`confirm` 先把这条消息挂成一张 blocking 的项目级决策卡，三个选项「批准投递并执行」「仅只读答复」「拒绝」，主人拍板后再按所选投递或回投 `rejected` 回执；`read_only` 只做只读核查与答复，写工具被硬拦截；`off` 在调用时同步拒绝，不入队。全局 `enabled === false` 时同样同步拒绝。
- **触发源由 Host 盖章。** 一个回合的真实来源（`owner` / `internal` / `external`）由 Host 从账本当前回合的入站消息批次判定，绝不信任模型自报；混合批次的优先级是「任何外部不可信入站 > 任何主人直发 > 纯内部/触发器」。处理上游 `message_project` 的回合继承上游的来源；主人对 `confirm` 卡点「批准投递并执行」后升级为 `owner`。
- **收件方回合能做什么。** 只有入站策略是 `open`（或 `confirm` 经主人选了「批准投递并执行」）且触发源是 `owner` 的回合才拿完整常规工具集（仍受目标项目自己的 grants、Wiki 写策略、目录隔离与 `ask_user(blocking)` 约束）。入站策略是 `read_only`、来源是 `internal`/`external`，或主人选了「仅只读答复」时，MCP 工具执行层机械硬拒全部写、变更、派单、外发工具，只留只读查询与 `ask_user`。入站消息带固定横幅：来源项目、真实触发源、`第 k/N 跳`，以及可选的决策原件摘要。
- **有界跳数与防风暴。** 线程元数据（`ProjectMessageMeta`：`delivery_id`、`from_project_id`、`origin`、`hop`、`max_hops`、`thread_id`、`chain`、`summary`、`verified_decision_id`、`read_only` 等）由 Host 自动传播，模型不用手传；`project === 本项目` 拒绝，当前 `hop >= maxHops` 拒绝（默认 3 跳，范围 1–5），单回合最多 5 次调用（`PROJECT_MESSAGE_FANOUT_MAX`）。
- **独立通道。** 目标项目收件箱里的这条消息 `channel = 'project_message'`，独占一个回合：不与 `internal` 内部事件合批，也不会被 steer 插进别的回合。
- **答复怎么回来。** 收口只有 `settleProjectMessageReply` 一处，在三个终态的事务里把答复写进发起项目收件箱（`channel = 'internal'`、`external_id = 'project_message_reply:<delivery_id>'`）：目标项目回合正常结束（`processed`）、本地未确认或重试耗尽（`unverified`，瞬态退避期间不提前回投）、`confirm` 卡被主人拒绝（`rejected`）。正文先脱敏再按 UTF-8 边界安全截断到 8192 字节，截断时指到目标项目那条回复读全文；`UNIQUE(channel, external_id)` 加 `INSERT OR IGNORE` 保证绝不双发。发起项目已被删除或归档时静默跳过，不阻断目标项目的回合结算。跨项目消息不推外部 IM（企业微信、微信都静默）。
- **控制台怎么看。** 全局设置页是 **「设置 › 跨项目协作」** 区块：启用开关默认开、最大跳数 1–5 默认 3、各项目入站策略一览；项目设置页有本项目的入站策略选择器。对话流两端有引用卡：目标项目把来件画成「跨项目消息」卡（方向、触发源徽章、跳数、摘要/正文），发起项目把回执画成紧凑的可展开回执卡（状态、回执摘要、截断提示、跳转目标项目）。两张卡都是服务写的消息，不是主人的话。

## 上游瞬态断连怎么办

执行器和上游之间的链路会断（`There was a network issue connecting to the server`、`Our servers are experiencing high traffic right now`、`UNAVAILABLE (code 503)`、`ECONNRESET` 这类）。这类失败与「凭据失效」（`auth`）和「额度用尽」（`quota`）是三种不同的收尾：前一种可以再试，后两种再试也没用。全仓只有一个判定处 `shared/transient-error.ts` 的 `isTransientNetworkError`，而每个调用点都先判 `auth`/`quota`，所以 401/403 和 429 永远不会被当成值得重试的断连。

**负责人回合。** 转瞬的网络失败分两级收口：

- **协议边缘先归一。** JSON-RPC `code === -32000` 不再无条件等于「未登录」：只有正文命中认证关键词、且不命中瞬态网络词才算 `auth`。`agy acp` 把上游故障报成一条独立的 `⚠` 横幅，桥接器认出它既不确认待定的 steer、也不写进正文，并起 15 秒收口看门狗——超时就主动 `session/cancel` 并按 `transient_network` 收尾，所以 `agy` 不再假死几十分钟；普通对话里引用这句报错的正文照旧原样送达。结果行里 503 配 `end_turn` 的「假成功」也一律转成 `is_error: true, error_kind: 'transient_network'`。
- **有界退避重试。** 只有同时满足三条才自动重试：命中瞬态断连（含进程压根没应答就超时的 `no_init`）；这一回合**证明零副作用**（没有工具被接纳，且该消息下没有任何 `message.reply` 之外的已提交变更）；这条消息的重试次数还没用完。间隔 3 秒 → 10 秒 → 25 秒，最多 3 次，内存里按 `message.id` 计数，成功或最终 `unverified` 时清掉。重试前把 `final = 0` 的半截草稿删掉，并关闭那一轮的上下文，让下一轮基于账本恢复材料重建——半截失败轨迹不会污染下一轮。被主人打断的回合不算。机器托管的分管走同一套判断。
- **重试耗尽才认输。** 落到既有的 `unverified` 审计与通知，通知里写明「上游服务网络临时中断，已自动重试 N 次仍未恢复」；跨项目消息也只在此时才回投 `unverified` 回执，瞬态退避期间不会提前把消息标成未确认。
- **绝不盲目重放。** 回合提交过任何操作（建任务、开决策、发卡片）就不自动重放，只在卡片上列出已提交的操作让主人决定。控制台的「未完成」卡片只在已提交操作为空时给出「重试」按钮：`POST /api/projects/:id/messages/:messageId/retry` 在同一事务里清掉残稿、把消息原子重置为 `received`，并只唤醒这条消息所属的作用域（本机负责人或机器托管的分管）；有已提交操作时返回 `409`，什么都不做。

**Worker 轮次。** 一轮在启动窗口内丢了网络、又零产出时不该算「做过活」：`settleRun` 的 `startupNetworkFailure` 用六道门禁一起判定——失败且无回执、普通任务、该修订还没切过、确实是网络类错误（`auth`/`quota` 除外）、**严格零产出**（没有工具调用、没有用量、没有最终回复、没有回执、没有登记文件、没有报告、来源未推进）、耗时在 6 分钟内（覆盖 Codex 实测的 5+5 次重连约 240 秒）。命中且同池有异源合格登录时写 `early_failover`（`proof: 'startup_network_timeout'`）把任务重新排队，同一修订只切一次；没有备用登录就正常 `held` 并写明原因。机器自己的「这一轮没有 Worker 起过」是更强的证据，仍走原来的 `proof: 'worker_not_started'`，两条路互不重叠。

失败的那份登录短歇一会儿，免得对着同一扇关着的门连敲：2 分钟起、每次翻倍、上限 10 分钟，复用 `login_state.rest_until`/`rest_streak`（零 schema 变更），不读也不写 `quota.restMs`；单轮成功后 `rest_streak` 自动归零。这个短歇只写这一份登录自己的行，`service/quota-group.ts` 也不会把它并给同订阅的其他登录——上个回合刚把活交给对端，链路坏了是这台机器的事，不是整个订阅的事。`rest_reason` 正是区分两者、让合并规则能识别它的那个标记。

## 为什么采用「账本优先」？

Tycho 的所有状态变更遵循几条硬工程纪律：

- **先记账，再动外部世界**：发起一轮执行（Run）前先持久化意图；任何时刻断电、重启、网络抖动，重启后都会按账本逐条核实现场。
- **单活跃轮次与原子结算**：数据库唯一索引保证同一任务同时最多一个活跃 Run；回执结算在单个事务内完成。
- **不确定性如实报告**：节点失联、进程退出码未知、额度用完等情况全部明文展示，绝不悄悄重跑可能产生副作用的操作。
- **受理之后才确认**：答复接口只回受理结果，控制台按刚提交的答案就地写回缓存，其余视图由同一次提交发出的 `changed` 对齐；写库失败的答复不写进任何视图。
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

通过环境变量 `TYCHO_DATA` 可自定义数据目录。在控制台打开项目的「上下文」可核对项目当前可读的 Wiki 与可用的技能。主机在「知识库」汇总待处理问题。报告标题说明检查范围，页面名可以点开读原文。项目房间的页面名附带项目名。详见[知识库、领域 Wiki、技能分发与 MCP](knowledge-and-skills.md)。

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
