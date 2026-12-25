# Tycho 重写交接给 Gemini

2026-12-25，北京时间。**当前是本机开发版本，尚未完成 2.9.44 功能等价验证，未上线。** 此次交接没有操作线上 Host、业务会话、用户正在使用的原生客户端、企业微信或生产定时。2.9.44 是用户指定的线上基准，接手时须重新读取实际运行版本。

## 可直接交给 Gemini 的任务

> 从 D:/code/tycho-native 继续。先读本文和 DESIGN.md，核对代码提交 bcbe3a5 与本地差异。若拿到的是 ZIP，解压后使用包含本文的目录，压缩包不带 Git 历史。以 2.9.44 的用户行为和数据为基准，在这个从空目录开始的 TypeScript 仓库补齐功能。先解决历史线程接续和可靠投递，再对照清单完成各模块。让原生 Harness 管理线程、回合、权限、模型、队列和原生审批。Tycho 负责交互、私有上下文、机器授权、投递和呈现。不要把供应商、机器名或验收项目写死进 Core。保留所有功能与历史数据，产品和测试合计少于 60,000 行。按改动跑定向验证，集成完成后再做一次候选验收。仅在「交接核对」「交接回执」做最终 CUA，不能打断业务会话。在功能、存量迁移、恢复演练和真实验收全部通过后按用户授权直接上线。

**接手第一步**　在隔离目录构造 2.9.44 旧会话，包含原线程标识、一条未确认请求、一份附件和一个仍持有线程的独立客户端。走实际导入、打开话题、观察、发送、重启和接续链路。验证历史只展示一次，新请求抵达同一线程，原生回合结束才折叠，且没有重放旧请求。当前样本缺少真实绑定，不能覆盖这条链路。优先补这条纵向用例，避免继续堆互相独立的界面或状态判断。

## 代码、基准与证据

| 位置 | 应当如何使用 |
| --- | --- |
| [新仓库](D:/code/tycho-native) | 唯一开发目标。独立 Git 仓库，分支 `main`，无远端。起始提交 `e2e68f2`，本次代码快照 `bcbe3a554f251bee66f5cd987ad199983fb47d21`。交接文档和证据随后的提交只补说明。 |
| [架构约定](DESIGN.md) · [旧版行为对照](PARITY.md) | 对照表早于这次收尾，有些“待补”已有初版。以源码、下文和同一候选的实际结果为准。 |
| [原仓库](D:/code/tycho) | 只读取 `ea8758d2368a858915ae8521c8315c3b7c66fbc0` 的内容。不要重置这个工作树、复用它的运行目录或把旧实现打包成新运行时。 |
| [2.9.44 导出副本](D:/code/reports/tycho-2.9/rewrite44/batch4/compare-ea8758d2) | 对照 README.zh-CN.md、PRODUCT.md、docs/design、service 与原始测试。[基线索引](D:/code/reports/tycho-2.9/rewrite44/batch3/parity-base.json) 记录 80 个调用样本、84 个配置动作与 7 条账本记录。逐项映射用户能完成的操作，接口数不能替代验收。 |
| [前一轮对照报告](D:/code/reports/tycho-2.9/rewrite44/验收报告.md) | `D:/code/tycho-modules` 的 1.10% 是旧仓增量改造结果。另一个 `tycho-rewrite` 也不是这次交接目录。两者的测试结果不能套用到本候选。 |
| [本次定向日志](evidence/targeted.txt) · [导入摘要](evidence/import-sample.json) · [行数明细](evidence/lines.csv) | 随源码包分发。包中无业务库、登录凭据、依赖目录或编译产物。跨机接手时，本机绝对路径只是定位提示，缺少基准时需取得相应版本的授权副本。 |

### 进度怎样衡量

| 物理行 | 2.9.44 | 新仓当前 |
| --- | ---: | ---: |
| 产品 | 274,354 | 8,389 |
| 测试和测试工具 | 268,224 | 1,736 |
| 合计 | 542,578 | **10,125** |

按[旧口径](D:/code/reports/tycho-2.9/rc42/measure.py)计算实际代码行，包含空行、注释、测试夹具代码和新仓 build.ts，排除依赖、产物、锁文件、资源与文档。新仓 64 个产品代码文件、24 个测试及辅助文件。旧版明细见[基准 CSV](D:/code/reports/tycho-2.9/rc44/ea8758d2.csv)。上述规模包含未完成的实现，**不能折算成缩减率或功能完成率**。不靠压行、改后缀、移出测试或外包给旧版来达标。

