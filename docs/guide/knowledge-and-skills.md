# 知识库、领域 Wiki、技能分发与 MCP

在控制台打开**项目 › 上下文**，可以核对项目当前可读的 Wiki 和可用的技能，并看清一轮实际会拿到什么。三块默认展开：

- **有效 Wiki** 按库列出当前提交、可读目录、可写前缀和同步状态。可见总页数只统计本项目能读的页面。常驻页默认展开，可看标题、路径和摘要；按需页给出完整清单，可按标题筛选，点标题进入同一 Wiki 阅读页并打开项目获准读取的那个提交。项目自己的房间显示为「本项目专属空间」，路径留在悬停提示里。分管负责人设置的优先目录说明其关注范围，能对上页面的前缀直接显示页面标题，读取仍受项目授权约束。
- **生效技能** 列出托管与目录技能的加载方式、来源、字节数和适用机器（显示机器名而不是编号），并标出每台机器上报的原生镜像状态：已同步、同名冲突（本机已有同名非托管目录，Tycho 保留本机版本）或未上报；点技能可以只读查看它的 `SKILL.md` 正文。每台授权机器自己装的本地技能另列，它们的正文由该机执行器从原生目录加载，Tycho 不把它们写进 brief 或快照，与托管技能同名时会标出冲突。
- **实际注入预览** 按角色（总负责人 / 指定分管负责人 / Worker 选机器和执行器）调 `GET /api/projects/:id/context-preview`，展示逐区块字节数与估算 Token、与 `router.materialKb` 或 `wiki.briefLimitKb` 的对照、逐项拟合结果（常驻、折叠为目录行、按需、随快照送出、原生已同步、被截断、未进入本轮）以及可直接复制的真实注入文本。这些数字取自派发时用的同一批函数，不是另算的一份。

要调整 Wiki 目录授权或技能绑定，从页内链接进入全局「知识库」或「技能」。

智能体工作台的「记忆」显示它的私有房间及授权共享资料。选择角色、分管和机器可以核对这次上下文会装入哪些材料。维护整库授权、回滚页面或检查远端时，打开全局「记忆库」。维护技能及其 Git 来源时，打开侧栏独立的「技能」。

### 从控制台会话读取上下文和授权目录

登录后请求 `GET /api/projects/:id/context-preview` 可读取负责人的系统提示和新会话启动材料。`role=lead` 是默认视角，该视角可用 `lead_id` 查看分管的职责和工具。选择 `role=worker` 可附带 `machine_id` 和 `executor`。响应的 `perspective` 列出项目授权机器、选中的机器和执行器；执行器安装状态为空表示机器尚未上报。Worker 默认按项目机器范围选择，优先在线机器。

- `assembled_prompt_preview` 展示脱敏后的负责人提示和启动材料，或 Worker 的新轮次启动指令和已知的 Wiki、技能说明。`layers` 按职责、常驻 Wiki、按需目录、技能、运行条件分组。任务目标、附件和工作目录中的 `AGENTS.md` 要到派发时才能确定。
- 查看技能的 `exposure` 可区分原生发现、随轮次交付和负责人收到的目录摘要。项目技能随本轮范围拟合。全局技能要有该执行器的节点上报才能确认为原生发现；机器自有的同名技能优先。随轮次的文件字节单列在 `snapshot_bytes`。
- `budget` 与 `summary` 给出相同的预算统计。`total_chars` 按 Unicode 码点计算，`total_bytes` 按 UTF-8 计算，Token 按每三个字节一个估算。实际材料上限以 `budget_bytes` 为准，`budget_chars` 按预览文字的平均字节数折算。占用率只计算受该上限约束的材料；系统提示、原生发现和待按需读取的文件各自展示。

登录后请求 `GET /api/wiki/vaults/:id/tree` 可从当前发布索引读取授权候选。`shared_tree` 给出目录和文件、直接收录的页面以及包含子目录的合计；`resident_count` 是其中常驻页面数。每个节点最多附五个代表标题。顶层深度为 0。私有房间只在 `private_rooms_summary` 中计数；`total_active_pages` 包含这些房间，已废弃页另计入 `deprecated_count`。已登记的空库返回空树，库不存在时返回 404。

## 分工：一台 Git Wiki、目录技能与逐轮 MCP

在放任何东西之前，先看清它归哪一处：

