# 生产运维手册

本文覆盖长期自托管运行 Tycho 所需的全部日常运维：开机自启、备份与恢复、安全升级回退、卸载以及同一台电脑上的双实例隔离。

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
tycho open                # 为后台服务生成一次性登录链接并打开浏览器
tycho stop                # 干净停止（不会触发自动重启）
tycho service start       # 重新拉起后台服务
tycho service uninstall   # 仅卸载自启定义，不删程序与数据
```

### 执行节点客户端

机器用 `tycho node join` 接入主机后，在同一台机器运行：

```bash
tycho node service install
```

**常驻算力池。** 在主机控制台打开「机器」的算力池面板，复制接入命令，在已正式安装 Tycho 的节点上以运行节点的用户执行。保持默认常驻模式。直连接入示例保留 `--home-projection none`，共享机器上的执行器 HOME 配置由原用户管理。关闭投影时，适用技能随轮次按需交付。节点换版前会等本机工作完成，随后由看守进程带原接入参数重新启动。回到池成员列表，检查版本与主机一致、升级模式为自动。

**短命或手动管理的节点。** 由平台重建的节点可勾选短命模式（`--ephemeral`）。对于常驻节点可显式传 `--no-auto-update`。发现版本告警时，将新任务转到其他节点，等原节点在跑轮次结束，再更新安装包或镜像并用原配置启动客户端。确认下一次 poll 显示目标版本。SSH bridge 显示的是桥接客户端的 Tycho 版本，更新时应在运行 bridge 的机器上操作。

节点服务与主机服务完全独立，同一台电脑可以同时安装主机自启与节点自启。查看节点状态用 `tycho node status` 与 `tycho node service status`。

---

## 二、Wiki 知识库的日常运维（`tycho wiki`）

看库、改写策略、批提议、推远端都可以在命令行里做完，不必打开控制台。命令走**本机受信通道**：经 `127.0.0.1` 用主机 `service.json` 里的本机令牌（该文件权限 `0600`，只有本机进程读得到）调同一批路由，和 `tycho config` 是同一条；服务没在跑它会直接说明，先 `tycho run`（或 `tycho service start`）。它绝不经门牌或公网，也绝不自己开第二个进程去写同一份 Git 工作副本与索引。每个子命令都支持 `--json`，也支持 `tycho wiki <子命令> --help` 看用法。

```bash
tycho wiki list                        # 各库的编号、名称、默认写策略、自动推送、发布提交与同步/推送错误
tycho wiki policy <库编号或名称>        # 只看这个库当前的默认写策略
tycho wiki policy <库编号或名称> --default auto_commit    # 改成即时提交（对新写入生效）
tycho wiki policy <库编号或名称> --default propose         # 改成等主人审批
tycho wiki proposals <库编号或名称>                        # 待审提案（默认只看 pending）
tycho wiki proposals <库编号或名称> --state stale          # 也可以看 stale / applied / rejected / all
tycho wiki approve <库编号或名称> --all                    # 把待审的整批一次过掉
tycho wiki approve <库编号或名称> <提案编号> <提案编号>     # 指定哪几条
tycho wiki reject <提案编号> --reason "证据不够"           # 驳回一条待审提案
tycho wiki push <库编号或名称>                             # 推这个库到它的远端仓库
```

批准走的是与控制台、MCP 完全同一套门禁（目录写策略、凭据扫描、`## My Notes` 与 `<!-- tycho:human-locked -->` 锁定区、页级 CAS）：命中即时提交的页面会产生一次 Git 提交，控制台仍可一键 `Revert`。一批里任何一条报 `stale` 或 `failed` 都不会被静默掩盖——命令逐条说出结果与原因，并以退出码 `1` 结束；`stale` 说明的是页面在待审期间被别人改过。库名要写精确名称（重名时用编号）；命令只改写策略，不动页面正文。

---

## 三、自动备份与灾难恢复

### 开启自动备份
打开控制台 **「设置 › 备份」**，填入一个**已经存在的目录**（建议在另一块磁盘或网盘同步目录），保存后立即备份一次，之后每天按设定时刻（默认 `03:30`）自动备份并默认保留 14 天。

> 备份包含 `ledger.db`、`backup.json` 与 `.tycho-backup` 标识；**不包含** `secrets/` 中的凭据与通道密钥。迁移到新机器后需在控制台重新填入托管凭据与企微 Secret。POSIX 上，日备份中的 `ledger.db` 与自动迁移前生成的 `ledger.before-v*.db` 都以 `0600` 权限落盘。