## 复现这个检查点

本机使用 Node 26.15.0、npm、Git、Windows PowerShell。package.json 最低 Node 24.12.0。没有挂载任何线上环境的必要。全新解压后用 PowerShell 进入解压目录，已有工作树则切换到下列目录。

```powershell
Set-Location -LiteralPath 'D:/code/tycho-native'
node --version
if (-not (Test-Path -LiteralPath 'node_modules/typescript/bin/tsc')) { npm.cmd ci }
node node_modules/typescript/bin/tsc --noEmit
node build.ts
```

在具备本机 Edge 和 Codex 可执行文件的环境，按需选取相关用例。以下是本次记录的 7 个文件。缺少环境变量时部分用例会自动跳过，务必核对 skipped。测试使用临时目录、独立数据库和回环网络。无须登录业务账号。

```powershell
$env:TYCHO_BROWSER = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
$env:TYCHO_CODEX_TEST_BIN = (Get-Command codex.exe).Source
$env:TYCHO_TEST_CODEX = $env:TYCHO_CODEX_TEST_BIN
node --test --test-concurrency=2 --test-reporter=spec tests/identity.test.ts tests/flow.test.ts tests/desktop.test.ts tests/codex.test.ts tests/console.test.ts tests/chain.test.ts tests/mcp.test.ts
```

**当次结果**　类型检查和构建通过。10 项通过，0 失败，0 跳过，耗时约 34 秒。含两个真实 Codex app-server 进程与本地模拟 Responses、隔离 Edge、模拟 Harness、项目级 MCP、重连和账号归组。这里没有真实 Desktop 图形客户端交互、真实模型、线上账号或企微网关。没有反复跑全量。

手动本地调试可用 `node main.ts init <全新配置目录>` 生成 host.json 与 node.json。先确认回环端口 38167 空闲，必要时同时修改 host.port 和 node.url。默认 folders 为启动目录，drivers 为空。用独立测试目录替换 folders，按 [main.ts](main.ts) 和 [node.ts](node.ts) 的 Profile、Installed 配置本机已授权测试工具。再从仓库根目录分别启动 `node main.ts host <host.json路径>` 与 `node main.ts node <node.json路径>`。仅用临时控制台密钥登录本地地址，密钥不得进代码、报告或聊天。不要把测试节点指向生产。

## 原生会话是怎样接通的

1. [控制台](web/chat.ts) 维护草稿、附件、话题 revision 和请求 ID。冲突返回 409，应保留用户输入。切换时通过 from 关联原话题，[交接预览](continuity.ts) 生成可审阅文本，不能自动代用户发出。
2. [Host](server.ts) 提供 HTTP、SSE 与节点 WebSocket。[Hub](hub.ts) 在 [SQLite 事务](store.ts) 内记录用户消息、receipt、out、inflight。历史 receipt 负责说明那一次尝试。新消息按当前话题绑定投递。同一编号不同内容应拒绝，丢回执时不能换号自动补发。
3. [节点](node.ts) 按话题维护 Native 实例，以 seen/work 避免重复调用。未开始的作业断线后由 Host 重发前重新核对项目范围。已开始而未获终态的作业在重启时标记未确认。节点收讫、原生排队、真实 start 和最终 end 是四件事。
4. [原生接口](native.ts) 与 [适配器](drivers) 管理具体协议。原生请求必须保留原请求号、选项和值。Tycho 自己的跨机授权和配置确认与原生权限分开。不要把无法渲染的交互静默变成执行中断，也不要替用户同意。
5. [时间线](web/timeline.ts) 消费原生回合和流式事件。成功且有最终答复才默认折叠中间过程，可手动展开。中断、待交互和无最终答复的过程应可见。历史会话经 `POST /api/observe` 重新订阅，观察本身不能抢写。

## 接手顺序与尚未完成的工作

下表中的“已有”包括早先分模块的隔离实验。只有上面的 10 项在交接时重新执行过。

