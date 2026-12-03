# 知识库、领域 Wiki、技能分发与 MCP

Tycho 的知识与协作体系遵循一条核心不变量：**知识按生命周期分层存储，执行轮次只消费冻结快照与显式授权，绝不靠隐式全局记忆污染项目上下文。**

## 四层心智模型（4-Layer Model）

在配置任何条目或仓库前，先看清不同知识该放哪一层：

| 层级 | 权威存储 | 承载内容与生命周期 | 执行轮次如何消费 |
| --- | --- | --- | --- |
| **L0 · 个人 Dotfiles** | 外部仓库（如 `chezmoi` / 系统软链） | `.zshrc`、Git alias、SSH/终端个人配置 | **明确留在 Tycho 之外**；控制台提供只读边界体检，防止双写冲突 |
| **L1 · 账本规则与技能** | 主机 SQLite `ledger.db` + `~/.tycho/host/skills/` | 短小、可验证的工作纪律（`resident` / `on_demand`）与步骤化 `SKILL.md` | 派发时按项目与机器范围冻结进 `Snapshot` 与 `brief.md`，配合原生 FTS5 检索 |
| **L2 · 领域 LLM Wiki** | 主机托管的私有 Git / GitHub Markdown 仓库 | 长生命周期的系统架构、环境定位、排障手册与领域共识 | Host 统一拉取、索引与推送；按两级可见性与目录前缀暴露冻结提交，Worker 经内置 MCP 按需检索与提议 |
| **L3 · 跨项目协作契约** | 主机 SQLite `ledger.db` | 跨项目只读定版引用（`cross_project_ref`）与项目内上下游交付契约（`task_contract`） | 单跳冻结 SHA-256 摘要注入 `brief.md`，可随时撤销且不影响历史轮次审计 |

---

## 一、L1 账本规则、原生 FTS5 与便携迁移

所有工作规则保存在主机 SQLite 账本中，每次修订保留完整版本链与审阅记录。每条规则声明两个关键维度：

- **作用域（Scope）**：全局（所有项目可见），或显式指定的一组项目，还可指定允许同步的机器。
- **加载方式（Loading）**：
  - **常驻（`resident`）**：每轮执行全文注入 `brief.md`（仅用于每轮都必须遵守的硬性约束）。
  - **按需（`on_demand`）**：只注入标题与触发条件目录，执行器通过 Knowledge MCP 按需读取正文，节省上下文窗口。

### 检索、规则前置治理与数据迁移

- **零依赖原生 SQLite FTS5**：主机在内存中维护与账本水位同步的 `:memory:` FTS5 索引（不污染主账本表结构），对英文/标识符与中文二元组（CJK Bigram）混合分词，并支持为每条知识配置最多 3 条检索别名（`search_phrases`），通过 RRF 融合排序并自动排除已注入快照的重复条目。
- **零 Token 规则前置过滤**：自动拦截仅凭合成运行错误轮次提交的噪声提案；对重复提案自动合并，同时保证仅具提议权限（`propose`）的外部令牌无法借此探测已有条目。
- **便携 JSONL 导入导出**：在 **「知识」** 页（或 `GET /api/knowledge/export.jsonl`、`POST /api/knowledge/import.jsonl`）可导出版本化 JSONL 备份，导入前支持 Dry-Run 差异预览与幂等去重。
- **L0 Dotfiles 边界体检**：在 **「知识 › 接入」** 可查看只读边界检查结果，清晰区分外部 dotfiles 管理器与 Tycho 托管的指令入口，避免互相覆盖。

---

## 二、L2 GitHub / Git 领域 Wiki（Domain LLM Wiki）

当架构文档、主机定位、排障手册或领域规范膨胀到不适合塞进短小规则条目时，放入 **Domain LLM Wiki**。

### 1. Host 作为唯一事实源（Single Writer）

执行节点和 Worker **永远不直接 clone 或 push Wiki 仓库**。由 Tycho Host 统一负责：

