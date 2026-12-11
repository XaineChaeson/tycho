# 给改这个仓库的 Agent

先读 [docs/design/terminal-architecture.md](docs/design/terminal-architecture.md)（终态架构）和 [docs/design/phase1-design.md](docs/design/phase1-design.md)（第一阶段详细设计：账本、状态机、判定表、故障验收）。后来的专题设计取代 phase1-design 里对应的部分，改到哪一块先读哪一份：[nodes.md](docs/design/nodes.md)（机器接入与节点通道）、[accounts-machines-decoupled.md](docs/design/accounts-machines-decoupled.md)（登录与机器）、[native-login.md](docs/design/native-login.md)（在控制台登录自己的账号）、[roles-and-tiers.md](docs/design/roles-and-tiers.md)（派发档位与独立复核）、[project-sessions.md](docs/design/project-sessions.md)（项目总控与企微前台）、[knowledge-and-skills.md](docs/design/knowledge-and-skills.md)（知识）、[triggers.md](docs/design/triggers.md)（触发器）、[usage.md](docs/design/usage.md)（用量与额度）、[console.md](docs/design/console.md)（控制台的页面、视觉语言和现成的件）。实测事实在 `docs/spike/`，录制的 CLI 输出在 `tests/fixtures/`。git 历史就是过去的 brief 和审阅的归档：不要在仓库里另建归档目录。

## 原则

负责人在受信任本机回合按项目授权操作 Tycho 工具，改代码、改机走有回执的线程。原生进程权限依赖机器配置，外部来件单独按执行隔离契约分流。设置搜索、命令面板与旧书签通过 `console/src/lib/setting-destination.ts` 指向唯一编辑入口。

- **常驻执行线程。** 一次性交付用 `create_task`；长期职责用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，`continue_task` 续接并收简明回执。上下文过长时用原生 Harness 压缩，或取消置顶后用 `conclude_thread` 归档已完成的线程。
- **退池保留外部实例。** `retire_pool_node(keep_external: true)` 通过安全闸门后登记意图，在节点注销时确认保留。已注销节点可用 `confirm_machine_retained` 补记。保留与销毁按本项目的池或临时节点归属授权，保留事实只写既有 `machine.external_retained` 审计。

