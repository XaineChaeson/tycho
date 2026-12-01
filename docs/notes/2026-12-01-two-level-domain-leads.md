---
title: 为什么「分管负责人」硬封顶在 2 级，且账本绝不下沉到节点
date: 2026-12-01
versions: v0.2.42 – v0.2.43
tags: 架构演进, 多智能体调度, 分布式边界
summary: 单层扁平派发在异构重项目中把项目负责人平均上下文拉爆到 553K tokens，而无上限递归拆分又会把编排拖进「误差放大」与套娃空转。记录我们如何综合生产账本实测与 Chroma、Google/MIT、UC Berkeley、Anthropic 5 篇前沿研究证据，确立硬 2 级弹性分管架构与「账本独占云端、回合下沉内网节点」的拓扑边界。
related: docs/design/domain-leads.md, docs/guide/architecture.md
---

# 为什么「分管负责人」硬封顶在 2 级，且账本绝不下沉到节点

用 Tycho 真实跑了一段时间多方向项目后，一个绕不开的架构矛盾浮出了水面。

在我的日常工作流里，同一个大项目往往天然同时包含四五条**完全异构的工作线**：线上报警值守、内部工具与门户开发、集群调度优化、量化实验研究。而运行环境又是天然的三段式拓扑——**云端 Host 负责总控与全天候接入、内网工作站作为受控入口、后端计算集群承担实际执行**。

但原有的 Tycho 编排模型只有扁平的一级展开：**一个项目只有一个「项目负责人」，下面直接挂所有 Worker 任务**。

---

## 一、两头为难的困境：太扁平会串台，硬拆项目又逼着人来当路由器

表面上看，扁平一级展开很清爽。可一旦工作跑上规模，就会立刻撞上两堵墙：

- **留在同一个项目里**：线上告警的日志碎片、前端页面的样式细节、集群调度的参数推演，全堆进同一个项目负责人的长上下文里。上下文窗口迅速膨胀，Prompt Cache 频繁失效，负责人既要当总控又要操心每条业务线的返工细节，注意力严重串台。
- **干脆拆成五六个独立项目**：技术上上下文隔离了，但**分发与管理压力瞬间转嫁给了主人自己**。我每次想交代一件事，都要先自己判断该切进哪个项目、哪条跨方向依赖要手工传话——相当于把「项目负责人」最值钱的路由决策退化成了人工操作。

同时，另一个同样真实的约束也在拉扯架构：**我的家庭个人项目其实极简单，就是云端 Host 直连家里一台机器，根本不需要任何二级分组**。如果为了适配复杂工作场景而强行引入一套沉重的多级组织架构，简单场景反而会被拖垮。

---

## 二、调研过程：实盘账本数据与 5 篇成熟研究给出的铁证

为了不凭直觉造一个「纸面好看、实盘翻车」的多智能体架构，我们在设计前同时做了两件事：**抽查自己生产环境 `ledger.db` 的真实指标**，以及**系统调研 2024–2025 年关于长上下文退化与多智能体拓扑缩放的实证论文与工程报告**。

### 1. 生产账本实盘诊断

统计我们自己在线上跑的综合项目（同时承接高频生产告警 Webhook、门户前后端开发、集群运维优化与研究排查四条异构线）后，账本里的数据比体感更触目惊心：
- 项目负责人的单会话平均上下文达到 **553K tokens**，峰值冲到 **2.39M tokens**；
- **55%** 的负责人上下文并不是自然结束，而是因为超长被迫截断重建。

### 2. 前沿文献与工业实践的核心结论

接着我们系统梳理了 5 篇最具代表性的实证研究与工程深潜，每一篇都直接命中了我们在架构取舍上的关键分叉：