1. 空环境可直接使用数据目录的 `wiki/`（默认分支 `main`）。也可将私有 GitHub / Git 仓库克隆到 `~/.tycho/host/wikis/<vault-id>`（GitHub HTTPS 凭据通过一次性临时 `GIT_ASKPASS` 注入，不写入 `.git/config` 也不进备份）。
2. 直接从已发布提交的对象库（`git ls-tree` / `git show <commit>:<path>`）读取与建立 FTS5 索引，永远跳过未提交工作区与 `raw/` 草稿目录。
3. 审批通过 Worker 或负责人提交的修订提议后，由 Host 在本地提交并按仓库开关自动推送至远端 GitHub，版本变迁在 GitHub 历史中一目了然。

### 2. 推荐分层目录与 Frontmatter 规范

使用目录分层天然承载不同可见范围的领域知识：

```text
your-domain-wiki/
├── index.md                    # 总览导航索引
├── SCHEMA.md                   # 本库目录规范、审核周期与协作约定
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
status: active                  # active | disputed | deprecated
search_phrases:
  - webhook 重试
  - 指数退避幂等
review_after: 2027-01-01        # 过期后 Host 自动巡检会标出提醒复核
superseded_by: ""               # 当 status 为 deprecated 时指向新页面 id
---
```

页面的 `loading` 可取 `resident` 或默认的 `on_demand`。`projects` 缺省时继承目录授权，`["*"]` 表示面向所有获准项目。`machines` 可进一步限定注入机器。`when_to_use` 是 `summary` 的别名，`migrated_from` 记录迁移来源的条目 ID 和修订号。现有 Worker 快照和总控上下文继续走原有知识派发流程。

### 3. 两级可见性与目录前缀隔离

每个 Wiki 仓库支持清晰的两级访问控制，兼顾通用常识共享与领域隔离：

| 控制层级 | 配置位置 | 作用范围 |
| --- | --- | --- |
| **仓库默认可见性** | Wiki 仓库设置（`default_access` + `default_path_prefixes`） | 选择 **「仅显式授权项目（`granted_only`）」** 或 **「对所有项目开放（`all_projects`）」**；开放给所有项目时可限定默认可见目录前缀（例如只开放 `env/` 与 `playbooks/`） |
| **项目级显式授权** | 单个项目的 Wiki 授权（`wiki_grant`） | 为指定项目追加额外的目录前缀（如 `domains/payments/`）、锁定特定 Git Commit（`pinned_commit`）或开启修订提议权（`can_propose`） |

前缀 `projects/{project_slug}/` 按项目的固定 ID 展开，项目改名仍指向同一目录。

当某项目同时命中仓库默认范围与项目显式授权时，Tycho 自动取目录前缀的**并集**；未授权的领域目录在检索与阅读阶段均严格隔离、零泄露。

### 4. 内置 Host 级定期巡检（零 Token）

Host 内置后台周期巡检，**不绑定具体项目、也不消耗任何模型额度**：

- **默认策略**：每 **6 小时**自动执行一次全局巡检（可在 **「设置 › 知识」** 调整 `wiki.patrolIntervalMs`，填 `0` 关闭；`wiki.patrolSyncRemote` 控制巡检前是否先拉取远端最新提交）。
- **检查项**：远端增量同步、断链 `[[wikilinks]]`、`review_after` 过期复核提醒、`disputed` / `deprecated`（含 `superseded_by` 指向校验）状态页，以及与生效 L1 账本规则的潜在冲突对账。
- **随时手检**：在控制台 **「知识 › 领域 Wiki」** 点击 **「立即巡检」** 即可即时触发全库体检并查看分级告警。

### 5. 安全修订提议与人类锁定保护

默认修订策略 `propose` 要求主人审批。仓库治理设置支持 `defaultWritePolicy` 和按最长目录前缀匹配的 `writeRules`。获准写入的目录可设为 `auto_commit`，全局常驻页仍须审批。

