# 给改这个仓库的 Agent

先读 [docs/design/terminal-architecture.md](docs/design/terminal-architecture.md)（终态架构）和 [docs/design/phase1-design.md](docs/design/phase1-design.md)（第一阶段详细设计：账本、状态机、判定表、故障验收）。后来的专题设计取代 phase1-design 里对应的部分，改到哪一块先读哪一份：[nodes.md](docs/design/nodes.md)（机器接入与节点通道）、[accounts-machines-decoupled.md](docs/design/accounts-machines-decoupled.md)（登录与机器）、[native-login.md](docs/design/native-login.md)（在控制台登录自己的账号）、[roles-and-tiers.md](docs/design/roles-and-tiers.md)（派发档位与独立复核）、[project-sessions.md](docs/design/project-sessions.md)（项目总控与企微前台）、[knowledge-and-skills.md](docs/design/knowledge-and-skills.md)（知识）、[triggers.md](docs/design/triggers.md)（触发器）、[usage.md](docs/design/usage.md)（用量与额度）、[console.md](docs/design/console.md)（控制台的页面、视觉语言和现成的件）。实测事实在 `docs/spike/`，录制的 CLI 输出在 `tests/fixtures/`。git 历史就是过去的 brief 和审阅的归档：不要在仓库里另建归档目录。

## 原则

- **常驻执行线程。** 一次性交付用 `create_task`；长期职责用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，`continue_task` 续接并收简明回执。上下文过长时用原生 Harness 压缩，或取消置顶后用 `conclude_thread` 归档已完成的线程。
- **退池保留外部实例。** `retire_pool_node(keep_external: true)` 通过安全闸门后登记意图，在节点注销时确认保留。已注销节点可用 `confirm_machine_retained` 补记。保留与销毁按本项目的池或临时节点归属授权，保留事实只写既有 `machine.external_retained` 审计。

- **任务与派发**（[派发档位与跨模型独立复核](docs/design/roles-and-tiers.md)）。按目标选机和选池。常规修复由原 Worker 核实边界与接口。可逆决策自主推进，独立复核默认关闭，开启时按绑定产物排除作者执行器；项目 grants 和主人拍板决定验收与外部副作用。派发只认唯一的 `light`/`standard` `P1`/`P2`/停用矩阵：`prefer_executor` 与 `preset` 都只是这张矩阵里的软偏好——`prefer_executor` 仅在当前胜出的活跃槽位内先试匹配的候选登录，挑不出就静默退回常规挑选，绝不越级、绝不绕过停用与阈值；`preset` 按设置项 `dispatch.presets`（默认空、无内置预设）展开 tier 与偏好执行器，显式字段覆盖预设。二者存既有 `task.prefer`，零 schema 变更。登录候选、槽键和额度占用由 `service/pick.ts` 与账本提供，诊断与实际派发共用派发器的只读选择。项目 MCP 仅投影获准登录及对应的槽键，`active_runs` 沿用全局口径。
- **同一主机的项目用 `message_project` 直接互通**（[项目会话](docs/design/project-sessions.md)）。Host 从账本入站批次盖章，优先级 `external > owner > internal`，传递时继承来源。外部来件在 MCP 层只放行只读查询与 `ask_user`。主人和内部触发的来件按收件项目授权处理。回合终态只经 `settleProjectMessageReply` 在原事务写回发起方。旧未决 `deliver_project_message` 确认卡由 `v66 → v67` 迁移在单事务内一次性关闭并记 `approval.close`（零外投），不再每次启动扫描；已答卡与历史记录仍供查阅。
- **跨执行器通用能力一律收口到 `ADAPTERS` 契约，核心编排层禁止写死执行器名称。** 负责人回合内实时插入能力（`routerSteer: RouterSteerCapability`，类型定义在 `shared/adapter-types.ts`，`Adapter` 必填）在 `adapters/` 为全部 4 个执行器显式声明：`codex`（`app-server` `turn/steer`）与 `gemini`（`agy acp --stdio` `>= 1.5.0` 并发 `session/prompt`）声明 `supported: true`；`claude`（`stream-json` 拒绝 `control_request` `steer`）与 `dsh`（未开启 `canRoute`，headless 单次退出且 ACP 拒绝并发 `session/prompt`）声明 `supported: false` 并附上游协议原因。`service/session-host.ts`、`node/lead-turn.ts`、`service/remote-lead-turns.ts` 统一经 `routerSteerCapability()` / `supportsRouterSteer()` 判定；`scripts/check-architecture.ts`（`no-hardcoded-steer-executor`、`require-adapter-router-steer`、`no-new-orchestration-executor-branch`）与 `tests/router-steer-conformance.test.ts` 对此执行机械门禁。宿主配置隔离能力（`ambient: AmbientPolicy`，类型定义在 `adapters/types.ts`，`Adapter` 必填，`adapters/ambient.ts` 的 `applyAmbientEnv` 是唯一应用处）同样在 4 个执行器各自声明：速度/计费档的中性命令行参数（Codex 在档位 `-c` 之前写 `service_tier="default"` 与 `features.fast_mode/ultrafast_mode=false`，档位里显式写的值后写胜出）、要按大小写不敏感剥离的宿主环境变量（Claude）、一个隔离配置目录的开关（Gemini `--gemini-dir`）、以及诚实的 `pinned`（钉住了什么、还有什么照旧生效；dsh 钉不住就直说）。`node/watch.ts`、`service/session-host.ts`、`node/lead-turn.ts`、`service/router-codex.ts`、`service/router-gemini.ts`、`service/side-ask.ts` 一律经适配器的 `ambient` 构造环境与参数，禁止各入口各写一份剥离名单或中性参数；`require-adapter-ambient-policy` 与 `tests/executor-ambient-policy.test.ts` 对此执行机械门禁。外部执行隔离能力（`isolation: ExecutorIsolationCapability`，类型定义在 `shared/adapter-types.ts`，`Adapter` 必填，`adapters/all.ts` 的 `executorIsolationCapability()` 为唯一查询入口，`require-adapter-isolation-capability` 为零容忍架构门禁）同样在 4 个执行器各自显式表态：在缺少实测 OS 沙箱后端前一律诚实声明 `supported: false` 并附 9 项必需开关。新增任何跨执行器通用能力均须按此模式在 `Adapter` 显式表态，严禁只适配单个执行器或在编排层写 `executor === '...'` 门禁。
- **v7 执行隔离接线、Host 独立信任与先分流再起进程**（`service/execution-isolation.ts` + `runner/snapshot.ts` 的 `authorizeNodeExecution` + `node/isolated-launch.ts`）。保持 `NODE_PROTOCOL = 7` 不变，仅通过可选字段双向兼容：`NodeJoinRequest`/`NodePollRequest` 可选上报 `isolation`（按当前 `bootId` 与有效窗探测，重启或过期立即失效重测，畸形声明在 `service/nodes.ts` 闭门为 `supported: false`），`NodeStart`/`NodeLeadTurnStart` 可选下发 `isolated_launch`（及 `execution_decision`）。节点自报绝不替代 Host 侧主人配置的 `machine.external_isolation_trust_json`（经 `PUT /api/machines/:id` 的 `external_isolation_trust` 读写并记 `machine.isolation_trust` 审计，`GET /api/machines` 只读回显 `node.isolation` 与 `node.isolation_trust`）。`service/dispatcher.ts`、`runner/runner.ts`（含 `rehost` 与 `host.start` 前终审）、`service/session-host.ts` 与 `service/remote-lead-turns.ts` 一律先分流再起进程：`denied` 直接拒绝零进程；`host_typed_query_only` 强制空目录且不暴露本地代码目录；`suspend_unisolated` 挂起且绝不降级起普通未隔离进程；`isolated_native_readonly` 仅在 Host 信任 + 当次启动新鲜探测 + 适配器显式支持 + 节点已验证沙箱后端同时满足时通过 `node/isolated-launch.ts` 启动，强制空 HOME、仅只读白名单挂载（含实路径防符号链接逃逸）、环境变量白名单与零宿主凭据（`POST /api/node/runs/:id/credential` 对外部快照回 `409`）。

