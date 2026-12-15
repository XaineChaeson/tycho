# 生产运维手册

本文覆盖长期自托管运行 Tycho 所需的全部日常运维：开机自启、备份与恢复、安全升级回退、卸载以及同一台电脑上的双实例隔离。

## 处理通知与暂停派发

打开「收件箱 → 待你处理」，先答复阻塞的问题或核对审批，再验收交付、核查异常。设备申请须核对请求设备上的六位码。配置提案可在详情比较改动前后的值，再批准或拒绝。任务完成或放弃后，旧问题卡只供查阅。此时提交答复会收到 409，任务保持结案。

「AI 已代办」保留最近 72 小时内仍可抽查的结论。打开条目可以修改结论，也可以把当前结论标为已阅。已处理的记录可按智能体、类型和关键词查找。

勾选行首复选框，按住 Shift 再选一行可选中整段。稍后提醒保存在当前浏览器，可选一小时后或明天上午九点，到时回到原分区。AI 结论的已阅状态会同步到其他设备。标为已阅或稍后提醒后，点提示里的「撤销」可在 5 秒内还原。需要填答、批准、验收的事项仍需逐条处理。

要一次确认多条通知已经收到，先只勾选这些通知，再核对弹窗列出的清单。确认后，系统会记下收讫结果。

在「派发态势」点「暂停全站派发」后，正在运行的任务继续执行。可用起止日期查找历史任务，列表中可展开子任务。要追查依赖，在派发图上悬停或选中任务即可沿连线查找上游和下游。在时间线上，父行的括号显示整条分支经历的时间，实心条显示每轮实际执行，行末显示累计运行时长。点执行段即可打开该轮详情。要调整定时或事件规则，打开该智能体的「定时」页签。完成核对后点「恢复全站派发」。

未归属来件需要先选目标智能体。批量指派前，核对目标名称和当前筛选出的数量。切换筛选后，已移出清单的来件会关闭详情。

## 设置免打扰时段

在「系统 → 通知」设置免打扰的开始、结束时间和时区偏移，选择紧急通知是否例外，并核对页面显示的生效示例。

![免打扰时间条按当前时区标出此刻位置，并解释普通和紧急通知的去向](../assets/system-notifications.png)

## 核对某一轮收到的要求

打开任务详情的「实时流」，展开「派发 Brief 与本轮输入」查看当前修订的目标、范围、验收标准和附件。切换到要核对的轮次，再展开冻结输入。此处读取该轮保存的材料，任务后续修改过时也能对照当时的要求。

在「文件与产物」搜索文件时，匹配范围覆盖整个智能体的目录。长文本预览标出截断位置，需要全文时使用下载。手机上阅读记忆页面和代码差异时，点目录或文件树选另一项，选好后回到正文。

在聊天草稿或消息里打开附件，可用 ←、→ 或页码两侧的按钮逐项查看。文件台灯箱按当前筛选浏览图片。PDF 正文可滚动翻页、选取文字；要使用浏览器的完整 PDF 工具，可点「新标签页打开」。按 Esc 关闭预览，焦点回到原来打开它的位置。聊天和任务续言都可以直接输入多行，达到高度上限后在框内滚动。

## 一、开机自启（后台常驻）

### 主机服务

```bash
tycho service install
```

| 操作系统 | 安装形态 | 日志查看方式 |
| --- | --- | --- |
| **Linux** | systemd 用户服务（默认随登录启动；要退出登录不中断，额外执行一次 `loginctl enable-linger`） | `journalctl --user -u tycho`（或按 `tycho service status` 输出的实际单元名） |
| **Windows** | 计划任务（Windows 10 1809+ 经 `conhost.exe --headless` 无窗口后台运行） | `<TYCHO_DATA>\service.log` |
| **macOS** | LaunchAgent | `<TYCHO_DATA>/service.log` |

常用管理命令：

```bash
tycho status              # 查看运行状态、已装版本、运行版本与自启定义
tycho status --json       # 从系统服务管理器读取本机 host、node 状态及采样时间 observed_at
tycho open                # 为后台服务生成一次性登录链接并打开浏览器
tycho stop                # 干净停止（不会触发自动重启）
tycho service start       # 重新拉起后台服务
tycho service uninstall   # 仅卸载自启定义，不删程序与数据
```

脚本读取 JSON 时，`service_failed` 表示服务管理器已确认服务失败，`permission_limited` 表示当前用户读取权限受限，`unknown` 表示状态尚未查明。

### 排查主机事件循环停顿

以运行主机的用户在 **Host 进程的启动环境**中设置 `NODE_DEBUG=tycho-host-timing`，重启主机，再打开出现过卡顿的页面。按上表查看主机日志，先找到 `host_event_loop_lag_ms`，再对照同一时段的慢操作记录。例如，`host_slow_operation=overview duration_ms=900` 表示概览读取在主机上同步执行了 900 毫秒。

主机会记录超过 500 毫秒的概览（`overview`）、任务详情（`task_page`）、事件推送（`sse`）和节点轮询同步处理（`node_poll`）。记录只含操作类别和毫秒数。若停顿附近没有这些记录，停顿原因仍待核实。排查结束后，从主机启动环境的 `NODE_DEBUG` 中移除 `tycho-host-timing`，重启主机即可关闭分类记录。

### 执行节点客户端

机器用 `tycho node join` 接入主机后，在同一台机器运行：

```bash
tycho node service install
```

**常驻算力池。** 在主机控制台打开「机器」的算力池面板，复制接入命令，在已正式安装 Tycho 的节点上以运行节点的用户执行。保持默认常驻模式。直连接入示例保留 `--home-projection none`，共享机器上的执行器 HOME 配置由原用户管理。关闭投影时，适用技能随轮次按需交付。节点换版前会等本机工作完成，随后由看守进程带原接入参数重新启动。回到池成员列表，检查版本与主机一致、升级模式为自动。

**短命或手动管理的节点。** 由平台重建的节点可勾选短命模式（`--ephemeral`）。对于常驻节点可显式传 `--no-auto-update`。发现版本告警时，将新任务转到其他节点，等原节点在跑轮次结束，再更新安装包或镜像并用原配置启动客户端。确认下一次 poll 显示目标版本。SSH bridge 显示的是桥接客户端的 Tycho 版本，更新时应在运行 bridge 的机器上操作。

节点服务与主机服务完全独立，同一台电脑可以同时安装主机自启与节点自启。查看节点状态用 `tycho node status` 与 `tycho node service status`。