主人在已登录的控制台会话中，通过 `PATCH /api/wiki/vaults/:id` 更新写策略。例如，以下配置仅允许 `playbooks/drafts/` 自动提交。需要撤销时，向同一仓库的 `POST /api/wiki/vaults/:id/revert` 提交 `{"commit":"完整提交号"}`，Git 历史会追加一条反向提交。

```json
{"defaultWritePolicy":"propose","writeRules":[{"prefix":"playbooks/drafts/","policy":"auto_commit"}]}
```

绑定远端时，空仓库接收本地分支。远端领先时本地快进，本地领先时绑定会保留待推送的提交。如果两边各有独立提交，绑定会报告分叉。请在保留两边历史的情况下手动合并，或选择空仓库后重试。

- **乐观锁（CAS）**：校验目标页的内容摘要及修订号。新建时检查路径空闲。另一页先提交不影响当前页，同页已更新时需要重读。修改已有页时，未提供读取时的提交号、内容摘要或修订号会转为待审批。
- **人类锁定区硬保护**：任何位于 `## My Notes` 章节或 `<!-- tycho:human-locked --> ... <!-- /tycho:human-locked -->` 标记内的手写内容禁止被自动化提案修改或删除。
- **凭据拦截**：自动拦截私钥头、Bearer/API Token 等疑似敏感字符串，拒绝写入 Wiki。

---

## 三、L3 跨项目只读引用与任务交付契约

当多项目需要共享定版事实，或单项目内多个任务存在严格上下游依赖时，使用 **项目 › 协作** 能力：

- **跨项目只读引用（`cross_project_ref`）**：显式引用另一项目的定版知识或规范，派发时冻结 `(pinned_version, content_sha256, frozen_bytes)` 单跳写入 `brief.md`（绝不递归展开）。随时撤销即可阻断后续派发，同时完整保留历史轮次的审计快照。
- **项目内任务交付契约（`task_contract`）**：在生产者任务与消费者任务间声明具名产物路径与单调版本号；支持绑定版本的结构化澄清，内置合并唤醒防雪崩保护（Coalescing Wakeup Guard），避免高频更新触发连续空跑。

---

## 四、技能正本与多节点自动镜像（Skills）

Tycho 原生支持标准的 **`<技能名>/SKILL.md`** 目录格式（完整携带 `scripts/`、`references/` 等子目录），只需在主机维护一份正本：

1. 将技能放入主机 `<TYCHO_DATA>/skills/<技能名>/SKILL.md`（支持普通目录、Linux/macOS 符号链接或 Windows Directory Junction）：
   ```bash
   # Linux / macOS
   ln -s "$HOME/.agents/skills/my-skill" "$HOME/.tycho/host/skills/my-skill"
   ```
   ```powershell
   # Windows (PowerShell)
   New-Item -ItemType Junction -Path "$HOME/.tycho/host/skills/my-skill" -Target "$HOME/.agents/skills/my-skill"
   ```
2. 打开控制台 **「知识」** 页查看自动扫描出的技能，配置 **启用状态、加载方式、项目范围** 与 **允许同步的机器（`machine_ids`）**。
3. **跨机增量镜像**：主机通过已鉴权的节点通道，将授权给各节点的技能包增量同步到节点本地缓存并自动联接到该机各原生执行器目录，绝不覆盖节点原有的非托管技能目录。

---

## 五、内置零配置 MCP、Streamable HTTP 与外部 CLI 接入

### 1. 执行轮次零配置内置 MCP（开箱即用）

由 Tycho 派发给 **Claude Code** 与 **Codex** 的每一轮任务，节点都会**自动挂载**一个本轮专属的 `tycho-knowledge` MCP，无需在执行机器上手动配置：