| 调研文献 / 工程报告 | 核心实验与结论 | 对 Tycho 架构的直接约束 |
| --- | --- | --- |
| **Chroma Research (2025)** *Context Rot* [1] | 评测 18 个前沿模型（GPT / Claude / Gemini 及开源权重），证明**上下文腐化（Context Rot）**在远低于标称窗口上限时便持续发生；同一事实放在 ~300 tokens 紧凑上下文中准确率远高于埋在 ~113K tokens 无关干扰中 | 证实把 4 条异构工作线塞进 553K–2.39M 的单一负责人上下文存在结构性天花板，**必须按领域隔离上下文** |
| **Google Research / DeepMind & MIT (2025)** *Towards a Science of Scaling Agent Systems* (`arXiv:2512.08296`) [2] | 严格固定工具、提示词与预算，横向对比单 Agent 与 4 种多 Agent 拓扑（Independent / Centralized / Decentralized / Hybrid）：**可拆解任务最高提升 +80.8%，但紧耦合串行规划任务反而暴跌至 −70.0%**；去中心化/独立结构存在严重的误差放大，中心化校验能显著抑制跑偏 | 证实绝不能一刀切强加层级：**简单/串行项目必须支持 0 分管退化回 1 级直派**；多条线必须走中心化统筹，**严禁分管间点对点网状互调** |
| **UC Berkeley (2025)** *Why Do Multi-Agent LLM Systems Fail?* (`arXiv:2503.13657`, MAST) [3] | 人工标注 7 个主流框架的 **1,600+ 条轨迹**（κ = 0.88），归纳 3 大类 14 种失败模式（系统设计边界模糊、跨 Agent 对齐失真与误差级联、验收与终止失控），核心结论：**仅靠改 Prompt 和角色文案无法消除架构级失败与误差放大** | 证实**2 级封顶、跨分管任务隔离与权限收窄必须做进服务端和工具层的硬性结构约束**，不能指望 Prompt 口头自律 |
| **Anthropic (2025)** *How we built our multi-agent research system* [4] | 分享生产级 Orchestrator-Workers 落地经验：由 Lead Agent 统筹拆解并派生上下文隔离的 Subagent，Subagent 专注各自子域并**只回传提炼后的结构化结论**，避免原始检索噪声淹没主上下文 | 印证「项目总负责人（薄前台）→ 领域分管负责人 → 叶子 Worker」的分层职责与**摘要回传**范式 |
| **Anthropic (2025)** *Effective context engineering for AI agents* [5] | 提出上下文工程黄金法则——寻找**最小高信号 Token 集合**，核心杠杆包括压缩（Compaction）、清理冗长工具回执（Tool-Result Clearing）、外部持久化卸载与子 Agent 上下文隔离 | 直接确立了我们的**全链路回执摘要压缩协议**：原始 `receipt_json` 完整落 SQLite，跨层唤醒只传受限摘要 + 拉取指针 |

---

## 三、关键权衡：围绕 4 个核心分叉做减法

有了上面的实盘数据与研究证据支撑，原本令人纠结的 4 个架构分叉一下子有了清晰的落地答案：

### 1. 为什么是「硬性 2 级封顶」，而不是允许无限层级树？

文献 [2][3] 共同揭示了一个反直觉事实：**每多增加一层 LLM 路由转发，指令保真度就会衰减一次、延迟与 Token 消耗就会乘数级放大，而且极易出现「小组长再建子小组长」的套娃空转与误差放大**。

按照 MAST 论文的警示 [3]，这个上限**不能只写在 Prompt 里口头劝阻**，必须变成系统级结构约束：
- **项目总负责人（`lead_id = NULL`）**：拥有 `list_leads / ensure_lead / route_to_lead / propose_lead_retire`，负责接总入口、拆方向、跨条线协调。
- **分管负责人（`lead_id = <id>`）**：在工具注册层和服务端鉴权层**结构性移除并硬拒绝**上述分管建制工具，只保留本条线任务派发、自治决策以及向总控汇报精简摘要的 `report_to_project_router`。
- **0 分管项目完全退化**：不配分管时，对话界面、工具集合、数据库行（`lead_id = NULL`）与旧版 100% 一致，家庭场景和串行简单任务零额外层级税 [2]。

### 2. 分管负责人该由主人手工建，还是由项目负责人自发演进？

如果每次开新方向都要主人先去设置页填表建分管，管理心智负担还是没减掉；可如果放任 AI 随意建分管，又怕它把每个小任务都拆成独立常驻角色。

最后落地的方案是**「手动配置 + 渐进自发涌现 + 风险分级护栏」**：
- **默认静默直派**：偶发或一次性任务，总负责人直接派 Worker，严禁为了单次小活建分管。
- **识别到长期异构条线时自主涌现**：总负责人调用 `ensure_lead` 时，常规低风险（云端运行、本地只读且活跃分管数未达软上限）会**先自主成立分管并立即干活**，同时在决策看板留一张 `advisory` 报备卡——主人觉得拆细了，点一下**「撤回并归并」**，所有任务与排队消息一键收回总控名下。
- **扩权或超上限必须拍板**：一旦申请开启节点本机编排权限（`local_access = 'controller'`）或活跃分管达到软上限（`lead.softMaxActive = 5`），自动升级为 `blocking` 拍板卡，主人点头后系统自动建分管。

### 3. 常驻角色怎么避免「只生不死」？

临时建的角色会在长期项目中被反复重复派生、丢掉领域上下文；但纯常驻又缺乏退役机制，半年后频道栏里躺满僵尸分管。

因此我们给 `project_lead` 补齐了三态生命周期：**`active ↔ dormant → retired`**。
- **默认 14 天无活动自动休眠**（`lead.dormantAfterDays` 可全局/单分管覆写，支持置顶免疫；只要名下还有未结案任务、未决决策或排队消息就不会误休眠）。休眠后释放会话上下文、自动收纳进顶部紧凑折叠菜单，既清静又不丢历史。
- **按需自动唤醒**：不管是主人发消息、总控路由任务，还是绑定的定时触发器 / 入站 Webhook 命中，都会无缝把 `dormant` 分管就地唤醒。
- **可控退役**：退役强制要求清零或迁移名下未结案任务（迁给其他分管或退回总控），并自动解绑触发器与入站路由。