---

## 二、自动备份与灾难恢复

### 开启自动备份
打开控制台 **「系统 → 更新与备份」**，填入一个**已经存在的目录**（建议在另一块磁盘或网盘同步目录），保存后立即备份一次，之后每天按设定时刻（默认 `03:30`）自动备份并默认保留 14 天。

> 备份包含 `ledger.db`、`backup.json` 与 `.tycho-backup` 标识；**不包含** `secrets/` 中的凭据与通道密钥。迁移到新机器后需在控制台重新填入托管凭据与企微 Secret。POSIX 上，日备份中的 `ledger.db` 与自动迁移前生成的 `ledger.before-v*.db` 都以 `0600` 权限落盘。

知识只剩主机数据目录里的一台 Git Markdown Wiki。默认那一台就是 `<dataDir>/wiki/`：`ensureDefaultVault` 在第一次需要时零配置建库（分支 `main`、对所有项目可读，目录前缀 `global/` 与 `projects/<项目编号>/`），这个目录里已经有别的东西就报错，不覆盖；项目自己的库登记在 `wikis/<编号>/`。库可以绑定远端（GitHub `owner/repo` 或主机上的 Git 地址）；绑定一个已有内容的远端时，远端领先就本地快进，本地领先就保留待推送的历史，两边各有独立提交会报分叉、要人工合并。配了远端的库在每次提交后自动推送，一律**非强制**，推送后读远端 ref 核验它确实持有这次提交；没配远端的库只在本地提交，标成「仅本地」。升级迁移导出或停机前积压的本地发布提交，会在下次启动时后台补推。远端分叉时，主机保留两边的历史，并在 Wiki 页显示推送错误。

每台托管的库各有一份 `git bundle`（备份目录里的 `wikis/<编号>.bundle`），清单在 `backup.json` 的 `wiki_bundles`。备份前会核对账本钉住的提交都在 bundle 里（已发布提交、授权锁定的提交），缺一个就报错、不产出这份备份。bundle 保存 Git 已提交内容、分支与标签；工作区未提交的改动由仓库主人单独备份。

### 从 v60 账本离线导出知识与技能

这一步是可选的。升级到 v61 时，迁移自己会把离线导出没带走的活跃条目兜底落盘（见「三、安全升级与回退」）；先离线导出的用处是在升级前逐页核对去向，把技能登记先落定在迁移分支上。两条路径合出来的结果是一样的：分管原来的读范围（旧的 `knowledge_prefixes_json`，写的是知识标题或编号）在升级时按「条目 → 页面路径」映射成 `wiki_prefixes_json`，映射表同时取自已有页面 `migrated_from` 的 frontmatter 和本次兜底导出的审计，所以先离线导出和直接升级给出的页面路径一致。

在**装了 Git** 的机器上，以**运行 Tycho 的用户**身份，从 Tycho 源码检出目录运行脚本。输入是 v60 账本（源连接只读）、一个**工作区干净的 Wiki 仓库副本**（有未提交文件会被拒绝）和一个单独的技能目录。

- **先停服，或改用一致性快照**：运行离线迁移脚本前须先停服；服务在跑时账本仍被写入，脚本读到的就不是同一时刻的账本，这时要改用一份 SQLite 一致性快照（控制台自动备份产出的 `ledger.db`，或 `VACUUM INTO` 出来的独立文件）当 `--db`。
- **系统 `/usr/bin/node` 低于 24 时，须显式使用 Tycho 托管 Node**：脚本是原生执行的 `.ts`，旧 Node 读不了它。托管的那一份默认在 `~/.tycho/app/node/bin/node`（Node >= 24.3.0；装了别的 `TYCHO_PREFIX` 就是 `<prefix>/node/bin/node`）。

```sh
# 预览：只演练并在临时仓库上跑 lint，不写仓库和技能目录
~/.tycho/app/node/bin/node scripts/migrate-knowledge-to-wiki.ts \
  --db /path/to/v60-ledger.db --wiki-repo /path/to/wiki-copy --skills-dir /path/to/skills --dry-run
```

默认是**无损独立导出**：每条生效知识各得一张自己的页（只属于一个项目的落在 `projects/<项目编号>/<条目编号>.md`，全局或跨多个项目的落在 `global/<条目编号>.md`），每条技能各得一个目录。只有两个显式开关会改动去向：`--map map.json` 用 JSON 把旧条目编号映射到一个既有页面，只更新那页的 `loading` / `projects` / `machines` / `migrated_from`；`--merge <条目编号>=<页面路径>`（可重复）再额外把该条目的正文写进那个既有页面。两者都拒绝扩大既有页面的项目或机器范围，也拒绝改动 `## My Notes` 锁定区。

目标是单独一条迁移分支，默认 `migrate/v61-wiki-unification`（`--branch` 可改，不能用 `main` / `master` / `HEAD`）。lint 有 error 就中止；`--dry-run` 与真正执行校验的是同一棵树，确认预览无误后去掉它重跑：

```sh
~/.tycho/app/node/bin/node scripts/migrate-knowledge-to-wiki.ts \
  --db /path/to/v60-ledger.db --wiki-repo /path/to/wiki-copy --skills-dir /path/to/skills
```

**成功标志**：命令以 0 退出并打印一份 JSON 报告，`lint_errors` 为 0，且 `exported_or_merged_wiki_count + promoted_skill_count` 等于 `sqlite_active_total`（脚本自己会校验这个等式，不等就报错）。报告里的 `skill_registry` 是要写进技能登记的绑定，`project_lead` 是各分管按条目映射出的页面前缀（映射不出来时给出 `requires_review` 与 `candidate_paths`，要人工核对）；同一份清单留在迁移分支的 `.tycho-wiki-migration.json`。

核对后由仓库主人把这条迁移分支并进主机这台库跟踪的那条分支（库设置里的 `branch`），并在控制台对该库同步一次：页面上由迁移写下的 `migrated_from` 就是 v61 迁移认定「这条已经导出过」的凭据。既没并进库、也没同步的话，v61 迁移认不到这些页面，会在默认库里再兜底导出一遍。

### 搬移带冻结附件的备份

新轮次在账本中保存附件名称、编码和 SHA-256 摘要。相同内容在主机的 `snapshot-objects/` 中只保存一份。在线备份按备份账本里的摘要复制对象。旧轮次仍可直接读取快照内嵌的附件。