| 存放处 | 权威存储 | 承载内容与生命周期 | 执行轮次如何消费 |
| --- | --- | --- | --- |
| **Git Markdown Wiki** | 主机数据目录里的 Git 仓库（默认 `<dataDir>/wiki/`，零配置） | 长生命周期的系统架构、环境定位、排障手册与领域共识；页面按常驻／按需与目录前缀暴露冻结提交 | 常驻页正文随 `brief.md` 送达；其余经内置 MCP 按需读，写入走 `write_wiki` |
| **目录技能** | 主机数据目录 `<dataDir>/skills/<slug>/SKILL.md`，绑定存在账本里 | 步骤化的做事方法；绑定声明启用、加载方式、项目范围与机器范围 | 获授权的全局技能由目标执行器原生发现。项目限定技能和原生未确认的技能随授权轮次交付，受材料预算约束 |
| **逐轮零配置 MCP** | 主机服务按轮签发，不落盘 | 由 Tycho 派给 Claude Code 与 Codex 的每一轮自动挂载的 `tycho-wiki` MCP | 轮内按令牌授权调四个 Wiki 工具，轮次结束立即吊销 |

---

## 一、Git Markdown Wiki（知识唯一存放处）

在控制台「知识库」左侧按项目名展开项目目录，再选页面标题。悬停在标题上可查看原 Git 路径。页面详情显示维护者和适用范围，共享页面显示「全局共享」。项目已删除或无法查到时，显示「项目不可用」。

当架构文档、主机定位、排障手册或领域规范膨胀到不适合塞进短小的技能时，放进这份 **Git Markdown Wiki**。检索也发生在这里：FTS5 词法检索与直接命中融合排序，`search_phrases`（全部解析，不截断）与标题、摘要、正文一起参与，只返回摘要与引用。

### 1. Host 作为唯一事实源（Single Writer）

执行节点和 Worker **永远不直接 clone 或 push Wiki 仓库**。由 Tycho Host 统一负责：

1. 空环境可直接使用数据目录的 `wiki/`，也就是「本地 Wiki」这份默认库（分支 `main`、对所有项目可读、目录前缀 `global/`、`projects/{project_slug}/`、`index.md`、`SCHEMA.md`），零配置开箱即用；这个目录里已经有别的东西就报错，不覆盖。也可把私有 GitHub / Git 仓库克隆到 `<dataDir>/wikis/<库编号>`（GitHub HTTPS 凭据通过一次性临时 `GIT_ASKPASS` 注入，不写入 `.git/config` 也不进备份），或直接登记主机上已有的本地 Git 目录。
2. 直接从已发布提交的对象库（`git ls-tree` / `git show <commit>:<path>`）读取与建立 FTS5 索引，永远跳过未提交工作区与 `raw/` 草稿目录；页面的修订以内容摘要和修订号做页级 CAS。
3. 写入只有单轨：提交先过四道硬护栏（写入归属、凭据扫描、人类锁定区、`external` 只读），校验通过即成为一次 Git 提交，控制台在变更记录（Audit Feed）里逐条一键 `revert`。配了远端的库在提交后自动推送（非强制）并核验远端 ref；没配远端的库只在本地提交，标成「仅本地」。启动时也会补推遗漏的本地发布提交。

### 2. 推荐分层目录与 Frontmatter 规范

使用目录分层天然承载不同可见范围的领域知识：

```text
your-domain-wiki/
├── index.md                    # 总览导航索引
├── SCHEMA.md                   # 本库目录规范、审核周期与协作约定
├── global/                     # 默认库的全局共享页
├── projects/<项目编号>/         # 默认库里每个项目自己的房间
├── env/                        # 跨项目通用的工作站定位、网络/工具链边界（不含可执行 dotfiles）
├── playbooks/                  # 跨项目通用操作流程与架构决策记录（ADR）
├── domains/
│   ├── payments/               # 按专业领域隔离的文档（仅授权给相关项目）
│   └── infra/
└── raw/                        # 原始摘录与未整理草稿（索引器自动排除，不进入 FTS5）
```

每篇正文页建议使用标准 YAML Frontmatter 元数据：

```yaml
---
id: domains/payments/webhook-backoff
title: Webhook 退避与幂等重试规范
owner: platform-team
scope: payments
status: active                  # draft | active | disputed | deprecated
search_phrases:
  - webhook 重试
  - 指数退避幂等
review_after: 2027-01-01        # 过期后 Host 自动巡检会标出提醒复核
superseded_by: ""               # 当 status 为 deprecated 时指向新页面 id
---
```

