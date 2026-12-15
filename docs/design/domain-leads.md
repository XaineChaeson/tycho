# 项目内分管负责人（Domain Leads）与全域配置化终态设计

读者：主人和实现者。状态：**已确认**（2026-11-30 主人审阅确认，基于 `v0.2.41` / 账本 `v55` 基线）。本稿为终态设计依据，按 §9 分阶段落地实现。

---

## 1. 背景与核心设计结论

### 1.1 要解决的三重张力

随着项目复杂度提升，现行「1 个项目 = 1 个项目负责人上下文 → 1 级叶子 Worker」模型在真实生产中暴露出三重结构性张力：

1. **单一人类入口 vs. 上下文腐化（Context Rot）**：
   - 主人希望把同一大类工作交给**一个入口**（避免拆成十几个碎项目，把路由和心智切换税转嫁给人类）；
   - 但实测生产账本中，单个综合项目同时承接「高频生产告警 Webhook、门户前后端开发、集群运维优化、研究排查」四条异构工作流时，项目负责人平均上下文达 **553K tokens**、峰值 **2.39M tokens**，55% 的上下文关闭系因超长被迫截断重建。这与 Chroma Research (2025)《Context Rot》的实证一致：同域高相似度干扰项会在远低于窗口上限时显著拉低推理准确率。
2. **多阶段物理拓扑差异 vs. 僵化展开深度**：
   - 家庭轻量项目或单仓开发天然适合 **1 级直派**（`Host → Worker`），Google/MIT (`arXiv:2512.08296`) 实证表明简单/串行任务强行加中间层反而拉低成功率；
   - 办公研发场景天然是三阶段链路（`云端 Host → 公司内网 Win/Linux 网关 → 研究集群`），需要贴近内网环境的**二级分管负责人**来承载长期领域上下文并编排集群任务，但家庭场景又存在机器随时关机休眠的现实。
3. **常驻连续性 vs. 生命周期退役**：
   - 临时按单派生协调者会导致同一技术方向在演进中被重复创建、跨需求失忆；
   - 永久常驻而缺乏休眠与退役机制，又会积累僵尸分管、污染总控分诊表。

### 1.2 六条终态架构结论

1. **账本权威永远唯一在 Host**：身份、对话、任务、决策和配置在归属服务的 `ledger.db` 维护单一事实源；知识正文由 Host 的 Git Wiki 维护。机器节点不持有分账本。
2. **弹性深度（0~N 个常驻「分管负责人」），严格封顶 2 级**：项目内可按需声明 `0~N` 个分管负责人。配 0 个时 100% 退化为现行 1 级架构（对 `Home` 等轻量项目零侵入、零开销）；配 N 个时自然展开为 `项目负责人 → 分管负责人 → 叶子 Worker`，协议层硬禁止分管再派子分管。
3. **主人按需创建分管**。分管身份和原生会话分别管理。主人在项目页建立分管，默认 14 天无活动后自动休眠。
4. **控制面权威与运行时放置（Placement）解耦**：每个分管负责人可独立配置运行位置 `host`（默认，24/7 在线）或 `machine`（指定内网机器或机器池，经现有 `tycho node` 反向 HTTPS 通道运行、零入站端口），并配置离线策略（`queue` / `fallback_host`）。修改代码或机器由分管派发 Worker 线程。
5. **分管负责人拥有领域自治权，且严禁点对点网状互调**：分管负责人可自主调用 3 档 `ask_user`（`advisory` / `default_timeout` / `blocking`）与 `answer_approval`，结论统一汇入 Master-Detail 决策看板供主人复核或随时改选；跨方向协作统一经项目负责人中心化协调，压制去中心化协作的错误放大。
6. **全域参数配置化但不侵入客户端 UI**：所有业务行为与策略参数统一收归 [settings.ts](../../service/settings.ts) 单一事实源（消除代码散落魔数），并引入 `standard / advanced / internal` 三级可见性——底层工程与策略调优参数标记为 `internal`，仅经 CLI/部署配置覆写，绝不把复杂参数倾倒进控制台设置页。

---

## 2. 概念模型与职责边界

### 2.1 三层角色分工（与现行概念自然衔接）

| 角色 | 命名 | 数量与生命周期 | 职责边界 |
| :--- | :--- | :--- | :--- |
| **顶层入口** | **项目负责人**（对话简称「负责人」） | 每项目唯一，随项目存续 | 主人的单一前台入口：理解泛需求、简单任务 1 级直派、命中专业条线时分诊给对应分管负责人、跨方向统筹对齐、面向主人的全局状态汇总。 |
| **二级分管** | **分管负责人**（频道/徽章直显具体名片，如 `门户开发`、`告警值守`） | 每项目可选 `0~N` 个；项目级常驻，具备 `active / dormant / retired` 完整生命周期 | 独占一条技术/业务方向的纯净上下文；可就近放置在内网机直读环境；在领域内自主决策、拆解并跟进叶子 Worker；仅向项目负责人交回结构化短回执。 |
| **叶子执行** | **Worker** | 每项任务按修订运行、按交付结算 | 在选定机器和算力池内，用原生 Harness 完成同机流程；需要独立复核时由 Host 绑定产物并另选执行器。 |

### 2.2 同一架构兼容不同场景（零硬编码）