将备份搬到另一台机器时，复制当天的整个备份目录，保留 `ledger.db` 与 `snapshot-objects/` 的相对位置。若使用主机自动生成的升级前单文件账本副本，也要带上该文件旁的 `snapshot-objects/`。恢复时 Tycho 会核对所引用对象的 SHA-256；对象缺失或内容损坏会在替换账本前报错。补齐同一份备份的对象后，再执行下方恢复命令。

### 从备份恢复

```bash
tycho stop
tycho restore --from <备份文件或某一天的备份目录>
tycho service start   # 或 tycho run --open
```

恢复托管 Wiki 时，把当天整个备份目录交给恢复命令（`ledger.db`、`backup.json` 和 `wikis/*.bundle` 要一起在）。程序对每份 bundle 先 `git bundle verify`、取回、`git fsck --full`，再核对 HEAD 与清单一致，并确认账本锁定的已发布提交确实在仓库里；任何一项不过就整体不替换。全部通过后才按新的数据目录登记仓库路径并安装；已存在的仓库原样保存在其旁边的 `wiki.before-restore-*/repo`，安装中途出错会放回。bundle 文件与 `backup.json` 的 `wiki_bundles` 数量或编号对不上会直接拒绝。恢复命令就是 `tycho restore --from`（即 `npm run restore -- --from`）；旧版仅含账本的备份沿用原恢复步骤。

恢复后 Tycho 会进入保守清点模式（暂停派发、留存旧账本副本、列出备份时仍在排队的任务），防止重复执行有副作用的任务。在控制台逐项点击 **「继续」** 或 **「放弃」**，确认清点完成后点击 **「恢复派发」** 即可。

---

## 三、安全升级与回退

### v59 升到 v60

升级前保留并验证 v59 账本备份。迁移将旧档位和复核意愿归并到现行任务及派发配置，历史 Run 快照保留原文。在账号和池中核对 `light`、`standard` 的有效值，在变更记录中查 `migration.tier_entries_discarded` 可定位未采用的旧键。损坏的复核绑定会让未结束任务停下来核对。回退 v59 须配套恢复升级前账本。节点跟随主机更新，升级期间只向已上报复核能力的节点派独立复核。

### v60 升到 v61

<!-- historical -->
v61 把结构化知识库并成单一 Git Wiki：删掉 `knowledge` 系表、`cross_project_ref` 与 `task.knowledge_json`。
<!-- /historical -->

升级前保留并验证 v60 账本备份；`Db` 在第一次触碰账本之前还会自己留一份 `<dataDir>/ledger.before-v61.db`（`VACUUM INTO` 出来的独立文件，只有校验成旧版本、落到磁盘之后才开始迁移；同名文件是上一次升级留下的同一版本账本，会被这次替换）。旧 `legacy_decisions` 和还没有终态的旧提议（`gating` / `awaiting_owner` / `stale`）不会被静默丢掉：要点写进账本审计 `migration.legacy_decisions_uncarried` 与 `migration.knowledge_proposals_uncarried`（各留前 200 条），**完整原貌保留在升级前的 `ledger.before-v61.db`**。

迁移把默认库和页面作用域（`loading`、`projects`、`machines`）落到 `wiki_vault` / `wiki_page` 的列上，页面作用域按各库 Git blob 里的 frontmatter 回填；读不出的页面按「没有项目可见」写，不按「所有项目」（fail-closed），审计 `migration.wiki_page_scope_unverified` 列出是哪几页。离线导出没带走的活跃条目在这里兜底落盘：页面进默认库（没有库就零配置建 `<dataDir>/wiki/`），技能进 `<dataDir>/skills/`，都落定之后才删表；任何一步写失败就抛错、整个迁移事务回滚、表原样不动，缺少数据目录或技能目录时迁移直接停下。`knowledge_json` 非空且没有结束的系统任务，有在跑轮次的记为 `held` 等主人处置，其余 `abandoned`；已 `done` 的从最近会话里归档。

四个预算改名到 `wiki.*`（`briefLimitKb`、`snapshotLimitKb`、`entryLimitKb`、`catalogTriggerMaxChars`），退役的 `knowledge.*` 键清掉，审计 `migration.tunables_retired` 记下清掉的是哪些。**回退 v60 必须恢复升级前留存的旧账本**：v60 程序打不开 v61 账本，升级过的账本不是回退路径。先 `tycho stop`，把 `<dataDir>/ledger.before-v61.db`（或升级前另留的 v60 备份）放回 `<dataDir>/ledger.db` 并删掉旁边的 `ledger.db-wal` / `ledger.db-shm`，再用 `tycho update --from <旧版发布包>` 装回旧版。历史 Run 快照保留原文。

### v61 升到 v62

v62 在 `project_file.retention` 保存聊天草稿或固定状态，并在 `project_file_cleanup` 按项目和文件编号记录尚待删除的内容。首次打开 v61 账本会留存 `ledger.before-v62.db`。要回退，请停服并恢复升级前的 v61 账本；已清理的附件字节须从对应的文件备份恢复。

旧版未绑定消息的主人上传没有入口记录，升级后按持久文件保留。已有 Worker 栅格验收截图和普通 Worker 过程文档进入「临时附件」。默认保留期为 7 天，由 `retention.ephemeralFileDays` 控制。上传、更新或再次绑定消息会刷新保留期，在途任务引用的附件会继续保留。清理后历史消息显示「附件已过期清理」，磁盘删除失败的文件在后续清扫中重试。

### v62 升到 v63

<!-- historical -->
v63 退役项目内任务交付契约：删掉 `task_contract` 表与它的三个索引，服务端的 `service/collaboration.ts`、五个契约 MCP 工具与五个契约 HTTP 端点一并删除。
<!-- /historical -->

首次打开 v62 账本会留存 `<dataDir>/ledger.before-v63.db`，随后一个事务里删表删索引。升级前还没被总控认领的契约唤醒消息会置为 `ignored` 退出队列（消息本身留在账本里可查，不再作为内部事件送给总控），这次退役记在账本审计 `migration.contract_notices_retired`，**完整原貌保留在升级前的 `ledger.before-v63.db`**。