页面的 `loading` 可取 `resident` 或默认的 `on_demand`。`projects` 缺省时继承目录授权，`["*"]` 表示面向所有获准项目。`machines` 可进一步限定注入机器。`when_to_use` 是 `summary` 的别名，`migrated_from` 记录迁移来源。常驻页正文随每一轮的 `brief.md` 送达；其余页只给标题、引用与摘要，正文用内置 MCP 的 `read_wiki` 读。

### 3. 两级可见性与目录前缀隔离

每份 Wiki 支持清晰的两级访问控制，兼顾通用常识共享与领域隔离：

| 控制层级 | 配置位置 | 作用范围 |
| --- | --- | --- |
| **仓库默认可见性** | Wiki 库设置（`default_access` + `default_path_prefixes`） | 选择 **「仅显式授权项目（`granted_only`）」** 或 **「对所有项目开放（`all_projects`）」**；开放给所有项目时可限定默认可见目录前缀（例如只开放 `env/` 与 `playbooks/`） |
| **项目级显式授权** | 单个项目的 Wiki 授权（`wiki_grant`） | 为指定项目追加额外的目录前缀（如 `domains/payments/`）、锁定特定 Git Commit（`pinned_commit`）、给出可写前缀（`write_path_prefixes`，只读授权为空） |

前缀 `projects/{project_slug}/` 按项目的固定 ID 展开，项目改名仍指向同一目录；默认库把它给每个项目当自己的房间，项目在这里写入不必先手工授权。**授权前缀管的是上下文与写入，不是读的门槛。** 常驻注入、默认目录、默认 `search_wiki` 与可写范围都停在这份前缀（加项目自己的房间）之内，这就是上下文信噪比和 KV-Cache 的来源；而**调用方自己点名一个位置**时——`list_wiki` 传 `path_prefix`、`search_wiki` 传 `include_other_rooms` 或点名目录、`read_wiki` 直接按引用读那一页——负责人回合与执行轮次按需查阅所在库的任意页面，不需要任何开关，目标页 `projects` 只写了别的项目也不再硬拒。

真正的读隔离只剩两处：**物理分仓**（没被本项目挂载的另一台 Wiki 仓库永远读不到、搜不到、列不出、写不进）与 **`external` 外部入站回合**。Host 按账本里的真实入站批次给每一轮盖章（`owner` / `internal` / `external`，混合批次 `external > owner > internal`，跨项目消息经 `message_project` 继承来源），模型自述不算数；`external` 回合的四个读路径一律收窄回共享目录与本项目房间（尊重 `read_prefixes` 与页面 `projects`），显式跨房间的 `path_prefix`、`include_other_rooms` 或引用会被明确拒绝，`read_wiki` 返回的反链也同步过滤掉范围外的页面。**写入归属照旧**：跨项目房间的 `write_wiki` 一律硬拒。控制台在「知识库 › 访问与授权」里把这份前缀标成项目的**默认目录范围**，并把空前缀表的授权标为「默认放开全库共享目录」，方便主人一键收窄。

当某项目同时命中仓库默认范围与项目显式授权时，Tycho 自动取目录前缀的**并集**，并集同样只是这个项目的默认上下文。

### 4. 内置 Host 级定期巡检（零 Token）

Host 内置后台周期巡检，**不绑定具体项目、也不消耗任何模型额度**：

- **默认策略**：每 **6 小时**自动执行一次全局巡检（可在 **「设置 › 知识」** 调整 `wiki.patrolIntervalMs`，填 `0` 关闭；`wiki.patrolSyncRemote` 控制巡检前是否先拉取远端最新提交）。主机在后台等 Git 返回。如果下次巡检到期时上一轮仍在运行，主机跳过这一轮并记一条日志。
- **检查项**包括断链、到期复核、有争议的页面和缺少替代页的废弃页面。共享页还会检查维护者（`owner`）和适用范围（`scope`）。项目房间由路径隔离，房间页免查这两项。库说明、目录、日志和 `raw/` 原始资料也免查这两项。
- 在控制台 **知识库 › 巡检与设置** 点 **立即巡检** 检查当前库，或点 **全局巡检** 检查所有库。报告列出待处理问题，点页面标题即可打开原文。同步索引有新增或改动时，可以只检查变更页和直接引用它们的页面。报告标题会标明检查范围。