| 顺序 | 已有代码和证据 | 下一步及通过标准 |
| --- | --- | --- |
| 1. 原线程和历史回执 | [Codex 适配器](drivers/codex.ts)、[持有者实验](tests/codex.test.ts)、[重启](tests/restart.test.ts)、[双页面](tests/browser.test.ts) | 先做上面的存量用例。补真实线程列表、预览、绑定和切回，检查断线后没有双观察者、重复用户消息或永久占用。不可把同目录等同于同线程。 |
| 2. 账号、权限与用量 | [归组](identity/groups.ts)、[发现](identity/discover.ts)、[账号页面](web/modules/accounts.ts)、[网关](identity/gateway.ts) | 按适配器与可确认身份归组，缺少身份不得仅凭掩码合并。验证本机登录、集中订阅、指定机器切换和未登录时的直接登录入口。configureGateway 已定义，main.ts 尚未接线。Catalog.imported 已有 ledger-account 读取端，旧账号导入和历史计费未实现，禁止迁移明文凭据。实机核对网关走向、用量和额度。 |
| 3. 其他 Harness | [ACP](drivers/acp.ts)、[DSH](drivers/dsh.ts)、[Claude](drivers/claude.ts)、[实测目录](D:/code/reports/tycho-2.9/native-3-lab) | 之前真实本地进程配模拟模型完成 agy 1.6.4 五轮、DSH 四轮、Claude 2.1.346 三轮及 MCP 实验。查 live.mjs、mcp.mjs 和对应日志。未在 xaineubuntu 实测。对照当地版本 Desktop / CLI / ACP 实际暴露的审核、自动与 Turbo 选项，查回读、下一条生效、恢复与定时隔离。DSH 显式设置可能由原生端持久化，继承不保证恢复旧值。 |
| 4. 工作、定时和协作 | [work.ts](work.ts)、[定时用例](tests/schedule.test.ts)、[MCP](mcp.ts)、[配置提案](proposals.ts) | 已有接手、更正、撤回、报告、邮件和部分配置动作。按旧版补原投递回信、任务验收恢复、配置差异和设置卡。重启、错过执行、离线、换目标与关闭 Chat 的行为逐项对照。暂停 Chat 不应连带切断独立 MCP。旧定时不得擅自批量删除或启用。 |
| 5. 跨机与目录移交 | [操作](operations/index.ts)、[双节点](tests/ops.test.ts)、[移交](handoff.ts)、[Git 用例](tests/transfer.test.ts) | 两个隔离节点验证过指定命令、逐项确认、撤销、去重和丢回执查询。已有手动 Git 快照和脏工作树复制。补终端流、自动保存、离线取最后确认版、回程复用、写入互斥和中断恢复。 |
| 6. Wiki 与技能 | [Git](wiki/git.ts)、[Wiki MCP](wiki/index.ts)、[技能](skills/index.ts)、[Wiki 用例](tests/wiki.test.ts) | 已验证临时 Git 冲突、历史与权限。沿用 Git + MCP 交给原生 Agent 维护。必须恢复旧库历史、固定版本、读写前缀和已有技能绑定，保留同名个人安装。见下一节。 |
| 7. IM 和外部事件 | [企微](im/wecom.ts)、[微信](im/ilink.ts)、[路由](im/core.ts)、[签名来源](tests/im-webhooks.test.ts) | [企微模拟](tests/im.test.ts)覆盖同联系人、跨项目乱序回复、重复与重连，另有 iLink、GitHub 和签名回执测试。真实报警与反馈闭环未验。按原投递号和引用关联，不能用最近项目猜测。仅在获授权的测试通道做真实收发。 |
| 8. 控制台、安装与运维 | [控制台](web/main.ts)、[PWA](web/desktop.ts)、[升级排空](maintenance.ts)、[并发用例](tests/maintenance.test.ts) | PWA、附件手势、快捷键、断网页已做隔离测试。部分扩展仍仅中文。浏览器安装不能证明原桌面桥、安装包、常驻服务、远程配对、自动跟版和回退已复现。检查完整产品路径及发布包。 |

### 已知的 Desktop 行为

两进程实验中，原生写入端正在运行时可以收到排队输入。写入端仍持有线程但已空闲时，入队可能只代表接收，原端需要启动队列或释放写入权。当前适配器对无法随原生队列携带的权限、模型等设置保留待发作业。要单独测量“持有期间已投递、何时开始”和“释放后接续”。不要为了通过测试伪造唤醒消息、关闭原端，或把释放后执行记录为持有时执行。

## 迁移必须单独验收