项目页签「上下文」只读展示本项目生效的 Wiki 与技能，接口仍是 `GET /api/projects/:id/collaboration`。要回退，请停服并把 `<dataDir>/ledger.before-v63.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开 v63 账本，升级过的账本不是回退路径。

### v63 升到 v64

<!-- historical -->
v64 给 Wiki 授权加一列 `wiki_grant.read_all_rooms`（`INTEGER NOT NULL DEFAULT 0`，取值只允许 0 或 1）。它是当时「跨项目房间按需只读」的显式开关：打开后，这份授权只在主人明确点名别的项目房间时放行只读（`list_wiki` 的 `path_prefix` 指向 `projects/`、`search_wiki` 传 `include_other_rooms` 或点名该房间、`read_wiki` 直接按引用读那一页），**不**进入常驻注入、默认目录与默认 `search_wiki`，也**不**影响写入——跨项目房间的写入一律照旧拒绝，既不 `auto_commit` 也不建提议。
<!-- /historical -->

这一列随后**退役**：按需读整库成了常规回合的默认行为，判定改为按入站来源决定的 `WikiReadScope`（见 [knowledge-and-skills.md §3](knowledge-and-skills.md)），程序不再读取、写入或对外暴露它，数据库里的历史字节原样保留（不做 `DROP COLUMN` 迁移），存量行 `0` 或 `1` 都照常打开。

首次打开 v63 账本会留存 `<dataDir>/ledger.before-v64.db`，随后在一个事务里 `ALTER TABLE wiki_grant ADD COLUMN`。存量授权一律保持原样（`0`），迁移不替主人收窄也不替主人放开任何一份授权；已经存在的「空前缀表」授权本来就等于整库共享目录，它不会被静默改写，控制台会在授权列表把它标成「默认放开全库共享目录」，由主人自己决定是否收窄到具体目录。项目页签「上下文」新增的只读预览接口是 `GET /api/projects/:id/context-preview`（按角色返回一轮真实注入的字节对照与文本，不写账本）。

要回退，请停服并把 `<dataDir>/ledger.before-v64.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开 v64 账本，升级过的账本不是回退路径。

### v64 升到 v65

v65 给 `run` 加四列窄元数据：这一轮归在谁名下（历史轮次记下的角色与档位）和它跑在哪个执行器上。它们由一处解析（`service/run-meta.ts`）从这一轮的快照里取出——写入口写新轮次时解析一次，升级存量轮次时用同一个解析逐行回填，两边不可能给出不同答案。用量报表和总控的「可续线程」列表改读这些列，不再对每条轮次做 `json_extract(run.snapshot_json, …)`。

**这一轮记录下来的输入一字未改。** `run.snapshot_json` 仍是当时真正送出去的那份 brief，看历史详情、读快照、恢复会话照旧整份读它；被拿掉的只是「归档/列表也要读它」。唯一的语义差别是原先会整页失败的那种轮次：快照不是合法 JSON 时，那一轮的窄列留空、报表照常给其余轮次作答，而不是整张页面报错。

任务工具 `get_task` 列出轮次时，只读取摘要所需的字段。回执、报告入口和最近结算都可从该工具查到。

升级会**重建 `run` 表**（不是 `ALTER TABLE`），因为列的位置决定读取代价：SQLite 把一条记录放不进页面的尾部放进溢出页，追加在 `snapshot_json` 后面的列只能靠走完整条溢出链才读得到。重建后小列在前、记下的输入在最后，读取这些列只需一页；行按 rowid 顺序原样复制，索引随重建补回，升级前后各核对一次 `PRAGMA foreign_key_check`。代价与轮次数成正比（实测 200 轮 × 200 KB 的快照约 0.6 秒，300 轮 × 256 KB 约 1 秒），升级期间不可用；轮次很多的大账本请留出时间。

首次打开 v64 账本会留存 `<dataDir>/ledger.before-v65.db`，随后在同一个事务里完成回填与重建。要回退，请停服并把 `<dataDir>/ledger.before-v65.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开 v65 账本，升级过的账本不是回退路径。

### v65 升到 v66

<!-- historical -->
v66 退役 Wiki 的 propose 审批流：删掉 `wiki_proposal` 表及其索引，删掉 `wiki_vault.default_write_policy`、`write_rules_json`、`auto_push`，删掉 `wiki_grant.can_propose`、`read_all_rooms`。
<!-- /historical -->

升级前保留并验证 v65 账本备份。首次打开 v65 账本会留存 `<dataDir>/ledger.before-v66.db`，随后在一个 SQLite 事务里安装 v66、回填提交账、迁移授权、记审计并删掉旧表与旧列。迁移**无损且崩溃可恢复（RPO 0）**：旧的待审提案要么被推出成 Git 提交，要么留在受保护的 journal 或 `0600` 脱敏档案（父目录 `0700`）里，绝不静默丢弃；远端不可达或推送核验失败时就**停在 v65、保留 journal，绝不删除旧表**，修好后重跑接着做。没有远端的纯本地库，合格提案按预检的显式标志处理，或留在待处置清单里。

**大账本先做离线预检。** `tycho wiki migrate-v66 --dry-run` 直接读数据目录里的账本与 Git，按 `(vault_id, path, created_at, id)` 枚举全部旧提案并打印脱敏清单，不碰账本也不碰 Git；确认后再跑 `tycho wiki migrate-v66` 执行同一套迁移并输出 JSON 报告。授权按 v65 模型逐条回填：原本只读的写 `[]`（绝不扩成可写），有显式前缀的保留非跨项目前缀并加上本项目房间，跨项目房间永远不授予。

**执行完会自己收尾，而且只往前走：** 迁移在 Git 里提交并核验了远端之后，还会把每个受影响知识库的页面索引与发布指针收敛到这次的新提交（复用服务自己的索引同步，只面向已核验的本地 HEAD，不再 fetch / push）。所以升级完不用等下一次巡检（默认 6 小时）——直接读就已是新页面。收尾**绝不回拨**：升级之后照常写作发布的库，指针已经指在比迁移提交更新的提交上，重跑只会把它认成「已到位」，不会把索引和指针退回迁移当天（回拨会让新发布的页面从默认读和搜索里消失）。收尾被中断（例如进程在索引写回前退出）时，重跑 `tycho wiki migrate-v66` 会幂等补齐；确实没有欠账时，重跑返回 `already_migrated` 且账本一个字节都不动。

**收尾没做完就不算成功：** 只要有知识库的索引或发布指针没能收敛（工作副本不在主机上、指针与迁移提交分叉、对象读不到），报告 `status` 是 `needs_convergence`，`tycho wiki migrate-v66` 退出码为 **1**，账本版本仍如实报 `"66"`；该库的细节写在 `convergence` 与注意项里。修好现场（例如把工作副本放回、修好仓库）后重跑即补齐。`status` 为 `planned` / `done` / `already_migrated` 时退出码为 0。

**成功回执里的版本是落库版本：** `done` 与 `needs_convergence` 的 JSON 报账本在磁盘上的实际版本（当前程序从 v65 一路升级时会报升级到的现行版本，例如 `"72"`）；`--dry-run` 的 `planned` 与中止的 `aborted` 报 `"65"`（账本当时还是 v65），已迁移账本的 `already_migrated` 如实报当时的 `schema_version`。这些值与重开账本读到的 `setting.schema_version` 一致。对高于当前程序支持的未知未来账本版本（现在是 v73 及以上），`tycho wiki migrate-v66` 返回 `status: "unsupported"` 并以退出码 **1** 明确拒绝，不改动账本。

**回退。** 停服，把 `<dataDir>/ledger.before-v66.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开升级后的账本，升级过的账本不是回退路径。

