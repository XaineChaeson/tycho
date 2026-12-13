# 给改这个仓库的 Agent

先读 [终态架构](docs/design/terminal-architecture.md) 和 [第一阶段设计](docs/design/phase1-design.md)。再按改动读相应专题，以专题为准。[nodes.md](docs/design/nodes.md)（机器接入与节点通道）、[accounts-machines-decoupled.md](docs/design/accounts-machines-decoupled.md)（登录与机器）、[native-login.md](docs/design/native-login.md)（在控制台登录自己的账号）、[roles-and-tiers.md](docs/design/roles-and-tiers.md)（派发档位与独立复核）、[project-sessions.md](docs/design/project-sessions.md)（项目总控与企微前台）、[knowledge-and-skills.md](docs/design/knowledge-and-skills.md)（知识）、[triggers.md](docs/design/triggers.md)（触发器）、[usage.md](docs/design/usage.md)（用量与额度）、[console.md](docs/design/console.md)（控制台的页面、视觉语言和现成的件）。实测事实在 `docs/spike/`，录制的 CLI 输出在 `tests/fixtures/`。git 历史就是过去的 brief 和审阅的归档：不要在仓库里另建归档目录。

## 原则

负责人在受信任本机回合按项目授权操作 Tycho 工具，改代码、改机走有回执的线程。原生进程权限依赖机器配置，外部来件单独按执行隔离契约分流。设置搜索、命令面板与书签共用 `console/src/lib/setting-destination.ts`，`dispatch.presets` 只留内部兼容。

- **常驻执行线程。** 一次性交付用 `create_task`；长期职责用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，`continue_task` 续接并收简明回执。上下文过长时用原生 Harness 压缩，或取消置顶后用 `conclude_thread` 归档已完成的线程。
- **退池保留外部实例。** `retire_pool_node(keep_external: true)` 通过安全闸门后登记意图，在节点注销时确认保留。已注销节点可用 `confirm_machine_retained` 补记。保留与销毁按本项目的池或临时节点归属授权，保留事实只写既有 `machine.external_retained` 审计。