- [legacy.ts](legacy.ts) 只读打开 schema v73 的备份，并将转换结果写入新目录。此版本只接受旧基准格式。不能直接用线上数据库试跑。不要修改源库路径，不要将演练结果直接作为生产库。
- [本机合成样本目录](D:/code/reports/tycho-2.9/native3) 内含 ref.db、schema.json、augment.py 与 backup/ledger.db。本次复验得到 2 个项目记录（含 1 个子项目）、1 个话题、3 条消息、3 个工作记录、1 个附件，out 表示的待投递记录数为 0。样本未给出可信的原线程绑定，seg 列入 unboundTopics。规则 r 缺完整计划与位置，列入 suspendedRules。当前导入代码对存量规则统一暂停。未演练真实全库。
- 对旧 router_context、router_segment、message、project_file 逐项验证机器 UID、原生会话号、目标账号、附件可用性和回合对应关系。对不能确认绑定的历史话题给出预览与重新关联入口。保留原始请求与更正，不可把未确认标成成功或回放。
- 身份和知识迁移尚无 `identity/legacy.ts`、`wiki/legacy.ts`，不要直接调用未实现函数。旧版 [wiki-backup.ts](D:/code/reports/tycho-2.9/rewrite44/batch4/compare-ea8758d2/service/wiki-backup.ts) 描述 backup.json 的 wiki_bundles 和 wikis/<vault_id>.bundle。先离线验证 bundle、分支、发布和固定提交，再恢复项目授权、子项目继承与前缀。固定提交只读，不从备份中的 repo_path 读取原业务工作区，不向远端推送。核对技能、外部渠道、未决审批、在途回执、历史定时和所有源表去向。
- 本机可重复的**合成数据演练**如下。目录每次随机生成，须人工查看 gaps。它不连接运行中的 Tycho。

```powershell
$source = 'D:/code/reports/tycho-2.9/native3/backup/ledger.db'
$newDir = Join-Path $env:TEMP ('tycho-import-' + [guid]::NewGuid().ToString('N'))
node main.ts import44 $source $newDir
```

## 最终验收与发布条件

**当前未做本候选的指定项目 CUA，也未上线。** 以下按现有对话整理验收场景，不代表找到了早先“8 条”的逐字原文。老候选同名样例、无头 Playwright 和模拟原生事件都不能代替这次实测。每条记录候选提交、时间、机器、话题、原线程、请求和回合标识、两端可见结果与必要的脱敏截图。

1. 在「交接核对」保留历史未确认请求，随后发新消息。旧请求不重发，输入框可用，新消息只执行一次。
2. 在「交接核对」与「交接回执」及其子项目配置同目录、不同线程。一端运行时另一端可独立完成，消息和草稿归属正确。
3. Desktop 仍持有原线程时由 Desktop 发起、Tycho 观察和接续，再由 Desktop 继续。分别记录运行中、空闲持有和释放后三种状态，核对同一线程与回合顺序。
4. 核对实时进度、分段回答、原生请求和成功后折叠。展开、刷新、掉线重连后不丢记录。失败、中断仍可查，用户能继续。
5. 并发执行前台对话与后台定时。分别验证独立执行、跟进工作、接续原会话，核对目标、触发次数、回执，以及重启和过期补跑的去重。
6. 切换 Harness、账号、机器和目录后接回，检查草稿、附件、上下文预览、旧窗口冲突、登录入口、推理强度排序，以及 xaineubuntu 上 agy 的真实权限模式。
7. 通过授权企微测试通道发两项目报警，交错引用并重复投递，确认反馈只回原项目。核对 Git Wiki、技能、跨机操作与移交，验证存量授权没有扩大或丢失。
8. 在隔离副本完成增量对账和回退演练。既要保护升级过程中的新写入，也要验证独立原生客户端在升级前后持续运行。所有模块集成后再对同一候选做一次完整验证。

[维护接口](maintenance.ts) 属于新实现，不能推定 2.9.44 支持。新实现先检查 Tycho 的在途写入和投递，再停止接单。实际切换前需核实旧版可用的排空方式、备份与增量方案。**不要停止独立原生会话，也不要假定用户之前承诺的临时空闲窗口仍有效。** 已有授权是验证通过后直接上线。若真实验收、迁移完整性或保留新增数据的恢复仍未证明，保留当前生产，记录缺口。

## 交接边界

这次只创建本地代码快照、证据与交接包，未推送远端、未发送到 Gemini、未触碰业务会话。早先隔离测试可能留有 %TEMP% 下的 tycho-ui-WD8AIS 和 transfer-test-bEnoPk，前者清理命令被自动审批策略拒绝，后者当时遇到 SQLite 文件占用。两者均未打包，不是业务数据路径。