### v66 升到 v67

v67 是原地增量升级（`setting.schema_version = 67`、`PRAGMA user_version = 0`）：不改名既有物理表 `project`、`project_lead`、`task`、`run`，不改动 `task.skills_json` 与 `run` 的窄列在前布局（`run` 零新增物理列），也不引入额外执行模式或旁路记忆表。

首次由 v67 程序打开 v66 账本时，先留存并核验 `<dataDir>/ledger.before-v67.db`（POSIX 权限 `0600`），再在单一 SQLite 事务内完成三件事：

1. **新增五张表及索引**：`accepted_event`（受理事物与去重序号）、`breaker_scope`（熔断状态与代次）、`consolidation_cursor`（知识整理游标）、`consolidation_attempt`（知识整理提交台账）、`notification_batch`（汇总通知批次）。
2. **原地增量加列**：`project.pause_epoch`、`project_lead.{pause_epoch, paused_at}`、`approval.{origin_event_id, answer_revision}`、`machine.external_isolation_trust_json`，以及 `push` 的路由与熔断去重列及索引（存量 v66 `push` 行保持 `route_status IS NULL`，不受新路由读写影响）。
3. **一次性清理历史未决跨项目确认卡**：在同一迁移事务内，按原谓词关闭仍处于 `open` 且未绑定任务的旧跨项目投递确认卡并记 `approval.close` 审计（零外投）；已答卡、绑定任务的卡与未知动作卡保持原样。升级完成后，服务重启不再扫描旧确认卡。

**与 `tycho wiki migrate-v66` 及项目移交的边界：**

- 在 v67 账本上运行 `tycho wiki migrate-v66` 仍会按 `wiki_commit` 核实并补齐未完成的 Wiki 页面索引与发布指针收敛；全部已到位时零写入并返回 `already_migrated`（`schema_version: "67"`）；遇到高于当前程序支持的未知未来版本（现在是 72 及以上）会明确拒绝并退出 1。
- 离线项目移交（`export` → `stage` → `freeze` → `import`）会完整搬运项目的 `pause_epoch`、便携领域分管（含 `pause_epoch`/`paused_at`）、`accepted_event`、`approval.{origin_event_id, answer_revision}`、`breaker_scope` 及项目归属的已结清 `push` 路由记录；若存在在途熔断探针、未结清的汇总通知批次、待发送的路由通知或本项目房间未确认的知识整理提交，导出前会明确拒绝而不静默丢数。宿主本地的 `notification_batch`、`consolidation_cursor`/`consolidation_attempt` 与 `machine.external_isolation_trust_json` 留在各自宿主机，不随项目包复制。

**升级前隔离副本演练（GO 线）。** 正式升级生产账本前，先取一份脱机副本（最新已验证备份的 `ledger.db`，或停服后经 `VACUUM INTO` 导出的独立文件）放到 `~/.tycho` 与 `TYCHO_DATA` 之外的路径，在一个空隔离目录内运行演练脚本。当前版本升级的是 v68–v72 这一段，沿用原脚本名：

```bash
node scripts/rehearse-ledger-v71.ts \
  --source /path/to/offline-copy/ledger-v68.db \
  --workdir /path/to/empty-isolated-workdir \
  --label production-copy
```

脚本接受 v68、v69、v70、v71 的副本并沿真实启动路径升到当前版本（v72 副本则核对「不必再升」），逐项核验：输入版本、升级前留存且可验证的回退副本（`ledger.before-v<旧版本+1>.db`）、落库版本与 `PRAGMA user_version = 0`、`integrity_check` 与 `foreign_key_check`、存量表行数没有丢失、v69–v72 的新表都在、与新建账本 100% 同形、重开不再写入、更高版本被拒绝打开，以及输入副本 SHA-256 一个字节都没变；最后输出 JSON 与 Markdown 报告，任何一项失败即 `NO-GO` 且退出码为 1。

v66/v67 的旧副本仍用 14 项 GO 线的历史脚本：

```bash
node scripts/rehearse-ledger-v67.ts \
  --source /path/to/offline-copy/ledger-v66.db \
  --workdir /path/to/empty-isolated-workdir \
  --label production-copy \
  --samples 15
```

两个脚本都严格拒绝操作默认生产目录（`~/.tycho`、`TYCHO_DATA`、`TYCHO_PREFIX`）、含 `lock` / `service.json` 的在线目录及原地/重叠目录，全程离线不连外部渠道或模型服务，演练后复核输入副本 SHA-256 零改写。v66 路径的完整落地与样本演练记录见 [Wave 2E 内核集成与发布证明](../notes/wave-2e-integration.md)；v71 路径的判据说明在脚本头部与它的单测里。