- **知识只有一处：Git Wiki。** 四个 Wiki 工具在 `service/library.ts`。写入只有单轨：`submitUpdate` 过四道硬护栏（写入归属、凭据扫描、人类锁定区、`external` 只读）后直接提交，每次提交写一行 `wiki_commit`，控制台变更记录可一键 `revert`；没有提案队列、没有审批、没有按目录写策略。授权前缀管理默认上下文和写入归属。常规回合可显式读所在库整库。外部入站仍按真实来件来源收窄，连反链一起过滤。范围判定在 `shared/wiki.ts`。项目「上下文」复用派发的材料拟合，预览诊断仅按需返回。写入、Audit Feed、推送补偿及控制台入口见 [知识与技能](docs/design/knowledge-and-skills.md)。
- **不确定性如实报告；预期内的事自己处理，不找人。** 任何崩溃后，账本、进程、外部现场三者的关系要么被核实，要么标为未知并如实显示。机器被销毁、失联是预期内的事：按规则判定旧执行已不在，自动接续，只在时间线上留记录。账号的额度用完也是：让账号歇一阵、任务换账号或等着，不打扰主人（`auth` 不是：它不会自己恢复，停下来找主人）。只有规则处理不了的才找主人。不承诺恰好一次：接续的一轮先核对现场。
- **技能投影。** 共享 HOME 只接收启用且机器范围允许的全局技能。同名机器自有技能优先。项目限定技能与原生入口未确认的技能随授权轮次交付。已收镜像和原生入口分别报告。历史快照与列用于回放。详见 [目录技能](docs/design/knowledge-and-skills.md)。
- **节点与执行器。** 节点发布协议与既有看守入口保持兼容，各模式每次 poll 报版；常驻池节点保留接入参数并在空闲时跟版。执行器定位、能力、原生权限与只读约束各由其声明或已有入口管理；探针和 Worker 共用启动规则。 [完整约束](docs/design/maintenance-contracts.md#节点与执行器)
- **待传输出有界**（docs/design/nodes.md §1.5，账本 schema43、节点协议7的 `bounded_output:1`）。新 Run 必须冻结格式1并先预留；适配器 reader 和物理 spool 各守自己的边界，超限仍排空、held待核实，不用尾段恢复正式报告。结果处置和原结算同事务；改派/删除后的释放仍须持久原身份依据，未知材料不自动清。旧无字段 Run 才走 legacy，不添加测试专用 fallback；不得改供应商原生权限。schema43 不由只换回789程序回退。
- **九条底线不删：** 启动前持久化意图、旧执行判定不在之前不重派（判定可以靠看到、机器被移除、或失联超过宽限期；之后旧执行的结果不被采用，它自己退出或在重连时被清掉）、单活跃 Run、修订绑定、原子单次结算、答复校验、写库失败停止副作用、总控进程唯一归属（每个项目一个驱动进程）、输入如实记录（tycho 送去的记进快照、确定送达；机器上执行器自己的配置照常生效，只记录可能读到什么，不控制）。

- **一轮的窄元数据只有一处解析，位置是物理决定**（账本 v65）。`run` 的 `role_id`/`role_name`/`tier`/`executor` 由 `service/run-meta.ts` 从这一轮的快照解析一次：`ledger.createRun`/`rehostRun` 写新轮次、`db.ts` 的 v64→v65 自建表回填都调它，严禁出现第二套解析。窄读路径（用量报表、可续线程列表、任务卡片的 executor）只读这些列，宽读路径（历史详情、会话恢复、归档导出）照旧整份读 `run.snapshot_json`——那份快照是当时真送出去的输入，任何迁移不得改写它的字节。列在记录里的**位置**是性能的一部分：SQLite 把放不进页面的记录尾部放进溢出页，所以 `run` 的建表定义（`service/db.ts` 的 `RUN_TABLE_COLUMNS`，新账本与迁移共用一个定义）一律「小列在前、`snapshot_json` 在最后」，往末尾追加列会让每次读它都走完溢出链；改这张表前先量（`scripts/measure-run-narrow-metadata.ts`）。
- **账本 v66 → v67 原地增量、Wiki CLI 兼容与项目移交边界**（`service/migrate-v67.ts` 单一事实源）。`SCHEMA_VERSION = 67`、`package.json` `tycho.ledger = 67`、`PRAGMA user_version = 0`；新建库表与 `MIGRATIONS[66]` 唯一复用 `service/migrate-v67.ts` 导出的 DDL 片段与 `applyV67Migration`（`V67_PROJECT_LEAD_COLUMNS_DDL` 置于 `UNIQUE (project_id, name)` 之前），`LEDGER_TABLES[67]` 追加五张新表。保留 `project`/`project_lead`/`task`/`run` 物理表名及 `task.skills_json`/`run.role_id`/`run.role_name`（`run` 零新增物理列），不加 `execution_mode` 或 `episode` 表。`service/migrate-v66.ts` 重读落盘版本，在 v67 账本上继续核实并收敛 Wiki 索引与发布指针，对未知未来版本（`> 67`）明确拒绝。`service/project-home-guard.ts` 与 `service/project-home-transfer.ts` 覆盖全部 v67 表与列：`project`/`project_lead`（含 `pause_epoch`/`paused_at`）、`accepted_event`（`pause_epoch` 兼容整数与 `PauseEpochToken`）、`approval.{origin_event_id,answer_revision}`、`breaker_scope` 与 `push` 路由列随包移交并校归属与在途门槛；`notification_batch`、`consolidation_cursor`/`consolidation_attempt` 与 `machine.external_isolation_trust_json` 为宿主本地对象不随包复制，未结清汇总批次或本项目房间未确认整理提交阻塞导出。
- **事件受理、整批来源授权、Pause 代次、双硬熔断与 Host 结算**（`service/ledger-policy.ts` 单一运行时协调层，严禁改写 `service/execution-policy.ts` 的 `external` 白名单）。验签入站（`service/triggers.ts`）与 `receiveMessage`（`service/messages.ts`）在原事务调 `acceptEvent`：仅从受信父记录解析 `root_id`/`cause_id`、严禁从正文读 `root`；幂等重复返回原件且零速率消耗，载荷冲突抛 `EVENT_ID_CONFLICT`（HTTP `409`）；合并触发保留全部 `accepted_event`；旧排队消息首次取用按渠道/因果补录，未知来源归 `external` 绝不伪造 `internal`。工具发现与调用（`service/tools.ts`）由单一 `TOOL_DECLARATIONS` 表 1:1 派生全部 57 个工具的 `namesFor`/`list`/`call`、动作分类与跨项目只读标记，零模型可调 `settle_run` 工具，统一按整批（含 steer 追加消息）`external > owner > internal`、项目与分管 `effectiveAgentGrants` 交集及 `internal` 冻结约束判定；跨权限域插话拒绝合批并轮换隔离上下文；只读跨 Agent 授权不得放开通用 `message_project`。全局（`setPause`）、项目（`setProjectPaused`）、分管（`setLeadPaused`）与 `sealRestore` 均在同事务推进单调 `pause_epoch`，在 `createRun`/`rehostRun`/`Runner.launch` 启动前核验（已发送未确认的 Run 保留原意图，不回退 `not_started`）。双硬熔断在 `beginEffect` 达 60s 根链 30 / 作用域同来源 120 上限或 10m 窗连续 5 次已结算技术失败时开路并同事务提交 `breaker.open` 与单次 `breaker_open` 通知（非技术结束与未知业务失败永不计入技术失败），半开单槽探针严格绑定 `(scope, generation, runId)`。Host 在 `ledger.settleRun` 原事务以 `internal` 身份发起 `settle_run`，按快照冻结的业务 `origin`（含 `external`）结算熔断并把原来源透传给后续唤醒消息与问题卡，重放与迟到修订不重复计数，旧 v66 无策略快照 Run 照常结算且不升权；`answerApproval`/`overrideApproval`/`processDueApprovals` 校验并消费修订且主人答复不可洗掉 `external` 来源。

- **服务端零运行时依赖、无构建。** Node 24 内置模块够用；根目录 `package.json` 不写 `dependencies`。最低 Node 版本只在 `package.json` 的 `engines.node` 一处声明，安装脚本、命令、自检都从那里读，比到修订号。企微长连接用仓库自带的 `channels/ws-client.ts`：网关按大小写匹配握手头，Node 内置的 WebSocket 连不上。
- **控制台用成熟的前端方案，不手写。** React + TypeScript + Vite + shadcn/ui（Tailwind、Radix）+ TanStack Query，是 `console/` 下一个独立的前端工程，有自己的 `package.json`。构建产物随发布包走：装好的 tycho 不需要前端工具链，也不在运行时从网上取任何资源（字体也随包带）。页面放在哪、长什么样、用哪些现成的件，只有 docs/design/console.md 一处写；颜色、字号、圆角、阴影只在 `console/src/index.css` 声明，页面不写色值。**信息架构遵循「扫描密度与详情深度分离」与「生命周期驱动可见性」：** 兼具多条筛选/研判与单条深度阅读/表单操作的视图禁止平铺长卡片（按场景采用 Master-Detail 分栏、紧凑列表 + 抽屉等渐进披露模式，而非机械堆叠）；活跃列表的显示集合应由真实语义状态或保鲜窗口决定，禁止用无语义魔数（如硬截断 8 条）拿历史冷数据充数。上一条只约束服务端，不约束这里。服务端和控制台共用的文字与纯函数（状态标签、动作文字、时间格式）只有 `shared/` 里的一份；服务端不 import `console/` 下的任何东西。服务只提供 `console/dist/` 里真实存在的文件。
- **项目文件保留方式**（账本 v62）。文件 API 与 TTL 清扫共用 `service/project-files.ts` 的临时判定，控制台按 `is_ephemeral` 展示。聊天草稿和 Worker 验收截图默认临时，从抽屉上传或原地固定的文件长期保留。清扫保护在途任务引用，并在删元数据的事务内登记逐文件删盘重试。

- **现场只画执行器报告的事实**（docs/design/phase1-design.md §8.1、§9.1）。适配器把执行器自己的事实译成展示事件：工具原名、短标题、完整输入、输出、退出码、原因、文件变化、诊断级别（告警、恢复中、终止）；认 shell 外壳和“读/搜索”归类只在 `adapters/shell.ts` 一处，保守，拿不准就算运行、原文照留。分组、折叠、去重、颜色是控制台的事，适配器不做；控制台不认任何执行器的词汇，也不从文字推断进度。告警和重试不是失败：本轮成败只由 `result()` 和账本判。Runner 给每段展示文本设上限（设置项 `site.outputLimitKb`，在 `runner/display.ts` 截），切口写明是 tycho 截的，和执行器自己截的分开记。Markdown 用 `react-markdown` + `remark-gfm`，原始 HTML 一律丢掉。
- **安装与升级。** 使用带清单的版本包和稳定启动器，安装锁覆盖整次操作。切换前停服，核对失败才按进程、账本和安装记录回退。 [完整约束](docs/design/maintenance-contracts.md#安装与升级)
- **主线只有一条：合 PR。** tycho 不把代码并进主机上的检出（`service/merge.ts`、`/api/tasks/:id/merge`、`/api/tasks/:id/integrate` 都已删）：仓库来源的活由执行器推分支、开 PR，进主线就是把那个 PR 合进去；工作目录来源的改动本来就在原地。PR 网址的形状和“恰好一项”只在 `shared/pull-request.ts` 判定，结算也读它；合入入口、任务页和服务都不再扫 `releases/` 下的 bundle，登记过的历史 bundle 只作为文件保留、可读，不产生新的。

- 规则、brief、代码只写执行器和档位，不写模型名，不传 `-m`/`--model`。
- **派发只用两个算力档。** `light`（轻量档）与 `standard`（标准档）在 `shared/tiers.ts` 中定义，任务默认使用标准档。各档模型和推理强度在「设置 → 执行器默认档位」集中配置。账本读登录时按单档覆盖、Host 默认、适配器默认的顺序解析三类登录。轻量档仍缺时，`resolveTier` 取同一登录的标准档内容。旧覆盖原样保留，可按档恢复继承。派发将有效值写入 Run 快照。
- **独立复核**以冻结产物、任务修订和异源执行器为依据。对复核任务，取源后销毁托管 GitHub Token，复核回执须含 verdict。原生 Harness 负责单机执行。
- **来源绑定。** 任务按 `bindingKey` 固定来源，复核按冻结产物。见 [维护约束](docs/design/maintenance-contracts.md#来源与知识)。

- **配置与登录。** 设置只在控制台改，秘密保存在 secrets。登录与机器到派发才组合，本机登录仅在原机使用。用量在产生处记一次，额度和身份代次绑定。 [完整约束](docs/design/maintenance-contracts.md#配置与登录)

- **起不来的部件不拖垮服务。** 总控用的 Claude Code 找不到、没登录、档位文件不存在、绑定的账号没了，是“总控停摆”的一种原因：服务照常、控制台可用、消息照常入账，改好后“重启总控”。运行中登录失效、运行中把绑定的账号删掉也一样：停下不再取消息，排着的留在账本里。不为它另造一套状态。
- **项目与渠道。** 每项目一个总控驱动，企微承载对话。外部副作用按项目 grants 和主人拍板。触发器只投消息，调度与去重入账。 [完整约束](docs/design/maintenance-contracts.md#项目与渠道)
- **主人当前要求决定默认流程的停止点。** `needs_review` 和 `grants` 不覆盖主人明确要求等待、由他发起或不要执行的安排；后来的明确变更照常生效，硬权限和审阅关不变。任务操作关联的主人原话只由 `messages.taskOwnerRequests` 按现有因果和同项目的主人渠道回读，恢复材料与 `get_task` 共用，不复制持久化文本、不解析关键词生成锁；超出恢复预算时由 `get_task` 读取。

- **从互联网来的请求碰不到只该本机用的接口。** 登录后的主人经门牌能做控制台里的一切；只该本机用的是靠本机令牌的那几个接口。 服务有两个监听：对内的（`http.port`）有全部接口；对外的（`gateway.localPort`，只绑 `127.0.0.1`，配了门牌才有）只有页面和登录后的接口。接口都在 `service/http.ts` 的路由表里，一行一个；`outside: true` 是“经门牌可达”的显式标记，新加的接口不标就只在对内监听上，靠本机令牌的接口在类型上就标不了。入站来源的入口是路由表里唯一一种只认签名的路由（`inbound: true`，`POST /inbound/<来源编号>`）：主人登录、本机令牌、总控工具令牌在那里都不看、都代替不了签名。对外监听上的请求一律当作来自互联网，不看对端地址：经门牌进来的请求看起来来自本机。那里的会话和对内的互不通用，Cookie 带 `Secure`，写请求的来源只认 `http.publicUrl`。门牌本身受信任，不为“门牌被攻破”加机制；门牌连不上、对外端口被占是门牌的状态，服务照常。
- **Console 登录凭据不进入正常请求 URL。** auth 负责凭据、TTL、入口、状态与持久化后消费，HTTP 负责 fragment/form 与 pending Cookie 的传输；设备等待保留纯 HTML/meta-refresh，创建或恢复包含 approved 未领取申请，不提前消费。新服务不兑换旧 secret path；新 CLI 对旧 Host 的兼容只在 consoleSession 入口，不扩散到服务或原生登录。正文、Cookie 和 Set-Cookie 不进入日志；正常新 URI/Referer 不含 bearer，不扩成对任意恶意输入或跨 port 隔离的保证。详见 [登录约定](docs/design/phase1-design.md) 与 [门牌部署](docs/deploy.md)。
- **可调的行为不写死。** 主人可能想调的行为（时限、宽限期、次数上限、目录、开关）登记成配置项：一处声明键、类型、默认值、说明；模块通过参数在用到时取值，不自己读常量，也不在缺参数时回落到登记处的默认值；账本自己应用的政策（连续丢失上限、额度歇息、整理阈值）由账本在应用它的事务里按 `inForce` 读它保管的设置；机器客户端要用的（多久重看执行器、模型那一问的时限）由主机在封闭协议的回答里下发；控制台是它的读写入口。机器、账号、知识（含技能）、触发器，按“可在控制台增删改的对象”设计：使用方依赖一个取对象的接口，不依赖启动时读一次的静态文件。执行器在使用中学到的状态（账号歇到几点、用量）不是配置：单独存，不参与“它的配置有没有变”的判断。协议事实和不变量（外部系统的上限、状态机规则）不是配置，不暴露。
- 面向用户的文字用中文大白话；代码注释用英文，只写代码看不出来的原因。

- **总控调用与已提交操作分开记录。** 工具 HTTP 入口记录当前项目、回合和经过处理的参数与返回。账本变更携带调用编号，在原业务事务里提交。可重试的建任务在同一事务中登记项目内操作编号、参数摘要和结果。一批合并事件共享同一个回合，可从任一条已记录的事件查到。提交和模型收讫各有证据。见 [终态架构 §4](docs/design/terminal-architecture.md#4-一条可展开的工作轨迹)。

`read_wiki` 从获准的 Git 版本读取 `raw_frontmatter` 和标准元数据。Wiki 写入在 `checkUpdate` 继承省略的元数据原文，再归一化 `owner`、`scope`。页级 CAS 按目标路径的 Git blob 与该页内容摘要、修订号比较，对不上回 `stale_snapshot`；同一个 `operation_key` 重复提交只认领一次。项目房间自动补齐维护者和适用范围，共享页显式清空已有有效 `owner` 或 `scope` 会被拒绝。共享页缺项通过 `warnings` 回显并由巡检报告。外部 Git 同步只更新索引与巡检报告。配了远端的库提交后自动非强制推送并核验远端 ref，没配远端的标成「仅本地」。详见 [知识与技能](docs/design/knowledge-and-skills.md#2-写入四道硬护栏与单轨提交)。

`list_leads` 复用账本分管视图的可编辑配置，Wiki 前缀空值为 `[]`，未设置的默认目标和休眠天数为 `null`。编排和知识 MCP 共用 `service/tool-schema.ts` 校验和导出参数。nullable enum 的导出用 `anyOf` 表示合法非空枚举与 `null`，Gemini 对无枚举的可空字段沿用 `nullable: true`。

聊天框引用的项目可见性、分页和固定提交读取约定见 [控制台设计](docs/design/console.md)。补全与发送共用项目机器范围和条目绑定规则。历史 Wiki 页面按授权的 Git 提交读取。

## 软件与文档同一 PR 交付

影响用户操作或契约时，同一 PR 更新 `README.md`、`README.zh-CN.md` 和对应文档站入口，运行 `npm run docs:check`。PR CI 另构建 Pages，并对真实临时账本运行演示种子。

| 改动面 | 文档站和维护入口 |
| --- | --- |
| 控制台 UI、视觉、导航 | 改对应的架构、运维、快速上手、账号指南、客户端页或站点首页；路由和导航同步 `docs/design/console.md`，界面图随真实页面更新。 |
| 控制面、执行器模型、档位、复核、MCP | 改相关 `docs/guide/` 指南或配置与 CLI 参考；默认值同步双语 README，四个 Wiki 工具名和 grants 同步知识指南的表。 |
| 安装、部署、升级、自启 | 改快速上手、远程接入、运维或 CLI 参考；部署入口变化同步 `docs/deploy.md`。 |

路径门禁和本地复现方法见 [站点维护说明](CONTRIBUTING.md)。历史证据标明版本并限在明确的历史段落，当前操作说明须可用。

## 怎么改

远程分管确认未送达时，保留上下文，消息回队，仅该分管退避重试。可能已送达时保留原回合及令牌，退避续查。瞬态写 `remote_notice`，停摆写 `error`。见 [domain-leads.md §5.2](docs/design/domain-leads.md#52-内网机器托管placement--machine节点协议-node_protocol--7-能力协商扩展)。Node 在 poll 直接读最后完成的输出容量与引用快照，状态查询只读分管回合内存。

- 产物名由 `service/releases.ts` 的跨平台规则校验，允许合法 Unicode，拒绝控制字符及不可见的格式字符，单个文件名最多 255 个 UTF-8 字节。任务页从轮次当前登记下载文件并核对摘要，取回失败在交付产物区展示。任务上线结果以安装器写回的轮次和尝试编号为依据，宿主机升级记录在设置页查看。

- 额度页只合并已确认属于同一订阅和线路的登录。机器汇报的官网钱包与网关读数按当前线路取用，无法归属的读数不参与派发。登录凭据和派发状态仍按各自的登录记账。额度读取的 401 绑定发出请求的凭据引用，429 按响应是否带有效窗口呈现。详见 [usage.md](docs/design/usage.md)。

- 上游瞬态断连的判定只有一处：`shared/transient-error.ts` 的 `isTransientNetworkError`（`Gemini agy acp` 那条独立 `⚠` 横幅另有严格锚定的 `isGeminiInlineErrorBanner`）。所有调用点先判 `auth`/`quota`，再判网络瞬态；负责人回合的自动重试还必须同时满足「这一回合零副作用」（没有工具被接纳，且该消息下没有 `message.reply` 之外的已提交变更），间隔与次数由 `transientRetryDelaysMs` 一处决定（默认 3 秒/10 秒/25 秒，最多 3 次），重试前必须 `clearUnfinalizedReply` 并关闭脏上下文。Worker 侧的启动期切流只在 `settleRun` 的 `startupNetworkFailure` 六道门禁全中时发生，短冷却复用 `login_state.rest_until`/`rest_streak` 并靠 `TRANSIENT_REST_REASON` 与额度歇息区分（`quota-group.ts` 不把它并给同订阅的其他登录）。
- 测试写在实现之前，每个测试文件开头先写它防的失败方式。修 bug 先写复现它的失败测试。
- 测试默认目录只有 `service/home-paths.ts` 一个出口，依据首次捕获的当前进程测试身份防护，不信任调用者可裁剪的 env。所有根测试入口先导入 `tests/guard.ts`，它在测试运行时的子进程创建出口保留身份，`env: {}` 也不能丢失；生产不替换进程 API。安装脚本是尚无 Node 时的 bootstrap，不能调用 TS 出口，必须在计算默认程序目录之前识别相同测试身份并拒绝。
- 测试碰不到主人的安装：在测试里（`node --test` 或直接跑测试文件），默认的数据目录和程序目录一律报错，每个测试自己给 `TYCHO_DATA`、`TYCHO_PREFIX`。沙箱挡得住写目录，挡不住发到本机端口的请求。
- `npm test` 和 `npm run typecheck` 都要过。全量测试通过本机排队减少多套同时跑（`scripts/test.ts`）；端口被其他程序占用时会说明并直接跑，包装进程被强杀时它起的测试可能仍在跑。只带 Node 选项（如报告器）仍是全量；带值的 Node 选项写成 `--name=value`。只跑几个文件用 `npm test -- tests/x.test.ts`，不排队。改了 `console/` 或 `shared/`，还要过 `npm run test:console` 和 `npm --prefix console run typecheck`（依赖先装：`npm --prefix console ci`）；动了页面的布局或它和服务的往来，再跑一遍浏览器冒烟 `npm --prefix console run e2e`（用本机已装的 Edge，不下载浏览器）。
- 修随机失败的测试、缩短慢的测试文件、审阅这两类改动，照 [docs/test-stability.md](docs/test-stability.md) 做：在拥有者处找根因、等真实事件，不用重试、调大时限或加等待盖住；复现时序失败的加压脚本是 `scripts/load.ts`。
- 前端测试等具体的结果；没有结果可等、要证明“什么都没发生”时，用测试脚手架的 `holdClock()` 加 `pass()`，不用固定轮数的等待。
- 适配器改动必须对着 `tests/fixtures/` 里的实录跑契约测试；升级 CLI 先补新版本的实录。
- 加账本 schema 版本时，除了版本的表清单，还要在 `tests/fixtures/ledger/` 留一份上一版本的 schema（用当时的程序建库导出），迁移测试对着它建旧账本。
- 故障验收以设计 §11 的七组公共结果为准，覆盖提交前后的崩溃点，不只跑正常路径。
- 改同一个约定时一起改代码、设计文档和 AGENTS.md。

## 布局

微信私聊入口见 [weixin.md](docs/design/weixin.md)：`channels/weixin-api.ts` 只适配官方 iLink 协议，`service/weixin.ts` 保管私有收发恢复记录；项目分流复用 `front-desk.ts`，通知复用既有 Outbox。配置只在控制台「设置 → 微信」。微信和企微按渠道隔离白名单与消息，bot 命名空间隔离会话。发送未确认不得盲重发，断开或换号也保留发送结果摘要。

任务反馈只写既有 `change` 的 `task.feedback`，保存原任务及轮次修订，`get_task` 可按原项目权限读取，不启动新轮次或直接发布知识。定义在 `shared/task-feedback.ts`，写入在 `service/task-feedback.ts`。事实查阅、录制事件回放、冻结规则隔离评测各自独立：Console 回放只读已保存事件，评测只经 `service/replay-console.ts` 接受冻结案例；CLI 与服务共用 `service/replay-ready-notice.ts`，不得另实现一套或接受外部代码路径。

Worker 诊断正文保留按 `site.diagnosticEvents`、`site.diagnosticLimitKb` 和 `retention.endedDays` 控制。Runner 的 `diagnosticsPolicy` 是数量及字节预算的唯一来源，硬解析安全界独立保留。裁剪留下缺口和持久游标，任务回执、摘要和状态仍由账本保存。发送结果未确认经 `DeliveryUncertainError` 立即停止自动重试；主人确认收到只记通知审计，不重发、不验收任务。

回执里无法识别的报告引用保留为带问题的报告元数据，读取前拒绝；独立复核绑定登记的文件和正式报告。回执声明「最后一条消息」的报告属于正式交付，随被采用的首次结算写入同一事务的 `run.report`，不依赖诊断保留期。正文、摘要与来源只有一份，列表投影不带正文，文件和最后回复共用既有报告读取入口。历史恢复、报告审阅与知识引用的边界只在 [派发档位与跨模型独立复核](docs/design/roles-and-tiers.md) 定义；不可从诊断尾巴补成完整报告，也不可重新结算或采用旧修订的迟到结果。Wiki 的读取与写入按 [knowledge-and-skills.md §4](docs/design/knowledge-and-skills.md) 的项目授权，不作为原始报告的读取入口。

审阅任务当前修订的 `goal`、`scope`、`acceptance` 随下一轮送达，作为额外核验要求与补充材料；冻结的 `review_of` 基准不变，旧 Run 快照不改，不自动附作者轨迹。引用的内容只作证据，不能代替审阅结论；细则见 [独立复核与验收](docs/design/roles-and-tiers.md#独立复核与验收)。

同一用户的不同安装各管理自己的 host、node 自启，统一由 `cli/autostart.ts` 按显式 `ServiceSpec` 和既有 `ownerId` 寻址。新定义使用稳定后缀，明确属于本安装的旧固定名继续沿用；不占用未知或外来的固定名，也不因别家卸载而换名。专属后缀冲突、不可读、同时有两份 owned 定义，或旧混合入口中已知包含本安装但归属不一致时，拒绝管理这些定义；不能丢弃已知归属再新建入口。状态的 mine 只表示完整且无歧义的归属；部分已知归属由 ownedEntry 保留，调用方不再把它猜成可管理。定义位置与日志入口由此处提供，状态和失败提示不重算名称。安装、状态、启停、卸载、升级、远程移交和 doctor 共用此出口，不依赖先前 state 查询。首次安装自启使用当时 `TYCHO_DATA`，随后按本安装记录管理；每 prefix 每角色一个数据槽，host 不隐式启动 Worker。常驻 Linux 节点远程移交走协议 v7 零参闭集命令 `handover_service`（`POST /api/machines/:id/handover-service`，绝不重排投递，老节点未知命令回 `501`）：仅在空闲且 `installed && mine && !running` 时通过 `systemd-run --user --collect` 瞬态单元等待旧进程退锁退出并 `reset-failed` + `start`，硬断言绝不触碰 `host` 单元；`tycho node service install --takeover` 先写并启用定义，确认空闲后优雅停旧客户端再拉起托管。`POST /api/node/release` 与 `GET /api/node/release/package` 允许未撤销、未过期的算力池令牌（`typ_...`）严格只读访问（不写 `noteRelease`、不暴露跨池数据，其余路由一律 `401`），供 `tycho node join --sync-release-before-join` 在 `join` 前硬校验 SHA-256 与版本后一次性切换至独立 `bootstrap-releases/<version>` 目录（`TYCHO_NODE_BOOTSTRAP_SYNCED=1` 防递归，池令牌经 stdin `--token-fd 0` 传递，不破坏 `--ephemeral` 运行期零热更新）。步骤见 [部署](docs/deploy.md)。

| 目录 | 放什么 |
|---|---|
| `service/` | 账本（含按版本逐步迁移与 v60 → v61 的知识库并轨）、状态机、派发、结算、Outbox、触发器（`triggers.ts`）与时间规则（`schedule.ts`）、企微前台（`front-desk.ts`）、主动推送的分级与提醒（`pushes.ts`）、企微消息的标记与页面链接（`present.ts`）、降级模式、HTTP 接口（对内、对外两个监听）、到门牌的连接、配置项登记处、账号、机器和机器自己的登录（含凭据保管、Codex 主机单点续期与无刷新租约 `codex-auth.ts`、设备码登录会话 `codex-login.ts`、挑选 `pick.ts`）、知识与技能（Git Wiki 库 `wiki.ts`、四个 Wiki 工具 `library.ts`、快照与总控里的渲染 `wiki-brief.ts`、Wiki MCP `knowledge-mcp.ts`、目录技能 `skill-catalog.ts` 与 Git 技能源 `skill-sources.ts`）、自检 |
| `adapters/` | Claude、Codex（含 OAuth 租约编解码与隔离目录装配 `codex-auth.ts`）、dsh、Gemini（`agy`）适配器 |
| `runner/` | 判定表、输出读取、进程核实、节点通道（`node-channel.ts`，机器自己连回来时走它）、快照与 brief（`snapshot.ts`）和平台的交付约定（`conventions.ts`） |
| `node/` | 机器上的客户端（`tycho node`）：加入、长轮询、跟着主机换版本（`follow.ts`）、外面的看守进程（`node/cli.ts`，退 75 就从 `current` 重起）、每轮一个看管进程（`watch.ts`，起 Worker 之前按 `source.json` 与可选 `workspace.json` 准备代码：新可写仓库绑定通过 `thread-worktree.ts` 分配独立 linked worktree 并持租约、既有旧检出线程沿用 `tasks/<任务>/<绑定身份>/`、独立复核克隆到本轮 `runs/<轮>/repo/` 并在取源后销毁托管凭据、工作目录来源核一下就用）、本机进程归属与停止（`hostprocess.ts`）、这一轮的目录与记录（`runbox.ts`） |
| `channels/` | 企业微信长连接（WebSocket 客户端、流式回复、卡片）、Console 对话通道 |
| `console/` | 控制台的前端工程（源码在 `src/`，基础组件在 `src/components/ui/`，浏览器冒烟在 `e2e/`，构建产物在 `dist/`，不进仓库） |
| `shared/` | 服务端和控制台共用的纯数据与纯函数 |
| `skills/` | tycho 这个项目自己的做法（怎么用到达机器上的代码、跑测试、打包、把产物放哪），随代码到达（仓库 clone 或发布包）；不是主机那份技能目录（`<dataDir>/skills/`），也不进发布包 |
| `cli/` | `tycho` 命令：运行、停止、开机自启、自检、升级、卸载；`npm run stop`、`npm run login-link` 是它的两个入口 |
| `install/` | 一行安装脚本（Linux/macOS 的 `install.sh`、Windows 的 `install.ps1`） |
| `scripts/` | 打发布包、全量测试排队（`test.ts`）、复现时序失败的加压脚本（`load.ts`） |
| `tests/` | 测试与实录 |
| `docs/` | 设计、审阅、实测 |

- **总控执行器和身份：** 可路由由适配器声明；Codex 使用 app-server，托管 Codex 账号缺密钥时停下，不能退回机器登录。上下文记执行器，旧记录按 Claude；切换执行器换上下文。Windows 的 npm 包装器经 `node/launch.ts` 解析。Claude 与 Codex 分别生成配置，MCP 文件只写一次并限制权限。
- **主机集中账号与无刷新租约：** Codex ChatGPT 订阅账号在主机经 `codex login --device-auth` 取得授权后，唯有主机持有并单飞续期 `refresh_token`（原位原子更新密文文件、保持 `credential_ref` 不变，避免在途 Run 失配）；下发给 Worker 与总控的租约一律剥离 `refresh_token`，并在轮次独立 `CODEX_HOME` 中写成 `cli_auth_credentials_store="file"` 的 `auth.json`，不触碰系统 Keyring。Gemini（`agy`）托管账号通过 `GEMINI_API_KEY` 加快照 `tier.json` 自动注入 `"modelProvider": "gemini"` 分发到所有机器（禁止档位自写 `modelProvider` 以防静默回退本机 Keyring）；Antigravity 个人订阅受限于系统原生 Keyring，仍作为机器自己的登录使用。

- **项目归属与目录。** 新环境可使用 project-home 初始化服务签名身份。移交持离线锁，源冻结写权后才签发绑定目标和代次的凭证，目标安装账本后才取得写权。源拒绝冻结过期包时，目标可以显式换用同源、同代次的新包。归属数据库留在普通备份边界之外。目录读授权只服务导航。企微聊天选择是渠道本地状态，项目冻结后原机器人可重新绑定其他项目。迁移与回退演练覆盖旧端恢复、第三服务、目标重复导入和目录滞后。
- **项目知识和文件交接。** v2 包搬账本里归这个项目的行和按原登记读取的普通文件；知识点页面留在主机的 Git Wiki 里，库、页面与授权都是服务级对象，不随包复制——随行的是各轮快照里已经冻结的 Wiki 输入。交接核心在入口归一后依次准备文件、安装账本、切换归属；仍读真实 v1 并按输入格式冻结。不搬其他项目历史、凭据或在途副作用。规则见 [project-handoff-materials.md](docs/design/project-handoff-materials.md)。
- **签名来源回程。** 回读只承认来源当时受理的火次与现行授权。回读正文需源配置允许且随原受理固定，由总控另交给来源。控制台正文和 Worker 产物使用其原权限。回程签名和投递签名的域分开。
- **新可写 Git 仓库线程工作区与租约生命周期（Wave 2E-7）。** 保持 `NODE_PROTOCOL = 7` 与 `source.json` 形状不变，仅对新建可写仓库绑定在快照写入可选 `workspace` / `workspace.json`（由 `runner/snapshot.ts` 按 `(thread_id, binding_key, generation)` 经 `safeWorkspaceKey` 生成键并记入 `auth_domain`）。`node/source.ts`（`prepareRunSource`）在同授权域受管克隆下经 `node/thread-worktree.ts`（`acquireWorkspace`）获取由真实 watch PID 持有的 linked worktree，已有旧脏 checkout 目录的旧线程一律沿用原路径不迁移，独立复核保持每轮专属克隆并销毁托管凭据，`folder` 原地、无源空目录。`node/watch.ts` 将真实 `cwd` 交给 `node/launch.ts`、Worker、`node/source-head.ts`（轮前/轮后 HEAD 与有界 `diff.json` 同目录取证），并在正常结束、失败、停止或启动失败时统一于写 `exit` 前 `releaseWorkspace(..., { mode: 'keep' })`。`node/client.ts` 重启经 `inspectWorkspace` 核对 PID 启动身份后保守调用 `pruneStaleLeases`（未知或脏目录一律留存）；`node/runbox.ts` 与 `service/retention.ts` 保留期清理先核验活跃租约与工作区身份再摘除；`service/dispatcher.ts` 续接原生会话前经 `workspaceResumeCompatible` 核对 `origin`、`workspace_dir`/`binding_key`、工作区键、`auth_domain` 与代次。详见 [nodes.md §1.7](docs/design/nodes.md) 与 [code-sources.md §2](docs/design/code-sources.md)。
- **逻辑通知分流与唯一物理 Outbox 链路（Wave 2E-8）。** `service/pushes.ts` 统一接入 `service/notification-routing.ts`（`classifyNotification` / `createOutboxRouter`）与 `service/ledger-notification-store.ts`（经按需重绑代理兼容 `Db.reopen()`，绝不持有已关闭 SQLite 句柄），`service/outbox.ts` 与 `service/outbox-sender.ts` 保持唯一物理发送路径、严禁旁路直发。分流遵循阻塞优先、`ready_delivery` 依 `notifyOwner`、`node_unverified_offline` 依 `blocksActiveWork`；夜间免打扰按显式 `push.quietHoursUtcOffsetMinutes` 与跨午夜规则计算本地分钟，紧急旁路须 `event.urgent` 与 `push.quietHoursAllowUrgentBypass` 同时允许；同 `(recipient_key, event_key)` 同 `payload_hash` 幂等重放、异载荷抛 `NOTIFICATION_KEY_CONFLICT`；每 `(breaker_scope, breaker_epoch)` 最多一次未压制中断通知。单事务原子提交 `notification_batch`、成员 `push` 与各目标渠道 `outbox` 行（绝不在网络发送 `await` 期间持有 SQLite 锁）；多渠道独立结算明确成功、明确失败（非 Error 抛出或空消息错误亦不误判 `sent`）与未确认（`unknown`），对 `unknown` 或已部分送达的批次严禁自动重发、退回重试或新建 key 再发；正式报告仍仅随结算保存，绝不从诊断尾部补齐。迁移前 `route_status IS NULL` 旧 `push` 与存量 `outbox` 沿原状态完整排空，既有待答提醒、每日简报及成果补充文字保持兼容。详见 [project-sessions.md §2.1](docs/design/project-sessions.md#21-主动触达)。
- **有证据的 Wiki 自动整理与触发边界（Wave 2E-9）。** `service/wiki-consolidation.ts` 将 `service/ledger-consolidation-store.ts`（保留 PR #76 两阶段 SQL 分页下推，绝不退回全表扫描 `run.snapshot_json`，并经 `Db` 句柄按需重绑透明兼容 `Db.reopen()`）与 `service/consolidation.ts` 接入 `service/{main,session-host,ledger,wiki,settings}.ts`，维持 `SCHEMA_VERSION = 67` 与既有只读巡检 Worker 只报告行为不变。首版仅从主人决策、已采纳 Run（含历史证据与独立通过复核，排除 `tellRouter` 生命周期回声与未采纳/失败轮次）和显式 `task.feedback` 提取结构化结论，普通事实须 ≥2 份独立非外部证据、外部证据须绑定同证据集主人确认，严守房间边界、`## My Notes` / `<!-- tycho:human-locked -->` 锁定区、已撤回与重复 digest。三大触发边界为：维护时钟按 `wiki.consolidationIntervalMs` / `wiki.consolidationBatchLimit` 限量扫描（整页结果全部确定后才推进 nightly 游标）、`session-host` 在 Host 可观测上下文重建前执行 `pre_compact`、`ledger.concludeThread` 同事务登记 `pre_archive` 意图并在事务外异步排空；单线程整理绝不移动 nightly 全局游标，任意整理失败绝不阻断或回滚原归档、重建或 Run 结算。全部 Git 写入（`wiki.submitUpdate`）均在 SQLite 事务外执行，崩溃后先按 `operation_key` 经 `wiki_commit` 与 Git trailer 对账认领（`indeterminate` 绝不盲重试），`wiki.revertCommit` 同事务登记被撤回整理 digest 防止后续任意模式或重启复活。详见 [knowledge-and-skills.md §5.1](docs/design/knowledge-and-skills.md#51-有证据的自动整理wave-2e-9)。