### 5. 单轨直写与四道硬护栏

每次写入（以及每次回退）都先过四道硬护栏，顺序固定：

1. **写入归属。** 项目只能写自己的房间 `projects/<本项目>/`，或授权里 `write_path_prefixes` 明确列出的前缀。`projects/<别的项目>/` 是别人的房间，任何授权都写不进去，直接拒绝，绝不静默换一条路径。
2. **凭据扫描。** 私钥头、Bearer/API Token 等疑似敏感字符串命中就拒收。
3. **人类锁定区。** 任何位于 `## My Notes` 章节或 `<!-- tycho:human-locked --> ... <!-- /tycho:human-locked -->` 标记内的手写内容，禁止被自动写入修改或删除。
4. **`external` 硬只读。** 来自外部入站回合的写入一律拒绝，前三关通过也一样。

护栏通过后就是一次 **Git 提交**，没有中间队列。控制台 **知识库 › 变更记录** 按时间列出每条提交（提交号、提交者、来源、摘要与改动路径），每条都能一键 `revert`：回退会追加一条反向提交（`git revert`，不重写历史），并对被回退提交碰过的每一页重跑四道护栏与页级 CAS，过不了就整条拒绝。回退成功后，新的提交记录会指回被回退的提交。命令行里，`tycho wiki list` 列出本机的库（或某库的页面）、`tycho wiki log <库>` 读同一份变更记录；加 `--json` 得到结构化输出。每个 `tycho wiki` 子命令的退出码一致：`--help` 退出 `0`，参数用法错误退出 `2`，请求失败或状态待核实退出 `1`。

绑定远端时，空仓库接收本地分支。远端领先时本地快进，本地领先时保留待推送的提交。如果两边各有独立提交，会报告分叉：请在保留两边历史的情况下手动合并，或选择空仓库后重试。配了远端的库在提交后自动推送（非强制）并核验远端确实持有这次提交；没配远端的库只在本地提交，标成「仅本地」。需要补推时用 `tycho wiki push <库>`（或控制台里的「推送」）。

写入时，项目房间页会补齐缺失的维护者和适用范围。维护者优先沿用旧值，其次用提交者标识。适用范围缺失时取房间的项目编号。共享页省略这两个字段时沿用旧值，显式清空已有值会被拒绝。共享页的适用范围还可从非空 `projects` 列表推导。仍有缺项时，提交结果的 `warnings` 列出缺失字段，提交照常成立。

- **页级 CAS**：校验目标页的内容摘要（`base_content_sha256`）及修订号（`base_mutation_version`），以及基准提交里目标路径的 Git blob。新建时检查路径空闲。同一路径在你读取之后被修改、删除或抢先创建时，提交会以 `stale_snapshot` 被拒，请重读该页再提交。同一个 `operation_key` 重复提交只被认领一次。
- **推送与回退**：`tycho wiki push <库>` 触发同一条推送补偿并核验远端 ref；`tycho wiki revert <库> <提交>` 回退一次提交。库没有远端时，推送返回明确的配置状态，而不是报错。

### 6. 有证据的自动整理与回退防复活

除总控与 Worker 按需调 `write_wiki` 外，Host 还会把账本中已经落地且有据可查的结构化结论自动整理到各项目的专属房间（`projects/<项目编号>/`），不会影响只读巡检 Worker 的纯报告职责：

- **只沉淀有据结论**：首版只提取主人拍板决策、多源印证的已采纳轮次与显式任务反馈（`reuse` 记为方法、`slow`/`incorrect` 记为避坑，标记 `incorrect` 的轮次不再写入正向结论），普通日常对话不会自动建页。普通事实必须同时具备两份以上独立非外部证据，外部入站触发的结论必须绑定同证据集内的主人确认原件才放行。
- **三条触发边界**：主机维护时钟按 `wiki.consolidationIntervalMs`（默认 24 小时，设为 `0` 可关闭定时扫描）和 `wiki.consolidationBatchLimit`（默认 50 条）限量推进全局游标；项目总控在 Host 可观测到上下文重建之前执行本分段整理；调用归档线程时在原事务记下整理意图并在事务外异步完成。单线程整理不移动全局定时游标，任何整理失败（如脏仓库、页级 CAS 冲突、命中 `## My Notes` 或 `<!-- tycho:human-locked -->` 人类锁定区）都会被隔离，绝不阻断原归档或上下文重建。
- **一键回退永不复活**：所有自动整理写入都经同一条单轨写口与页级 CAS 落进 Git 与变更记录（Audit Feed），在控制台或命令行对该次提交执行 `revert` 后，主机在同一事务内记录被撤回摘要，后续定时整理、上下文重建、归档整理与重启续跑都不会再复活已被你撤回的内容。