- 派发只认 light/standard × P1/P2/停用矩阵：`prefer_executor` 在本档启用的槽位里按 P1→P2 依次匹配登录，挑不出退回常规挑选。策略回读保留完整停用清单。消息按整批 external > owner > internal 授权；直接 message_project 的回执与原结算同事务。核验 pause_epoch、双硬熔断、Host 单次结算；远程瞬态与通知按投递证据处理。 [完整约束](docs/design/maintenance-contracts.md#派发与受理)

- 通用能力一律收口到 ADAPTERS。四个适配器显式声明 steer、ambient、isolation；编排层经统一入口查询。v7 先分流再起进程，外部执行须同时满足 Host 信任、新鲜探测、适配器和节点沙箱；新可写仓库线程按来源与代次持租约。 [完整约束](docs/design/maintenance-contracts.md#执行器契约与隔离)

- **知识只有一处：Git Wiki。** 四个 Wiki 工具在 `service/library.ts`。写入只有单轨：`submitUpdate` 过四道硬护栏（写入归属、凭据扫描、人类锁定区、`external` 只读）后直接提交，每次提交写一行 `wiki_commit`，控制台变更记录可一键 `revert`；没有提案队列、没有审批、没有按目录写策略。授权前缀管理默认上下文和写入归属。常规回合可显式读所在库整库。外部入站仍按真实来件来源收窄，连反链一起过滤。范围判定在 `shared/wiki.ts`。项目「上下文」复用派发的材料拟合，预览诊断仅按需返回。写入、Audit Feed、推送补偿及控制台入口见 [知识与技能](docs/design/knowledge-and-skills.md)。
- **不确定性如实报告；预期内的事自己处理，不找人。** 任何崩溃后，账本、进程、外部现场三者的关系要么被核实，要么标为未知并如实显示。机器被销毁、失联是预期内的事：按规则判定旧执行已不在，自动接续，只在时间线上留记录。账号的额度用完也是：让账号歇一阵、任务换账号或等着，不打扰主人（`auth` 不是：它不会自己恢复，停下来找主人）。只有规则处理不了的才找主人。不承诺恰好一次：接续的一轮先核对现场。
- **技能投影。** 共享 HOME 只接收启用且机器范围允许的全局技能。同名机器自有技能优先。项目限定技能与原生入口未确认的技能随授权轮次交付。已收镜像和原生入口分别报告。历史快照与列用于回放。详见 [目录技能](docs/design/knowledge-and-skills.md)。
- **节点与执行器。** 节点发布协议与既有看守入口保持兼容，各模式每次 poll 报版；常驻池节点保留接入参数并在空闲时跟版。执行器定位、能力、原生权限与只读约束各由其声明或已有入口管理；探针和 Worker 共用启动规则。 [完整约束](docs/design/maintenance-contracts.md#节点与执行器)
- 项目机器提案始终经主人批准。节点按开机代次核实 PID，旧输出计费与释放分别核实。
- **待传输出有界**（docs/design/nodes.md §1.5，账本 schema43、节点协议7的 `bounded_output:1`）。新 Run 必须冻结格式1并先预留；适配器 reader 和物理 spool 各守自己的边界，超限仍排空、held待核实，不用尾段恢复正式报告。结果处置和原结算同事务；改派/删除后的释放仍须持久原身份依据，未知材料不自动清。旧无字段 Run 才走 legacy，不添加测试专用 fallback；不得改供应商原生权限。schema43 不由只换回789程序回退。
- **九条底线不删：** 启动前持久化意图、旧执行判定不在之前不重派（判定可以靠看到、机器被移除、或失联超过宽限期；之后旧执行的结果不被采用，它自己退出或在重连时被清掉）、单活跃 Run、修订绑定、原子单次结算、答复校验、写库失败停止副作用、总控进程唯一归属（每个项目一个驱动进程）、输入如实记录（tycho 送去的记进快照、确定送达；机器上执行器自己的配置照常生效，只记录可能读到什么，不控制）。

- 窄元数据由 run-meta 单点解析，小列在前、原快照最后且字节不变。v66→67→68→69 逐版增量（v69 新增 `config_proposal`、`action_card`，统一配置注册表、三原语 MCP 与 `config-route-manifest.ts` 路由漂移门禁），移交仅搬归属项目对象；池操作有持久意图、恢复和保留证据。 [完整约束](docs/design/maintenance-contracts.md#账本迁移与项目移交)

- **有效负责人与历史读各只有一个出口。** 项目投影与 `get_project` / `get_dispatch_policy` / `list_leads` 回显的有效负责人（登录、档位、工作目录、可见工具数）一律经 `service/router-binding.ts` 推导，编排层不再各自解析继承链或目录规则。有上界的历史读（收件箱历史、问题列表、任务事实、消息变更、配置提案）一律带默认上限与游标，默认值、上限与游标形状只在 `shared/history-page.ts` 声明；项目没设配色时按名字派生的配色只在 `shared/agent-identity.ts` 推导。

- **服务端零运行时依赖、无构建。** Node 24 内置模块够用；根目录 `package.json` 不写 `dependencies`。最低 Node 版本只在 `package.json` 的 `engines.node` 一处声明，安装脚本、命令、自检都从那里读，比到修订号。企微长连接用仓库自带的 `channels/ws-client.ts`：网关按大小写匹配握手头，Node 内置的 WebSocket 连不上。
- 控制台用 React、TypeScript、Vite、shadcn/ui 与 TanStack Query，离线分发构建产物。分离列表扫描和详情阅读，按生命周期决定可见集合。宽屏正文靠左，表格与代码块可使用整栏。石板灰表面、靛蓝交互色与状态色统一归 tokens.css，共用纯函数归 shared。[控制台设计](docs/design/console.md) · [交付约束](docs/design/maintenance-contracts.md#现场与交付)
- 控制台「派发」与智能体「线程」共用派发图、泳道时间线与列表。关系以账本父子及复核绑定为准。规则与预约唤醒在「定时」管理。聊天草稿按智能体、分管和话题保留；主聊天、侧问与任务现场各自保管阅读位置。路由和兼容书签见 [控制台设计](docs/design/console.md)。
- 快捷额度与机器恢复核对的显示约定见 [控制台设计](docs/design/console.md)。控制台类型检查同时检查未使用的变量和参数。
- **项目文件保留方式**（账本 v62）。文件 API 与 TTL 清扫共用 `service/project-files.ts` 的临时判定，控制台按 `is_ephemeral` 展示。聊天草稿和 Worker 验收截图默认临时，从抽屉上传或原地固定的文件长期保留。清扫保护在途任务引用，并在删元数据的事务内登记逐文件删盘重试。

- 工具和诊断只展示原生事实；分组在控制台、截断在 Runner、成败在账本。区分诊断、正式报告、反馈及冻结的复核产物；渠道与报告入口按既有归属授权。 [完整约束](docs/design/maintenance-contracts.md#现场与交付)
- **安装与升级。** 桌面树变化时，壳号按客户端的三段数字比较，须高于最近正式发布清单。使用带清单的版本包和稳定启动器，安装锁覆盖整次操作。切换前停服，核对失败才按进程、账本和安装记录回退。 [完整约束](docs/design/maintenance-contracts.md#安装与升级)
- **主线只有一条：合 PR。** tycho 不把代码并进主机上的检出（`service/merge.ts`、`/api/tasks/:id/merge`、`/api/tasks/:id/integrate` 都已删）：仓库来源的活由执行器推分支、开 PR，进主线就是把那个 PR 合进去；工作目录来源的改动本来就在原地。PR 网址的形状和“恰好一项”只在 `shared/pull-request.ts` 判定，结算也读它；合入入口、任务页和服务都不再扫 `releases/` 下的 bundle，登记过的历史 bundle 只作为文件保留、可读，不产生新的。

- 规则、brief、代码只写执行器和档位，不写模型名，不传 `-m`/`--model`。
- **派发只用两个算力档。** `light`（轻量档）与 `standard`（标准档）在 `shared/tiers.ts` 中定义，任务默认使用标准档。各档模型和推理强度在「设置 → 执行器默认档位」集中配置。账本读登录时按单档覆盖、Host 默认、适配器默认的顺序解析三类登录。轻量档仍缺时，`resolveTier` 取同一登录的标准档内容。旧覆盖原样保留，可按档恢复继承。派发将有效值写入 Run 快照。
- **独立复核**以冻结产物、任务修订和异源执行器为依据。对复核任务，取源后销毁托管 GitHub Token，复核回执须含 verdict。原生 Harness 负责单机执行。
- **一个放置模型，不分双模式。** 项目总控与分管共用账本 v70 的对称四列（`placement_mode`/`placement_machines_json`/`offline_policy`/`local_access`），词表、默认值、校验与取值只在一处：`service/agent-placement.ts`。`machine` 走出站反向通道（`remote-lead-turns.ts` + `node/lead-turn.ts`，`leadId === null` 即总控作用域），账本仍独占 Host；候选机器全离线按 `offline_policy` 排队或切回主机。`local_access = 'controller'` 是主人授权，只能由主人经控制台或配置注册表（`agent.placement.set`，凡 `controller` 一律 L2 `approve_diff`、绝不自动生效）写入；外部入站回合起回合前一律强降级只读；节点未声明 `capabilities.controller_turns` 时那一轮 Fail-Closed 排队，绝不静默降级或改跑别处。提示词与节点 `--disallowedTools` 对称落实：`readonly` 零放松，`controller` 去掉自相矛盾的「只读编排」约束。见 [领域分管](docs/design/domain-leads.md#53-统一放置模型v70)。
- **来源绑定。** 任务按 `bindingKey` 固定来源，复核按冻结产物。见 [维护约束](docs/design/maintenance-contracts.md#来源与知识)。

- **配置与登录。** 设置只在控制台改，秘密保存在 secrets。登录与机器到派发才组合，本机登录仅在原机使用。用量在产生处记一次，额度和身份代次绑定。 [完整约束](docs/design/maintenance-contracts.md#配置与登录)

- **起不来的部件不拖垮服务。** 总控用的 Claude Code 找不到、没登录、档位文件不存在、绑定的账号没了，是“总控停摆”的一种原因：服务照常、控制台可用、消息照常入账，改好后“重启总控”。运行中登录失效、运行中把绑定的账号删掉也一样：停下不再取消息，排着的留在账本里。不为它另造一套状态。
- **项目与渠道。** 每项目一个总控驱动，企微承载对话。外部副作用按项目 grants 和主人拍板。触发器只投消息，调度与去重入账。 [完整约束](docs/design/maintenance-contracts.md#项目与渠道)
- **主人当前要求决定默认流程的停止点。** `needs_review` 和 `grants` 不覆盖主人明确要求等待、由他发起或不要执行的安排；后来的明确变更照常生效，硬权限和审阅关不变。任务操作关联的主人原话只由 `messages.taskOwnerRequests` 按现有因果和同项目的主人渠道回读，恢复材料与 `get_task` 共用，不复制持久化文本、不解析关键词生成锁；超出恢复预算时由 `get_task` 读取。

- **从互联网来的请求碰不到只该本机用的接口。** 登录后的主人经门牌能做控制台里的一切；只该本机用的是靠本机令牌的那几个接口。 内外监听共用路由声明：对内的（`http.port`）有全部接口；同机公网反代专用 `http.reverseProxyPort`、SSH 门牌专用 `gateway.localPort` 都只绑回环，只有页面和登录后的接口。接口都在 `service/http.ts` 的路由表里，一行一个；`outside: true` 是“经门牌可达”的显式标记，新加的接口不标就只在对内监听上，靠本机令牌的接口在类型上就标不了。入站来源的入口是路由表里唯一一种只认签名的路由（`inbound: true`，`POST /inbound/<来源编号>`）：主人登录、本机令牌、总控工具令牌在那里都不看、都代替不了签名。对外监听上的请求一律当作来自互联网，不看对端地址：经门牌进来的请求看起来来自本机。那里的会话和对内的互不通用，Cookie 带 `Secure`，写请求的来源只认 `http.publicUrl`。门牌本身受信任，不为“门牌被攻破”加机制；门牌连不上、对外端口被占是门牌的状态，服务照常。 先经可信通道配置 HTTPS 地址和专用端口，重启后才接 Nginx；新设备在已登录 Web 控制台用六位码放行。[完整步骤](docs/guide/remote-access.md)
- **Console 登录凭据不进入正常请求 URL。** auth 负责凭据、TTL、入口、状态与持久化后消费，HTTP 负责 fragment/form 与 pending Cookie 的传输；设备等待保留纯 HTML/meta-refresh，创建或恢复包含 approved 未领取申请，不提前消费。新服务不兑换旧 secret path；新 CLI 对旧 Host 的兼容只在 consoleSession 入口，不扩散到服务或原生登录。正文、Cookie 和 Set-Cookie 不进入日志；正常新 URI/Referer 不含 bearer，不扩成对任意恶意输入或跨 port 隔离的保证。详见 [登录约定](docs/design/phase1-design.md) 与 [门牌部署](docs/deploy.md)。
- 主人可调的行为只在设置登记处定义；使用者不写默认值。账本在事务里读生效值，节点用 Host 下发值。对象在控制台增删改；用量和歇息单独记账。[配置与登录](docs/design/maintenance-contracts.md#配置与登录)
- 面向用户的文字用中文大白话；代码注释用英文，只写代码看不出来的原因。

- **总控调用与已提交操作分开记录。** 工具 HTTP 入口记录当前项目、回合和经过处理的参数与返回。账本变更携带调用编号，在原业务事务里提交。可重试的建任务在同一事务中登记项目内操作编号、参数摘要和结果。一批合并事件共享同一个回合，可从任一条已记录的事件查到。提交和模型收讫各有证据。见 [终态架构 §4](docs/design/terminal-architecture.md#4-一条可展开的工作轨迹)。

- 页级 CAS、元数据继承、授权与提交幂等在库内统一判定。自动整理只向项目房间提交有证据的结论，回滚后不复活；列表与 MCP schema 共用约束。 [完整约束](docs/design/maintenance-contracts.md#wiki-与技能维护)

聊天中引用图片复用项目附件及其视觉输入链路。助手轨迹和回复共用消息列表左边界。聊天框引用的项目可见性、分页和固定提交读取约定见 [控制台设计](docs/design/console.md)。补全与发送共用项目机器范围和条目绑定规则。历史 Wiki 页面按授权的 Git 提交读取。

## 软件与文档同一 PR 交付

影响用户操作或契约时，同一 PR 更新两份根 README 和 `site/src/content/docs/{zh,en}/` 的对应页面。控制台改教程、操作指南、机制解释或双语首页；控制面改指南、解释或参考；安装部署改上手、远程接入、运维或 CLI。源码参考的共用生成器可同时更新两语。路由同步 `docs/design/console.md`，部署入口同步 `docs/deploy.md`，界面配图从隔离的发行版控制台拍摄。

运行 `DOCS_PR_BASE=origin/main npm run docs:check`。站点与控制台各用自己的锁文件；`npm run docs:site` 生成 `site/dist/`，`npm --prefix site run check` 经真实子路径核验。同一工作流将已验成品交给 PR 预览或 Pages 发布。旧书签清单在 `site/legacy-bookmarks.json`，运行包按原白名单打包。

路径门禁和本地复现方法见 [站点维护说明](CONTRIBUTING.md)。历史证据标明版本并限在明确的历史段落，当前操作说明须可用。

原生会话的续接命令前缀由每个适配器的 `manualResumePrefix` 声明，任务详情按原机与该会话的可续状态展示。

安全卡的 17 种表单由类型穷举注册。登录实查、删名前核对和一次性明文的显示约定见控制台设计。

已结案任务的审批卡只供查阅。账本在答复事务中核对任务终态，HTTP 对迟到答复返回 409。

收件箱的批量确认使用确认窗冻结的通知 ID 清单。服务端仅在该集合内结算已停止重试的外发通知，缺少范围的请求应拒绝。收件箱可写详情及批量指派的候选项都从当下可见清单推导，未归属指派由主人显式选目标。任务详情的当前修订与所选轮次的冻结输入分开读取，历史输入直接取该轮快照。

## 怎么改

- 产物名由 `service/releases.ts` 的跨平台规则校验，允许合法 Unicode，拒绝控制字符及不可见的格式字符，单个文件名最多 255 个 UTF-8 字节。任务页从轮次当前登记下载文件并核对摘要，取回失败在交付产物区展示。任务上线结果以安装器写回的轮次和尝试编号为依据，宿主机升级记录在设置页查看。

- 额度页只合并已确认属于同一订阅和线路的登录。组内优先由可读的主机托管账号刷新并报告状态，机器读取错误带节点名。机器汇报的官网钱包与网关读数按当前线路取用，无法归属的读数不参与派发。登录凭据和派发状态仍按各自的登录记账。额度读取的 401 绑定发出请求的凭据引用，429 按响应是否带有效窗口呈现。Gemini 后台使用只读模型与额度查询；只有明确鉴权错误才触发登录提示与额度退避。详见 [usage.md](docs/design/usage.md)。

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
- 运行 `node scripts/check-architecture.ts`。受检运行时代码每文件最多 800 SLOC，存量超限文件只降不升；拆分保持依赖方向、无环与入口兼容。仓库指引目标 ≤24,000 字节，`docs:check` 在超过 26,000 字节时失败。

## 布局

- 路由能力由适配器声明；主机持有可刷新身份，托管登录不得降级为本机登录。服务与节点自启按安装标识隔离；移动、升级和卸载先校归属。 [完整约束](docs/design/maintenance-contracts.md#登录与安装维护)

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
