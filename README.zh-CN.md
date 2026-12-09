<div align="center">
  <img src="assets/tycho-logo.svg" alt="Tycho" width="48" height="48" />
  <h1>Tycho</h1>
  <p><strong>自托管的原生 AI Agent 编排控制面。</strong></p>
  <p>
    <a href="https://xainechaeson.github.io/tycho/">产品官网</a> ·
    <a href="docs/README.md">文档中心</a> ·
    <a href="https://github.com/XaineChaeson/tycho/releases">发行版下载</a> ·
    <a href="README.md">English</a> ·
    <a href="LICENSE">MIT</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/preview-console.png" alt="Tycho 派发图中的父子线程与独立复核" width="100%" />
</p>

Tycho 直接编排你本机与服务器上已有的原生 CLI —— **Claude Code**、**OpenAI Codex**、**Gemini (`agy`)** 与 **DeepSeek (`dsh`)** —— 用一本零运行时依赖的 SQLite 账本统一调度多台机器、多份订阅、任意 IM 与多端客户端。

新建日常助手时填名字，可选填希望它长期怎样帮你。以后在智能体设置的「职责与偏好」修改常驻 Wiki 说明。系统页支持直接搜索设置，在「通知」中可配置免打扰时段、时区和紧急例外。

---


手机上按回车换行，写好后点「发送」。外接键盘也可用 Ctrl+Enter 或 ⌘+Enter 发送。桌面上按 Enter 发送，Shift+Enter 换行。

对话输入框上方会显示智能体正在做什么、已经用了多久。回复结束后，点步骤数可查看执行经过。侧栏顶部直达派发、收件箱与定时，智能体按分类排列，已归档的智能体可在列表末尾找回。

在侧栏或手机顶栏查看账号额度。没有读数的冷却账号显示「限流冷却」，实际测得余量为零时显示 0%。在聊天现场可以点开文档核对。智能体的「记忆」显示它能读到的私有与共享页面，从全局「记忆库」管理库，从「技能」管理技能目录。收件箱角标只数需要你处理的事项。可以批量稍后提醒，到「AI 已代办」抽查负责人的结论，或在历史里检索以往决定。在任务详情展开「派发 Brief 与本轮输入」，可对照当前任务要求和选中轮次的冻结材料。

在「账号与机器 → 机器与算力池」查看每台机器已安装的执行器和版本。展开「机器管理」可以重新登录、测试连接或查看移除受限的原因。遇到来源不明的输出，点「查看任务」可按机器核对。

打开**派发**，悬停任务即可追踪它的全部上游与下游。切到泳道时间线，括号标出整条分支的起止，彩色条区分各轮执行，行末列出累计运行时长。在手机上，复核卡片会标出谁派发了这次复核、复核的是哪条任务。**定时**按下次触发时间汇总各智能体的规则和预约唤醒。保存规则副本后会打开副本详情，即使它与原规则同名。手机顶栏可一击查看额度。手机选中消息正文后，点输入框上方的「引用」。在同一浏览器标签页刷新，引用、草稿和已上传附件仍按话题保留。

智能体有「对话、线程、定时、文件、记忆、设置」六页。派发图、实时线程和任务详情都显示本轮实报的模型。只有派发时的配置可用时，型号前会标明「档位模型」。泳道时间线可快切活跃窗并标出空闲断点。在手机上向上翻阅历史时，流式回复会保留阅读位置。

## 核心设计

**Tycho（账本 v68）在多台机器、多份登录之间异步派活，并记录可验收的交付。** 同机的调查、修改、测试与返工可以留在一个原生 Harness 会话，继续使用本机工具、内部 subagent 和 Skill 流程。