**回退。** 停服（`tycho stop`），把 `<dataDir>/ledger.before-v67.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回 v66 发布包（`tycho update --from <旧版发布包>`）：旧程序拒绝打开 v67 账本，升级过的账本不是回退路径。

### 从 v66 或 v67 升到当前账本

在 kr 的 Linux 安装上，`app/current` 是权限为 `0600` 的纯文本版本文件。以安装用户执行 `cat ~/.tycho/app/current` 核对实际版本，程序位于 `app/versions/<版本>/`。升级时分别计时停旧服务、等候选启动及启动后的健康观察窗；停服用时不会扣减候选的启动预算。健康检查通过后再核对控制台与节点状态。

v66 经 v67 迁到 v68，再沿后续步骤走到 v72：回到 v66 用 `ledger.before-v67.db`（整次升级只在第一步之前留一份副本）；从 v67 出发回到 v67 用 `ledger.before-v68.db`；从 v68 出发回到 v68 用 `ledger.before-v69.db`。先停服，保留整个已验证备份及同级 `snapshot-objects/`，恢复时让对象摘要校验通过，再用对应旧版启动。

### 从 v1.7.1 升到 v1.7.2

账本 72、节点协议 7 和桌面端 0.2.6 不变，无需迁移。暂停受理，排空在途工作，核清安装和运行回执，备份程序和完整数据目录。核对正式包的 SHA-256 后升级。用 `tycho version` 和 `tycho status` 核对版本，刷新控制台，检查旧会话、历史轮次和新补充。

退回 v1.7.1 前再次排空，停服并确认相关进程退出。另存当前数据目录，核清安装和运行回执，再切回旧程序，沿用当前账本、快照和会话启动一次。不要用升级前的备份覆盖新写入。差异不明时先保留现场对账。

### 从 v1.7.0 升到 v1.7.1

两版都是账本 72、节点协议 7。核清上次安装回执，确认程序和完整数据备份可用，核对正式包 SHA-256。获准后就能发起受管升级，无需暂停所有项目或等任务、消息和节点清空。稳定版升级会在线备份账本和快照对象。旧主机负责停服前的收尾，这两个版本默认最多等负责人 5 分钟，已有设置为 0 时直接交接。

当前源码的 `release.drainTimeoutMs` 默认是 0，保留已保存的设置。正数只给交接开始时的本机负责人回合留时间。安装器确认旧主机退出后才切换。独立看管的 Worker 继续运行。重启后用 `tycho version` 和 `tycho status` 核对版本和安装尝试，检查原轮次、输出与回执。在原话题核对待核实输入和已提交操作，再发新补充，避免重复执行。

退回 v1.7.0 前停服并确认进程退出，另存当前数据目录。核清运行和安装回执后，切回 v1.7.0 程序，用当前账本、快照和会话启动一次。不要用升级前的备份覆盖新写入。差异不明时先保留现场对账。

### v71 升到 v72

从 v1.6.5 升到 v1.7.0 时，首次可写打开会在迁移前留下 `ledger.before-v72.db`。只读打开不迁移。这个副本只有账本，恢复还需要快照对象、配置、密钥和知识库。

1. 停止受理，核实运行中的任务、待停回合、未结算输出、排队输入和在途安装。停服确认进程退出，保存原程序、安装记录和完整数据备份。用 v1.7.0 源码按上文演练正式 v71 的离线副本。仅在结果为 `GO` 后继续。不要用试验版 v72 代替。
2. 单机手动升级时，从 v1.7.0 正式发行页下载程序包和校验清单。把下方占位符替换为清单里 `tycho.tar.gz` 对应的 64 位十六进制摘要，确认允许迁移再运行。若由维护者发布程序接管升级，按其要求先恢复旧服务并保持暂停受理，勿并行手动安装。

   `tycho update --from ./tycho.tar.gz --expect-version 1.7.0 --expect-sha256 <SHA256> --allow-ledger-migration`

3. 手动升级后，有自启服务用 `tycho service start`，前台运行用 `tycho run`。核对 `tycho version`、`tycho status`、启动日志、账本版本与完整性、外键、原轮次、选择和回执。固定机只有名字时，核实原登记和项目范围后再解除固定、重新指定。节点协议仍为 7，缺能力时相应新动作不可用。核对在线节点跟版、设备授权和一次新输入，离线节点重连后逐台补验。
4. 回退前停服，另存完整新库和快照对象。旧程序拒读 v72。仅在确认无新增写入、无待结算或待停回合且外部状态一致后，在独立空目录用 v1.6.5 验证并恢复升级前完整备份，复核后再切换。有新增写入或差异不明时保留新库，用兼容程序逐项对账或向前修复。禁止只换旧程序、用旧副本覆盖新库或重发未知操作。

### v68 升到 v71（v1.4.0）

v1.4.0 把账本从 v68 一路升到 v71，仍是原地增量：打开账本时逐步执行，每一步一个事务、连同新版本号一起提交，中途崩溃就停在已经完成的那一步，下次接着做。**整次升级只在第一步之前留一份完整副本**，名字按打开时读到的版本取：v68 账本升级时留 `<dataDir>/ledger.before-v69.db`（校验成完整的 v68 账本、落盘之后才得名）。

1. **v68 升到 v69。** 新增 `config_proposal` 与 `action_card` 两张表及其索引，并把旧设置 `config_proposals_v1` 里仍存在的存量提案按旧 kind 逐条落到新表；旧键随后删除。统一配置注册表与零密文安全卡从此有账本可写。
2. **v69 升到 v70。** 给 `project` 补上与 `project_lead` 对称的四列：`placement_mode`（默认 `host`）、`placement_machines_json`（默认 `[]`）、`offline_policy`（默认 `queue`）、`local_access`（默认 `readonly`）。新库与升级库逐列同形，重跑不写入。
3. **v70 升到 v71。** 给 `machine` 增加 `last_remote_confirmed_at` 与 `last_remote_state`（后者取 `active` / `parked` / `gone` / `unknown`）。在同一事务内先按 `(pool_id, external_id)` 幂等收敛存量里重复的未注销注册：最新一条保留，其余补 `left_at` 并记一条 `machine.external_superseded` 审计，绝不删行；然后在已经满足条件的存量数据上建部分唯一索引 `idx_machine_pool_external_active`，另建 `idx_machine_pool_external_all` 供查全历史。

升级前先做一份完整备份。升级后 `PRAGMA integrity_check` 应为 `ok`，`PRAGMA foreign_key_check` 应无输出。**回退。** 停服并核对新增写入，在独立空目录用 `<dataDir>/ledger.before-v69.db` 恢复。这一份就是整次 `v68 → v71` 的回退点，不必逐级回退。旧程序拒绝打开更高版本的账本，升级过的账本不是回退路径。节点协议保持 7，桌面薄壳保持 `0.2.5` 不变。

### 控制台自动检测与安全一键升级（推荐）

主机默认每 6 小时自动向 GitHub Releases 检查最新的统一发行版（仅提示与校验，绝不会未经确认擅自升级；可在 **「设置 › 上线 › 主机自动检查更新的间隔」** 调整或填 `0` 关闭）。

打开「系统 → 更新与备份」核对主机版本，检查更新后按预检结果确认升级。

1. **统一主线发布、精准取包**：主线 `v<major>.<minor>.<patch>` 发布同时承载服务端包 `tycho.tar.gz` 与全平台桌面薄壳（桌面树变化时，CI 要求壳号的主、次、补丁三段数字比上一正式版高；桌面树和壳号相同时可校验 SHA-256 后复用安装包）；主机升级严格过滤稳定 `v*` 标签与 `tycho.tar.gz`，自动跳过草稿与预发行版。
2. **SHA-256 强制校验**：下载后校验摘要并与包内 `package.json` / `VERSION` 一致；摘要缺失或不匹配即中止。
3. **账本迁移显式二次确认**：若目标版本推进了账本 Schema（如 `v59 → v60`），控制台会弹出红色二次确认提示变更说明；确认后才会携带 `--allow-ledger-migration` 继续。
4. **强制升级前备份**：停服切换前自动触发一次已配置备份（未配置自动备份目录时，自动在 `<TYCHO_DATA>/host-updates/backups/` 生成经校验的 SQLite 快照并保留最近 3 份）。
5. **跨 cgroup 切换、健康检查与自动回滚**：主机经独立升级单元完成优雅收尾、原子切换 `current` 与 10 秒健康观察；核实候选失败且上一版可读取当前账本及冻结附件时可自动回退，成功后全部在线执行节点自动追随升级。

主机在下载前即占用本次升级。从多个窗口同时确认，只会执行一次下载、备份和升级启动流程。如果备份失败，先处理备份错误，再点击「安全一键升级」。如果升级程序未能启动，在「版本与更新中心」查看最近结果，修正启动问题后可再次确认。

> 控制台安全一键升级要求主机已通过 `tycho service install` 托管给系统自启（以便切版后自动拉起并核对健康）。若以源码目录或前台终端运行，请使用下方命令行升级。

### 命令行一键升级（公开仓库免登录）

```bash
tycho update                # 升级到最新稳定服务端发行版
tycho update --to 0.2.62    # 明确指定某个版本或预发行版（不带 v 前缀）
```

CLI 优先查询 GitHub 公开发行接口，需要授权时使用本机的 `gh` 登录。下载时按发行资产声明的字节数限制包大小，并在安装前核对 SHA-256。

### 离线包升级

```bash
tycho update --from tycho.tar.gz
```

**升级安全机制**：
1. 校验发布包文件大小、SHA256 摘要与账本 schema 兼容性。
2. 按原主机的收尾设置交接。核实旧服务退出，再原子切换 `current`。
3. 拉起新版本并执行完整自检（进程、账本读写、真实登录换会话、核心 API、10 秒稳定观察）。
4. 若新版本健康检查失败，安装器会在候选服务停止后核对账本版本和冻结附件。即使同为 v68，只要有轮次引用 `snapshot-objects/`，自动回退就要求上一版 Host 至少为 1.2.0。旧版无法读取或备份这些附件，安装器会保留当前账本、对象目录和新版程序，并报告原因。可以继续使用新版；如需退回旧版，先停服，另存当前数据，再恢复与旧版配套的升级前完整备份。恢复到备份时间点会舍弃之后写入的记录。若快照都使用内嵌附件，其他回退检查通过后仍可自动退回旧版。
5. 各节点单独跟版。已启用自动跟版且上报能力的常驻客户端可在机器行内点「立即升级」。安装失败后从失败时起等一个检查周期再自动尝试。要提前再试，先核实原尝试和本机安装，处理原因后再点「重试升级」。检查回执不代表已换版，以客户端重新报版为准。只有核实兼容的 macOS 本地独立看守能带着 Worker 换版，其余节点等本机占用结束。在「机器」页查看等待原因，可分辨活跃 Worker、待核实的本机轮次、分管回合、命令和登录。归属待核实的历史目录单独计数。

> 涉及账本 schema 升级的版本会在切换前保留升级前账本副本；如需人工回退，先停服保全最新数据。确认没有新增写入、未决回执或外部差异后，才可在空目录验证旧版和匹配的完整备份。

---

## 查一个项目交付过哪些文件

从内网或门牌登录控制台后，请求 `GET /api/projects/:id/file-catalog`。目录按时间从新到旧列出项目文件、各轮产物和正式报告。用 `kind=ephemeral` 只看临时附件，用 `limit` 指定页大小。把响应的 `next_cursor` 作为下一次请求的 `cursor`，并沿用原来的筛选条件。同名交付可按任务、修订和轮次区分。目录保留缺失文件和未取回产物的记录。浏览时不会联系节点。临时附件的 `expires_at` 表示按当前保留天数最早可以清理的时间。仍被在途任务引用时会继续保留。

## 默认控制台工作台与算力池休眠/唤醒

打开主机默认 `/` 即直接进入 **控制台**（规范顶层路径为 `#/dispatch`、`#/inbox`、`#/schedule`、`#/skills`、`#/wiki`、`#/compute`、`#/system` 与 `#/agents/:id/{chat,work,schedule,files,wiki,settings}`），保留所有既有书签与服务端通知链接（`/v1/*`、`/projects/:id/*`、`/task/:id`、`/machines`、`/accounts`、`/settings/:place` 等）的透明 `<Navigate replace>` 重定向与参数透传，无任何账本迁移或数据风险。