### 4. 内网可见性与账本一致性怎么兼得？

这是工作场景里最硬的工程现实：负责集群研究或内网工具开发的「分管负责人」，如果只能跑在云端 Host 上，它根本看不到公司内网仓库、集群状态和私网服务；但反过来，**绝对不能把 SQLite 账本分散或同步到各个工作站节点**——多主状态同步、断网脑裂、重连冲突会把整个系统的可靠性拉下水。

我们的解法非常干净：**账本 100% 独占于云端 Host，只把「分管负责人的单轮推理回合」通过现有出站反向通道下沉到内网节点执行**：
- 节点保持 `NODE_PROTOCOL = 7` 零停机向后兼容，仅通过 poll 能力位 `capabilities: { lead_turns: true }` 协商启用。
- 当托管在机器池（`placement_machines`）上的分管收到消息时，Host 优先按 Prompt Cache 亲和度（`host_machine_uid`）挑选在线节点，签发一枚**纯内存、回合级 SHA-256 临时编排令牌**（`service/lead-turn-auth.ts`），节点经独立凭据端点取回后在本地启动单轮执行器，通过 `/api/node/lead-tools/{list,call}` 安全回调 Host 写账本。
- 回合结束、用户中断、节点断联或服务降级时，临时令牌毫秒级吊销；候选机器全部离线时，按分管配置的 `offline_policy` 决定**静默排队等上线续接（`queue`）**还是**降级回云端 Host 临时接管（`fallback_host`）**。

---

## 四、全链路回执压缩：防止多级结构把 Token 烧穿

结合 Anthropic 上下文工程报告中关于「压缩与工具回执清理」的核心建议 [4][5]，我们在落地二级编排的同时封死了一个隐蔽的成本黑洞：**如果 Worker 吐出 2 万字排障日志，原封不动唤醒分管，分管再原封不动汇报给总控，二级结构反而会放大上下文腐化 [1]。**

因此 `v0.2.43` 同步上线了**全链路回执摘要压缩协议**：SQLite 里 100% 完整保留原始 `receipt_json` 供审计与按需拉取，但注入上游唤醒消息的正文统一按 `context.receiptSummaryMaxChars` / `context.leadSummaryMaxChars` 截断并附带 `get_run_report` / `get_task` 指针——**原始事实完整落盘，跨层通信只传最小高信号摘要** [5]。

---

## 五、沉淀下来的架构边界

1. **层级要弹性且有硬顶**：0 级退化（简单/串行项目零开销 [2]）、2 级封顶（结构性封禁三级嵌套与网状互调 [2][3]），绝不把组织边界寄托在 Prompt 的自觉性上。
2. **单一事实源高于一切**：计算和推理回合可以靠近数据和内网弹性放置，但状态账本（Ledger）永远只在 Host 维护一份唯一事实源，跨边界操作只走短期、最小作用域、可瞬时吊销的反向代理凭据。
3. **跨层通信默认压缩，原始证据按需拉取**：在每一个层级交界处把上下文体积按配置收紧 [1][5]，既守住推理准确率，也守住 Prompt Cache 复用率。

---

## 参考文献与调研来源

1. Kelly Hong, Anton Troynikov, Jeff Huber (2025). *Context Rot: How Increasing Input Tokens Impacts LLM Performance*. Chroma Research. [https://research.trychroma.com/context-rot](https://research.trychroma.com/context-rot)
2. Google Research, Google DeepMind & MIT (2025). *Towards a Science of Scaling Agent Systems*. arXiv:2512.08296. [https://arxiv.org/abs/2512.08296](https://arxiv.org/abs/2512.08296)
3. Mert Cemri, Melissa Z. Pan, Shuyi Yang, Lakshya A. Agrawal, Bhavya Chopra, Rishabh Tiwari, Kurt Keutzer, Aditya Parameswaran, Dan Klein, Kannan Ramchandran, Matei Zaharia, Joseph E. Gonzalez, Ion Stoica (2025). *Why Do Multi-Agent LLM Systems Fail?* (MAST Taxonomy & MAST-Data). arXiv:2503.13657. [https://arxiv.org/abs/2503.13657](https://arxiv.org/abs/2503.13657)
4. Anthropic Engineering (2025). *How we built our multi-agent research system*. [https://www.anthropic.com/engineering/built-multi-agent-research-system](https://www.anthropic.com/engineering/built-multi-agent-research-system)
5. Anthropic Engineering (2025). *Effective context engineering for AI agents*. [https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