知识只剩主机数据目录里的一台 Git Markdown Wiki。默认那一台就是 `<dataDir>/wiki/`：`ensureDefaultVault` 在第一次需要时零配置建库（分支 `main`、对所有项目可读，目录前缀 `global/` 与 `projects/<项目编号>/`），这个目录里已经有别的东西就报错，不覆盖；项目自己的库登记在 `wikis/<编号>/`。库可以绑定远端（GitHub `owner/repo` 或主机上的 Git 地址）；绑定一个已有内容的远端时，远端领先就本地快进，本地领先就保留待推送的历史，两边各有独立提交会报分叉、要人工合并。开启 `auto_push` 后，主机在提交后自动推送。升级迁移导出或停机前积压的本地发布提交，会在下次启动时后台补推。远端分叉时，主机保留两边的历史，并在 Wiki 页显示推送错误。

每台托管的库各有一份 `git bundle`（备份目录里的 `wikis/<编号>.bundle`），清单在 `backup.json` 的 `wiki_bundles`。备份前会核对账本钉住的提交都在 bundle 里（已发布提交、授权锁定的提交、待审批提议的基准提交），缺一个就报错、不产出这份备份。bundle 保存 Git 已提交内容、分支与标签；工作区未提交的改动由仓库主人单独备份。

### 从 v60 账本离线导出知识与技能

这一步是可选的。升级到 v61 时，迁移自己会把离线导出没带走的活跃条目兜底落盘（见「四、安全升级与回退」）；先离线导出的用处是在升级前逐页核对去向，把技能登记先落定在迁移分支上。两条路径合出来的结果是一样的：分管原来的读范围（旧的 `knowledge_prefixes_json`，写的是知识标题或编号）在升级时按「条目 → 页面路径」映射成 `wiki_prefixes_json`，映射表同时取自已有页面 `migrated_from` 的 frontmatter 和本次兜底导出的审计，所以先离线导出和直接升级给出的页面路径一致。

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

### 从备份恢复

```bash
tycho stop
tycho restore --from <备份文件或某一天的备份目录>
tycho service start   # 或 tycho run --open
```

恢复托管 Wiki 时，把当天整个备份目录交给恢复命令（`ledger.db`、`backup.json` 和 `wikis/*.bundle` 要一起在）。程序对每份 bundle 先 `git bundle verify`、取回、`git fsck --full`，再核对 HEAD 与清单一致，并确认账本锁定的已发布提交确实在仓库里；任何一项不过就整体不替换。全部通过后才按新的数据目录登记仓库路径并安装；已存在的仓库原样保存在其旁边的 `wiki.before-restore-*/repo`，安装中途出错会放回。bundle 文件与 `backup.json` 的 `wiki_bundles` 数量或编号对不上会直接拒绝。恢复命令就是 `tycho restore --from`（即 `npm run restore -- --from`）；旧版仅含账本的备份沿用原恢复步骤。

恢复后 Tycho 会进入保守清点模式（暂停派发、留存旧账本副本、列出备份时仍在排队的任务），防止重复执行有副作用的任务。在控制台逐项点击 **「继续」** 或 **「放弃」**，确认清点完成后点击 **「恢复派发」** 即可。

---

## 四、安全升级与回退

### v59 升到 v60

升级前保留并验证 v59 账本备份。迁移将旧档位和复核意愿归并到现行任务及派发配置，历史 Run 快照保留原文。在账号和池中核对 `light`、`standard` 的有效值，在变更记录中查 `migration.tier_entries_discarded` 可定位未采用的旧键。损坏的复核绑定会让未结束任务停下来核对。回退 v59 须配套恢复升级前账本。节点跟随主机更新，升级期间只向已上报复核能力的节点派独立复核。

### v60 升到 v61

<!-- historical -->
v61 把结构化知识库并成单一 Git Wiki：删掉 `knowledge` 系表、`cross_project_ref` 与 `task.knowledge_json`。
<!-- /historical -->

升级前保留并验证 v60 账本备份；`Db` 在第一次触碰账本之前还会自己留一份 `<dataDir>/ledger.before-v61.db`（`VACUUM INTO` 出来的独立文件，只有校验成旧版本、落到磁盘之后才开始迁移；同名文件是上一次升级留下的同一版本账本，会被这次替换）。旧 `legacy_decisions` 和还没有终态的旧提议（`gating` / `awaiting_owner` / `stale`）不会被静默丢掉：要点写进账本审计 `migration.legacy_decisions_uncarried` 与 `migration.knowledge_proposals_uncarried`（各留前 200 条），**完整原貌保留在升级前的 `ledger.before-v61.db`**。

迁移把默认库、写策略和页面作用域（`loading`、`projects`、`machines`）落到 `wiki_vault` / `wiki_page` 的列上，页面作用域按各库 Git blob 里的 frontmatter 回填；读不出的页面按「没有项目可见」写，不按「所有项目」（fail-closed），审计 `migration.wiki_page_scope_unverified` 列出是哪几页。离线导出没带走的活跃条目在这里兜底落盘：页面进默认库（没有库就零配置建 `<dataDir>/wiki/`），技能进 `<dataDir>/skills/`，都落定之后才删表；任何一步写失败就抛错、整个迁移事务回滚、表原样不动，缺少数据目录或技能目录时迁移直接停下。`knowledge_json` 非空且没有结束的系统任务，有在跑轮次的记为 `held` 等主人处置，其余 `abandoned`；已 `done` 的从最近会话里归档。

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

