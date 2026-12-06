# 知识库、领域 Wiki、技能分发与 MCP

在控制台打开**项目 › 上下文**，可以核对项目当前可读的 Wiki 和可用的技能，并看清一轮实际会拿到什么。三块默认展开：

- **有效 Wiki** 按库列出当前提交、可读目录、写策略和同步状态。可见总页数只统计本项目能读的页面。常驻页默认展开，可看标题、路径和摘要；按需页给出完整清单，可按标题筛选，点标题进入同一 Wiki 阅读页并打开项目获准读取的那个提交。项目自己的房间显示为「本项目专属空间」，路径留在悬停提示里。分管负责人设置的优先目录说明其关注范围，能对上页面的前缀直接显示页面标题，读取仍受项目授权约束。
- **生效技能** 列出托管与目录技能的加载方式、来源、字节数和适用机器（显示机器名而不是编号），并标出每台机器上报的原生镜像状态：已同步、同名冲突（本机已有同名非托管目录，Tycho 保留本机版本）或未上报；点技能可以只读查看它的 `SKILL.md` 正文。每台授权机器自己装的本地技能另列，它们的正文由该机执行器从原生目录加载，Tycho 不把它们写进 brief 或快照，与托管技能同名时会标出冲突。
- **实际注入预览** 按角色（总负责人 / 指定分管负责人 / Worker 选机器和执行器）调 `GET /api/projects/:id/context-preview`，展示逐区块字节数与估算 Token、与 `router.materialKb` 或 `wiki.briefLimitKb` 的对照、逐项拟合结果（常驻、折叠为目录行、按需、随快照送出、原生已同步、被截断、未进入本轮）以及可直接复制的真实注入文本。这些数字取自派发时用的同一批函数，不是另算的一份。

要调整 Wiki 目录授权或技能绑定，从页内链接进入全局「知识库」或「技能」。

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

当架构文档、主机定位、排障手册或领域规范膨胀到不适合塞进短小的技能时，放进这份 **Git Markdown Wiki**。检索也发生在这里：FTS5 词法检索与直接命中融合排序，`search_phrases`（每页最多 3 条）与标题、摘要、正文一起参与，只返回摘要与引用。

### 1. Host 作为唯一事实源（Single Writer）

执行节点和 Worker **永远不直接 clone 或 push Wiki 仓库**。由 Tycho Host 统一负责：

1. 空环境可直接使用数据目录的 `wiki/`，也就是「本地 Wiki」这份默认库（分支 `main`、对所有项目可读、目录前缀 `global/`、`projects/{project_slug}/`、`index.md`、`SCHEMA.md`），零配置开箱即用；这个目录里已经有别的东西就报错，不覆盖。也可把私有 GitHub / Git 仓库克隆到 `<dataDir>/wikis/<库编号>`（GitHub HTTPS 凭据通过一次性临时 `GIT_ASKPASS` 注入，不写入 `.git/config` 也不进备份），或直接登记主机上已有的本地 Git 目录。
2. 直接从已发布提交的对象库（`git ls-tree` / `git show <commit>:<path>`）读取与建立 FTS5 索引，永远跳过未提交工作区与 `raw/` 草稿目录；页面的修订以内容摘要和修订号做页级 CAS。
3. 写入按目录写策略决定：新库默认 `auto_commit`，命中即提交（控制台可一键 Revert）；把目录或整库设为 `propose` 则入审批队列。全局常驻页与未带基准的直接覆盖始终等审批。开启自动推送后，主机会在提交后推送远端，启动时也会补推遗漏的本地发布提交。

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
| **项目级显式授权** | 单个项目的 Wiki 授权（`wiki_grant`） | 为指定项目追加额外的目录前缀（如 `domains/payments/`）、锁定特定 Git Commit（`pinned_commit`）、开启修订提议权（`can_propose`） |

前缀 `projects/{project_slug}/` 按项目的固定 ID 展开，项目改名仍指向同一目录；默认库把它给每个项目当自己的房间，项目在这里写入不必先手工授权。**授权前缀管的是上下文与写入，不是读的门槛。** 常驻注入、默认目录、默认 `search_wiki` 与可写范围都停在这份前缀（加项目自己的房间）之内，这就是上下文信噪比和 KV-Cache 的来源；而**调用方自己点名一个位置**时——`list_wiki` 传 `path_prefix`、`search_wiki` 传 `include_other_rooms` 或点名目录、`read_wiki` 直接按引用读那一页——负责人回合与执行轮次按需查阅所在库的任意页面，不需要任何开关，目标页 `projects` 只写了别的项目也不再硬拒。