| 你要做什么 | 在 Tycho 中怎样完成 |
| --- | --- |
| 选择预算 | 任务默认 `standard`，例行工作可选 `light`。在 **「设置 → 执行器默认档位」** 集中配置模型和推理强度。托管账号、本机登录和算力池登录可以按档覆盖。 |
| 核对智能体的上下文 | 打开智能体的「记忆」，选择负责人、分管或目标机器上的 Worker，查看常驻 Wiki、按需目录、技能交付方式和组装后的 Prompt 原文。 |
| 调整共享 Wiki 授权 | 在「记忆库 → 访问与授权」选中智能体，按目录设置读写范围。核对覆盖页数后保存。 |
| 为这条消息新建的任务选派发方式 | 在智能体对话框打开「派发意图」，选择派发预设或偏好执行器，再发送消息。档位和偏好按发送时的选择生效，执行器偏好只在可用槽位内优先。 |
| 指定上下文 | 在项目聊天框输入 `/` 选技能，用 `@` 引用项目可见的 Wiki 页面、文件、任务、机器或算力池。 |
| 让同一个 Worker 接着做例行工作 | 负责人在 `create_task` 或 `update_task` 传 `pin_thread: true`。恢复时优先看到该线程，下一次用 `continue_task` 追加要求，原生会话可用时接着跑。 |
| 重试机器托管的分管 | 托管机器未收到回合时，分管保留消息并自动重试。也可在项目对话中选中该分管，点「立即重试本分管」。其他负责人继续工作。 |
| 重试被上游断连的回合 | 负责人回合遇到上游瞬态断连（例如 `There was a network issue connecting to the server`，或 503）且这一回合没有提交任何操作时，自动按 3 秒 → 10 秒 → 25 秒退避重试，最多 3 次；期间的半截草稿清掉，下一轮基于账本恢复材料重建干净上下文。只有重试都耗尽才落入「未完成」，通知里写明原因。已经提交过操作的回合绝不自动重放：「重试」按钮只在零副作用的未完成卡片上出现。 |
| 检查机器 | 机器页分别列出 Host 托管途径、非系统服务托管在线提示与本机 CLI 登录。算力池「需处理」仅计换版失败与协议不兼容（兼容版本差降灰显示），成员未收口任务排除 `running` 且可点直达详情，退役实例可标记已销毁或保留外部实例；CLI 可更新项与常驻机版本矩阵逐项对应。 |
| 退池后保留外部实例 | 负责人调用 `retire_pool_node` 时传 `keep_external: true`，节点注销时自动记为保留。已注销的节点可用 `confirm_machine_retained` 补记。 |
| 休眠或唤醒算力池资源 | 算力池可选绑定中立的云资源提供方（`node_pool.provider_binding_json`；所有诊断与审计只输出 `describeBinding()` 脱敏摘要、绝不泄露 `secretRef`，未注册厂商 `kind` 明确报 `unsupported_kind` 而不伪造成功）。在控制台 **「算力 → 机器与算力池」**（`#/compute?tab=machines`）可直接查看脱敏后的提供方摘要、实例状态与未决操作，并经原生 `<dialog>` 二次确认（默认焦点在「取消」）触发休眠、唤醒与对账、直白展示双门禁拒绝原因（`#/dispatch` 仅在存在相关状态时给出克制提示，未配置时零噪声）；底层经 `GET /api/pools/:id/compute` 与 `POST /api/pools/:id/compute/{park,wake,reconcile}` 驱动同一套事务化引擎（`compute_instance` + `compute_operation` 及每资源唯一未决部分唯一索引）：外部调用前先提交 `queued` 意图并释放 SQLite 锁，`confirmed` 分支在单事务内原子校验实例 revision CAS 与终态落账，同操作键同意图幂等重放、异意图冲突拒绝，重启仅按提供方 `status()` 核实未决操作不盲重发；休眠与销毁共同核实在跑轮次、未收口任务/远端会话、待传输出与近期待用调度，销毁另核明确授权与可重建证据；既有 `retire_pool_node` / `keep_external` / 人工确认事实完全独立，机器名或注销成功绝不冒充提供方资源确认。 |
| 取得独立结论 | 跨模型独立复核默认关闭。代码、文件或非代码报告均可绑定复核；用 `review_focus` 写明要查的风险或证据，新会话会回避参与制作的执行器。 |
| 拍板一个决策 | 答复以账本受理为准：卡片当场就地确认、不等整页重读，决策台随即切到下一条待定决策。任务完成或放弃后，旧问题卡只供查阅。迟到的答复返回 HTTP 409。 |
| 交接产物 | 账本核对产物修订、所需裁决和验收授权，要求主人验收时保留待办。合入与发布分别按项目授权处理。 |
| 跨项目协作 | 同一主机上的项目负责人用 `message_project` 直接协作，无需配置。主人和内部触发的来件按收件项目的授权处理，外部入站在只读模式下不得调用 `message_project`。答复继承来源并返回发起项目唤醒负责人。 |
| 防止失控循环与越权 | 验签入站与消息在原事务完成幂等受理（重复件零配额、载荷冲突回 `409`、忽略正文伪造的 `root`）。工具发现与调用统一按整批 `external > owner > internal` 来源、项目与分管授权交集、全局/项目/分管/恢复单调暂停代次及双硬熔断（60 秒根链 30 / 作用域同来源 120 速率上限，以及 10 分钟内 5 次技术失败与单槽半开探针）收口；Host 以内部身份结算 `external` Run 并在后续事件中完整保留 `external` 来源。 |
| 隔离外部请求执行 | 外部请求在起任何进程之前先经 `authorizeExecution` 分流：外部写操作或跨权限域复用会话直接 `denied`；默认外部查询走 `host_typed_query_only`（强制空目录、不暴露项目代码目录、不派发普通原生任务）；仅当 Host 侧显式配置 `external_isolation_trust`（`PUT /api/machines/:id`）、v7 节点可选字段 `isolation` 报出匹配当前 `bootId` 且在有效期内的 `startupProbe`（保持 `NODE_PROTOCOL = 7` 双向兼容）、对应执行器适配器声明 `isolation.supported: true` 且节点具备实测 OS 沙箱后端时，才放行 `isolated_native_readonly` 且严禁下发宿主凭据。未实测沙箱的平台与内置适配器诚实报告 `supported: false`，绝不静默降级为普通未隔离原生进程。 |
| 隔离新可写 Git 仓库线程 | 新建可写 Git 仓库绑定在同授权域受管克隆下为线程分配独立 linked worktree（`node/thread-worktree.ts`，保持 `NODE_PROTOCOL = 7` 双向兼容并附带可选 `workspace.json`），由真实看管进程 PID 持租约并在正常结束、执行失败或启动失败时以 `keep` 释放，供后续轮次热复用，同时在同一真实工作目录采集轮前/轮后 HEAD 与有界 diff。已有旧脏检出的旧线程严格沿用原路径绝不迁移；独立复核继续使用每轮专属克隆并在取源后销毁托管凭据；本地文件夹与无源任务保持既有路径。节点重启先核对 PID 启动身份再保守清理陈旧租约（保留未知与脏目录），保留期清理核验活跃租约与身份后再摘除，派发器续接原生会话前核对 `origin`、工作区目录/绑定键与代次。 |
| 可靠分流与送达通知 | 逻辑通知统一经 `service/notification-routing.ts` 分级并由 `service/ledger-notification-store.ts` 落账，`service/outbox.ts` 与 `service/outbox-sender.ts` 保持唯一物理发送路径。阻塞请求优先，就绪交付依 `notifyOwner`、节点离线依 `blocksActiveWork` 分流；夜间免打扰按显式 UTC 偏移与跨午夜规则判定，仅当事件 `urgent` 与策略 `push.quietHoursAllowUrgentBypass` 同时允许时才即时穿越；每个熔断开路代次最多一次未压制中断；同键同载荷幂等重放、异载荷显式冲突；单次 SQLite 事务原子固定批次、成员与各渠道出站行（绝不跨网络持锁），多渠道独立结算且对未确认（`unknown`）结果严禁自动重发或新建 key 重发；迁移前 `route_status IS NULL` 旧推送及既有待答提醒、每日简报与成果补充文字平滑兼容排空。 |
| 有证据地沉淀领域知识 | `service/wiki-consolidation.ts` 将 `service/consolidation.ts` 与 `service/ledger-consolidation-store.ts`（保留两阶段 SQL 分页下推与 `Db.reopen()` 透明重绑）接入三大边界：维护时钟按 `wiki.consolidationIntervalMs` / `wiki.consolidationBatchLimit` 限量扫描（仅整页结果全部确定后才推进 nightly 游标）、`SessionHost` 可观测上下文重建前执行 `pre_compact`、`concludeThread` 归档同事务登记 `pre_archive` 意图并异步排空。首版只从主人拍板决策、多源印证的已采纳轮次与显式任务反馈提炼结构化结论写入项目房间，严守房间边界、`## My Notes` / `<!-- tycho:human-locked -->` 人类锁定区、外部来源污染门禁与单线程不移游标约束。所有 Git 写入均在 SQLite 事务外经 `wiki.submitUpdate` 执行页级 CAS 与按 `operation_key` 崩溃对账（未知结果绝不盲重试），`wiki.revertCommit` 同事务记下被撤回摘要确保跨模式与重启永不复活，整理故障绝不阻断原归档或上下文重建，既有只读 Wiki 巡检 Worker 保持只报告不变。 |
| 演练 v66 → v67 升级 | 对 `~/.tycho` 与 `TYCHO_DATA` 之外的离线 v66 副本运行 `node scripts/rehearse-ledger-v67.ts --source <离线副本.db> --workdir <空隔离目录>`。脚本拒绝在线数据目录与原地操作，逐项核验 14 项 GO / NO-GO 判据（schema 同形、存量列有序 SHA-256 保真、`ledger.before-v67.db` 回退、Wiki 重跑幂等及峰值磁盘/写锁/窄读延迟）并输出脱敏 JSON / Markdown 报告；主机热升级重启期间旧节点长任务连续性与 §11 七类故障恢复由 `tests/upgrade-live-worker.test.ts` 验证。 |
| 推进队列 | 事件提交后唤醒调度器，跨项目批量派发。同一修订若有可信未开工证据，符合早失败条件时可在原池另选合格登录一次；Worker 在启动窗口内丢了网络又零产出（没有工具调用、没有用量、没有回执）时，同样换一个合格登录一次。两种情况都让原来那份登录短歇：2 分钟起、每次翻倍、上限 10 分钟，且不波及同订阅的其他机器。 |
| 更新桌面客户端 | 桌面源码树变化时，发布流程要求三段壳号严格递增。只有主机变化时可以复用已校验的桌面安装包。 |
| 搬移备份 | 新轮次按 SHA-256 共用相同的冻结附件内容。复制整个备份目录，一并带上其中的 `snapshot-objects/`。旧快照内嵌的附件仍可恢复。 账本中有这类引用时，自动回退要求上一版 Host 至少为 1.2.0。要退回更旧的 Host，请先停服并恢复与旧版配套的升级前备份。 |
| 排查主机停顿 | 以 `NODE_DEBUG=tycho-host-timing` 启动主机，可记录受监测的同步操作中超过 500 毫秒的类别与耗时，与 `host_event_loop_lag_ms` 对照。 |
| 恢复中断的操作 | 并发请求主机升级只启动一次。主机重启后会向算力提供方核对未决休眠，用原操作编号和参数重放唤醒会返回已有操作。dsh 拒绝思考模式的会话历史时，主机确认普通任务的这一轮已经结束、尚未产生副作用且有健康候选后，每个修订最多自动重试一次。见[生产运维手册](docs/guide/operations.md)。 |
| 查明耗时 | 打开**账号与机器 → 历史用量与性能 → 耗时诊断**（`/compute?tab=usage`），对照排队、执行、复核与等待时间，查看任务拆分和可归因的返工。用量和耗时报表在后台线程读取账本快照，聚合期间控制台仍可处理其他请求。 |

