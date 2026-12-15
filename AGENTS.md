# 给改这个仓库的 Agent

先读[终态架构](docs/design/terminal-architecture.md)与[第一阶段设计](docs/design/phase1-design.md)，再读[专题](docs/design/)，以专题为准。[节点](docs/design/nodes.md)、[登录与机器](docs/design/accounts-machines-decoupled.md)、[原生登录](docs/design/native-login.md)、[档位与复核](docs/design/roles-and-tiers.md)、[总控与企微](docs/design/project-sessions.md)、[知识](docs/design/knowledge-and-skills.md)、[触发器](docs/design/triggers.md)、[用量](docs/design/usage.md)、[控制台](docs/design/console.md)。实测在 `docs/spike/`，CLI 实录在 `tests/fixtures/`。brief、审阅归 git 历史，勿另建目录。

## 原则

负责人在受信任本机回合按项目授权操作 Tycho 工具，改代码、改机走有回执的线程。原生进程权限由机器配置，外部来件单独按执行隔离契约分流。设置搜索、命令面板与书签共用 `console/src/lib/setting-destination.ts`，`dispatch.presets` 只作内部兼容。

- 一次交付用 `create_task`；长期职责用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，`continue_task` 续接收短回执。原生 Harness 压缩长上下文，完成可取消置顶用 `conclude_thread` 归档。
- **退池保留外部实例。** `retire_pool_node(keep_external: true)` 通过安全闸门后登记意图，在节点注销时确认保留。已注销节点可用 `confirm_machine_retained` 补记。保留与销毁按本项目的池或临时节点归属授权，保留事实只写既有 `machine.external_retained` 审计。
- 接替以设备登记、绑定集合、操作者、范围、决策和目录为准，提交前复核。项目机器与放置各走独立 L2。保留旧机不撤权，失效 UID 零项目也可清理。禁止复制权限、登录和信任。[接替](docs/design/ledger-v72.md)