---

## 二、目录技能、账本绑定与 Git 技能源（Skills）

技能与知识正交，不在 Wiki 里。Tycho 原生支持标准的 **`<技能名>/SKILL.md`** 目录格式（完整携带 `scripts/`、`references/` 等子目录），正本放在主机数据目录：

1. 把技能放进主机 `<dataDir>/skills/<技能名>/SKILL.md`（支持普通目录、Linux/macOS 符号链接或 Windows Directory Junction，单份 `SKILL.md` 不超过 256 KiB）：
   ```bash
   # Linux / macOS
   ln -s "$HOME/.agents/skills/my-skill" "$HOME/.tycho/host/skills/my-skill"
   ```
   ```powershell
   # Windows (PowerShell)
   New-Item -ItemType Junction -Path "$HOME/.tycho/host/skills/my-skill" -Target "$HOME/.agents/skills/my-skill"
   ```
2. 打开控制台 **「技能」** 页（`#/skills`）查看扫描出的目录技能，配置 **启用状态、加载方式（常驻／按需）、项目范围** 与 **允许使用的机器（`machine_ids`）**。绑定只有一个写口：`PUT /api/skills/registry/:slug`，改的只是绑定，不动 `SKILL.md` 原文件。
3. **Git 技能源**：把上游 Git 仓库登记成一个技能源（`skill_source`，填仓库、分支、技能子路径、包含的 slug 与自动检查周期），主机定时同步、也能在收到 GitHub push Webhook 后立即同步，把子路径下每个 `<slug>/SKILL.md` 投影到本机技能目录；同名本地实体目录一律保留、不被覆盖。多个来源同时到期时，主机依次探测，聊天和节点长轮询在等待 Git 时仍能继续。
4. **跨机增量镜像。** 常驻节点默认把启用且适用于本机的全局技能投影到原生技能目录。机器已安装同名技能时保留本机项。控制台分别显示原生确认、同名保留和未确认。
5. **派发时怎么用。** 在聊天中输入 `/` 可表达技能要求。项目限定技能只交给符合项目及机器绑定的轮次。若目标执行器尚未确认原生入口，轮次会附适用技能的目录与可读正文。逐轮材料与 Wiki 共用预算，预览会标注折叠、截断和省略。

---

## 三、内置零配置 MCP、Streamable HTTP 与外部 CLI 接入

### 1. 执行轮次零配置内置 MCP（开箱即用）

由 Tycho 派发给 **Claude Code** 与 **Codex** 的每一轮任务，节点都会**自动挂载**一个本轮专属的 `tycho-wiki` MCP，无需在执行机器上手动配置：

- **严格按轮次签发与回收**：主机仅为当前项目签发短期令牌（可写轮给 `read` 与 `write`，复核轮只给 `read`），节点将其写入 `0o600` 临时文件并通过 `TYCHO_KNOWLEDGE_TOKEN_FILE` 传给 MCP 进程（令牌不出现在命令行参数，也不污染 `~/.codex/config.toml` 或用户全局配置）；轮次结束立即吊销。
- **Claude Code**：通过 `--mcp-config <temp.json>` 注入本轮专属配置。
- **Codex**：通过 `-c mcp_servers.tycho_wiki...` 运行时覆盖注入。

### 2. Wiki MCP 工具集

无论是内置每轮 MCP 还是外部 CLI 会话，都通过下表中的四个受限工具访问授权 Wiki（绝不暴露原始任务或聊天记录）：