- **严格按轮次签发与回收**：主机仅为当前项目签发短期受限令牌，节点将其写入 `0o600` 临时文件并通过 `TYCHO_KNOWLEDGE_TOKEN_FILE` 传给 MCP 进程（令牌不出现在命令行参数，也不污染 `~/.codex/config.toml` 或用户全局配置）；轮次结束立即销毁并吊销。
- **Claude Code**：通过 `--mcp-config <temp.json>` 注入本轮专属配置。
- **Codex**：通过 `-c mcp_servers.tycho_knowledge...` 运行时覆盖注入。

### 2. Knowledge MCP 工具集

无论是内置每轮 MCP 还是外部 CLI 会话，都通过下表中的受限工具访问知识与授权 Wiki（绝不暴露原始任务或聊天记录）：

| 工具名 | 用途 | 所需权限 |
| --- | --- | --- |
| `get_working_context` | 获取目标项目当前生效的 L1 规则目录与已授权 Wiki 列表 | 只读（`read`） |
| `search_library` | 使用原生 FTS5 混合检索 L1 规则与当前项目可见的 Wiki 页面 | 只读（`read`） |
| `read_library` | 按条目 ID 或 `wiki:<vault_id>/<path>` 读取冻结版本正文 | 只读（`read`） |
| `propose_learning` | 提交一条新的 L1 规则或技能修订提议（经规则过滤与把关后生效） | 提议（`propose`） |
| `propose_wiki_update` | 以页面的读取版本提交修订，按仓库策略返回待审批或已提交 | 提议（`propose`） |

### 3. 为 Tycho 之外的 CLI 会话接入（Streamable HTTP / Stdio）

如果你在终端直接启动 `Claude Code`、`Codex`、`Gemini (agy)` 或 `dsh`，可通过 **Streamable HTTP MCP** 或本地 **Stdio MCP** 共享同一套知识与领域 Wiki：

| 需要填写的值 | 从哪里获取 | 填到哪里 |
| --- | --- | --- |
| 知识访问令牌（`TYCHO_KNOWLEDGE_TOKEN`） | 控制台 **「知识 › 接入」** 点击签发新客户端（支持零停机轮换与调用次数统计） | 外部 CLI 环境变量或 `Authorization: Bearer` / `X-Tycho-Knowledge-Token` 请求头 |
| Streamable HTTP 入口（本机主机） | `http://127.0.0.1:<port>/api/knowledge/mcp/stream`（仅限回环地址） | 支持 Streamable HTTP MCP 的客户端配置 |
| Streamable HTTP 入口（远程节点） | `https://<your-tycho-host>/api/node/knowledge/mcp/stream`（随已接入节点通道鉴权） | 远程节点上使用节点凭据 + `X-Tycho-Knowledge-Token` 调用 |
| Stdio 桥接命令 | 主机本机用 `tycho knowledge-mcp`；已接入的远程节点追加 `--node` | Claude Code / Codex 的 MCP Server 配置 |

**Claude Code（Stdio 示例，Linux / macOS）：**

```bash
claude mcp add tycho-knowledge --scope user -e TYCHO_KNOWLEDGE_TOKEN=<你的令牌> -- tycho knowledge-mcp
# 远程节点机器：
claude mcp add tycho-knowledge --scope user -e TYCHO_KNOWLEDGE_TOKEN=<你的令牌> -- tycho knowledge-mcp --node
```

**Codex（`~/.codex/config.toml`）：**

```toml
[mcp_servers.tycho-knowledge]
command = "tycho"
args = ["knowledge-mcp"]   # 远程节点改为 ["knowledge-mcp", "--node"]
env = { TYCHO_KNOWLEDGE_TOKEN = "<你的令牌>" }
```

> **Windows 提示**：Windows 上的 `tycho` 为 `.cmd` 启动器，手动配置 Stdio MCP 时需经 `cmd /c` 启动，例如 `command = "cmd"`、`args = ["/c", "tycho", "knowledge-mcp"]`。

**成功标志**：在外部会话中调用 `get_working_context` 或 `search_library`，能返回目标项目的 L1 规则修订号与已授权领域 Wiki 的冻结提交。