真正的读隔离只剩两处：**物理分仓**（没被本项目挂载的另一台 Wiki 仓库永远读不到、搜不到、列不出、写不进）与 **`external` 外部入站回合**。Host 按账本里的真实入站批次给每一轮盖章（`owner` / `internal` / `external`，混合批次 `external > owner > internal`，跨项目消息经 `message_project` 继承来源），模型自述不算数；`external` 回合的四个读路径一律收窄回共享目录与本项目房间（尊重 `read_prefixes` 与页面 `projects`），显式跨房间的 `path_prefix`、`include_other_rooms` 或引用会被明确拒绝，`read_wiki` 返回的反链也同步过滤掉范围外的页面。**写入归属照旧**：跨项目房间的 `write_wiki` 一律硬拒，既不 `auto_commit` 也不建提议。控制台在「知识库 › 访问与授权」里把这份前缀标成项目的**默认目录范围**，并把空前缀表的授权标为「默认放开全库共享目录」，方便主人一键收窄。

当某项目同时命中仓库默认范围与项目显式授权时，Tycho 自动取目录前缀的**并集**，并集同样只是这个项目的默认上下文。

### 4. 内置 Host 级定期巡检（零 Token）

Host 内置后台周期巡检，**不绑定具体项目、也不消耗任何模型额度**：

- **默认策略**：每 **6 小时**自动执行一次全局巡检（可在 **「设置 › 知识」** 调整 `wiki.patrolIntervalMs`，填 `0` 关闭；`wiki.patrolSyncRemote` 控制巡检前是否先拉取远端最新提交）。主机在后台等 Git 返回。如果下次巡检到期时上一轮仍在运行，主机跳过这一轮并记一条日志。
- **检查项**包括断链、到期复核、有争议的页面和缺少替代页的废弃页面。共享页还会检查维护者（`owner`）和适用范围（`scope`）。项目房间由路径隔离，房间页免查这两项。库说明、目录、日志和 `raw/` 原始资料也免查这两项。
- 在控制台 **知识库 › 巡检与设置** 点 **立即巡检** 检查当前库，或点 **全局巡检** 检查所有库。报告列出待处理问题，点页面标题即可打开原文。同步索引有新增或改动时，可以只检查变更页和直接引用它们的页面。报告标题会标明检查范围。

### 5. 安全修订提议与人类锁定保护

新登记的库默认 `auto_commit`：满足准入的写入立即成为一次 Git 提交，控制台里一键 `Revert` 就能撤回，无需先经主人审批。仓库治理设置支持 `defaultWritePolicy` 和按最长目录前缀匹配的 `writeRules`；要让某个目录（或整库）等主人审批，把它设为 `propose`。**全局常驻页（`loading: resident` 且属于全库共享页）和未带任何基准的直接覆盖始终走 `propose`**，与库的默认策略无关。

已有库保持它们自己的 `default_write_policy`，升级不会静默改动：在 **知识库 › 写策略** 页把默认策略改成 `propose` 或 `auto_commit` 即可。

主人在已登录的控制台会话中，通过 `PATCH /api/wiki/vaults/:id` 更新写策略。例如，以下配置让 `domains/` 下的修订等主人审批，其余目录照旧即时提交。需要撤销时，向同一仓库的 `POST /api/wiki/vaults/:id/revert` 提交 `{"commit":"完整提交号"}`，Git 历史会追加一条反向提交。

```json
{"defaultWritePolicy":"auto_commit","writeRules":[{"prefix":"domains/","policy":"propose"}]}
```

在 **知识库 › 修订提案** 页，待审批与历史提交分成两段：待审批超过一条时顶部提供 **全部通过**，一次请求逐条走同一套页级 CAS，结果按条列出已通过、过期与失败，其中一条过期不会挡住其余路径的提案。

绑定远端时，空仓库接收本地分支。远端领先时本地快进，本地领先时绑定会保留待推送的提交。如果两边各有独立提交，绑定会报告分叉。请在保留两边历史的情况下手动合并，或选择空仓库后重试。

提交页面或批准提案时，项目房间页会补齐缺失的维护者和适用范围。维护者优先沿用旧值，其次用提交者标识。适用范围缺失时取房间的项目编号。共享页省略这两个字段时沿用旧值，显式清空已有值会被拒绝。共享页的适用范围还可从非空 `projects` 列表推导。仍有缺项时，提交结果的 `warnings` 列出缺失字段，修订仍可进入审批或提交。