对绑定了弹性云资源提供方（`node_pool.provider_binding_json`）的算力池，在控制台 **「账号与机器 → 算力池」**（`#/compute?tab=pools`）可直接查看脱敏后的 provider 状态、受管实例实时状态（活跃 / 休眠 / 过渡 / 待核实）与未决操作，并执行 **休眠**、**唤醒** 与 **对账**（每次变更动作均经原生 `<dialog>` 二次确认且默认焦点落于「取消」），历史「已销毁」实例默认折叠于池底「已销毁历史实例（N）」条目。若命中账本占用门禁（例如在跑轮次、未收口任务、待传输出、闲置窗口不足或主机处于恢复/降级期），界面会以中文直白标出阻塞原因；全局派发态势页（`#/dispatch`）仅在存在已配置池的休眠、过渡或待核实实例时显示克制摘要提示，未配置时零额外干扰。

主机重启后，若列表仍显示未决的休眠操作，主机会先向提供方查询已提交操作的状态。需要手动核实时，在同一实例上点「对账」。通过 API 重放唤醒时沿用原操作编号和初次参数，可查回同一操作。机器占用情况不明时，主机会阻止休眠，默认关闭云实例自动休眠。

## dsh 拒绝思考模式的会话历史时

如果上游返回 HTTP 400，指出思考模式缺少 `reasoning_content`，任务会记录 `upstream_history_incompatible`。打开任务详情查看该轮结算原因。主机确认普通任务的原轮次已经结束、没有工具或文件变更、用量、回执等副作用，且有健康候选时，每个修订最多自动重试一次。续跑时会跳过被拒绝的旧会话，从干净会话重新开始；首次请求就被拒绝时，只能切到独立的健康线路。