升级会**重建 `run` 表**（不是 `ALTER TABLE`），因为列的位置决定读取代价：SQLite 把一条记录放不进页面的尾部放进溢出页，追加在 `snapshot_json` 后面的列只能靠走完整条溢出链才读得到。重建后小列在前、记下的输入在最后，读取这些列只需一页；行按 rowid 顺序原样复制，索引随重建补回，升级前后各核对一次 `PRAGMA foreign_key_check`。代价与轮次数成正比（实测 200 轮 × 200 KB 的快照约 0.6 秒，300 轮 × 256 KB 约 1 秒），升级期间不可用；轮次很多的大账本请留出时间。

首次打开 v64 账本会留存 `<dataDir>/ledger.before-v65.db`，随后在同一个事务里完成回填与重建。要回退，请停服并把 `<dataDir>/ledger.before-v65.db` 放回 `<dataDir>/ledger.db`（删掉旁边的 `ledger.db-wal` / `ledger.db-shm`），再装回旧版本发布包：旧程序打不开 v65 账本，升级过的账本不是回退路径。

### 新库的默认写策略改为即时提交（不动账本）

新登记的 Wiki 库默认 `auto_commit`：满足准入的写入立即成为一次 Git 提交，控制台一键 `Revert` 就能撤回。这是服务端建库时的默认值，**不是账本迁移**：`wiki_vault.default_write_policy` 列的定义与既有行的取值都没有改，已有库保持它们原来的策略，升级不会静默改写任何一份治理设置。

想让新库回到「先审后写」，在 **知识库 › 写策略** 里把默认策略切成 `propose`；想只让某个目录等审批，加一条 `{prefix, policy: "propose"}` 规则即可。全局常驻页与未带任何基准的直接覆盖始终等审批，与默认策略无关。

```json
{"defaultWritePolicy":"auto_commit","writeRules":[{"prefix":"domains/","policy":"propose"}]}
```

### 控制台自动检测与安全一键升级（推荐）

主机默认每 6 小时自动向 GitHub Releases 检查最新的统一发行版（仅提示与校验，绝不会未经确认擅自升级；可在 **「设置 › 上线 › 主机自动检查更新的间隔」** 调整或填 `0` 关闭）。

随时点击控制台侧栏左上角版本号徽标（有新版本时会高亮显示 `↑ v0.2.xx`），或在 **设置** 页右上角点 **「版本与更新」**，即可一屏打开 **「版本与更新中心」** 查看主机、全部执行节点同步状态与桌面薄壳状态，并直接触发 **「检查更新」** 或 **「安全一键升级」**：

1. **统一主线发布、精准取包**：主线 `v<major>.<minor>.<patch>` 发布同时承载服务端包 `tycho.tar.gz` 与全平台桌面薄壳（桌面代码未改动时由 CI 经 SHA-256 校验自动携带）；主机升级严格过滤稳定 `v*` 标签与 `tycho.tar.gz`，自动跳过草稿与预发行版。
2. **SHA-256 强制校验**：下载后校验摘要并与包内 `package.json` / `VERSION` 一致；摘要缺失或不匹配即中止。
3. **账本迁移显式二次确认**：若目标版本推进了账本 Schema（如 `v59 → v60`），控制台会弹出红色二次确认提示变更说明；确认后才会携带 `--allow-ledger-migration` 继续。
4. **强制升级前备份**：停服切换前自动触发一次已配置备份（未配置自动备份目录时，自动在 `<TYCHO_DATA>/host-updates/backups/` 生成经校验的 SQLite 快照并保留最近 3 份）。
5. **跨 cgroup 切换、健康检查与自动回滚**：主机经独立升级单元完成优雅收尾、原子切换 `current` 与 10 秒健康观察；核实候选失败且账本版本兼容时可自动回退，成功后全部在线执行节点自动追随升级。

> 控制台安全一键升级要求主机已通过 `tycho service install` 托管给系统自启（以便切版后自动拉起并核对健康）。若以源码目录或前台终端运行，请使用下方命令行升级。

### 命令行一键升级（公开仓库免登录）

```bash
tycho update                # 升级到最新稳定服务端发行版
tycho update --to 0.2.62    # 明确指定某个版本或预发行版（不带 v 前缀）
```

### 离线包升级

```bash
tycho update --from tycho.tar.gz
```