- 路由逐项核验模型、强度、目标机后按登录去重。目录限单次请求，requiresEffort 须选好强度再一起提交。Run 分别冻结原登录配置与有效档位，启动前复验冻结条目、授权、代次。默认两档 P1/P2/停用及执行器偏好。整批 external > owner > internal 授权，核 pause_epoch、双硬熔断与 Host 单次结算。 [完整约束](docs/design/maintenance-contracts.md#派发与受理)

- 负责人答复遵循驱动的 `replyMode`。分阶段的回合只用已确认正文结算，进度走过程，草稿不能补终稿。重连、重新排队按尝试隔离。托管前核节点能力，收取时再核每轮的阶段标记。[答复契约](docs/design/project-sessions.md#答复的阶段与完成)

- 内置项归 ADAPTERS，能力经 adapters/registry.ts 读取。权限摘要仅供展示，未核实的执行器或模式不回显、不标全权。按注册项核角色、只读、controller、steer、ambient、isolation，缺项拒绝。侧问和负责人各用声明的驱动。替身只进测试。v7 先分流再起进程，外部执行须同时满足 Host 信任、新鲜探测、适配器和节点沙箱；新可写仓库线程按来源与代次持租约。 [完整约束](docs/design/maintenance-contracts.md#执行器契约与隔离)

- **Git Wiki 是唯一知识源。** `service/library.ts` 四工具由 `shared/wiki.ts` 判范围。授权前缀管默认上下文及写入。常规回合可显式读整库，外部按真实来源收窄含反链且只读。`submitUpdate` 核归属、凭据、锁区和外部限制，提交并记 wiki_commit，控制台可 revert。项目上下文复用派发拟合，按需返回诊断。[写入、审计和推送](docs/design/knowledge-and-skills.md)
- 崩溃后核实账本、进程和外部现场，未知明示。机器销毁或失联按规则判旧执行不在后自动接续，仅记时间线。额度耗尽让账号歇息，换账号或等候。仅鉴权失效等无法自动恢复时停下找主人。不承诺恰好一次，接续先核现场。
- **技能投影。** 共享 HOME 只接收启用且机器范围允许的全局技能。同名机器自有技能优先。项目限定技能与原生入口未确认的技能随授权轮次交付。已收镜像和原生入口分别报告。历史快照与列用于回放。详见 [目录技能](docs/design/knowledge-and-skills.md)。
- 节点协议兼容旧看守。立即升级只提前检查已启用的受管跟版，核登记、能力、版本和期限，合并在途检查，收讫不明不重发。安装失败从失败时退避，同目标重连不顺延。连续读取给回执留空档，按目标客户端 poll 报版，常驻池跟版保留接入参数。探针与 Worker 共用启动规则，权限与定位沿用声明。[节点与执行器](docs/design/maintenance-contracts.md#节点与执行器)
- 修复与升级共用原机互斥、完整意图与持久回执，先记后发。断网不耗查询，未知只查原机，旧编号不得重新执行。仅明确选择且原机重检通过才按原阻塞代次恢复一次。dsh 只跟官方原前缀。[维护约束](docs/design/maintenance-contracts.md#节点与执行器)
- 项目机器提案始终经主人批准。节点按开机代次核实 PID，旧输出计费与释放分别核实。
- **待传输出有界**（docs/design/nodes.md §1.5，账本 schema43、节点协议7的 `bounded_output:1`）。新 Run 必须冻结格式1并先预留；适配器 reader 和物理 spool 各守自己的边界，超限仍排空、held待核实，不用尾段恢复正式报告。结果处置和原结算同事务；改派/删除后的释放仍须持久原身份依据，未知材料不自动清。旧无字段 Run 才走 legacy，不添加测试专用 fallback；不得改供应商原生权限。schema43 不由只换回789程序回退。
- 盘点跳过桌面元数据，异常写日志并报容量原因。派发排队记录与实时等待共用 admissionWait，按合格路径判断待传输出容量。冷线程按[节点保留规则](docs/design/nodes.md#15-有界待传输出)清缓存、保会话。
- 常规重启先认领旧轮次和在途消息，按机器、池、负责人作用域隔离核实。未结束轮次占容量，派发和换机都在事务内复查，启动回执不明只核原轮。写库失败、备份恢复和归属不明全局保护。恢复按项目和分管编号核实，空值只指总控。见[重启顺序](docs/design/phase1-design.md#56-服务重启)。
- **九条底线不删：** 启动前持久化意图、旧执行判定不在之前不重派（判定可以靠看到、机器被移除、或失联超过宽限期；之后旧执行的结果不被采用，它自己退出或在重连时被清掉）、单活跃 Run、修订绑定、原子单次结算、答复校验、写库失败停止副作用、总控进程唯一归属（每项目一个驱动进程）、输入如实记录（tycho 送去的记进快照、确定送达；机器上执行器自己的配置照常生效，只记录可能读到什么，不控制）。

- [账本 v72](docs/design/ledger-v72.md) 冻结已受理选择，固定机核登记编号，同名不续权。设备和接替计划只留原主机。旧备份不得覆盖升级后写入。协议 7 缺新能力时拒绝新动作。

- 窄元数据由 run-meta 单点解析，小列在前、原快照最后且字节不变。v66→67→68→69 逐版增量（v69 新增 `config_proposal`、`action_card`，统一配置注册表、三原语 MCP 与 `config-route-manifest.ts` 路由漂移门禁），移交仅搬归属项目对象；池操作有持久意图、恢复和保留证据。 [完整约束](docs/design/maintenance-contracts.md#账本迁移与项目移交)

- 项目列表单次共读机器与登录，逐项目核授权，侧栏不读机器。团队按人统计负载，路由授权现读，显式映射；项目更新含 leads，前台首帧直刷、在途回读合并。负责人与工具共用 router-binding.ts 和 resolveRouterTarget，逐轮核身份、授权、订阅成员、机器与线路。本机登录限原机。额度接续须证实零副作用，每条输入限一次。分页归 shared/history-page.ts，配色归 shared/agent-identity.ts。[登录与交互](docs/design/maintenance-contracts.md#组合交付细则)

- **服务端零运行时依赖、无构建。** Node 24 内置模块够用；根 `package.json` 禁 `dependencies`。最低版只写 `engines.node`，安装、命令、自检比到修订号。企微长连接用仓库自带的 `channels/ws-client.ts`：网关按大小写匹配握手头，Node 内置的 WebSocket 连不上。
- [控制台](docs/design/console.md)用 React、TypeScript、Vite、shadcn/ui、TanStack Query，离线分发构建产物。列表与详情分读，按生命周期显示。宽屏正文左对齐，表格和代码可占整栏。石板灰、交互靛蓝、状态色归 tokens.css，公用纯函数归 shared。[交付约束](docs/design/maintenance-contracts.md#现场与交付)
- 派发与线程共用三视图、`execution-tasks.ts` 单次筛选定序与流式虚拟滚动，按父子复核连线，任务详情历史轮次批量投影放置与报告且零跨请求缓存，撤权与切作用域清缓存及快捷确认窗并保留 WP1 续跑版本校验。列表按首份正式数据定序，仍有旧行可读时才暂存新项。结束后按项目保留近期和置顶，额外暖线程批量核实。规则和唤醒归「定时」。按智能体、分管和话题存草稿，主聊、侧问和任务分存阅读位置。历史话题可逆关联，不改归属。书签、快捷额度与机器恢复见上文控制台设计。类型检查含未用变量和参数。
- **项目文件**（v62）。API 与清扫共用 `service/project-files.ts`，界面读 `is_ephemeral`。草稿、验收截图临时，抽屉上传、固定、转存长期。保护在途引用，删元数据同事务登记逐件删盘重试。`from_artifact` 按项目和分管核成功轮当前登记、路径、长度和摘要，清退后拒绝。`file_ids` 选中的转存件随任务记账，冻结前按编号和摘要核齐，否则挂起。正文引用和普通附件仍可选。

- 工具和诊断只展示原生事实；分组在控制台、截断在 Runner、成败在账本。区分诊断、正式报告、反馈及冻结的复核产物；渠道与报告入口按既有归属授权。 [完整约束](docs/design/maintenance-contracts.md#现场与交付)
- 进程锁归 `service/lock.ts`，保留 `.reclaim`，独占后重读，按次释放。区分缺失与损坏。身份不明不接管、不授权。macOS 另记 UTC，旧版升级两次核实原实例。见[进程锁](docs/design/phase1-design.md)。

- **安装与升级。** 维护者用 `scripts/promote-release.ts` 授权发布。根版本只写主次，正式工作流用 `--build` 传补丁号。同账本升级授权后即交接，不等全站空闲，不停独立 Worker。默认不等回合，显式收尾只限交接时本机负责人；收讫未知核原话题，不重放。按安装与尝试号核实交接，停服后切换，回退仍核进程、账本和安装记录。缺包退避按 poll 限时接活，仅核实的 macOS 独立 watch 可跨版，保留运行时。桌面树变化须按三段数字递增壳号。v1.7.0 从正式 v71 升至 v72，先验离线副本，部署须显式授权迁移。回退先保全新库，差异不明只对账。 [完整约束](docs/design/maintenance-contracts.md#安装与升级)
- **主线只合 PR。** 受管树在登记分支提交，用 `git push origin HEAD:refs/heads/<远端分支>` 普通推送后开 PR，回执报远端分支与完整提交。跨分支续跑只认同一授权绑定、双向登记、独占租约和上轮新建分支的结算证据，只快进登记引用并改回 HEAD，缺证保留现场。工作目录来源原地交付。PR 网址与唯一性只由 `shared/pull-request.ts` 判定，结算共用。历史 bundle 仅作文件保留，不新建、不扫描。

- 规则、brief、代码只写执行器和档位，不写模型名，不传 `-m`/`--model`。
- shared/tiers.ts 定义轻量 light、标准 standard（任务默认）。逐档继承，缺轻量取标准。话题与任务选模按版本提交，冲突留草稿与附件，受理冻结输入、建轮核批次。过程按尝试隔离，先收尾再发终稿。[会话](docs/design/ledger-v72.md)
- **独立复核**以冻结产物、任务修订和异源执行器为依据。对复核任务，取源后销毁托管 GitHub Token，复核回执须含 verdict。原生 Harness 负责单机执行。
- 总控、分管共用 service/agent-placement.ts。machine 走反向通道，账本仅 Host 持有。controller 只能由主人授权，配置必经 L2，外部入站降只读，能力缺失排队。[放置](docs/design/domain-leads.md#53-统一放置模型v70)
- **远程负责人停止。** 总控与分管共用 `lead_stop.<turn_id>`。先落账、撤权再发，重启后仅原登记在原期限内补停。送达和退出分开核实，补停不重放消息或改写结算。见 [领域分管](docs/design/domain-leads.md#52-内网机器托管placement--machine节点协议-node_protocol--7-能力协商扩展)。
- **来源绑定。** 任务按 `bindingKey` 固定来源，复核按冻结产物。见 [维护约束](docs/design/maintenance-contracts.md#来源与知识)。

- **隔离验收。** 仅主机本机签发，绑定项目、原登录、节点登记和线路版本。节点只报步骤，主机构造固定短词并先记账。禁止转发候选载荷、回传凭据或自动补发。见 [登录设计](docs/design/native-login.md#provider-probe)。

- **配置与登录。** 设置只在控制台改，秘密保存在 secrets。账号保存以主机写入响应为准。登录与机器到派发才组合，本机登录仅在原机使用。用量在产生处记一次，额度和身份代次绑定。 [完整约束](docs/design/maintenance-contracts.md#配置与登录)

- 负责人缺执行器、登录失效、绑定被删或档位文件缺失时停摆，服务和控制台照常，消息入账排队，修复后重启负责人。总控和分管启动时各自重读模板，失败回退本类上次有效原文，无有效副本则停摆。回合记录沿用进程启动版本。
- **项目与渠道。** 每项目一个总控驱动，企微承载对话。外部副作用按项目 grants 和主人拍板。触发器只投消息，调度与去重入账。 [完整约束](docs/design/maintenance-contracts.md#项目与渠道)
- **主人最新要求优先。** 等待、自行发起或撤销优先于 `needs_review` 和 `grants`，硬权限和审阅关不变。恢复与 `get_task` 共用 `taskOwnerRequests` 按项目因果回读主人原话。同话题问答与方案依据按分管隔离、有界续读。引用和相邻答复均不授权，不重放。附件按项目核对引用。交接按任务编号关联脱敏短标题，分开报告任务现状与工具收讫，未知明说，先核实。

- 内外监听共用路由表。门牌仅放行 outside，禁本机令牌。入站仅验签。内外会话隔离，外网 Secure 写入只认 publicUrl。门牌故障不影响本机。[远程接入](docs/guide/remote-access.md)
- Console 凭据不进正常 URL 或日志。auth 管凭据、TTL 与消费，HTTP 管 fragment/form 和 pending Cookie。等待页兼容已批未领，旧 Host 仅 CLI 入口兼容。[登录](docs/design/phase1-design.md)
- 主人可调行为只在设置登记处定义，使用者可多处读，不能另设默认值。架构检查孤儿键。账本在事务里读生效值，节点用 Host 下发值。对象在控制台增删改；用量和歇息单独记账。[配置与登录](docs/design/maintenance-contracts.md#配置与登录)
- 面向用户的文字用中文大白话；英文注释只写隐含原因。

- 负责人调用与提交分证，变更与幂等结果同事务。原生过程有界，缺证明示，正文按授权补读。撤权清缓存，迟到不得污染新尝试。[工作轨迹](docs/design/terminal-architecture.md#4-一条可展开的工作轨迹)

- Wiki 写入统一校验授权、页级 CAS 与幂等。机械整理需显式开启，覆盖定时、重建及归档，撤回后不复活。项目自定房间规范与定时。`wiki-runs.ts` 按运行或同项目回合查提交，缺证留空，不抄提示。 [完整约束](docs/design/maintenance-contracts.md#wiki-与技能维护)

手机关闭区≥44×44，列表单独滚动。全局导航单树，抽屉触区≥44×44，短屏整栏滚动。新建分组或智能体跨840px保留表单，关闭回焦可见入口，迟到不抢焦。

伴随栏、线程、派发共用当前等待说明。预约只认 waiting_timer，本地时刻含偏移，到点未证实不报执行。挂起按 hold_kind 和归属核实，不把技术等待推给主人，审批不双计。父线程按汇总状态分组以便展开，不重复计为主人决定。节点版本等待只认当前 waiting.outdated，跟版进度核目标，优先读结构化占用。处理入口复查原登记，只在机器行确认跟版，粗指针升级和确认区按钮高≥44px，改派请求须复查权限与任务且只拟草稿。待传输出受限只认当前 waiting.output_waiting，按任务绑定判断是否固定。长机名可换行，操作文字保持完整，整条链接共用触区与焦点。读数缺失或盘点异常不推断磁盘满。取消固定只拟原任务请求，须核原登记、来源、工作树和权限。无新增轮询。[维护约束](docs/design/maintenance-contracts.md)

工作区和全局 Wiki 顶栏按需换行，安全区只留一次。窄屏或粗指针入口≥40×40，伴随栏≥44×44。栏与面板组词时Esc不关，逐层回焦。

仅切视图或开详情时复用同一范围的筛选结果。手机派发列表标题与操作分行，泳道时间尺在纵向滚动区外，长历史轮次栏换行横滚，不盖状态。

同任务切布局保留补充框、选区、焦点和发送状态。选模与执行过程关闭时，焦点已移到新控件就不再抢回。同对话消息预览取末选附件，加载提示不占位，保留读屏、阅读位置和回焦。聊天图片复用附件输入，轨迹与回复左对齐，展开有序过程时不重复平铺草稿。补全与发送共用项目机器范围和绑定规则。历史 Wiki 按授权提交读取。

## 软件与文档同一 PR 交付

影响用户操作或契约时，同一 PR 更新两份根 README 和 `site/src/content/docs/{zh,en}/` 的对应页面。控制台改教程、操作指南、机制解释或双语首页；控制面改指南、解释或参考；安装部署改上手、远程接入、运维或 CLI。源码参考的共用生成器可同时更新两语。路由同步 `docs/design/console.md`，部署入口同步 `docs/deploy.md`，界面配图从隔离的发行版控制台拍摄。

运行 `DOCS_PR_BASE=origin/main npm run docs:check`。站点与控制台各用独立锁文件；`npm run docs:site` 生成 `site/dist/`，隔离 CI 用 `npm --prefix site run check` 经真实子路径核验。同一工作流用已验成品预览或发布。旧书签见 `site/legacy-bookmarks.json`，运行包按原白名单打包。

[站点维护](CONTRIBUTING.md)。历史证据限标明版本的历史段落，当前说明须可用。

适配器以 `manualResumePrefix` 声明续接前缀，任务详情按原机及会话可续状态展示。

安全卡穷举，建账号与结案同事务。结案审批只读，答复事务核终态，迟答返 409。

Outbox 先记尝试再发、按次核回执，仅明确未送达自动重试，渠道内串行、跨渠道并行。收件箱批量确认限弹窗冻结的停重试通知，缺范围拒绝。可写详情与指派限可见项，未归属由主人选目标。已阅与撤销跨页共锁，E 与按钮等目标读回，中断只补读，按键不排队。键盘勾选缩栏仅列表内微滚保焦点及行可见，已见与触控不动。任务当前修订与轮次快照分读，历史输入取原快照。

## 怎么改

- `service/releases.ts` 跨平台校验产物名，合法 Unicode，禁控制及不可见格式字符，每名 ≤255 UTF-8 字节。任务页从轮次当前登记下载文件并核对摘要，取回失败在交付产物区展示。任务上线结果以安装器写回的轮次和尝试编号为依据，宿主机升级记录在设置页查看。

- 账号、额度与槽位只按核实身份、订阅和规范线路合并。仅有组织编号可按线路共享账单窗口，不能认定本人、继承槽位或替代授权。未知单列，不凭邮箱、余额或重置秒推断。常驻机行与版本表按 UID 互通，接替和单独退役共用安全预览。额度优先托管刷新，机器错误带节点名。dsh 网关别名须同源才共享最新余额与槽位，钱包独立，归属不明不参与派发。凭据与派发状态按登录记账。401 绑定请求凭据引用，429 区分有无有效窗口。Gemini 后台只读模型与额度，明确鉴权错误才提示登录并退避。[额度设计](docs/design/usage.md)

- 桌面登录与本机执行分别授权。按来源的任务记原消息，建轮事务按设备、登记、项目和原授权复查，失效不回退。撤销同事务吊销绑定、会话与节点令牌，提交后清缓存与连接。不影响独立 CLI。任务视图读路径仅在单次请求内共享桌面登记、机器与范围事实，批量取挂起分类事实，复用已读任务/输入行，空来源按需回读历史 change，严禁跨请求缓存或绕过派发/恢复复核。[设备](docs/design/ledger-v72.md)

- 测试先行，文件开头注明防什么。修 bug 先写失败测试复现。
- 根测试先导入 `tests/guard.ts`，子孙进程即使 `env: {}` 也保留测试身份。仅测试替换进程 API。`service/home-paths.ts` 按首次身份同时保护起始主目录和系统登记主目录，不能靠重建环境或显式填写默认路径绕过。给 `TYCHO_DATA`、`TYCHO_PREFIX` 各设临时目录。安装脚本在计算默认程序目录前按测试身份拒绝缺省。目录刷新用替身，Node TCP 和浏览器只连回环，CI 测试另用仅回环网络空间，本机端口仍须隔离。[复测方法](CONTRIBUTING.md#test-home-isolation)
- 必过 `npm test`、`npm run typecheck`。全量含仅带 Node 选项（有值用 `--name=value`），由 `scripts/test.ts` 本机排队，端口被占时说明后直跑，强杀包装进程可能留下测试。指定文件 `npm test -- tests/x.test.ts` 不排队。改 `console/` 或 `shared/` 先 `npm --prefix console ci`，再过 `npm run test:console`、`npm --prefix console run typecheck`。改布局或前后端交互须核对隔离 CI 的 Playwright 门禁。
- 本机网页操作和视觉验收按 agent-computer-use 使用 Ego Lite 的任务独立空间，只关闭自己创建的页面。仅原生窗口或网页接口办不到的步骤用 CUA Driver。遇到钥匙串、凭据或授权提示立即停下，不点击、不重试。缺工具如实记录未测项，不下载浏览器、不借用个人配置。仅用户当次点名才做对应浏览器兼容性测试。旧版脚本先查启动路径，见[验收分工](site/preview.md)。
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