任务若已保留现场，先核对这一轮的工具记录、源码和交付物，再决定是否人工续跑。已有副作用或无法确认本轮尚未产生副作用、派发已暂停、没有健康候选或重试仍失败时，会保留原因供核查。

## 节点未接下任务时

任务详情会记录未开工的轮次。连续上传失败后，主机会预约重试，等待时间按离线节点重试间隔加倍，最多四倍。节点恢复且等待期满后会自动继续。现场中，单条检索找不到匹配或比较发现差异时，退出码 1 使用灰色状态；测试失败和执行器明确报告的错误仍在诊断中列出。

## 写库恢复后核对消息

主机恢复写入后会重新清点。总控和分管各自完成还在处理的回合。已中断的消息标为「待核实」，不会自动重发。清点通过后，分管能取下一条消息，即使总控仍在忙。先回到原项目，选中当时的总控或分管，核对已提交的操作和现场结果，再决定是否补发指令。

## 托管机器未收到分管消息时

在控制台打开项目对话，选中该分管。若琥珀色提示列出下次重试时间，原消息已回到队首，等候自动续接。也可以点「立即重试本分管」提前检查队列。若仍显示离线，点「前往机器页检查」核对候选机器的连接。支持托管的机器重新连回后，该分管会自动处理排队消息，原对话中可以看到回复。

如果提示写的是「托管回合状态核实中」，启动命令可能已送达。主机会继续查询原回合。若消息最后标为「待核实」，先核对该回合已经提交的操作，再决定是否发送新指令。

## 负责人回合被上游断连时

项目对话里出现「未完成」卡片，先看卡片上列的操作：**有已提交的操作**，说明这一回合已经做了一半，服务不会替你重放，按列出的操作自己决定后续；**没有已提交的操作**，卡片上会出现「重试」按钮，点它就把这条消息按原样放回队列并只唤醒它所属的作用域（本机负责人或机器托管的分管），残留的半截草稿同时清掉。

这类断连（`There was a network issue connecting to the server`、`Our servers are experiencing high traffic right now`、503/UNAVAILABLE、连接被重置等）本来就会自动重试：3 秒 → 10 秒 → 25 秒，最多 3 次，只在零副作用时进行。通知里若写「已自动重试 3 次仍未恢复」，说明梯子已经用完，接下来由你决定。中断一个回合（点「中断」）不会被自动重试。

Worker 轮次在启动窗口内遇到同样的断连且零产出时，会自动换同一算力池里另一个合格登录再试一次，并把原来那份登录短歇 2 分钟起、上限 10 分钟。这是一次性的：同一任务修订不会反复换登录。判定的六道门禁见[架构说明](architecture.md)。

## 放行一台新设备

在新浏览器的登录页点击「在这台设备上登录」。在已登录的浏览器打开「系统 → 设备与安全」，输入新浏览器显示的六位数字并查找。核对设备、入口和申请时间，选择临时或长期放行。新浏览器会自动进入控制台，设备列表可核对它的登录方式和到期时间。

## 在用量页检查耗时

在「账号与机器 → 用量与性能」选择统计期间。筛选智能体和账号会同时更新多色相分类消耗图表、消耗明细和高耗任务排行。性能页按样本数读取阶段耗时的 P50 与 P90，交付质量页可查看首过率和返工。

打开「账号与机器 → 用量与性能 → 耗时诊断」，选最近 7、30 或 90 天，可限定单个项目。刷新会以主人会话读取 `GET /api/usage/performance?from=…&to=…`，可加 `project_id`。服务在只读账本快照中聚合 UTC 半开区间。先看每个根任务拆出多少任务和轮次，再查执行、复核、挂起与等人各占多少时间。并行任务的阶段用时会相加，不能直接当成需求墙钟。P50/P90 只计已开工并在窗口内结束的轮次；样本不足、未知池和采集缺口单列。详见[诊断口径](../design/usage.md)。

用量和耗时报表在后台线程读取只读快照。聚合期间可以继续打开其他页面或提交审批答复。相同的并发查询共用一次读取。

## 查看跨项目协作回执

负责人可向同一主机上的其他运行中项目直接发消息。你可以在发起项目的对话里查看答复。

主人和内部事件触发的来件按收件项目的授权处理。外部入站显示「外部入站」和「仅只读」，负责人可查询和答复。

打开跨项目回执卡查看答复。`processed` 表示目标项目已正常答复，`unverified` 表示该回合未正常结束或重试耗尽。历史回执仍会显示当时的答复或拒绝原因。遇到截断，可点「查看该项目」查找原回复。

## 四、同机多实例隔离（如办公 + 家庭两套环境）

同一系统用户可通过指定不同的 `TYCHO_PREFIX` 与 `TYCHO_DATA` 并行运行多套互不干扰的 Tycho 实例：

```bash
TYCHO_PREFIX="$HOME/.tycho/home/app" bash install.sh --from tycho.tar.gz
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" run --port 8788 --open
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" service install
```

每套安装会自动使用带稳定后缀的独立自启定义名称，互不覆盖。

---

## 五、卸载

```bash
tycho uninstall
```

该命令会停止服务、移除开机自启、撤销安装器对 PATH 的修改并删除程序目录。**不会删除数据目录**（`~/.tycho/host`）；如确认不再需要历史账本，手动删除该目录即可。

Windows 上，如果安装器下载的 Node 正在执行卸载，后台助手会在命令退出后清理仍被占用的程序文件。若看到延后删除提示，退出后再检查程序目录是否已清空。

## 预估升级空间

用安装版 `tycho doctor --storage` 只读盘点。通过 `--stdin` 传入本次新增量，逐盘核对验证和回退峰值。缺口未知时核对权限、目标卷及采样时间。保留所有在途资料和恢复链。见[输入、保留依据和 40 GiB 演示](../../site/src/content/docs/zh/how/operate-host.md#预估升级空间)。