```mermaid
flowchart TD
  subgraph HOME["场景 A：Home / 单仓项目（配置 0 个分管负责人 → 自动保持纯 1 级）"]
    U1["主人"] --> R1["Home 项目负责人（Host）"]
    R1 --> W1["叶子 Worker（implement / analyse / verify）"]
  end

  subgraph WORK["场景 B：研究平台 / 三阶段异构项目（单一入口 + 弹性 2 级分管负责人）"]
    U2["主人"] --> R2["研究平台 · 项目负责人（Host 薄前台）"]
    WH["生产告警 Webhook / 触发器"] -. "确定性直达（不经过总控）" .-> L1

    R2 -- "分诊 / 压缩回执" --> L1["分管：告警值守（placement: machine 池）"]
    R2 -- "分诊 / 压缩回执" --> L2["分管：门户开发（placement: machine）"]
    R2 -- "分诊 / 压缩回执" --> L3["分管：集群研究（placement: machine / local: configurable）"]
    R2 -- "简单单点直派（1 级）" --> W0["一次性叶子 Worker"]

    L1 --> C1["集群只读排障 Worker"]
    L2 --> C2["开发 Worker + 独立 Review"]
    L3 --> C3["Win cluster-controller → 研究集群实例"]
  end
```

---

## 3. 账本数据模型（目标 Schema `v55 → v56`）

沿用 [db.ts](../../service/db.ts) 的增量迁移规范，所有扩展列对 0 分管项目均为 `NULL`，保证 100% 向后兼容。

### 3.1 新增表 `project_lead`（分管负责人）

```sql
CREATE TABLE IF NOT EXISTS project_lead (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  -- 简短职责边界（管什么、不管什么），供项目负责人分诊与防重复创建判断
  charter TEXT NOT NULL DEFAULT '',
  -- 生命周期状态：active（活跃）| dormant（休眠）| retired（已退役只读）
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'dormant', 'retired')),
  -- 1 表示主人置顶免自动休眠
  pinned INTEGER NOT NULL DEFAULT 0,
  -- 可选覆盖全局默认休眠天数（lead.dormantAfterDays）；NULL 沿用全局配置
  dormant_after_days INTEGER,
  -- 运行放置模式：host（主机本机）| machine（指定机器或机器池）
  placement_mode TEXT NOT NULL DEFAULT 'host' CHECK (placement_mode IN ('host', 'machine')),
  -- placement_mode = 'machine' 时按优先级排列的候选 machine.uid 列表（JSON 数组）
  placement_machines_json TEXT NOT NULL DEFAULT '[]',
  -- 候选机器全部离线时的策略：queue（入队等待，默认）| fallback_host（切回主机重建上下文）
  offline_policy TEXT NOT NULL DEFAULT 'queue' CHECK (offline_policy IN ('queue', 'fallback_host')),
  -- 旧的本地访问字段仅用于历史兼容。
  -- 可选默认资源与 Wiki 页面前缀（NULL 表示继承所属项目）
  default_source_id TEXT,
  default_machine_id TEXT,
  router_account TEXT,
  router_tier TEXT CHECK (router_tier IN ('light', 'standard')),
  grants_override_json TEXT,
  wiki_prefixes_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  last_active_at TEXT NOT NULL,
  dormant_at TEXT,
  retired_at TEXT,
  retire_reason TEXT,
  UNIQUE (project_id, name)
);
CREATE INDEX IF NOT EXISTS project_lead_by_project ON project_lead(project_id, state, sort_order);
```

### 3.2 现有表的最小侵入扩展

| 表名 | 新增列 | 唯一约束 / 索引调整 | 语义说明 |
| :--- | :--- | :--- | :--- |
| `router_segment` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE` | 唯一索引 `router_segment_one_current` 改为 `(project_id, COALESCE(lead_id, '')) WHERE state = 'current'` | `lead_id IS NULL` 代表项目总负责人会话段；非空代表该分管负责人的独立会话段。 |
| `router_context` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE CASCADE`, `host_machine_uid TEXT` | 唯一索引 `router_context_one_open` 改为 `(project_id, COALESCE(lead_id, '')) WHERE state = 'open'` | `host_machine_uid` 记录该上下文实际运行在主机（`NULL`）还是某台内网节点上，换机时自动重建上下文。 |
| `message` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL` | 新增索引 `message_by_lead(project_id, lead_id, state)` | 精准区分发给项目总负责人（`NULL`）还是发给某分管负责人的消息队列，彼此并行执行、互不阻塞。 |
| `task` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL` | 新增索引 `task_by_lead(project_id, lead_id, state)` | 分管负责人创建的任务自动打上其 `lead_id`；总负责人直派的任务为 `NULL`。 |
| `approval` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL` | 索引 `approval_project_state` 足够覆盖 | 标明哪位分管负责人发起或代答的决策；主人拍板/改选/超时推进后精确唤醒对应 `lead_id`（而非错醒总负责人）。 |
| `trigger_rule` | `lead_id TEXT REFERENCES project_lead(id) ON DELETE SET NULL` | — | 允许定时/事件触发器确定性直投指定分管负责人。 |
| `inbound_source` | `lead_routes_json TEXT`（或在项目绑定上支持可选 `lead_id`） | — | 允许签名 Webhook（如生产告警播报）确定性直达 `告警值守` 分管，完全不污染总负责人上下文。 |

---

### 3.3 团队列表如何读账本

`GET /api/projects/:id/leads` 默认列出活跃和休眠分管，`include_retired=1` 加上退役分管。每次响应为总控和每位列出的分管各统计一次任务状态、最近两个运行标题、开放审批和收到的消息。任务和消息同时匹配项目与负责人，总控绑定 SQL 空值。审批优先取自身归属，缺失时从任务补齐。总控要求项目匹配且没有分管，分管按全局唯一编号匹配，保留无项目和任务的审批。HTTP 单独调整待验收、待处理和项目暂停时的消息数。分管视图逐项选取公开字段。

读取绑定、机器约束和默认来源时用 `findLeadRouting`。放置仍核项目归属。工具可见性和最终响应分别重读授权，不能沿用列表中的旧值。`effectiveProjectGrants` 在同项目使用显式覆盖（包括空数组），空值继承项目。动作策略另核项目和分管的交集，团队列表不授予执行权。

## 4. 分管负责人的完整生命周期

```mermaid
stateDiagram-v2
    [*] --> active: "演进中自发成立（advisory 报备）/ 主人显式指定 / 超限拍板"
    active --> dormant: "无活动超过 lead.dormantAfterDays（默认 14 天）且无未结案任务"
    dormant --> active: "总负责人路由新需求 / 主人直发消息 / 手动恢复"
    active --> retired: "主人主动退役或合并（或确认总负责人退役提案）"
    dormant --> retired: "主人确认清理退役"
    retired --> [*]: "只读归档（历史消息/任务永久可查）"