**升级安全机制**：
1. 校验发布包文件大小、SHA256 摘要与账本 schema 兼容性。
2. 等待正在进行的项目总控回合自然收尾，再停止旧服务并原子切换 `current`。
3. 拉起新版本并执行完整自检（进程、账本读写、真实登录换会话、核心 API、10 秒稳定观察）。
4. 若新版本健康检查失败且账本版本未升，自动回退到上一版本。
5. 主机升级完成后，所有在线的执行节点会在空闲时自动拉取同版本并平滑更新。

> 涉及账本 schema 升级的版本会在切换前保留升级前账本副本；如需人工回退，请先 `tycho stop`，恢复旧账本副本后再执行 `tycho update --from <旧版发布包>`。

---

## 节点未接下任务时

任务详情会记录未开工的轮次。连续上传失败后，主机会预约重试，等待时间按离线节点重试间隔加倍，最多四倍。节点恢复且等待期满后会自动继续。现场中，单条检索找不到匹配或比较发现差异时，退出码 1 使用灰色状态；测试失败和执行器明确报告的错误仍在诊断中列出。

## 托管机器未收到分管消息时

在控制台打开项目对话，选中该分管。若琥珀色提示列出下次重试时间，原消息已回到队首，等候自动续接。也可以点「立即重试本分管」提前检查队列。若仍显示离线，点「前往机器页检查」核对候选机器的连接。支持托管的机器重新连回后，该分管会自动处理排队消息，原对话中可以看到回复。

如果提示写的是「托管回合状态核实中」，启动命令可能已送达。主机会继续查询原回合。若消息最后标为「待核实」，先核对该回合已经提交的操作，再决定是否发送新指令。

## 负责人回合被上游断连时

项目对话里出现「未完成」卡片，先看卡片上列的操作：**有已提交的操作**，说明这一回合已经做了一半，服务不会替你重放，按列出的操作自己决定后续；**没有已提交的操作**，卡片上会出现「重试」按钮，点它就把这条消息按原样放回队列并只唤醒它所属的作用域（本机负责人或机器托管的分管），残留的半截草稿同时清掉。

这类断连（`There was a network issue connecting to the server`、`Our servers are experiencing high traffic right now`、503/UNAVAILABLE、连接被重置等）本来就会自动重试：3 秒 → 10 秒 → 25 秒，最多 3 次，只在零副作用时进行。通知里若写「已自动重试 3 次仍未恢复」，说明梯子已经用完，接下来由你决定。中断一个回合（点「中断」）不会被自动重试。

Worker 轮次在启动窗口内遇到同样的断连且零产出时，会自动换同一算力池里另一个合格登录再试一次，并把原来那份登录短歇 2 分钟起、上限 10 分钟。这是一次性的：同一任务修订不会反复换登录。判定的六道门禁见[架构说明](architecture.md)。

## 在用量页检查耗时

打开「用量 → 耗时诊断」，选最近 7、30 或 90 天，可限定单个项目。刷新会以主人会话读取 `GET /api/usage/performance?from=…&to=…`，可加 `project_id`。服务在只读账本快照中聚合 UTC 半开区间。先看每个根任务拆出多少任务和轮次，再查执行、复核、挂起与等人各占多少时间。并行任务的阶段用时会相加，不能直接当成需求墙钟。P50/P90 只计已开工并在窗口内结束的轮次；样本不足、未知池和采集缺口单列。详见[诊断口径](../design/usage.md)。

用量和耗时报表在后台线程读取只读快照。聚合期间可以继续打开其他页面或提交审批答复。相同的并发查询共用一次读取。

## 查看跨项目协作回执

负责人可向同一主机上的其他运行中项目直接发消息。你可以在发起项目的对话里查看答复。

主人和内部事件触发的来件按收件项目的授权处理。外部入站显示「外部入站」和「仅只读」，负责人可查询和答复。

打开跨项目回执卡查看答复。`processed` 表示目标项目已正常答复，`unverified` 表示该回合未正常结束或重试耗尽。历史回执仍会显示当时的答复或拒绝原因。遇到截断，可点「查看该项目」查找原回复。

## 五、同机多实例隔离（如办公 + 家庭两套环境）

同一系统用户可通过指定不同的 `TYCHO_PREFIX` 与 `TYCHO_DATA` 并行运行多套互不干扰的 Tycho 实例：

```bash
TYCHO_PREFIX="$HOME/.tycho/home/app" bash install.sh --from tycho.tar.gz
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" run --port 8788 --open
TYCHO_DATA="$HOME/.tycho/home/host" "$HOME/.tycho/home/app/bin/tycho" service install
```

每套安装会自动使用带稳定后缀的独立自启定义名称，互不覆盖。

---

## 六、卸载

```bash
tycho uninstall
```

该命令会停止服务、移除开机自启、撤销安装器对 PATH 的修改并删除程序目录。**不会删除数据目录**（`~/.tycho/host`）；如确认不再需要历史账本，手动删除该目录即可。