- 路由逐项核验模型、强度、目标机后按登录去重。目录限单次请求，requiresEffort 须选好强度再一起提交。手机关闭区 ≥44×44，列表单独滚动。Run 分别冻结原登录配置与有效档位，启动前复验冻结条目、授权、代次。默认两档 P1/P2/停用及执行器偏好。整批 external > owner > internal 授权，核 pause_epoch、双硬熔断与 Host 单次结算。 [完整约束](docs/design/maintenance-contracts.md#派发与受理)

- 通用能力一律收口到 ADAPTERS。四个适配器显式声明 steer、ambient、isolation；编排层经统一入口查询。v7 先分流再起进程，外部执行须同时满足 Host 信任、新鲜探测、适配器和节点沙箱；新可写仓库线程按来源与代次持租约。 [完整约束](docs/design/maintenance-contracts.md#执行器契约与隔离)

- **Git Wiki 是唯一知识源。** 四个工具在 `service/library.ts`。`submitUpdate` 核写入归属、凭据、人类锁定区和外部只读后直接提交并写 `wiki_commit`，控制台可 `revert`。授权前缀管理默认上下文和写入归属。常规回合可显式读所在库整库。外部入站仍按真实来件来源收窄，连反链一起过滤。范围判定在 `shared/wiki.ts`。项目「上下文」复用派发的材料拟合，预览诊断仅按需返回。写入、Audit Feed、推送补偿及控制台入口见 [知识与技能](docs/design/knowledge-and-skills.md)。
- **不确定性如实报告；预期内的事自己处理，不找人。** 任何崩溃后，账本、进程、外部现场三者的关系要么被核实，要么标为未知并如实显示。机器被销毁、失联是预期内的事：按规则判定旧执行已不在，自动接续，只在时间线上留记录。账号的额度用完也是：让账号歇一阵、任务换账号或等着，不打扰主人（`auth` 不是：它不会自己恢复，停下来找主人）。只有规则处理不了的才找主人。不承诺恰好一次：接续的一轮先核对现场。
- **技能投影。** 共享 HOME 只接收启用且机器范围允许的全局技能。同名机器自有技能优先。项目限定技能与原生入口未确认的技能随授权轮次交付。已收镜像和原生入口分别报告。历史快照与列用于回放。详见 [目录技能](docs/design/knowledge-and-skills.md)。
- 节点协议兼容旧看守，每次 poll 报版；常驻池跟版保留接入参数。探针与 Worker 共用启动规则，权限与定位沿用声明。[节点与执行器](docs/design/maintenance-contracts.md#节点与执行器)
- CLI 升级先入账再发，送达不明只找原节点对账。恢复或账本不可读全停。待核实、旧节点或范围不明等本机，否则只等共用位置。异机已结算且本机无相符进程的共享旧轮次免计。dsh 仅在核实的官方 npm 原前缀跟随 latest 并回读版本。
- 项目机器提案始终经主人批准。节点按开机代次核实 PID，旧输出计费与释放分别核实。
- **待传输出有界**（docs/design/nodes.md §1.5，账本 schema43、节点协议7的 `bounded_output:1`）。新 Run 必须冻结格式1并先预留；适配器 reader 和物理 spool 各守自己的边界，超限仍排空、held待核实，不用尾段恢复正式报告。结果处置和原结算同事务；改派/删除后的释放仍须持久原身份依据，未知材料不自动清。旧无字段 Run 才走 legacy，不添加测试专用 fallback；不得改供应商原生权限。schema43 不由只换回789程序回退。
- 盘点跳过桌面元数据，异常写日志并报容量原因。派发排队记录与实时等待共用 admissionWait，按合格路径判断待传输出容量。冷线程按[节点保留规则](docs/design/nodes.md#15-有界待传输出)清缓存、保会话。
- 常规重启先认领旧轮次和在途消息，按机器、池、负责人作用域隔离核实。未结束轮次占容量，派发和换机都在事务内复查，启动回执不明只核原轮。写库失败、备份恢复和归属不明全局保护。恢复按项目和分管编号核实，空值只指总控。见[重启顺序](docs/design/phase1-design.md#56-服务重启)。
- **九条底线不删：** 启动前持久化意图、旧执行判定不在之前不重派（判定可以靠看到、机器被移除、或失联超过宽限期；之后旧执行的结果不被采用，它自己退出或在重连时被清掉）、单活跃 Run、修订绑定、原子单次结算、答复校验、写库失败停止副作用、总控进程唯一归属（每个项目一个驱动进程）、输入如实记录（tycho 送去的记进快照、确定送达；机器上执行器自己的配置照常生效，只记录可能读到什么，不控制）。

- 窄元数据由 run-meta 单点解析，小列在前、原快照最后且字节不变。v66→67→68→69 逐版增量（v69 新增 `config_proposal`、`action_card`，统一配置注册表、三原语 MCP 与 `config-route-manifest.ts` 路由漂移门禁），移交仅搬归属项目对象；池操作有持久意图、恢复和保留证据。 [完整约束](docs/design/maintenance-contracts.md#账本迁移与项目移交)

- 列表共读机器与登录，逐项目核池和限机成员。侧栏不读机器。总控、分管与工具共读 `service/router-binding.ts` 与 `resolveRouterTarget`。跟随订阅逐轮核身份、线路、授权与机器能力。固定登录标明且限原机。继承仅预览获准订阅，保存留空，安装与授权复核上游、档位和成员。身份未知先重读。主人点「安装并授权」，凭本次任务号与一次性证明核项目、登记、连接、计划、权限、账号和新报告。授权按机名与登记号核最新报告，仍重读项目。未知只核原尝试，错号不替换。设置导航换行，按勾选排序，保焦。换机只重核可达性，取消回执优先于旧登录查询。继承替换记双方及原因。额度接续须证实零副作用，每条输入限一次。收件箱、问题、任务事实、消息变更和配置提案共用 `shared/history-page.ts` 的默认值、上限与游标。项目配色默认按名称推导（`shared/agent-identity.ts`）。

- **服务端零运行时依赖、无构建。** Node 24 内置模块够用；根目录 `package.json` 不写 `dependencies`。最低 Node 版本只在 `package.json` 的 `engines.node` 一处声明，安装脚本、命令、自检都从那里读，比到修订号。企微长连接用仓库自带的 `channels/ws-client.ts`：网关按大小写匹配握手头，Node 内置的 WebSocket 连不上。
- [控制台](docs/design/console.md)用 React、TypeScript、Vite、shadcn/ui、TanStack Query，离线分发构建产物。列表与详情分读，按生命周期显示。宽屏正文左对齐，表格和代码可占整栏。石板灰、交互靛蓝、状态色归 tokens.css，公用纯函数归 shared。[交付约束](docs/design/maintenance-contracts.md#现场与交付)
- 派发与线程共用图、泳道、列表，按父子与复核绑定连线。结束后按项目保留近期和置顶，额外暖线程批量核实。规则和唤醒归「定时」。按智能体、分管和话题存草稿，主聊、侧问和任务分存阅读位置。历史话题可逆关联，不改归属。书签、快捷额度与机器恢复见上文控制台设计。类型检查含未用变量和参数。
- **项目文件保留方式**（账本 v62）。文件 API 与 TTL 清扫共用 `service/project-files.ts` 的临时判定，控制台按 `is_ephemeral` 展示。聊天草稿和 Worker 验收截图默认临时，从抽屉上传或原地固定的文件长期保留。清扫保护在途任务引用，并在删元数据的事务内登记逐文件删盘重试。

- 工具和诊断只展示原生事实；分组在控制台、截断在 Runner、成败在账本。区分诊断、正式报告、反馈及冻结的复核产物；渠道与报告入口按既有归属授权。 [完整约束](docs/design/maintenance-contracts.md#现场与交付)
- 进程锁归 `service/lock.ts`，保留 `.reclaim`，独占后重读，按次释放。区分缺失与损坏。身份不明不接管、不授权。macOS 另记 UTC，旧版升级两次核实原实例。见[进程锁](docs/design/phase1-design.md)。

- **安装与升级。** 维护者用 `scripts/promote-release.ts` 授权发布。根版本只写主次，正式工作流用 `--build` 传补丁号。按安装与尝试号核实交接，停服后切换，回退仍核进程、账本和安装记录。缺包退避按 poll 限时接活，仅核实的 macOS 独立 watch 可跨版，保留运行时。桌面树变化须按三段数字递增壳号。 [完整约束](docs/design/maintenance-contracts.md#安装与升级)
- **主线只合 PR。** 受管工作树在登记分支提交，用 `git push origin HEAD:refs/heads/<远端分支>` 普通推送后开 PR，回执报远端分支与完整提交。跨分支续跑只认同一授权绑定、双向登记、独占租约和上轮新建分支的结算证据，只快进登记引用并改回 HEAD，缺证保留现场。工作目录来源原地交付。PR 网址与唯一性只由 `shared/pull-request.ts` 判定，结算共用。历史 bundle 仅作文件保留，不新建、不扫描。

- 规则、brief、代码只写执行器和档位，不写模型名，不传 `-m`/`--model`。
- `shared/tiers.ts` 定义轻量 `light`、标准 `standard`（任务默认）。登录按覆盖、Host、适配器逐档继承，缺轻量取标准，可恢复继承。负责人和任务在[原聊天](docs/design/chat-continuity.md)选模，受理冻结、运行复验。[档位回执](docs/design/roles-and-tiers.md)分请求和确认。
- **独立复核**以冻结产物、任务修订和异源执行器为依据。对复核任务，取源后销毁托管 GitHub Token，复核回执须含 verdict。原生 Harness 负责单机执行。
- **统一放置。** 总控与分管共用 `service/agent-placement.ts`（v70 四列）。`machine` 走出站反向通道（`remote-lead-turns.ts` + `node/lead-turn.ts`，`leadId === null` 即总控），Host 独占账本。仅候选全确认离线才按 `offline_policy` 排队或切回主机。能力不足或撤权不回落，启动和领凭据前复核。`local_access = 'controller'` 限主人经控制台或配置注册表写入（`agent.placement.set` 必经 L2 `approve_diff`）。外部入站强制只读。缺 `capabilities.controller_turns` 只排队，不降级或换机。提示词与节点 `--disallowedTools` 同步，`readonly` 从严，`controller` 去除「只读编排」约束。见 [领域分管](docs/design/domain-leads.md#53-统一放置模型v70)。
- **远程负责人停止。** 总控与分管共用 `lead_stop.<turn_id>`。先落账、撤权再发，重启后仅原登记在原期限内补停。送达和退出分开核实，补停不重放消息或改写结算。见 [领域分管](docs/design/domain-leads.md#52-内网机器托管placement--machine节点协议-node_protocol--7-能力协商扩展)。
- **来源绑定。** 任务按 `bindingKey` 固定来源，复核按冻结产物。见 [维护约束](docs/design/maintenance-contracts.md#来源与知识)。

- **隔离验收。** 仅主机本机签发，绑定项目、原登录、节点登记和线路版本。节点只报步骤，主机构造固定短词并先记账。禁止转发候选载荷、回传凭据或自动补发。见 [登录设计](docs/design/native-login.md#provider-probe)。

- **配置与登录。** 设置只在控制台改，秘密保存在 secrets。账号保存以主机写入响应为准。登录与机器到派发才组合，本机登录仅在原机使用。用量在产生处记一次，额度和身份代次绑定。 [完整约束](docs/design/maintenance-contracts.md#配置与登录)

- 负责人缺执行器、登录失效、绑定被删或档位文件缺失时停摆，服务和控制台照常，消息入账排队，修复后重启负责人。总控和分管启动时各自重读模板，失败回退本类上次有效原文，无有效副本则停摆。回合记录沿用进程启动版本。
- **项目与渠道。** 每项目一个总控驱动，企微承载对话。外部副作用按项目 grants 和主人拍板。触发器只投消息，调度与去重入账。 [完整约束](docs/design/maintenance-contracts.md#项目与渠道)
- **主人最新要求优先。** 等待、自行发起或撤销优先于 `needs_review` 和 `grants`，硬权限和审阅关不变。恢复与 `get_task` 共用 `taskOwnerRequests` 按项目因果回读主人原话。同话题问答与方案依据按分管隔离、有界续读。引用和相邻答复均不授权，不重放。附件按项目核对引用。交接按任务编号关联脱敏短标题，分开报告任务现状与工具收讫，未知明说，先核实。

- **从互联网来的请求碰不到只该本机用的接口。** 登录后的主人经门牌能做控制台里的一切；只该本机用的是靠本机令牌的那几个接口。 内外监听共用路由声明：对内的（`http.port`）有全部接口；同机公网反代专用 `http.reverseProxyPort`、SSH 门牌专用 `gateway.localPort` 都只绑回环，只有页面和登录后的接口。接口都在 `service/http.ts` 的路由表里，一行一个；`outside: true` 是“经门牌可达”的显式标记，新加的接口不标就只在对内监听上，靠本机令牌的接口在类型上就标不了。入站来源的入口是路由表里唯一一种只认签名的路由（`inbound: true`，`POST /inbound/<来源编号>`）：主人登录、本机令牌、总控工具令牌在那里都不看、都代替不了签名。对外监听上的请求一律当作来自互联网，不看对端地址：经门牌进来的请求看起来来自本机。那里的会话和对内的互不通用，Cookie 带 `Secure`，写请求的来源只认 `http.publicUrl`。门牌本身受信任，不为“门牌被攻破”加机制；门牌连不上、对外端口被占是门牌的状态，服务照常。 先经可信通道配置 HTTPS 地址和专用端口，重启后才接 Nginx；新设备在已登录 Web 控制台用六位码放行。[完整步骤](docs/guide/remote-access.md)
- **Console 登录凭据不进入正常请求 URL。** auth 负责凭据、TTL、入口、状态与持久化后消费，HTTP 负责 fragment/form 与 pending Cookie 的传输；设备等待保留纯 HTML/meta-refresh，创建或恢复包含 approved 未领取申请，不提前消费。新服务不兑换旧 secret path；新 CLI 对旧 Host 的兼容只在 consoleSession 入口，不扩散到服务或原生登录。正文、Cookie 和 Set-Cookie 不进入日志；正常新 URI/Referer 不含 bearer，不扩成对任意恶意输入或跨 port 隔离的保证。详见 [登录约定](docs/design/phase1-design.md) 与 [门牌部署](docs/deploy.md)。
- 主人可调行为只在设置登记处定义，使用者可多处读，不能另设默认值。架构检查孤儿键。账本在事务里读生效值，节点用 Host 下发值。对象在控制台增删改；用量和歇息单独记账。[配置与登录](docs/design/maintenance-contracts.md#配置与登录)
- 面向用户的文字用中文大白话；代码注释用英文，只写代码看不出来的原因。

- **总控调用与已提交操作分开记录。** 工具 HTTP 入口记录当前项目、回合和经过处理的参数与返回。账本变更携带调用编号，在原业务事务里提交。可重试的建任务在同一事务中登记项目内操作编号、参数摘要和结果。一批合并事件共享同一个回合，可从任一条已记录的事件查到。提交和模型收讫各有证据。见 [终态架构 §4](docs/design/terminal-architecture.md#4-一条可展开的工作轨迹)。

- Wiki 写入统一校验授权、页级 CAS 与幂等。机械整理需显式开启，覆盖定时、重建及归档，撤回后不复活。项目自定房间规范与定时。`wiki-runs.ts` 按运行或同项目回合查提交，缺证留空，不抄提示。 [完整约束](docs/design/maintenance-contracts.md#wiki-与技能维护)

聊天图片复用附件视觉输入，助手轨迹与回复左对齐。聊天引用可见性、分页和固定提交读取见 [控制台设计](docs/design/console.md)。补全与发送共用项目机器范围和条目绑定规则。历史 Wiki 页面按授权的 Git 提交读取。

## 软件与文档同一 PR 交付

影响用户操作或契约时，同一 PR 更新两份根 README 和 `site/src/content/docs/{zh,en}/` 的对应页面。控制台改教程、操作指南、机制解释或双语首页；控制面改指南、解释或参考；安装部署改上手、远程接入、运维或 CLI。源码参考的共用生成器可同时更新两语。路由同步 `docs/design/console.md`，部署入口同步 `docs/deploy.md`，界面配图从隔离的发行版控制台拍摄。

运行 `DOCS_PR_BASE=origin/main npm run docs:check`。站点与控制台各用自己的锁文件；`npm run docs:site` 生成 `site/dist/`，`npm --prefix site run check` 经真实子路径核验。同一工作流将已验成品交给 PR 预览或 Pages 发布。旧书签清单在 `site/legacy-bookmarks.json`，运行包按原白名单打包。

路径门禁和本地复现方法见 [站点维护说明](CONTRIBUTING.md)。历史证据标明版本并限在明确的历史段落，当前操作说明须可用。

原生会话的续接命令前缀由每个适配器的 `manualResumePrefix` 声明，任务详情按原机与该会话的可续状态展示。

安全卡穷举，建账号与结案同事务。结案审批只读，答复事务核终态，迟答返 409。

Outbox 先记尝试再发，按尝试核对回执。仅明确未送达才自动重试，渠道内串行、跨渠道并行。收件箱批量确认只结算弹窗冻结清单内已停止重试的通知，缺范围拒绝。可写详情和批量指派取当前可见项，未归属由主人选目标。任务当前修订与轮次冻结输入分读，历史输入取该轮快照。

## 怎么改

- 产物名由 `service/releases.ts` 的跨平台规则校验，允许合法 Unicode，拒绝控制字符及不可见的格式字符，单个文件名最多 255 个 UTF-8 字节。任务页从轮次当前登记下载文件并核对摘要，取回失败在交付产物区展示。任务上线结果以安装器写回的轮次和尝试编号为依据，宿主机升级记录在设置页查看。

- 额度按核实身份与线路合并，优先托管刷新，机器错误带节点名。dsh 网关别名须同源才共享最新余额与槽位，钱包独立，归属不明不参与派发。凭据与派发状态按登录记账。401 绑定请求凭据引用，429 区分有无有效窗口。Gemini 后台只读模型与额度，明确鉴权错误才提示登录并退避。[额度设计](docs/design/usage.md)

- 测试写在实现之前，每个测试文件开头先写它防的失败方式。修 bug 先写复现它的失败测试。
- 根测试先导入 `tests/guard.ts`，子孙进程即使 `env: {}` 也保留测试身份。仅测试替换进程 API。`service/home-paths.ts` 按首次身份同时保护起始主目录和系统登记主目录，不能靠重建环境或显式填写默认路径绕过。给 `TYCHO_DATA`、`TYCHO_PREFIX` 各设临时目录。安装脚本在计算默认程序目录前按测试身份拒绝缺省。文件隔离挡不住本机端口请求。[复测方法](CONTRIBUTING.md#test-home-isolation)
- `npm test` 和 `npm run typecheck` 都要过。全量测试通过本机排队减少多套同时跑（`scripts/test.ts`）；端口被其他程序占用时会说明并直接跑，包装进程被强杀时它起的测试可能仍在跑。只带 Node 选项（如报告器）仍是全量；带值的 Node 选项写成 `--name=value`。只跑几个文件用 `npm test -- tests/x.test.ts`，不排队。改了 `console/` 或 `shared/`，还要过 `npm run test:console` 和 `npm --prefix console run typecheck`（依赖先装：`npm --prefix console ci`）；动了页面的布局或它和服务的往来，再跑一遍浏览器冒烟 `npm --prefix console run e2e`（用本机已装的 Edge，不下载浏览器）。
- 修随机失败的测试、缩短慢的测试文件、审阅这两类改动，照 [docs/test-stability.md](docs/test-stability.md) 做：在拥有者处找根因、等真实事件，不用重试、调大时限或加等待盖住；复现时序失败的加压脚本是 `scripts/load.ts`。
- 前端测试等具体的结果；没有结果可等、要证明“什么都没发生”时，用测试脚手架的 `holdClock()` 加 `pass()`，不用固定轮数的等待。
- 适配器改动必须对着 `tests/fixtures/` 里的实录跑契约测试；升级 CLI 先补新版本的实录。
- 加账本 schema 版本时，除了版本的表清单，还要在 `tests/fixtures/ledger/` 留一份上一版本的 schema（用当时的程序建库导出），迁移测试对着它建旧账本。
- 故障验收以设计 §11 的七组公共结果为准，覆盖提交前后的崩溃点，不只跑正常路径。
- 改同一个约定时一起改代码、设计文档和 AGENTS.md。
- 运行 `node scripts/check-architecture.ts`。受检运行时代码每文件最多 800 SLOC，存量超限文件只降不升；拆分保持依赖方向、无环与入口兼容。仓库指引目标 ≤24,000 字节，`docs:check` 在超过 26,000 字节时失败。

## 布局

- 路由能力由适配器声明；主机持有可刷新身份，托管登录不得降级为本机登录。服务与节点自启按安装标识隔离；移动、升级和卸载先校归属。 [完整约束](docs/design/maintenance-contracts.md#登录与安装维护)

| 目录 | 放什么 |
|---|---|
| `service/` | 主机入口 `main.ts`、账本 `ledger.ts`、清点 `host-inventory.ts`、负责人 `session-host.ts`、派发 `dispatcher.ts`、结算、Outbox、触发器、渠道前台、登录、节点与知识服务 |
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