```

### 4.1 主人创建分管

项目从零分管起步。主人在控制台显式创建分管并设置职责与运行位置。项目有活跃分管时，项目负责人的下一轮可查询、路由、更新或提议退役分管。历史分管和决策仍可查看。

### 4.2 活跃与自动休眠（`active ↔ dormant`）

- 后台定期巡检（复用现有 `retention` 定时器，周期配置化）：检查所有 `state = 'active'`、`pinned = 0` 的分管负责人，若同时满足：
  1. `now - last_active_at > effectiveDormantDays`（优先读分管级 `dormant_after_days`，其次读全局配置 `lead.dormantAfterDays`，**默认 14 天**）；
  2. 名下无未结束任务（`state NOT IN ('done', 'abandoned')`）且无待拍板 `open` 决策卡；
  则自动转为 `dormant`，记录 `dormant_at` 与审计 `lead.dormant`。
- **`dormant` 的效果**：
  - 不再注入项目总负责人每回合的“活跃分管分诊表”，彻底消除噪音；
  - 项目页频道栏折叠进“休眠分管”次级下拉，不占主栏位；
  - 身份、配置、历史对话与知识范围完整保留：一旦总负责人查表（`list_leads(include_dormant=true)`）发现同类需求再临并路由过来，或主人手动发消息，立即原地唤醒回 `active`，零重复建设。

### 4.3 退役（`retired`）

- 退役前置校验：名下不得存在运行中或未结案任务（需先结案、放弃或显式迁回总负责人/其他分管）。
- 退役后关闭开放上下文、解绑关联触发器（明确告警提醒主人确认），历史消息、任务、决策与轨迹永久只读可查。

---

## 5. 运行放置（`host` vs. `machine`）与节点承载协议

这是同时兼顾「公司内网三阶段」与「家庭机器会休眠」的核心机制。

### 5.1 统一驱动抽象：`ScopeKey = (projectId, leadId | null)`

现有 [session-host.ts](../../service/session-host.ts) 按 `projectId` 维护单活跃驱动进程、消息串行取用与空闲退出。终态将其推广为按 `ScopeKey` 独立驱动：
- 同一项目的「项目负责人」和各个「分管负责人」拥有各自独立的消息队列与串行回合，**彼此并行运行、互不阻塞**（`告警值守` 正在查 10 分钟线上故障，丝毫不耽误 `门户开发` 和项目总负责人秒回你）。
- Host 侧 `placement = 'host'` 的分管负责人直接复用 `session-host.ts` 本机启动流程，零新增通信协议。

### 5.2 内网机器托管（`placement = 'machine'`，节点协议 `NODE_PROTOCOL = 7` 能力协商扩展）

当分管负责人配置 `placement_mode = 'machine'` 时，**账本仍在 Host，仅把执行器 CLI 回合托管到候选内网节点上运行**。节点在轮询请求中通过 `capabilities: { lead_turns: true }` 声明支持分管托管（与 `update_executor` 一致保持协议 7 零断连滚动升级；未升级节点在上线期间不会被派发分管托管回合，自动平滑自更新后即刻激活）：

```mermaid
sequenceDiagram
  participant H as "云端 Host（账本权威）"
  participant N as "内网节点 tycho node（如 Win 工作站）"
  participant C as "内网环境 / 研究集群"

  H->>H: "1. 锁取消息，生成回合级临时 MCP 令牌（绑定 projectId + leadId + turnId）"
  H->>N: "2. 经现有长轮询下发 lead_turn_start（含快照材料、会话 ref；凭据经 /api/node/lead-turns/:id/credential 单独领取）"
  N->>N: "3. 节点看管进程按当次来源和执行器契约启动 CLI（Claude/Codex/Gemini）"
  N->>C: "4. 本机零延迟直读内网代码、GitLab、集群状态与日志"
  N->>H: "5. CLI 经 tools-proxy + 受限 HTTPS 端点 /api/node/lead-tools/{list,call} 回连 Host 调编排工具"
  H->>H: "6. Host 校验令牌作用域并原子写账本，记录 router_call 因果轨迹"
  N->>H: "7. 回合结束上报最终回复、session_ref 与 token 用量；Host 立即吊销回合令牌"
