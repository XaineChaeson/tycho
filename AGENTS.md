# 给改这个仓库的 Agent

先读[终态架构](docs/design/terminal-architecture.md)与[第一阶段设计](docs/design/phase1-design.md)，再读[专题](docs/design/)，以专题为准。[节点](docs/design/nodes.md)、[登录与机器](docs/design/accounts-machines-decoupled.md)、[原生登录](docs/design/native-login.md)、[档位与复核](docs/design/roles-and-tiers.md)、[总控与企微](docs/design/project-sessions.md)、[知识](docs/design/knowledge-and-skills.md)、[触发器](docs/design/triggers.md)、[用量](docs/design/usage.md)、[控制台](docs/design/console.md)。实测在 `docs/spike/`，CLI 实录在 `tests/fixtures/`。brief、审阅归 git 历史，勿另建目录。

## 原则

负责人在受信任本机回合按项目授权操作 Tycho 工具，改代码、改机走有回执的线程。原生进程权限由机器配置，外部来件单独按执行隔离契约分流。设置搜索、命令面板与书签共用 `console/src/lib/setting-destination.ts`，`dispatch.presets` 只作内部兼容。

- 一次交付用 `create_task`；长期职责用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，`continue_task` 续接收短回执。原生 Harness 压缩长上下文，完成可取消置顶用 `conclude_thread` 归档。
- **退池保留外部实例。** `retire_pool_node(keep_external: true)` 通过安全闸门后登记意图，在节点注销时确认保留。已注销节点可用 `confirm_machine_retained` 补记。保留与销毁按本项目的池或临时节点归属授权，保留事实只写既有 `machine.external_retained` 审计。
- **常驻机器接替与失效清理。** 经 `machineReplacementRoutes` 与 `ledger.replacementStore` 落 v72 `machine_replacement_plan`，按 `machine.uid`/`task.machine_uid` 预览（确认/提案必验 `expected_plan_id`、决策哈希与状态指纹）并以 `isReplacementApply` 严格 `{ plan_id, idempotency_key }` 提交（已登记无 `exempt`，写 `machine.replace`/`machine.retire_cleanup`）；项目 `machines_json` 禁直写，须先经 L2 `project.machines.update` 审批；无 UID 禁按名授权或改派，禁改放置（`agent.placement.set` 恒 L2），不清空旧机登录任务，不复制登录/凭据/隔离信任/`desktop_client`；保留旧机不撤桌面绑定，已删旧 UID 仍有未撤 `desktop_client` 时（含零项目引用）须可见并由 `retire` 确认经 #225 契约撤销（缺口或未清则阻断/回滚），`replace` 明确阻断引导先清理，并清悬空旧机 `router_account`。