在独立 Git worktree 开 PR 时，把该 PR 的提交号写进回执，复核就会核对这个版本。`artifacts/` 下的文件按相对路径登记，子目录也会保留。

[文档站](https://xainechaeson.github.io/tycho/docs/) · [退役 Role 的架构反思](docs/notes/2026-12-03-role-retirement.md) · [知识为什么只剩一台 Git Wiki](docs/notes/2026-12-03-wiki-unification.md) · [读它的代码走了，等它的队列也得走](docs/notes/2026-12-05-task-contract-retirement.md) · [从默认关闭到默认互通：跨项目协作的反转](docs/notes/2026-12-06-project-messaging.md) · [Wave 2E 内核集成与发布证明](docs/notes/wave-2e-integration.md)

- **100% 透传原生 CLI 与官方订阅** — 直接驱动真实的 `claude`、`codex`、`agy`、`dsh`，完整保留原厂工具链、MCP、技能与订阅额度，不重造套壳循环；负责人回合内实时插入（`steer`，已支持 Codex `turn/steer` 与 Gemini `agy acp` 并发 `session/prompt`）等跨执行器能力均收口在统一 `ADAPTERS` 能力契约，四家执行器均显式声明，核心编排层不写死执行器名称。当同一回合包含开轮合并批次或已确认的回合内插入消息时，`/api/messages` 与 SSE 统一从 `message.take` 派生 `turn_message_id`，控制台把该回合的回复与任务卡锚定在当前页最后一条已确认可见输入之后（排队、退队与 `unverified` 未确认消息不误归）。
- **单 SQLite 持久化账本** — 服务端零运行时依赖（Node 24 + `node:sqlite`）。先落意图再执行，数据库唯一索引保证单任务至多一个活跃轮次，断电重启如实核对现场。执行器报的用量在产生处各记一次：Worker 每轮在结算里记、总控每回合在结果行到达时记（机器托管的分管回合也算）、问额度那一次记在被问的登录上。
- **归档一轮不再读它记下的输入（账本 v65）** — 一轮归在谁名下（角色、档位）和它跑在哪个执行器上，在写入这一轮时就从它的快照解析一次，存成与状态、起止时刻、机器并排的窄列。用量报表、任务卡片和总控的「可续线程」列表都从这些窄列作答，所以统计一年的轮次不再逐条走过每轮的 brief；brief 原文一字未动，凡是要看这一轮本身、续接会话或归档导出的地方，照旧整份读它。
- **只重读变了的那一块（Wave 1 后端）** — 账本每提交一笔带审计记录的事务，事件流上发一条 `changed`，帧里只带这次提交碰到的域名（`domains`）与它落在哪个项目/分管（`project_id`、`lead_id`）；服务端在 200 毫秒窗口里对域名取并集，只有窗口里每一笔都落在同一作用域时才收窄，说不清或不认识的一律退回整刷，绝不漏推。总控与分管每调用一个工具还会实时广播 `router_step`（`id` 就是 `router_call.id`，只带已脱敏且截到 4 KB 的参数，绝不带结果正文），一次读取同时带该回合的步骤摘要——有步骤但没有提交任何变更的回合也在里面，所以「什么都没提交」的自动重试判定不变。侧栏、线程胶囊、切分管与文件抽屉各有轻投影（`projects?view=sidebar`、`tasks?top=1&view=summary`、`conversation?meta_only=1`、`file-catalog` 顺带返回的 `ephemeral_count`），不带这些参数就与原来逐字节一致；同一个请求里每个登录、每台机器、每个已删登录的回合 executor 各只读一次，静态文本按 `Accept-Encoding` 走 brotli 或 gzip。账本仍是 v68，只就地增补两个幂等非唯一索引；`dispatch.presets` 改按常规设置读取路径读回，聊天页的「派发意图」在槽位页保存后立刻看得到。
- **算力池健康状态** —「机器」页与 `list_pools` 显示成员的 Tycho 版本、升级模式及托管 HTTPS 取源能力。正式安装的常驻客户端在空闲时跟随主机升级；Linux 上以手工方式在线的常驻节点，可在空闲时通过 `tycho node service install --takeover` 或控制台 **「交回 systemd 托管」** 按钮（零参闭集命令 `handover_service`，绝不触碰主服务单元）安全交回本机 `systemd --user` 托管。短命池容器可显式选择 `--ephemeral`（运行期不原地热更新），并可选加 `--sync-release-before-join` 在 `join` 前凭池令牌只读拉取并校验 SHA-256 一次性对齐主机版本。
- **零入站 SSH 的多机算力池** — 执行节点通过 `tycho node join` 主动外连主机，支持本机、24×7 公网云服务器、Tailscale 私有组网以及穿透公司代理的 NAT 反向隧道（含 SSH-over-WebSocket `:443`）。
- **统一账号池与剩余额度容错** — 集中托管账号与单机本地登录按 `提供商 × 脱敏身份 × 机器` 统一编排，提供轻量档 `light` 与标准档 `standard`，全站统一剩余百分比口径，支持路由感知 `P1 → P2` 切号、项目级覆盖、本机额度插件与多机空闲自动升级 CLI。任务可声明软偏好 `prefer_executor`：只在当前胜出的槽位里先试，同槽挑不出就静默回退。任务详情会标出偏好何时可能优先于同槽的剩余额度排序。DSH 网关额度和官网钱包各按自己的线路展示。也可用 `preset`（设置项 `dispatch.presets`，默认空）按名展开档位与偏好。从内网或门牌登录控制台后，可用 `GET /api/tasks/:id/dispatch-diagnostics` 分别查看派发预测和已登记轮次。项目工具列出每份可见登录的全局占用及本项目占用。
- **可插拔 IM 与插件级事件触发器** — 内置企业微信长连接、个人微信扫码（iLink）与飞书桥接，开放 `tycho-v1` 双向签名协议与群聊快慢分流接入任意 IM；支持 IANA 时区 Cron、账本事务内生命周期事件（`ready` / `accepted` / `merged` / `released`）与签名 Webhook。
- **知识只剩一台 Git Markdown Wiki，技能与它正交** — 知识是数据目录下的一台 Git Markdown Wiki（零配置建库；需要时绑定私有 GitHub / Git 远端），按各项目被授权的提交读取，写入只有单轨：先校验、再提交，没有提案队列、没有审批、没有按目录的写策略。四道硬护栏决定能不能写：写入归属（本项目房间 `projects/<本项目>/` 加授权里的 `write_path_prefixes`，别的项目房间一律拒绝）、凭据扫描、`## My Notes` 与 `<!-- tycho:human-locked -->` 保护、`external` 入站回合硬只读。配了远端的库自动非强制推送并核验远端 ref；没配远端的库只在本地提交、标成「仅本地」。控制台用**变更记录（Audit Feed）**列出每次提交、逐条一键 `revert`，本机 CLI 另有 `tycho wiki list | log | revert | push`。`read_wiki` 返回原始 YAML 和页面元数据。更新时保留省略的 frontmatter 字段，包括自定义字段。项目房间自动补齐维护者和适用范围，共享页面缺项会在巡检中提示。读与上下文是两件事：授权前缀只决定**这个项目自己的上下文**（常驻注入、默认目录、默认 `search_wiki`）和它能写哪里；总控、项目负责人与执行轮次在**自己点名**一个位置时（`projects/<项目>/` 前缀、`include_other_rooms` 或直接按引用读）可以查阅所在库的任意页面。外部入站回合（绑定群聊里同事 `@` 机器人）会自动收窄回本项目的目录范围，反链也一样过滤；没被本项目挂载的另一台 Wiki 仓库始终读不到、搜不到、写不进。技能是另一回事：`<dataDir>/skills/<slug>/SKILL.md` 目录加账本绑定，另有 Git 技能源。四个工具（`list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`）同时服务总控、各项目负责人与每轮零配置的 `tycho-wiki` MCP。
- **MCP 配置读写** — `list_leads` 返回可编辑的分管配置，包括 Wiki 前缀和默认算力池。任务的可空参数接受 `null`，可指定空任务目录或清除派发偏好。
- **项目文件（账本 v62）** — 聊天上传（含未发送的草稿）、Worker 验收截图和普通过程文档归入「临时附件」，默认保留 7 天。点击「固定为项目文件」即可长期保留。文件抽屉上传的材料和 HTML/SVG 交付物直接进入项目文件。登录后可通过 `GET /api/projects/:id/file-catalog` 分页查看项目文件、轮次产物和正式报告。浏览目录不会从节点取回文件。
- **默认 Console 工作台与轻量全端客户端** — Web 控制台、**3.6 MB Tauri 桌面薄壳**（Win / macOS / Linux）与 **iOS / Android 全屏 PWA** 同源交付。打开默认 `/` 即进入 Console（规范路径 `#/dispatch`、`#/inbox`、`#/schedule`、`#/skills`、`#/wiki`、`#/compute`、`#/system` 与 `#/agents/:id/{chat,work,schedule,files,wiki,settings}`），以统一的石板灰与靛蓝设计变量（`console/src/v1/tokens.css`）和全站 `48px` 基准线统一体验：提供自适应 1–2 层侧栏智能体树（单层直连助手零箭头，双层团队展开直达分管）、全局派发态势中心（`48px` 统一顶栏 + 默认折叠 `32px` 单行额度带、列表内展开子任务、按轮次查看执行时间线与按需滑出 `dispatch-diagnostics` 检视器）、`#/compute?tab=machines` 内的 算力池休眠/唤醒/核实面板、算力页的历史用量与性能、智能体设置里的自动化与触发器，以及消费 `file-catalog` 分页的三栏并排文件与产物工作台。所有 `#/v1/*` 与旧书签均透明重定向并保留查询参数。

连续上传失败、Worker 尚未开工时，Tycho 会延长重试间隔，节点恢复后自动接续。任务现场用灰色标出可识别的检索或比较命令返回的退出码 1，测试失败和执行器明确报告的错误仍列入诊断。

`get_task` 只读取轮次摘要所需的字段，包括回执和报告入口。

---

## 快速上手

前置条件：本机至少已安装并登录一个原生 CLI（`codex`、`claude`、`agy` 或 `dsh`）。无需 `root`/管理员、无需 Docker、无需预装 Node（安装脚本会自动准备隔离的 Node 24 运行时）。

### 本机试用（90 秒）

```bash
# 安装（Linux / macOS；Windows PowerShell 用 irm https://github.com/XaineChaeson/tycho/releases/latest/download/install.ps1 | iex）
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash

# 启动主机（默认 http://127.0.0.1:8787）并打开一次性登录链接
tycho run --open

# 另开终端接入本机为执行节点（回环地址自动放行）
tycho node join --to http://127.0.0.1:8787
```

运行 `tycho update` 可从 GitHub 下载并校验最新稳定版。已开启自动更新的节点会在空闲时切换版本。用 `tycho status --json` 可查看本机的主机服务与节点服务状态。

要卸载程序并保留数据，运行 `tycho uninstall`。Windows 上由安装器下载的 Node 可能在命令退出后才删除。见[运维指南](docs/guide/operations.md#五卸载)。

### 公网云服务器 / VPS（推荐 24×7 多机与手机主力方案）

```bash
# 在公网 Linux 云主机上（普通用户，不要用 root）：
curl -fsSL https://github.com/XaineChaeson/tycho/releases/latest/download/install.sh | bash
tycho service install           # systemd 用户服务（监听 127.0.0.1:8787）
loginctl enable-linger "$USER"  # 退出 SSH 后持续在线
tycho open --print              # 打印一次性登录链接
```

先从本机或 SSH 本地转发登录控制台。在「系统 → 连接与渠道 → 远程接入」设置公网 HTTPS 地址 `http.publicUrl`，将 `http.reverseProxyPort` 设为空闲端口（例如 `8789`）。执行 `tycho stop && tycho service start` 后，让同机 Nginx 转到 `http://127.0.0.1:8789` 并关闭 SSE 缓冲。新浏览器打开公网 HTTPS 登录页，在已登录设备的「系统 → 设备与安全」输入六位码并确认。SSH 门牌另用 `gateway.localPort`。完整命令见[远程访问指南](docs/guide/remote-access.md)。随后从远程机器接入：

```bash
tycho node join --to https://tycho.example.com
tycho node service install          # 已有空闲手工客户端占锁时可加 --takeover 立即优雅接管
```

<details>
<summary>其他部署方式（Tailscale / 局域网、NAT 反向隧道与 WSS :443、源码启动）</summary>

- **Tailscale / 局域网**：在「设置 › 服务」将 `http.host` 设为 `0.0.0.0`（防火墙仅放行组网网卡）、`http.publicUrl` 设为 `https://<host>.tailnet.ts.net`，重启主机即可。
- **NAT 反向隧道门牌（含 WSS `:443`）**：主机留在内网无入站端口，经 OpenSSH 或内置 RFC 6455 SSH-over-WebSocket `:443` 桥接器穿透 `HTTPS_PROXY` 连接中转机。详见 [docs/guide/remote-access.md](docs/guide/remote-access.md)。
- **从源码运行（需 Node >= 24.3）**：
  ```bash
  git clone https://github.com/XaineChaeson/tycho.git && cd tycho
  npm ci && npm --prefix console ci && npm run build:console
  npm start            # http://127.0.0.1:8787
  npm run login-link   # 另开终端获取一次性登录链接
  ```

</details>

---

## 架构与扩展能力

<p align="center">
  <img src="docs/assets/diagram-architecture.png" alt="Tycho 系统架构图" width="100%" />
</p>

Run 查询、HTTP 事件流和页面视图、节点传输与轮次调查各有独立模块。账本负责结算，HTTP 入口负责路由和鉴权，节点客户端负责轮询和停止。CI 运行 `npm run check:arch`，新增手写运行逻辑文件最多 800 行源码（SLOC），已有超限文件每次缩短后同步降低上限。详见[架构指南](docs/guide/architecture.md)。

<details>
<summary>统一账号池、算力档位与本机即插即用额度探针插件</summary>

<br />

<p align="center">
  <img src="docs/assets/preview-accounts.png" alt="Tycho 统一账号池" width="100%" />
</p>

在任意节点放置 `~/.tycho/quota-probes/<executor>.mjs`，即可对接自建私有网关或企业内部计费接口，密钥全程留在节点本地：

```js
console.log(JSON.stringify({
  mode: 'merge',
  windows: [{ window: 'gateway_budget:corp:$180.00/$200', used: 0.1, resets_at: null }],
}));
```

详见 [docs/quota-plugins.md](docs/quota-plugins.md) 与 [docs/guide/accounts-and-nodes.md](docs/guide/accounts-and-nodes.md)。

</details>

<details>
<summary>执行器的宿主配置隔离（<code>Adapter.ambient</code>）</summary>

执行器每次启动——Worker 的一轮、主机的负责人、机器托管的负责人回合、临时追问——都先按它自己的声明去掉它会从这台机器上拿走的东西，桌面端的交互式配置因此不会悄悄改变无人值守的一轮：

- **Codex**：CLI 的会话层写死 `service_tier="default"` 与 `features.fast_mode/ultrafast_mode=false`，排在档位自己的 `-c` 之前（0.172.0 实录）；桌面端配置里的 `service_tier = "ultrafast"` 被压过，而你在档位里显式写的值仍然后写胜出。托管登录的隔离 `config.toml` 还会把这三个键（顶层与 `[features]` 小节）一并去掉。
- **Claude**：静默改写模型、推理强度、思考预算与计费档的变量（`ANTHROPIC_MODEL`、`MAX_THINKING_TOKENS`、`CLAUDE_CODE_*_EFFORT` 等）按大小写不敏感剥离；机器自己的登录与线路变量（`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`）保留。`--bare`/`--restricted` 刻意不用：它们会把 OAuth 或一轮真正要用的工具一起拿走。
- **Gemini**：托管负责人的配置目录用 `--gemini-dir` 隔离；这个 CLI 没有速度或计费档参数（它的 `--effort` 是档位里的推理强度），档位也不许自己写 `modelProvider`。 后台用 `agy models` 读取模型，额度查询使用 1.5.22 起提供的 `agy usage --json`。模型查询明确要求登录时暂停读取额度；仅额度查询遭遇鉴权失败时退避 30 分钟。需要授权时，在机器登录页发起登录。
- **dsh**：钉不住什么就如实说明，不假装——为它强设 `DSH_HOME` 会把机器自己的 profile 和登录一起丢掉。两条线路的 patch 现在都写 `disabled: false`：机器 profile 禁用的线路，只写 `config:` 的 patch 打不开（0.2.2-rc.5 实测）。

`npm run check:arch` 的 `require-adapter-ambient-policy` 门禁要求每个适配器都表态，`tests/executor-ambient-policy.test.ts` 把各个入口钉在这份声明上。见[核心架构与安全边界](docs/guide/architecture.md)。

</details>

<details>
<summary>可插拔 IM 双向签名协议（企微 / 个人微信 / 飞书 / 自定义 IM）</summary>

- **内置通道**：企业微信官方 WebSocket 长连接（零公网回调、群 `@机器人` 绑定、交互式审批卡片）与个人微信 iLink 协议（扫码直连）。
- **自定义 IM 桥接**：飞书参考实现见 [integrations/feishu/README.md](integrations/feishu/README.md)。支持群聊快慢分流（闲聊忽略、FAQ 秒答、复杂请求附带群上下文升级总控）与公开回复隔离（仅回读总控通过 `reply_to_inbound_source` 发布的公开答复，绝不泄私链）：
  ```text
  POST /inbound/<sourceId>                # HMAC-SHA256(secret, "v1\n<ts>\n<eventId>\n<projectId>\n" + rawBody)
  GET  /inbound/<sourceId>/result/<id>    # HMAC-SHA256(secret, "tycho-result-v1\nGET\n/inbound/<sourceId>/result/<id>\n<ts>\n")
  ```

</details>

<details>
<summary>插件级事件触发器（Cron、账本事务内事件与签名 Webhook）</summary>

- **定时触发**：标准 5 段 Cron / 间隔 / 一次性，显式绑定 IANA 时区且夏令时安全。
- **内部生命周期事件**：在账本业务提交的同一事务内原子触发（`ready`、`accepted`、`merged`、`released`）。
- **签名外部 Webhook**：内置 `github`（`X-Hub-Signature-256`）与通用 `tycho-v1` HMAC 入口，防重放、支持密钥轮换与 IM 播报群联动。

</details>

<details>
<summary>Git Markdown Wiki、目录技能、零配置 MCP 与安全边界</summary>

- **本地 Wiki 与恢复**。主机会在数据目录里零配置初始化一台 Git Wiki。绑定远端后，主机会在每次提交后非强制推送并核验远端 ref，启动时也会在后台补推积压的本地发布提交；没配远端的库只在本地提交、标成「仅本地」。每日备份为每个托管仓库保存 Git bundle。POSIX 上，日备份和迁移前的账本副本权限均为 0600。升级到账本 v68 会保留 `ledger.before-v68.db`（从 v66 跨级升级时为 `ledger.before-v67.db`）供回退，原地增量安装 Wave 3B 算力池持久化表（`compute_instance`、`compute_operation`、`idx_compute_operation_open_resource` 与 `node_pool.provider_binding_json`）并完整保留 Wave 2E 表列；`tycho wiki migrate-v66` 在 v67/v68 账本上继续核实 Wiki 索引与发布指针，遇到未知未来版本（`> 68`）明确拒绝。见[生产运维手册](docs/guide/operations.md)。
- **按提交读取，单轨写入**：授权目录前缀决定默认上下文及可写范围。常规回合可显式查阅所在库的任意页面，外部入站回合留在项目范围内。校验通过的写入立即成为一次提交，控制台变更记录可一键回退，没配远端的库标成「仅本地」。巡检标出到期复核与断链，写入保留人类锁定区。见[知识与技能指南](docs/guide/knowledge-and-skills.md)。
- **零配置每轮 MCP 与 Streamable HTTP**：派发给 Claude Code 与 Codex 的轮次自动注入本轮专属 `tycho-wiki` MCP（`0o600` 令牌文件，轮次结束自动吊销）；外部 CLI 可经 Streamable HTTP（`/api/wiki/mcp/stream`）或 Stdio（`tycho wiki-mcp --node`）接入。
- **目录技能与 Git 技能源**：`<dataDir>/skills/<slug>/SKILL.md` 授权的全局技能默认投影到节点的原生目录，保留本机同名技能。项目限定技能和原生未确认的技能随授权轮次交付。Git 技能源按自己的间隔把仓库里的子目录同步进这个目录；只存在于某台机器上的技能按那台机器单列。主机依次检查到期的来源，等待远端 Git 时仍可处理聊天和节点请求。
- **项目对话**：消息确认送达后即可继续输入。连接失败或超时且送达未确认时，原草稿、附件和引用会留在输入框，供核对后重试。 聊天与任务续言输入框随文字撑高。预览附件时，按左右方向键切换，按 Esc 回到打开预览的控件。
- **控制台**：侧栏的总览、决策看板和用量分别处理待办、跨项目决策与耗时；进入项目后可直接对话或跟进工作，点开任务查看证据。宽屏记忆库并排显示目录、正文与章节大纲，技能页左侧是可搜索的目录，右侧可阅读选中技能的说明并设置适用项目和机器。手机上，技能详情排在目录下方。对话里点「引用此图」或用 `@` 选最近文件，发送时原图随消息交给负责人。工具调用显示在助手一侧，长决策可就地展开。手机上可在当前屏宽内打开详情。运行边界见[安全说明](SECURITY.md)。

</details>

---

## 文档与官网

运行 `npm run docs:site` 可在本地一键生成完整的静态产品官网与站内文档阅读器（已配置 [.github/workflows/docs-pages.yml](.github/workflows/docs-pages.yml) 推送即自动发布至 GitHub Pages，无需额外公网服务器）。

| 使用指南 | 精确参考 |
| --- | --- |
| [5 分钟快速上手](docs/guide/quickstart.md) | [CLI 命令参考（自动生成）](docs/reference/cli.md) |
| [部署拓扑与公网云服务器](docs/guide/remote-access.md) | [全量配置项参考（自动生成）](docs/reference/settings.md) |
| [核心架构与安全边界](docs/guide/architecture.md) | [故障排查手册](docs/reference/troubleshooting.md) |
| [账号池、档位与执行机器](docs/guide/accounts-and-nodes.md) | [本机额度探针插件规范](docs/quota-plugins.md) |
| [扩展与插件开发指南](docs/guide/extensibility.md) | [多机执行器自动升级器](docs/executor-updaters.md) |
| [IM 通道与事件触发器](docs/guide/channels-and-triggers.md) | [贡献指南](CONTRIBUTING.md) · [安全政策](SECURITY.md) |
| [知识库、领域 Wiki、技能分发与 MCP](docs/guide/knowledge-and-skills.md) | [变更日志](CHANGELOG.md) |
| [桌面客户端与手机 PWA](docs/clients.md) · [生产运维手册](docs/guide/operations.md) | [MIT 协议](LICENSE) · [第三方许可声明](THIRD_PARTY_NOTICES.txt) |

控制台可通过两个只读接口查看负责人或 Worker 启动时收到的材料，以及可授权的 Wiki 共享目录。提示词分层、技能交付方式和页面计数见[知识库与技能指南](docs/guide/knowledge-and-skills.md)。