```

#### 安全与故障边界（严守 Tycho 九条底线）
1. **无入站端口**：沿用 [nodes.md](nodes.md) 反转连接模型，内网机无需暴露任何端口；CLI 经 `tools-proxy` 带着回合级临时令牌直连 Host 已有网关路径 `/api/node/lead-tools/{list,call}`，凭据仅通过 `POST /api/node/lead-turns/:id/credential` 单独交付，绝不出现在 `NodeCommand` 载荷中。
2. **令牌强作用域与瞬时性**：令牌仅存 Host 内存、按 SHA-256 哈希索引，绑定 `(projectId, leadId, messageId, contextId, turnId)`，有效期与单回合一致。回合结算或被打断时立即吊销，节点失联或服务降级时暂停认证。重连且原回合仍活跃时，沿用原令牌。服务端在读请求体前从令牌推导 `(projectId, leadId)`。
3. **本机回合与外部来件**。受信任分管按业务授权使用 Tycho 工具，可以直接回答或写项目文件。改代码和改机器派有回执的线程。原生工具服从运行机器的实际权限。外部来件在启动前按来源和隔离证据分流。详见[项目会话](project-sessions.md#负责人可以直接做什么)。
4. **机器池高可用与离线降级（`offline_policy`）**：
   - `placement_machines_json` 支持填多台机器按优先级构成**内网机器池**（如 `[Win工作站, 内网Linux]`）：首选机器在线且已续接 `session_ref` 时优先留守原机（保 Prompt Cache 热度）；若原机离线而池内备机在线，自动切到备机并从 Host 账本重建上下文。
   - 池内机器全部离线时：
     - `offline_policy = 'queue'`（默认，强内网依赖）：消息安稳停在 Host 账本 `received` 状态，控制台与总负责人明确提示“所在机器离线，上线自动续接”，所有历史与决策看板照常可查可操作。
     - `offline_policy = 'fallback_host'`（可选，适合家庭场景）：自动切回 Host 本机从账本重建上下文继续对话、规划与排队派发，等家庭机器恢复在线后再切回。
5. **启动命令确定未送达。** `lead_turn_start` 发送前遇到 `NodeAway`，或命令仍在主机队列里超时（`phase = queued`），返回 `notDelivered: true`。主机保留已打开的上下文及 `session_ref`，将原消息放回 `received`，暂停取该分管的后续消息。重试次数和时间仅由分管驱动在内存中保存。服务重新启动后，账本中的消息仍可取用。机器连回或主人点击局部重试时，驱动可以提前处理队首消息。
6. **启动命令可能已送达。** 状态查询超时、节点断联或答 `missing` 时，主机保留活动登记、消息及回合授权，对同一机器上的同一 `turn_id` 退避续查。此期间控制台显示“托管回合状态核实中”。可信状态恢复后按原回合推进。显式中断、总回合时限或连续无法核实超过 `run.lostGraceMs` 时，尝试停止原回合并结算。结果仍未知的消息标记为 `unverified`，禁止自动重投。已提交的 `router_call` 与任务保持可追溯。

   **停止与退出分开核实。** 总控和分管共用 `lead_turn_stop`。控制台的 `message.interrupt` 与停止意图同事务提交，其他提前中断也在发命令前落盘。账本 v71 沿用 Host 本地 `setting` 表，每个 `lead_stop.<turn_id>` 仅保存机器名、登记 UID 和回合启动时确定的绝对截止时间。立即收回旧工具授权和凭据领取权。单次停止请求最多等 2 秒，前台核实最多 10 秒，均受原期限和命令时限约束。节点 v7 的停止回执只确认命令送达，`missing` 仍需重试。仅原回合的中断状态带有 `exit_observed: true` 与退出码字段（信号退出可为空）才确认中断。没有退出证据的旧节点、未报告结果就退出或自身超时（`result_unknown`）均按待核实处理。

   主机重启从账本恢复待送达项，原机器轮询时按回合补发，出队和重投都复查登记和期限。确认送达、核实退出或到期即删除，断线不延长时限。原回合自然超时仍只尝试一次停止。补发不占活动回合，不恢复授权、不重发原消息、不改写已结算结果。回退到旧主机程序前应等在途停止确认或到期，旧程序忽略这些键。
7. **分管状态与局部重试。** `GET /api/status` 的 `router.projects[]` 以项目和分管编号确定作用域。`error` 表示需要干预的停摆。`remote_notice` 单独报告离线（`offline`）、等待重试（`retrying`）或上次远程回合失败（`failed`）。等待重试时可见次数和下次重试时间。分管的 `offline_reason` 按候选节点当前的连接与托管能力计算。主人可通过 `POST /api/projects/:id/leads/:leadId/retry` 清除该分管的提示和等待时间，立即检查其队列。已标记待核实的消息保持原状态。
8. **状态查询、用量与诊断**：节点从内存回答 `lead_turn_status`，过期执行器目录在后台节流清理。终态状态除最终回复、`session_ref` 与上下文大小外，还带上这一回合的 `usage`（可选字段，与 Worker 同一种形状；0.2.64 的老客户端不带，主机按“没报”处理，不报错也不编造），中断或超时时带上已经累计的部分；失败时还带上执行器自己给的 `error_kind`（`transient_network` 或 `request_rejected`，同为可选字段，老节点不带就不带），主机按它决定坏会话作废与本机同样的重试。硬额度终态另带可选布尔字段 `quota_tool_activity`，仅明确为 false 才允许在 Host 再核对工具受理和账本提交后接续。主机在结算这个回合时把用量记在那个分管的上下文上，同一个 `turn_id` 只记一次（状态反复查、断线重连或结算重放都不重复计）。主机和节点按 `command_id`、`turn_id` 记录投递和回报阶段，迟到回报记录 `accepted:false`。口径见[用量与额度](usage.md#2-记在哪)。

### 5.3 统一放置模型（v70）

**一个模型，不分双模式。** 账本 v70 给 `project` 补齐了 `project_lead` 自 v55 就有的四列，于是「项目总控」和「分管负责人」用完全同一组词、同一组默认值、同一套校验：

| 字段 | 取值 | 默认 | 含义 |
| :--- | :--- | :--- | :--- |
| `placement_mode` | `host` / `machine` | `host` | 这一轮在主机进程里跑，还是经出站反向通道下沉到指定机器 |
| `placement_machines_json` | `machine.uid` 列表 | `[]` | `machine` 时的候选机器，按优先级；只用常驻机器，池节点与临时节点被拒绝 |
| `offline_policy` | `queue` / `fallback_host` | `queue` | 候选机器全离线时：留在账本等上线，或先回主机继续 |
| `local_access` | `readonly` / `controller` | `readonly` | 只能编排，还是主人已授权直接在该机器的工作目录改文件、跑命令 |

词表、默认值、校验与「这一轮到底用哪个值」只有一处：`service/agent-placement.ts`（`placementOf` 读一行、`localAccessForTurn` 读一轮）。两个写入者 —— `service/agent-placement.ts` 的 `setProjectPlacement`（项目总控）与 `service/leads.ts`（分管）—— 调同一个校验，所以同一个词不会在两处得到两个答案。没有 `work_mode` 之类的第二个开关，也没有隐藏分管：`leadId === null` 就是项目总控自己的作用域。

`resolveRouterTarget` 根据作用域显式账号、继承链、在线候选机和代码来源决定运行位置、身份及目录。项目总控和分管显式指定的机器登录只在原机使用。继承账号需要替换时，控制台和本轮上下文保存配置身份、实际身份与原因。托管机优先使用其上的默认来源目录，否则取该机的第一个项目目录，再否则使用空目录。

**总控与分管共用同一条反向通道。** `service/remote-lead-turns.ts` 的 `shouldHandle(projectId, leadId)` 对 `leadId === null` 读 `project` 行、对分管读 `project_lead` 行，之后的路由、`queue` / `fallback_host`、机器侧 folder cwd、事件流、插话、取消与结算完全一致。`node/lead-turn.ts` 亦然：`NodeLeadTurnStart.lead_id` 可以是 `null`，`lead_id` 只用来在节点日志与令牌作用域里区分是谁的回合。

只有所有候选机器都确认离线，才会按离线策略切回主机。机器在线却不支持负责人回合或所需权限时，消息会排队。请升级节点，或改选项目允许的机器。固定的本机登录只能在原机使用。 对缺少登记、项目授权或连接报告的候选，保留等待原因。准备登录和上下文后、领取消息前复核放置和登录授权。节点领取凭据时再次核对本轮目标和权限，撤权后旧命令不能取得新凭据。

**本机执行权是主人的授权，不是智能体的开关。** `local_access = 'controller'`：在 `controller` 时，节点能力 `capabilities.controller_turns: true` 是硬前提 —— 目标节点没声明它，这一轮就 Fail-Closed 在账本里排队等待（附明确原因），绝不静默降级为只读，也绝不改跑到主人没点名的机器上。本机执行权在提示词与节点 `--disallowedTools` 两侧对称落实：`readonly` 维持既有只读编排约束零放松，`controller` 去掉自相矛盾的「改代码改机器统一派发」约束并写清授权边界，Tycho 编排工具一个不少。

**外部入站永远强降级。** `localAccessForTurn` 是唯一的判定处：来源为 `external` 的回合一律 `readonly`，无论项目或分管配置了什么。它不靠各调用点自觉 —— 与既有的权限域（`privilege_domain`）规则叠加，外部来件的上下文本来就另建，于是外部回合既不会继承带 `controller` 的上下文，也不会拿到带 `controller` 的启动参数。

**提案与回滚。** 配置注册表的 `agent.placement.set` 同时覆盖项目总控（不带 `lead_id`）与分管（带 `lead_id`）；无论 `readonly` 还是 `controller` 一律为 L2 `approve_diff`（`riskLevel: 'L2'`、`allowAgentAutoApply: false`，运行时 `canAutoApply` 恒假，永不自动生效），涉及 `controller` 时 Diff 用人类可读名写明「允许直接在本机修改文件与执行命令」，未批准前账本保持原放置，生效后可一键回滚到提案前的整份放置。外部来件在注册表层就被拒绝（`EXTERNAL_READ_ONLY`），分管也不能替自己提权（`allowLead: false`）。

---

## 6. 作用域隔离、自治权与上下文瘦身协议

### 6.1 工具作用域矩阵（硬结构锁死 2 级上限）

| 能力域 | 项目负责人（总控） | 分管负责人 | 结构性约束 |
| :--- | :---: | :---: | :--- |
| 查看/分诊分管 (`list_leads`, `route_to_lead`) | ✅ | ❌ | **物理锁死 2 级上限**，分管无法创建或路由下级分管 |
| 创建与退役分管 | 主人在项目页创建；总控可用 `propose_lead_retire` 提议退役 | ❌ | 退役需拍板 |
| 派发与管理叶子任务 (`create_task` / `continue_task` / `conclude_thread` 等) | ✅（本项目全范围） | ✅（仅限自身 `lead_id` 名下） | 写操作自动打 `lead_id`，不可越界改其他分管任务 |
| 独立决策自治 (`ask_user` 三档 + `answer_approval`) | ✅ | ✅（本方向 Worker 提问） | 统一进决策看板；审阅二次打回升级仍硬锁仅限主人 |
| 动作策略（合入与发布） | 按项目 `grants` | 与项目动作授权取交集（`effectiveActionGrants`），`internal` 回合再与冻结事件约束取交集 | 分管级只能收窄不能越过项目授权，例如 `告警值守` 可关闭 `release` |
| 分管暂停与代次 (`paused_at` / `pause_epoch`) | 项目暂停覆盖全部分管 | `setLeadPaused` 在同事务写入 `paused_at` 并单调递增 `pause_epoch` | 已暂停分管自动从取活、插话与派发排除，旧暂停代次令牌在 `createRun` / `rehostRun` / `Runner.launch` 前失效 |
| 权限域隔离与插话 | 同权限域内可插话 | 整批来源按 `external > owner > internal` 合并，跨权限域插话拒绝并另建隔离上下文 | 避免外部来件污染主人或内部活跃上下文 |
| Wiki 与文件读写 (`list_wiki` / `search_wiki` / `read_wiki` / `write_wiki`) | 全项目范围 | 与本项目同一个 Wiki 授权；`wiki_prefixes_json` 的路径前缀只把这些页面排在前面，不缩小可读范围 | 让本方向的页面先排、先占预算，避免无关条线撑爆上下文 |
| 跨分管直接互发消息 | ❌（由总控统筹） | ❌（严格禁止） | 防止无中心化网状互调引发 `17.2×` 错误放大；跨线依赖经总控协调 |

总控可用 `list_leads` 读取 `update_lead` 可编辑的字段。列表复用账本的分管视图，未配置的默认来源、机器、算力池和休眠天数均为 `null`，空 Wiki 前缀为 `[]`。

### 6.2 全链路回执压缩协议（根治 Context Rot）

无论是否启用分管负责人，在全链路引入统一的**上下文瘦身硬边界**：
1. **Worker → 上游（分管或总控）**：Run 结算唤醒上游的内部消息，仅携带结构化短回执（状态、交付物清单/PR 链接、截断至 `context.receiptSummaryMaxChars` 的核心结论 + `report_ref` 指针），长篇报告一律留在 `run_report` / `project_file`，上游按需调用 `get_run_report` 读取。
2. **分管 → 项目总负责人**：
   - 分管内部的中间多轮执行、返工与排查**静默记账，不逐轮唤醒总控**；
   - 仅当分管完成由总控委派的里程碑、或显式上抛跨方向阻塞时，向总控投递 1 条结构化压缩回执（受 `context.leadSummaryMaxChars` 约束）。
3. **项目总负责人恢复材料聚合**：启用分管负责人后，[router-material.ts](../../service/router-material.ts) 对项目总负责人不再展开所有分管名下的逐条任务明细，而是按分管输出**每人 1 条聚合摘要**（进行中数、待拍板数、最近交付标题），明细由总控按需查工具获取。

---

## 7. 全域参数配置化架构（零硬编码 + 零 UI 膨胀）

按你确立的工程铁律：**代码中不散落硬编码业务/策略参数，统一收归配置表单一事实源；同时严格区分“代码可配置化”与“前端设置页暴露”，绝不把复杂底层参数倾入客户端。**

### 7.1 `service/settings.ts` 三级可见性分级

在现有 [settings.ts](../../service/settings.ts) 的 `Definition` 中新增 `visibility` 字段（替代零散的 `advanced?: boolean`）：

| 可见性级别 | 目标读者 | 控制台设置页 | 读写与覆写入口 | 适用参数类型 |
| :--- | :--- | :--- | :--- | :--- |
| **`standard`**（默认） | 日常主人 | 主视图直接展示 | 控制台 / API / CLI | 语言、负责人账号与档位、企微/微信、备份、通知开关等高频配置 |
| **`advanced`** | 进阶调优主人 | 折叠在「高级设置」区 | 控制台（折叠）/ API / CLI | 少数具直观业务含义的调优项（如分管休眠天数 `14d`、线程暖窗口 `36h`、决策默认超时 `30m`） |
| **`internal`**（**新增**） | 运维 / 开发者 | **完全不渲染到前端任何页面** | `tycho config get/set/list/reset` CLI、运维 API `PUT /api/settings/:key` | 轮询间隔、批处理条数、重试退避、摘要截断字节、恢复材料预算、各类 TTL 等全部策略常数 |

**覆写继承链（单一事实源，优先级从低到高）**：
`SETTINGS[key].default`（代码注册表唯一声明） → 账本 `tunables`（全局覆写） → 项目级覆写（仅显式支持的项） → 分管负责人级覆写（仅显式支持的项，如 `dormant_after_days`）。

**唯一允许留在业务代码里的常数**：密码学与协议格式硬不变量（如 `SECRET_BYTES = 32`、`SCHEMA_VERSION`、`NODE_PROTOCOL`、`RANDOM_BITS = 80n`）及物理防 OOM 顶棚，且集中注释标注原因。

### 7.2 现有代码硬编码策略参数扫描清单（Phase 0 首批收口目标）

经对 `service/`、`runner/`、`shared/` 全量扫描，以下散落业务/策略魔数将首批统一收编至 [settings.ts](../../service/settings.ts)：

| 现行位置 | 现行硬编码常量与值 | 目标配置键 | 建议可见性 |
| :--- | :--- | :--- | :--- |
| [ledger.ts](../../service/ledger.ts#L312) | `WARM_THREAD_TTL_MS = 36h` | `thread.warmTtlHours` (默认 `36`) | `advanced` |
| [ledger.ts](../../service/ledger.ts#L783-L785) | `DEFAULT_AUTO_PROCEED_MINUTES = 30` (`min 5, max 720`) | `decision.defaultTimeoutMinutes` (默认 `30`) | `advanced` |
| 新增（分管生命周期） | 默认休眠天数 `14d` | `lead.dormantAfterDays` (默认 `14`) | `advanced` / `internal` |
| 新增（上下文瘦身） | 回执/分管摘要截断上限 | `context.receiptSummaryMaxChars` / `context.leadSummaryMaxChars` | `internal` |
| [router-material.ts](../../service/router-material.ts#L17-L95) | `OPEN_REQUESTS_PAGE = 50`, `POINTER_ROOM = 1200`, `recentResumable = 8` | `router.openRequestsPage`, `router.materialRecentResumableLimit` | `internal` |
| [messages.ts](../../service/messages.ts#L238) | `INTERNAL_PER_TURN_MAX = 10` | `router.internalEventsPerTurnMax` | `internal` |
| [session-host.ts](../../service/session-host.ts#L66-L75) | `CONTROL_TIMEOUT_MS = 10s`, `TOOL_DRAIN_MS = 10s`, `STOP_GRACE_MS = 3s` | `router.controlTimeoutMs`, `router.toolDrainMs`, `router.stopGraceMs` | `internal` |
| [wiki-brief.ts](../../service/wiki-brief.ts)（[wiki-limits.ts](../../service/wiki-limits.ts#L13-L19) 从设置项换算字节） | 每轮 brief / 快照 / 单页正文预算 | `wiki.briefLimitKb`、`wiki.snapshotLimitKb`、`wiki.entryLimitKb` | `advanced` |
| [router-material.ts](../../service/router-material.ts#L23) | `DEFAULT_CATALOG_TRIGGER_CHARS = 120` | `wiki.catalogTriggerMaxChars` (默认 `120`) | `internal` |
| [accept.ts](../../service/accept.ts#L50-L54) | `EPHEMERAL_PROJECT_FILE_TTL_MS = 7d`, `REVIEW_TOTAL_LIMIT = 512KiB`, `REVIEW_FILE_COUNT = 64` | `retention.ephemeralFileDays`, `review.maxTotalKb`, `review.maxFiles` | `internal` |
| [dispatcher.ts](../../service/dispatcher.ts#L35-L42) | `TASK_PROJECT_FILES_LIMIT = 20`, `TASK_PROJECT_FILES_BYTES_LIMIT = 10MiB`, `RETIRE_AGAIN_MS = 60s` | `dispatch.maxProjectFiles`, `dispatch.maxProjectFilesMb`, `node.retireRetryMs` | `internal` |
| [ledger.ts](../../service/ledger.ts#L184) | `IM_GROUP_CONTEXT_RING_MAX = 200` | `im.groupContextRingMax` | `internal` |
| [executor-updates.ts](../../service/executor-updates.ts#L30-L35) | `UPSTREAM_TTL_MS = 6h`, `AUTO_SCHEDULER_TICK_MS = 15m`, `UPDATE_NODE_TIMEOUT_MS = 300s` | `updates.upstreamTtlHours`, `updates.schedulerTickMinutes`, `updates.nodeTimeoutMs` | `internal` |
| [main.ts](../../service/main.ts#L119-L133) | `STOP_WAIT_MS = 20s`, `DEGRADED_RECOVERY_MS = 30s`, `PUSH_INTERVAL_MS = 60s`, `DUE_INTERVAL_MS = 5s`, `RETENTION_INTERVAL_MS = 1h` | `service.stopWaitMs`, `service.degradedRecoveryMs`, `service.pushTickMs`, `service.dueTickMs`, `service.retentionTickMs` | `internal` |
| [run-knowledge-auth.ts](../../service/run-knowledge-auth.ts#L26-L27) | `DEFAULT_TTL_MS = 4h`, `GRACE_MS = 15m` | `auth.ephemeralTokenTtlMs`, `auth.ephemeralTokenGraceMs` | `internal` |
| [shared/labels.ts](../../shared/labels.ts) | `RECENT_ENDED = 8` | `work.recentEndedPreviewLimit` (历史列表分页窗口，仅后端/API 分页用) | `internal` |

同时提供配套 CLI 命令（写入同一 `ledger.db` 的 `tunables`）：
- `tycho config list [--internal]`：查看配置项、生效值、默认值与来源；
- `tycho config set <key> <value>` / `tycho config reset <key>`：严格按 `SETTINGS` 定义校验类型与范围，立刻生效并记审计。

---

## 8. 控制台与消息通道交互设计

严格遵循「扫描密度与详情深度分离」与「对简单项目零侵入」原则：

1. **0 分管项目（如 `Home`、`tycho`）**：
   - 控制台界面与当前完全一致，不渲染分管切换条，仅在「项目设置」里提供一个轻量的「分管负责人」管理区（空态折叠）。
2. **启用分管的项目（如 `研究平台`）**：
   - **左侧项目导航**：依然只有 **1 个项目条目**，不膨胀侧栏。
   - **项目页顶部频道条**：在对话区上方渲染紧凑的一行频道切换：`总负责人 | 告警值守 | 门户开发 | 集群研究`（各自带待拍板/未读角标；`dormant` 分管折叠在末尾下拉菜单，点击即可查看历史或一键唤醒）。
   - **右侧项目工作台**：切换频道时，右侧线程栏自动聚焦对应分管的线程（在总负责人视角下可看全局聚合或按分管分组）。
   - **决策看板（Master-Detail）**：左侧索引行在项目标签旁直接显示分管名（如 `研究平台 · 门户开发`），支持按分管筛选；一键「确认无误」或「修改结论」精确唤醒该分管。
   - **企微 / 微信通道**：直接发消息默认仍进该项目总负责人自动分诊（主人无需记忆分管名）；点击由某分管发出的审批/成果卡片时，回复精准路由回该分管。

---

## 9. 分阶段实施与验收计划

按「先止血打底 → 再建 Host 分管闭环 → 最后打通内网节点托管」三阶段推进，每阶段独立可发版、独立可验收、零半成品：

### Phase 0：全域参数配置化 + 上下文回执瘦身（预计 1 个版本）
- **交付**：
  1. [settings.ts](../../service/settings.ts) 支持 `visibility: 'standard' | 'advanced' | 'internal'`，前端 `/api/settings` 过滤掉 `internal` 项（运维查询带 `?include_internal=1`），新增 `tycho config list/get/set/reset` CLI；
  2. 完成 §7.2 清单中全部散落业务/策略常数的收归与校验；
  3. 落地全链路 Worker → Router 结构化回执压缩（受 `context.receiptSummaryMaxChars` 控制），立刻压降线上负责人上下文膨胀。
- **验收**：控制台设置页无新增噪音；CLI 可查询/覆写/重置任意 `internal` 参数并立即生效；长报告任务结算后唤醒负责人的内部消息体积严格有界。

### Phase 1：账本 `v56` + Host 托管型「分管负责人」完整闭环（预计 1~2 个版本）
- **交付**：
  1. 账本迁移 `v55 → v56`（`project_lead` 表 + 现有表 nullable `lead_id` 扩展与索引升级）；
  2. 推广 `session-host.ts`、`router-material.ts`、`tools.ts` 至 `ScopeKey = (projectId, leadId)`，实现并行回合、硬锁 2 级工具作用域、`route_to_lead`、`propose_lead_retire`、分管自治决策与精确唤醒；
  3. 落地 14 天自动休眠（`lead.dormantAfterDays`）与退役状态机；
  4. 触发器与入站 Webhook 支持确定性绑定 `lead_id`；
  5. 控制台项目页分管频道条、项目设置分管管理、决策看板分管归因。
- **验收**：0 分管项目行为与 UI 零变化；多条线并行回合互不阻塞；Webhook 告警直达 `告警值守` 零污染总控；分管自主 `advisory` 决策进入看板并可一键复核/改选精确唤醒；超时未活动自动转 `dormant` 且新路由自动唤醒。

### Phase 2：节点承载协议扩展（`capabilities.lead_turns` 内网机器托管 + 离线策略）
- **交付**：
  1. 节点协议零停机向后兼容扩展（保持 `NODE_PROTOCOL = 7`，通过 poll `capabilities: { lead_turns: true }` 协商）：新增 `lead_turn_start / lead_turn_stop / lead_turn_status` 命令、`/api/node/lead-turns/:id/credential` 一次性凭据通道与受限 `/api/node/lead-tools/{list,call}` 回合令牌通道；
  2. 实现 `placement_mode = 'machine'` 机器池调度与 `offline_policy` (`queue` / `fallback_host`)；
  3. 跨机断网、回合中途崩溃（`unverified` 核实）、主备内网机切换重建上下文的端到端故障测试。
- **验收**：在云端 Host + 内网工作站节点真实链路验证 `集群研究` / `门户开发` 分管负责人内网直读、零入站端口调 Host 编排工具、断网排队/恢复续接全流程。

分管编辑器与总控共用账号、位置和[安装授权流程](native-login.md#在负责人设置中授权)。变更分管、项目、目标、账号、权限或退出表单后不续办。安装与授权不会保存分管草稿。