- 路由逐项核验模型、强度、目标机后按登录去重。目录限单次请求，requiresEffort 须选好强度再一起提交。Run 分别冻结原登录配置与有效档位，启动前复验冻结条目、授权、代次。默认两档 P1/P2/停用及执行器偏好。整批 external > owner > internal 授权，核 pause_epoch、双硬熔断与 Host 单次结算。 [完整约束](docs/design/maintenance-contracts.md#派发与受理)

- 内置项归 ADAPTERS，能力经 adapters/registry.ts 读取。权限摘要仅供展示，未核实的执行器或模式不回显、不标全权。按注册项核角色、只读、controller、steer、ambient、isolation，缺项拒绝。侧问和负责人各用声明的驱动。替身只进测试。v7 先分流再起进程，外部执行须同时满足 Host 信任、新鲜探测、适配器和节点沙箱；新可写仓库线程按来源与代次持租约。 [完整约束](docs/design/maintenance-contracts.md#执行器契约与隔离)

- **Git Wiki 是唯一知识源。** `service/library.ts` 四工具由 `shared/wiki.ts` 判范围。授权前缀管默认上下文及写入。常规回合可显式读整库，外部按真实来源收窄含反链且只读。`submitUpdate` 核归属、凭据、锁区和外部限制，提交并记 wiki_commit，控制台可 revert。项目上下文复用派发拟合，按需返回诊断。[写入、审计和推送](docs/design/knowledge-and-skills.md)
- 崩溃后核实账本、进程和外部现场，未知明示。机器销毁或失联按规则判旧执行不在后自动接续，仅记时间线。额度耗尽让账号歇息，换账号或等候。仅鉴权失效等无法自动恢复时停下找主人。不承诺恰好一次，接续先核现场。
- **技能投影。** 共享 HOME 只接收启用且机器范围允许的全局技能。同名机器自有技能优先。项目限定技能与原生入口未确认的技能随授权轮次交付。已收镜像和原生入口分别报告。历史快照与列用于回放。详见 [目录技能](docs/design/knowledge-and-skills.md)。
- 节点协议兼容旧看守，poll 报版，常驻池跟版保留接入参数。探针与 Worker 共用启动规则，权限与定位沿用声明。[节点与执行器](docs/design/maintenance-contracts.md#节点与执行器)
- CLI 升级与修复按 `(machine_uid, executor)` 互斥先入账再发；直连与 L2 提案共用 `service/executor-repair-dispatch.ts` 将 `request_id` 持久绑定完整意图（目标、方案/模式、协助、原任务/修订/代次与恢复开关）：精确重放只读零副作用，改参或旧记录不可核验 `409 REQUEST_ID_CONFLICT`，并发 `409 ATTEMPT_IN_PROGRESS`，方案/版本变更或未入队显式报错（禁 200 假成功），送达不明转对账只找原节点（断网不耗 2 次查询，换登记 `registration_changed`，发前撤权 `revoked`）；SSH 协助由目标机 `prepare`/`consume` 与协助机 `trigger` 逐级复核双端身份/授权/信任与 TTL（配置走 `/api/executors/assist/trust` 与 L2 `executor.assist.trust`）。恢复或账本不可读全停，异机已结算旧轮免计，dsh 仅官方 npm 原前缀跟 latest。探针如实报 `probe_failure`/`worker_issue` 及 PE32+ CUI，`service/executor-status.ts` 经 `adapters/registry.ts` fail-closed，取源四类脱敏（空输出不猜权限），v72 `ledger.repairStore` 仅显式 `auto_recover_on_recheck: true`（默认关）且双端按 `change.seq` 权威阻塞代次相等并正向核实原机/执行器/`executor_env_error` 来源后最多恢复一次，仅 `needs_owner_approval` 进「待你处理」。
- 项目机器提案始终经主人批准。节点按开机代次核实 PID，旧输出计费与释放分别核实。
- **待传输出有界**（docs/design/nodes.md §1.5，账本 schema43、节点协议7的 `bounded_output:1`）。新 Run 必须冻结格式1并先预留；适配器 reader 和物理 spool 各守自己的边界，超限仍排空、held待核实，不用尾段恢复正式报告。结果处置和原结算同事务；改派/删除后的释放仍须持久原身份依据，未知材料不自动清。旧无字段 Run 才走 legacy，不添加测试专用 fallback；不得改供应商原生权限。schema43 不由只换回789程序回退。
- 盘点跳过桌面元数据，异常写日志并报容量原因。派发排队记录与实时等待共用 admissionWait，按合格路径判断待传输出容量。冷线程按[节点保留规则](docs/design/nodes.md#15-有界待传输出)清缓存、保会话。
- 常规重启先认领旧轮次和在途消息，按机器、池、负责人作用域隔离核实。未结束轮次占容量，派发和换机都在事务内复查，启动回执不明只核原轮。写库失败、备份恢复和归属不明全局保护。恢复按项目和分管编号核实，空值只指总控。见[重启顺序](docs/design/phase1-design.md#56-服务重启)。
- **九条底线不删：** 启动前持久化意图、旧执行判定不在之前不重派（判定可以靠看到、机器被移除、或失联超过宽限期；之后旧执行的结果不被采用，它自己退出或在重连时被清掉）、单活跃 Run、修订绑定、原子单次结算、答复校验、写库失败停止副作用、总控进程唯一归属（每项目一个驱动进程）、输入如实记录（tycho 送去的记进快照、确定送达；机器上执行器自己的配置照常生效，只记录可能读到什么，不控制）。

- [账本 v72](docs/design/ledger-v72.md) 冻结已受理选择，固定机核登记编号，同名不续权。设备和接替计划只留原主机。旧备份不得覆盖升级后写入。协议 7 缺新能力时拒绝新动作。

- 窄元数据由 run-meta 单点解析，小列在前、原快照最后且字节不变。v66→67→68→69 逐版增量（v69 新增 `config_proposal`、`action_card`，统一配置注册表、三原语 MCP 与 `config-route-manifest.ts` 路由漂移门禁），移交仅搬归属项目对象；池操作有持久意图、恢复和保留证据。 [完整约束](docs/design/maintenance-contracts.md#账本迁移与项目移交)

- 列表每次共读机器与登录，逐项目核池和限机，侧栏不读机器。负责人与工具共用 `service/router-binding.ts`、`resolveRouterTarget`。订阅逐轮核身份、线路、授权与机器能力，固定登录标明并限原机。继承获准订阅或独立托管账号，后者只安装，保存留空。订阅核近期无错身份，未知不替换。安装授权复核上游、档位和成员。每机一条进度，完整显示「安装中」。仅停后续授权。凭任务号与一次性证明核项目、机名、登记、连接、计划、权限、账号和新报告。拒装回读，install_request 仅关联。未知不重发，错号本人选替换。导航换行，键盘接焦显字段及机名，超高保框，排序保焦。安装标已选机，聚焦先补显半露提示，原行消失按请求与登记反馈。未露全共用回看，保焦点环，不抢滚动。进度刷机器域，新报告仍全读。保存条齐正文避焦点框。换机只重核可达性。旧读不关新窗，交码与取消按原会话拦旧读。取消在途不重发，关窗后失败或不明补停原会话。登录变化只通知回读，保留轮询，禁广播会话及凭据。继承替换记双方及原因。额度接续须证实零副作用，每条输入限一次。收件箱、问题、任务事实、消息变更和配置提案共用 `shared/history-page.ts` 的默认值、上限与游标。项目默认配色按名推导（`shared/agent-identity.ts`）。

- **服务端零运行时依赖、无构建。** Node 24 内置模块够用；根 `package.json` 禁 `dependencies`。最低版只写 `engines.node`，安装、命令、自检比到修订号。企微长连接用仓库自带的 `channels/ws-client.ts`：网关按大小写匹配握手头，Node 内置的 WebSocket 连不上。
- [控制台](docs/design/console.md)用 React、TypeScript、Vite、shadcn/ui、TanStack Query，离线分发构建产物。列表与详情分读，按生命周期显示。宽屏正文左对齐，表格和代码可占整栏。石板灰、交互靛蓝、状态色归 tokens.css，公用纯函数归 shared。[交付约束](docs/design/maintenance-contracts.md#现场与交付)
- 派发与线程共用图、泳道、列表，按父子与复核绑定连线。列表按首份正式数据定序，仍有旧行可读时才暂存新项。结束后按项目保留近期和置顶，额外暖线程批量核实。规则和唤醒归「定时」。按智能体、分管和话题存草稿，主聊、侧问和任务分存阅读位置。历史话题可逆关联，不改归属。书签、快捷额度与机器恢复见上文控制台设计。类型检查含未用变量和参数。
- **项目文件**（v62）。API 与清扫共用 `service/project-files.ts`，界面读 `is_ephemeral`。草稿、验收截图临时，抽屉上传、固定、转存长期。保护在途引用，删元数据同事务登记逐件删盘重试。`from_artifact` 按项目和分管核成功轮当前登记、路径、长度和摘要，清退后拒绝。`file_ids` 选中的转存件随任务记账，冻结前按编号和摘要核齐，否则挂起。正文引用和普通附件仍可选。

- 工具和诊断只展示原生事实；分组在控制台、截断在 Runner、成败在账本。区分诊断、正式报告、反馈及冻结的复核产物；渠道与报告入口按既有归属授权。 [完整约束](docs/design/maintenance-contracts.md#现场与交付)
- 进程锁归 `service/lock.ts`，保留 `.reclaim`，独占后重读，按次释放。区分缺失与损坏。身份不明不接管、不授权。macOS 另记 UTC，旧版升级两次核实原实例。见[进程锁](docs/design/phase1-design.md)。

- **安装与升级。** 维护者用 `scripts/promote-release.ts` 授权发布。根版本只写主次，正式工作流用 `--build` 传补丁号。按安装与尝试号核实交接，停服后切换，回退仍核进程、账本和安装记录。缺包退避按 poll 限时接活，仅核实的 macOS 独立 watch 可跨版，保留运行时。桌面树变化须按三段数字递增壳号。 [完整约束](docs/design/maintenance-contracts.md#安装与升级)
- **主线只合 PR。** 受管树在登记分支提交，用 `git push origin HEAD:refs/heads/<远端分支>` 普通推送后开 PR，回执报远端分支与完整提交。跨分支续跑只认同一授权绑定、双向登记、独占租约和上轮新建分支的结算证据，只快进登记引用并改回 HEAD，缺证保留现场。工作目录来源原地交付。PR 网址与唯一性只由 `shared/pull-request.ts` 判定，结算共用。历史 bundle 仅作文件保留，不新建、不扫描。

- 规则、brief、代码只写执行器和档位，不写模型名，不传 `-m`/`--model`。
- `shared/tiers.ts` 定义轻量 `light`、标准 `standard`（任务默认）。逐档继承覆盖、Host、适配器，缺轻量取标准，可恢复继承。[原聊天选模](docs/design/chat-continuity.md)按话题或任务，受理冻结、运行复验；新话题只认本话题选择，缺证显示未确认；按授权核对，不改选择、不发送。话题与任务选模在 v72 原生列（`router_segment` / `task` `model_selection_version`、`task.pending_round_json`、`input.kind/worker_model_json`）上做 CAS（`409 MODEL_SELECTION_STALE` / `MODEL_BATCH_CONFLICT`、`X-Tycho-Model-Cas`）与派发前批次指纹复验；全新作用域首写原子建段升版至 1，`POST /api/messages` 先鉴权与幂等判重再核 CAS，控制台带已见版本冲突留草稿并「刷新核对」；决策回答优先领跑，定时唤醒不插空轮，删光返工输入回退原态。负责人公开过程按 `message.attempt_seq`（初始 0 不代表已尝试）与有界结算围栏隔离旧尝试与重复终态发布（缺缓存不吞合法终态）、`final_draft` 物理出环与 `text_delta` 合并，增量 `?after&attempt` 拉取，撤权清实时步骤与折叠标题。[档位回执](docs/design/roles-and-tiers.md)分请求和确认。
- **独立复核**以冻结产物、任务修订和异源执行器为依据。对复核任务，取源后销毁托管 GitHub Token，复核回执须含 verdict。原生 Harness 负责单机执行。
- **统一放置。** 总控与分管共用 `service/agent-placement.ts`（v70 四列）。`machine` 走出站反向通道（`remote-lead-turns.ts` + `node/lead-turn.ts`，`leadId === null` 即总控），Host 独占账本。仅候选全确认离线才按 `offline_policy` 排队或切回主机。能力不足或撤权不回落，启动和领凭据前复核。所有放置变更（含 `readonly` 与 `controller`、项目总控与分管）经 `agent.placement.set` 恒为 L2 `approve_diff` 且永不自动生效。外部入站强制只读。缺 `capabilities.controller_turns` 只排队，不降级或换机。提示词与节点 `--disallowedTools` 同步，`readonly` 从严，`controller` 去除「只读编排」约束。见 [领域分管](docs/design/domain-leads.md#53-统一放置模型v70)。
- **远程负责人停止。** 总控与分管共用 `lead_stop.<turn_id>`。先落账、撤权再发，重启后仅原登记在原期限内补停。送达和退出分开核实，补停不重放消息或改写结算。见 [领域分管](docs/design/domain-leads.md#52-内网机器托管placement--machine节点协议-node_protocol--7-能力协商扩展)。
- **来源绑定。** 任务按 `bindingKey` 固定来源，复核按冻结产物。见 [维护约束](docs/design/maintenance-contracts.md#来源与知识)。

- **隔离验收。** 仅主机本机签发，绑定项目、原登录、节点登记和线路版本。节点只报步骤，主机构造固定短词并先记账。禁止转发候选载荷、回传凭据或自动补发。见 [登录设计](docs/design/native-login.md#provider-probe)。

- **配置与登录。** 设置只在控制台改，秘密保存在 secrets。账号保存以主机写入响应为准。登录与机器到派发才组合，本机登录仅在原机使用。用量在产生处记一次，额度和身份代次绑定。 [完整约束](docs/design/maintenance-contracts.md#配置与登录)

- 负责人缺执行器、登录失效、绑定被删或档位文件缺失时停摆，服务和控制台照常，消息入账排队，修复后重启负责人。总控和分管启动时各自重读模板，失败回退本类上次有效原文，无有效副本则停摆。回合记录沿用进程启动版本。
- **项目与渠道。** 每项目一个总控驱动，企微承载对话。外部副作用按项目 grants 和主人拍板。触发器只投消息，调度与去重入账。 [完整约束](docs/design/maintenance-contracts.md#项目与渠道)
- **主人最新要求优先。** 等待、自行发起或撤销优先于 `needs_review` 和 `grants`，硬权限和审阅关不变。恢复与 `get_task` 共用 `taskOwnerRequests` 按项目因果回读主人原话。同话题问答与方案依据按分管隔离、有界续读。引用和相邻答复均不授权，不重放。附件按项目核对引用。交接按任务编号关联脱敏短标题，分开报告任务现状与工具收讫，未知明说，先核实。

- **内外监听隔离。** 接口由 `service/http.ts` 及登记的四个路由模块组合，`http.port` 有全部接口。同机反代 `http.reverseProxyPort` 与 SSH 门牌 `gateway.localPort` 只绑回环，提供页面及标记 `outside: true` 的主人登录接口。本机令牌路由类型禁止外放。唯一入站 `POST /inbound/<来源编号>` 标 `inbound: true`，只认签名，登录和令牌均无效。外部监听无论对端都按互联网处理，会话内外不通用，Cookie 带 `Secure`，写来源只认 `http.publicUrl`。门牌受信任，断开或端口被占不影响服务。可信通道设置 HTTPS 和专用端口，重启后接 Nginx，新设备经 Web 六位码放行。[远程接入](docs/guide/remote-access.md)
- **Console 登录凭据不进入正常请求 URL。** auth 负责凭据、TTL、入口、状态与持久化后消费，HTTP 负责 fragment/form 与 pending Cookie 的传输；设备等待保留纯 HTML/meta-refresh，创建或恢复包含 approved 未领取申请，不提前消费。新服务不兑换旧 secret path；新 CLI 仅在 consoleSession 兼容旧 Host，服务和原生登录除外。正文、Cookie 和 Set-Cookie 不进入日志；正常新 URI/Referer 不含 bearer，不扩成对任意恶意输入或跨 port 隔离的保证。详见 [登录约定](docs/design/phase1-design.md) 与 [门牌部署](docs/deploy.md)。
- 主人可调行为只在设置登记处定义，使用者可多处读，不能另设默认值。架构检查孤儿键。账本在事务里读生效值，节点用 Host 下发值。对象在控制台增删改；用量和歇息单独记账。[配置与登录](docs/design/maintenance-contracts.md#配置与登录)
- 面向用户的文字用中文大白话；英文注释只写隐含原因。

- **负责人调用与公开过程。** HTTP 入口记项目、回合与脱敏参数返回；变更随调用号、重试建单幂等摘要同事务提交；合批共享回合，提交与收讫分证。总控、托管分管与 Worker 共用 `NormalizedEvent`（含 `tool.progress` 与 Codex 桥 `codexItemEvents`）和 `projectSite` 顺序；Host 有界 `LeadProcessStore`（零新表、不落盘）连续游标补齐、显式记驱逐空洞并封顶辅助集合，`/api/messages/:id/process` 授权补齐与按需读原生结果（含 `lead_turn_output`），缺史报 `history_missing`，禁广播思维链或结果正文。Tycho 工具按回合与调用号补读，拒绝即隐藏；迟到只补缺，两处状态共享，收起只记单步终态。[终态架构 §4](docs/design/terminal-architecture.md#4-一条可展开的工作轨迹)

- Wiki 写入统一校验授权、页级 CAS 与幂等。机械整理需显式开启，覆盖定时、重建及归档，撤回后不复活。项目自定房间规范与定时。`wiki-runs.ts` 按运行或同项目回合查提交，缺证留空，不抄提示。 [完整约束](docs/design/maintenance-contracts.md#wiki-与技能维护)

手机关闭区≥44×44，列表单独滚动。全局导航单树，抽屉触区≥44×44，短屏整栏滚动。新建分组或智能体跨840px保留表单，关闭回焦可见入口，迟到不抢焦。

工作区和全局 Wiki 顶栏按需换行，安全区只留一次。窄屏或粗指针入口≥40×40，伴随栏≥44×44。栏与面板组词时Esc不关，逐层回焦。

同任务切布局保留补充框、选区、焦点和发送状态。选模关闭不抢焦。同对话消息预览取末选附件，加载提示不占位，保留读屏、阅读位置和回焦。聊天图片复用附件输入，轨迹与回复左对齐，展开有序过程时不重复平铺草稿。补全与发送共用项目机器范围和绑定规则。历史 Wiki 按授权提交读取。

## 软件与文档同一 PR 交付

影响用户操作或契约时，同一 PR 更新两份根 README 和 `site/src/content/docs/{zh,en}/` 的对应页面。控制台改教程、操作指南、机制解释或双语首页；控制面改指南、解释或参考；安装部署改上手、远程接入、运维或 CLI。源码参考的共用生成器可同时更新两语。路由同步 `docs/design/console.md`，部署入口同步 `docs/deploy.md`，界面配图从隔离的发行版控制台拍摄。

运行 `DOCS_PR_BASE=origin/main npm run docs:check`。站点与控制台各用独立锁文件；`npm run docs:site` 生成 `site/dist/`，`npm --prefix site run check` 经真实子路径核验。同一工作流用已验成品预览或发布。旧书签见 `site/legacy-bookmarks.json`，运行包按原白名单打包。

[站点维护](CONTRIBUTING.md)。历史证据限标明版本的历史段落，当前说明须可用。

适配器以 `manualResumePrefix` 声明续接前缀，任务详情按原机及会话可续状态展示。

安全卡穷举，建账号与结案同事务。结案审批只读，答复事务核终态，迟答返 409。

Outbox 先记尝试再发、按次核回执，仅明确未送达自动重试，渠道内串行、跨渠道并行。收件箱批量确认限弹窗冻结的停重试通知，缺范围拒绝。可写详情与指派限可见项，未归属由主人选目标。已阅与撤销跨页共锁，E 与按钮等目标读回，中断只补读，按键不排队。键盘勾选缩栏仅列表内微滚保焦点及行可见，已见与触控不动。任务当前修订与轮次快照分读，历史输入取原快照。

## 怎么改

- `service/releases.ts` 跨平台校验产物名，合法 Unicode，禁控制及不可见格式字符，每名 ≤255 UTF-8 字节。任务页从轮次当前登记下载文件并核对摘要，取回失败在交付产物区展示。任务上线结果以安装器写回的轮次和尝试编号为依据，宿主机升级记录在设置页查看。

- 额度按核实身份与线路合并，优先托管刷新，机器错误带节点名。dsh 网关别名须同源才共享最新余额与槽位，钱包独立，归属不明不参与派发。凭据与派发状态按登录记账。401 绑定请求凭据引用，429 区分有无有效窗口。Gemini 后台只读模型与额度，明确鉴权错误才提示登录并退避。[额度设计](docs/design/usage.md)

- **桌面端设备身份与逐消息来源**（`service/ledger-desktop-store.ts`、`service/desktop-devices.ts`、`service/http-desktop-device.ts`、`service/message-origin.ts`、`desktop/src-tauri/src/{device,node_runtime}.rs`）。落账 v72 `desktop_client`（`desktop_no_rebind` 防复活）、`message/input.origin_json`（仅 `NULL` 只读回退旧 `change`）与 `task.machine_uid`。按「系统用户×Origin」持密（Win 用 DPAPI），重连与特权接口验 HMAC `proof`；撤销归 `manage_console_sessions` 安全卡，同事务吊销会话与节点令牌（`403 DEVICE_REVOKED`）且须重置重配，并暴露按 `machine_uid` 查/撤钩子；禁绑池节点与覆盖绑定。托管节点隔离在 `desktop-nodes/<hostHash>`，绝不误停独立 CLI/他机节点，仅 401/403 清自有令牌。`create_task(run_on_origin)` 在默认机前按受信任来源核实当前桌面权限与授权，拒未授权/混源/失效且不回退，不影响独立 CLI。

- 测试先行，文件开头注明防什么。修 bug 先写失败测试复现。
- 根测试先导入 `tests/guard.ts`，子孙进程即使 `env: {}` 也保留测试身份。仅测试替换进程 API。`service/home-paths.ts` 按首次身份同时保护起始主目录和系统登记主目录，不能靠重建环境或显式填写默认路径绕过。给 `TYCHO_DATA`、`TYCHO_PREFIX` 各设临时目录。安装脚本在计算默认程序目录前按测试身份拒绝缺省。目录刷新用替身，Node TCP 和浏览器只连回环，CI 测试另用仅回环网络空间，本机端口仍须隔离。[复测方法](CONTRIBUTING.md#test-home-isolation)
- 必过 `npm test`、`npm run typecheck`。全量含仅带 Node 选项（有值用 `--name=value`），由 `scripts/test.ts` 本机排队，端口被占时说明后直跑，强杀包装进程可能留下测试。指定文件 `npm test -- tests/x.test.ts` 不排队。改 `console/` 或 `shared/` 先 `npm --prefix console ci`，再过 `npm run test:console`、`npm --prefix console run typecheck`。改布局或前后端交互加跑 `npm --prefix console run e2e`，用本机 Edge，不下载浏览器。
- 修随机失败的测试、缩短慢的测试文件、审阅这两类改动，照 [docs/test-stability.md](docs/test-stability.md) 做：在拥有者处找根因、等真实事件，不用重试、调大时限或加等待盖住；复现时序失败的加压脚本是 `scripts/load.ts`。
- 前端测试等结果；验证无变化用 `holdClock()` 加 `pass()`，不用固定轮数的等待。
- 改适配器须用 `tests/fixtures/` 实录跑契约测试；升 CLI 先补实录。
- 加账本 schema 版本时，除了版本的表清单，还要在 `tests/fixtures/ledger/` 留一份上一版本的 schema（用当时的程序建库导出），迁移测试对着它建旧账本。
- 故障验收以设计 §11 的七组公共结果为准，覆盖提交前后的崩溃点，不只跑正常路径。
- 改同一个约定时一起改代码、设计文档和 AGENTS.md。
- 跑 `node scripts/check-architecture.ts`。受检运行时代码每文件最多 800 SLOC，存量超限文件只降不升；拆分保持依赖方向、无环与入口兼容。仓库指引目标 ≤24,000 字节，`docs:check` 在超 26,000 字节时失败。

## 布局

- 适配器声明路由能力。主机持可刷新身份，托管登录禁降为本机登录。服务与节点自启按安装标识隔离；移动、升级和卸载先校归属。 [完整约束](docs/design/maintenance-contracts.md#登录与安装维护)

| 目录 | 放什么 |
|---|---|
| `service/` | main.ts 入口、ledger.ts 账本、host-inventory.ts 清点、session-host.ts 负责人、dispatcher.ts 派发 |
| `adapters/` | Claude、Codex（codex-auth.ts 管 OAuth 租约与隔离目录）、dsh、Gemini（agy） |
| `runner/` | 判定、输出、进程核实、node-channel.ts 反向通道、snapshot.ts 快照与 brief、conventions.ts 交付约定 |
| `node/` | 加入、长轮询、follow.ts 跟版，cli.ts 退 75 从 current 重起。watch.ts 按 source.json 与可选 workspace.json 备源，thread-worktree.ts 持租约。保留旧检出，复核独立克隆销毁取源凭据，工作目录原地核实。hostprocess.ts 进程、runbox.ts 轮次、lead-turn.ts 远端负责人 |
| `channels/` | 企微长连接、流式回复、卡片与控制台对话 |
| `console/` | 源码 src/、基础件 src/components/ui/、冒烟 e2e/，dist/ 不入库 |
| `shared/` | 两端共享纯数据和纯函数 |
| `skills/` | 测试、打包、交付，独立于 `<dataDir>/skills/`，不发布 |
| `cli/` | 启停、自启、自检、升级、卸载、npm run stop 与 login-link |
| `install/` | Linux/macOS install.sh、Windows install.ps1 |
| `scripts/` | 打包、全测排队 test.ts、加压 load.ts |
| `tests/` | 测试与实录 |
| `docs/` | 设计、审阅、实测 |