- **页级 CAS**：校验目标页的内容摘要（`base_content_sha256`）及修订号（`base_mutation_version`）。新建时检查路径空闲。另一页先提交后，你仍可直接批准当前提议。同一路径在待审期间被修改、删除或抢先创建时，提议会标成过期，请重读该页再提交。修改已有页时，未提供读取时的提交号、内容摘要或修订号会转为待审批。
- **人类锁定区硬保护**：任何位于 `## My Notes` 章节或 `<!-- tycho:human-locked --> ... <!-- /tycho:human-locked -->` 标记内的手写内容禁止被自动化提案修改或删除。
- **凭据拦截**：自动拦截私钥头、Bearer/API Token 等疑似敏感字符串，拒绝写入 Wiki。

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
| `list_wiki` | 列出本项目可读的 Wiki 库（固定提交、页数、默认目录范围与写策略）与各库常驻页索引；不传 `path_prefix` 只看本项目默认范围内的常驻页（已废弃的不算），显式传（含别的项目房间 `projects/<项目>/` 或本库其他目录）时始终返回该前缀匹配到的 `pages` 清单（按需页与已废弃页都在，各自照实标 `loading` 与 `status`），常规回合直接放行，外部入站回合只在本项目授权目录与本项目房间内放行 | `read` |
| `search_wiki` | 在授权范围内按文字检索（FTS5 词法检索与直接命中融合），只给摘要与引用；默认只查本项目默认范围，显式传 `include_other_rooms` 或本库其他目录的 `path_prefix` 时常规回合按需放行、外部入站回合明确拒绝 | `read` |
| `read_wiki` | 按 `wiki:<vault_id>/<页面编号或路径>[@commit]` 读正文、元数据、人类锁定区块、链接与生效写策略。`raw_frontmatter` 给出该版本分隔线之间的完整 YAML，含自定义字段。常规回合可按需读本库任意页面，外部入站回合只限本项目授权目录与本项目房间 | `read` |
| `write_wiki` | 按 `upsert` / `deprecate` 提交页面，返回 `mode: committed` 或 `mode: proposed`。更新继承省略的 frontmatter 字段。共享页缺少维护者或适用范围时附带 `warnings`，跨项目房间的写入一律拒绝 | `write` |

项目来自调用方，不由工具参数放宽；复核轮只给 `read`。

更新页面时，用 `read_wiki` 返回的 `base_content_sha256` 提交新正文，并保留全部人类锁定区原文。只在 frontmatter 中填写要改的字段，例如 `search_phrases: []` 清空检索短语，`review_after: null` 清除复核日期。已有的页面编号、维护者和适用范围有各自的保护规则，见[写入与审批](../design/knowledge-and-skills.md#2-写入四道门禁与写策略)。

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

### 4. 本机运维命令（`tycho wiki`）

单主人在命令行里也能把 Wiki 的日常运维做完，不必打开控制台。命令走**本机受信通道**：经 `127.0.0.1` 用主机 `service.json` 里的本机令牌（权限 `0600`，只有本机进程读得到）调同一批路由，与 `tycho config` 是同一条；服务没在跑它会明确报错，先 `tycho run`（或 `tycho service start`）。它自己不开进程去碰账本或 Git——同一份工作副本与索引始终只有一个写者——也不经门牌与公网。

```bash
tycho wiki list                                            # 各库的编号、名称、默认写策略、自动推送、发布提交与同步/推送错误
tycho wiki policy <库编号或名称>                            # 只看当前默认写策略（省略 --default）
tycho wiki policy <库编号或名称> --default auto_commit|propose   # 改这个库的默认写策略，对新写入生效
tycho wiki proposals <库编号或名称> [--state pending|stale|applied|rejected|all]   # 列修订提案，默认待审
tycho wiki approve <库编号或名称> --all                    # 或写具体提案编号；逐条报 approved|stale|failed
tycho wiki reject <提案编号> [--reason <文字>]             # 驳回一条待审提案
tycho wiki push <库编号或名称>                             # 推送到远端仓库
```

这些子命令都支持 `--json`，也支持 `tycho wiki <子命令> --help` 查看用法。批准或驳回与 MCP、控制台共用同一套写入门禁（目录写策略、凭据扫描、`## My Notes` 与 `<!-- tycho:human-locked -->` 锁定区、页级 CAS、Git 提交），命中即时提交的页面仍可在控制台一键 `Revert`。一批里任何一条报 `stale` 或 `failed` 都不会被静默掩盖：命令逐条说出结果与原因并退出码 `1`。