| 工具名 | 用途 | 所需权限 |
| --- | --- | --- |
| `list_wiki` | 列出本项目可读的 Wiki 库（固定提交、页数、默认目录范围）与各库常驻页索引；不传 `path_prefix` 只看本项目默认范围内的常驻页，显式传（含别的项目房间 `projects/<项目>/` 或本库其他目录）时常规回合直接返回匹配的页面清单（含按需页），外部入站回合只在本项目授权目录与本项目房间内放行 | `read` |
| `search_wiki` | 在授权范围内按文字检索（FTS5 词法检索与直接命中融合），只给摘要与引用；默认只查本项目默认范围，显式传 `include_other_rooms` 或本库其他目录的 `path_prefix` 时常规回合按需放行、外部入站回合明确拒绝 | `read` |
| `read_wiki` | 按 `wiki:<vault_id>/<页面编号或路径>[@commit]` 读正文、元数据、人类锁定区块与链接。`raw_frontmatter` 给出该版本分隔线之间的完整 YAML，含自定义字段。常规回合可按需读本库任意页面，外部入站回合只限本项目授权目录与本项目房间 | `read` |
| `write_wiki` | 按 `upsert` / `deprecate` 提交页面，返回 `mode: committed`。更新继承省略的 frontmatter 字段。共享页缺少维护者或适用范围时附带 `warnings`，跨项目房间的写入一律拒绝 | `write` |

项目来自调用方，不由工具参数放宽；复核轮只给 `read`。

更新页面时，用 `read_wiki` 返回的 `base_content_sha256` 提交新正文，并保留全部人类锁定区原文。只在 frontmatter 中填写要改的字段，例如 `search_phrases: []` 清空检索短语，`review_after: null` 清除复核日期。已有的页面编号、维护者和适用范围有各自的保护规则，见[单轨直写与四道硬护栏](../design/knowledge-and-skills.md#2-写入四道硬护栏与单轨提交)。

负责人的编排 MCP 还提供任务与机器操作。常驻执行线程用 `create_task` 或 `update_task` 的 `pin_thread` 置顶，用 `continue_task` 续跑。退池时可传 `keep_external: true`，已注销节点可用 `confirm_machine_retained` 登记保留外部实例。详见[执行线程与验收](architecture.md#一项任务怎样通过验收)和[算力池节点](accounts-and-nodes.md)。

### 3. 为 Tycho 之外的 CLI 会话接入（Streamable HTTP / Stdio）

如果你在终端直接启动 `Claude Code`、`Codex`、`Gemini (agy)` 或 `dsh`，可通过 **Streamable HTTP MCP** 或本地 **Stdio MCP** 让这个会话读同一套授权 Wiki：

| 需要填写的值 | 从哪里获取 | 填到哪里 |
| --- | --- | --- |
| Wiki 访问令牌 | 主机按轮签发，轮次结束即吊销：放环境变量 `TYCHO_KNOWLEDGE_TOKEN`，或写进 `0o600` 文件由 `TYCHO_KNOWLEDGE_TOKEN_FILE` 指向 | 外部 CLI 环境变量或 `Authorization: Bearer` / `X-Tycho-Wiki-Token` 请求头 |
| Streamable HTTP 入口（本机主机） | `http://127.0.0.1:<port>/api/wiki/mcp/stream`（只在对内监听上） | 支持 Streamable HTTP MCP 的客户端配置 |
| Streamable HTTP 入口（远程节点） | `https://<your-tycho-host>/api/node/wiki/mcp/stream`（随已接入节点通道鉴权） | 远程节点上使用节点凭据 + `X-Tycho-Wiki-Token` 调用 |
| Stdio 桥接命令 | 主机本机用 `tycho wiki-mcp`；已接入的远程节点追加 `--node` | Claude Code / Codex 的 MCP Server 配置 |

**Claude Code（Stdio 示例，Linux / macOS）：**

```bash
claude mcp add tycho-wiki --scope user -e TYCHO_KNOWLEDGE_TOKEN=<你的令牌> -- tycho wiki-mcp
# 远程节点机器：
claude mcp add tycho-wiki --scope user -e TYCHO_KNOWLEDGE_TOKEN=<你的令牌> -- tycho wiki-mcp --node
```

**Codex（`~/.codex/config.toml`）：**

```toml
[mcp_servers.tycho-wiki]
command = "tycho"
args = ["wiki-mcp"]   # 远程节点改为 ["wiki-mcp", "--node"]
env = { TYCHO_KNOWLEDGE_TOKEN = "<你的令牌>" }
```

> **Windows 提示**：Windows 上的 `tycho` 为 `.cmd` 启动器，手动配置 Stdio MCP 时需经 `cmd /c` 启动，例如 `command = "cmd"`、`args = ["/c", "tycho", "wiki-mcp"]`。

**成功标志**：在外部会话中调用 `list_wiki` 或 `search_wiki`，能返回目标项目可读 Wiki 的冻结提交与页面引用。
