# 算力池（Node Pools）与可插拔传输层终态设计

读者：主人与实现者。状态：**已确认，按阶段落地**（账本版本 57 → 58，节点协议保持第 7 版向后兼容）。

## 1. 背景与第一性原理

Tycho 既服务长期在线的固定机器（工作站、笔记本、常驻服务器），也服务高频动态启停的弹性算力（容器、云 VM、HPC/研究集群实例、CI Runner）以及无出网能力的内网隔离主机。

此前仅存在两种接入方式：
1. **常驻机器**：手工 6 位码放行，每台机器的本地执行器都会在全局账号页生成独立 `machine_login`，任务按固定 `machine_id` 绑定；
2. **单任务派生机器**（[nodes.md §1.3](nodes.md)）：绑死单个 `task_id`，禁止使用机器本地登录，且单任务一结束即强制退役。

在动态弹性算力与离线内网场景下，旧模型暴露出 4 个结构性问题：
- **委派变形**：缺乏池化调度与确定性远端传输，导致总控/分管把大量研发工作包裹在跳板机 `orchestrate` 角色里充当 LLM SSH 保姆，使 `implement`/`analyse`/`review`/`verify` 职能与审阅闭环架空。
- **风暴与污染**：动态实例频繁启停会引发 6 位码放行风暴、`machine_login` 野生账号爆炸、机器页离线僵尸堆积。
- **副作用冲突**：节点默认写 `~/.tycho` 与宿主的 `~/.claude`/`~/.codex`/`~/.agents`，多实例共享家目录或宿主机已有 dotfiles 时会互相覆盖。
- **职责越界风险**：不同用户对“热机复用 vs 跑完即毁”的习惯截然不同，Host 绝不应硬编码固定回收定时器替主人或负责人拍板杀机。

### 设计铁律（奥卡姆剃刀）
1. **内核零基础设施耦合**：Tycho 内核绝不出现任何特定集群、云厂商、容器编排、共享文件系统（NFS）或外部脚手架的假设与代码。
2. **机制与策略彻底分离（Mechanism vs Policy）**：
   - **Tycho 内核只提供最小完备的原子原语、客观事实观测与安全护栏**；
   - **何时扩容、复用热机还是新建、何时回收**完全交由**主人 / 负责人 + 项目规范知识（Knowledge）**自治，Host **绝不内置默认硬回收计时器**。
3. **不新增多余概念，优先复用既有抽象**：复用既有 `machine` 生命周期列、既有节点协议第 7 版（纯增可选字段）、既有 `Fix.prefer` 软亲和机制，以及客户端侧传输抽象实现确定性 SSH Bridge（Host 仍零 SSH 私钥、零出站 SSH）。

---

## 2. 核心原语

### 2.1 一等公民 `NodePool`（算力池）
`node_pool` 是一个具名的算力治理单元：
- **`id` / `name` / `description`**：池标识（slug `^[a-z0-9][a-z0-9._-]{0,63}$`）与可读名称。
- **`project_ids_json`**：允许使用该池的项目白名单；`NULL` 表示全部项目可用。
- **`max_nodes`**：可选的在线节点上限；**默认 `NULL`（不限）**，由主人按自身资源自由决定，绝不硬编码死上限。
- **`token_hash` / `token_prefix` / `token_expires_at`**：可轮换、可随时吊销的池级接入凭据（SHA-256 存账本，明文仅签发/轮换时展示一次）。凭池凭据加入的节点免 6 位码放行，彻底消除人工审批风暴。
- **`trust_local_executors_json` + `tier_defaults_json`**：默认关闭（仅允许 Host 托管账号）。主人显式开启后，该池合成**每个受信任执行器仅 1 条稳定逻辑登录**（`pool:<pool_id>:<executor>`，档位按[登录的有效档位](roles-and-tiers.md#登录的有效档位)解析，`tier_defaults_json` 仅存本池覆盖）：
  - 临时池节点报告本地执行器已登录时，**不写入 `machine_login` 表**，彻底杜绝账号页膨胀；
  - 执行时 `credential: null`，完全使用节点本地已登录凭据，内部网关/本地密钥零出节点；
  - 用量页按 `pool:<pool_id>:<executor>` 聚合统计，不再碎片化成几十条已注销节点账号。

池逻辑登录的额度从在线可用成员的读取结果中选择。发现无限网关额度时优先采用对应报告，保留该报告的读取时间。

### 2.2 `machine` 池成员元数据（仅新增 5 个可空列）
对现有 `machine` 表纯增 5 个可空列（已有常驻机器全为 `NULL`，零侵入）：
- `pool_id`：所属 `node_pool.id`。
- `labels_json`：节点自报的能力标签数组（归一化小写，如 `["linux", "gpu", "a100"]`）。
- `external_id`：节点自报的不透明外部标识（如云主机 ID、容器名、SSH 目标地址），Tycho 原样保存并在查询/退役时透传，**绝不解析**。
- `transport`：`NULL` / `'direct'`（直连节点）或 `'ssh_bridge'`（节点侧确定性 SSH 桥接虚拟节点）。
- `bridge_host`：`ssh_bridge` 模式下用于展示的宿主跳板机或目标说明。

### 2.3 池化调度与软亲和（`task` + `project_lead`）
对 `task` 纯增 3 个可空列、对 `project_lead` 纯增 1 个可空列：
- `task.pool_id`：目标算力池（与硬绑定 `machine_id` 正交；若分管负责人设了 `default_pool_id` 且任务未指定 `machine_id`/`pool_id`，自动继承）。
- `task.target_labels_json`：要求目标节点必须具备的标签子集。
- `task.prefer_machine_id`：软亲和提示——若该节点在线且满足条件则优先派往（复用热机缓存），若已离线或忙碌则无缝回退到池内其他健康节点，绝不卡死任务。

调度规则：
1. 若任务指定 `pool_id`，候选机器限定为 `machine.pool_id === task.pool_id`、未排空、未注销、且包含全部 `target_labels` 的在线节点；
2. 若该池对当前项目未授权，任务停止并给出清晰原因；
3. 若任务使用池本地登录 `pool:<pool_id>:<executor>`，候选机器进一步限定为该池中报告 `ownLoginHere(executor)` 的节点，且凭据通道不下发外部令牌（`credential: null`）；
4. 池节点**默认不走单任务自动退役**：`retireEphemeral()` 仅自动退役传统 `invite_id != null` 的单任务派生机，属于 `pool_id != null` 的节点**绝不由 Host 自动定时杀死**。

---

## 3. 节点零副作用 CLI 选项（不假设存储拓扑）

对 `tycho node join` / `tycho node run` 补充通用、正交的标准参数：
- `--pool <pool-id>`：加入指定算力池。
- `--token-fd <n>`：从文件描述符读取池接入凭据（如 `0` 表示 stdin，严禁明文出现在命令行参数和进程列表）。
- 正式安装的常驻直连池节点由看守进程跟随主机换版，保留数据目录、工作区、投影和池参数。`--no-auto-update` 可显式关闭。
- `--ephemeral`：声明为临时池节点（退出后归档不占常驻列表，默认 `--home-projection=none`，运行期不执行原地热更新）。
- `--sync-release-before-join`：可选、默认关闭的启动前一次性版本对齐开关（须配合 `--pool` 与 `--token-fd <n>` 使用，推荐在短命弹性容器启动命令中开启）。在建立 `join` 轮询前凭有效未撤销、未过期的池令牌（`Authorization: Bearer typ_...`）**严格只读**调用既有的 `POST /api/node/release` 与 `GET /api/node/release/package`（零主机状态写入、不返回跨池或管理数据；池令牌在所有其他 `/api/node/*` 与控制台路由一律 `401`）：
  - 版本一致时直接跳过下载继续 `join`；
  - 版本不同且主机提供发布包时，下载至 `<dataDir>/bootstrap-releases/<version>`（不修改安装 `prefix` 或 `current`），硬校验响应头、字节数、SHA-256、归档成员安全性（拒绝路径穿越与符号/硬链接）、解包后 `package.json` 版本及 `engines.node`，剥离 `--sync-release-before-join` 并将池令牌经 stdin 管道（`--token-fd 0`，绝不写入命令行、环境变量或磁盘）交给新版本进程接续 `join`，同时注入 `TYCHO_NODE_BOOTSTRAP_SYNCED=1` 保证最多自举一次；
  - 故障语义（Rule of Repair）：`401`/`403` 凭据失效与 SHA-256/归档/版本校验失败立即退出并输出脱敏错误（绝不执行未校验通过的包，绝不回显令牌）；主机无缓存包（`package: null` / `409`）或瞬态网络/`5xx` 故障输出脱敏告警后以当前版本继续尝试 `join`（若 `NODE_PROTOCOL` 不兼容仍由 `426` 明确拦截）。
- `--one-shot`：完全可选、默认关闭的客户端开关——跑完 1 轮后客户端主动 `leave` 并以 0 退出（供 CI/按次计费场景自行选用）。
- `--labels <a,b,c>`：逗号分隔的能力标签。
- `--external-id <opaque>`：不透明外部标识。
- `--data-dir <path>`：覆盖节点数据目录（身份、锁、运行元信息不再强制写 `~/.tycho`）。
- `--workdir-root <path>`：可选的任务工作目录与代码签出根路径（默认同 `--data-dir`）；放本地盘、共享盘还是临时盘完全由运维者决定。
- `--home-projection <manage|none>`：常驻节点默认 `manage`，`--ephemeral` 节点默认 `none`。`none` 模式下绝不改写宿主的 `~/.claude`、`~/.codex`、`~/.agents` 全局入口与本地技能目录镜像，所有知识与技能仅随当轮 `snapshot/` 隔离交付。

---

## 4. 传输模式 2：节点侧确定性 SSH Bridge（`tycho node bridge`）

面向目标执行机**完全无出网能力**、仅能经由某台有出网能力的跳板机/工作站通过 SSH 访问的通用场景：

```bash
tycho node bridge --to <主机地址> --pool <pool-id> --ssh <user@host[:port]> \
  [--ssh-key <私钥路径>] [--remote-dir <远端工作目录>] \
  [--labels <a,b>] [--name <名字>] [--ephemeral] [--token-fd 0]
```

**极简架构实现**：
- `tycho node bridge` 是运行在跳板机上的一个标准节点客户端，直接复用现有 `node/client.ts` 与第 7 版节点协议，以 `transport: 'ssh_bridge'`、`external_id: '<user@host:port>'` 注册进目标 `NodePool`。
- Host 侧、调度器、任务页、日志流与用量统计**零特殊分支**，Host 仍不接触任何 SSH 私钥、不主动发起出站 SSH。
- 跳板机侧 `node/ssh-bridge.ts` 用纯确定性 TypeScript 代码（**0 LLM Token**）通过系统 `ssh`（`BatchMode=yes`、stdin 传脚本避免 shell 引号注入）与 `tar` 流实现全部闭集节点命令：`probe`、`prepare`（同步 snapshot）、`start`（远端 detached 启动与进程组看管）、`state`、`stop`、`read_output` / `read_file` / `artifacts`、`drop_run`、`retire`。

---

## 5. 治理观测与安全退池（交回负责人与主人）

1. **客观事实暴露（`list_pools` 工具 + 增强 `list_machines` + 控制台）**：
   - 池汇总：`online_nodes`、`idle_nodes`、`busy_nodes`、`max_nodes`、`trust_local_executors`、当前排队等待该池的任务数；
   - 仍在池内的成员按版本状态分级计数：`outdated_nodes` 仅计真需人工介入的换版失败（`failed`）或 `NODE_PROTOCOL` 协议不兼容（`protocol_mismatch`），协议兼容且 `auto_update === false`（如 `--ephemeral` 短命容器）的补丁/小版本落后记为低噪中性 `behind_compat`（「随下次启动更新」），不计入 `outdated_nodes`；未上报版本的在线成员计入 `unreported_nodes`。成员的 `tycho`、`auto_update` 和 `capabilities` 说明版本、实际跟版模式和托管 HTTPS 取源等能力。
   - 节点明细：`id`、`pool_id`、`labels`、`external_id`、`transport`、`connected`、`active_runs`、`idle_since`（最近一次空闲开始时间）、`unfinished_tasks`（最后运行在该节点上且未 `done`/`abandoned` 的任务列表；控制台橙色「未收口任务」徽章排除 `running` 并提供点击跳转 `#/task/:id` 的明细弹窗，退池安全闸门仍拦截全部未结束任务含 `running`）。
2. **受保护的显式退池（`retire_pool_node(machine_id, reason?, force?, keep_external?)` + 控制台退役按钮）**：
   - **安全闸门**：若节点存在 `active_runs > 0` 或 `unfinished_tasks.length > 0`（含 `running`），默认拒绝退池并返回具体任务清单，防止误删未验收/待拍板的开发进度；仅在 `force: true`（或主人二次确认）时强制排空退池；
   - 放行后标记 `drain_at` 并向客户端下发 `retire` 指令，客户端答复后执行 `POST /api/node/leave`、清空临时令牌并退出 0；
   - MCP 返回 `machine_id`、`pool_id`、`external_id`、`draining` 和 `retire_sent`。传 `keep_external: true` 时，账本将保留意图绑定本次登记，实际注销时写 `machine.external_retained`。返回的 `retained_at` 在注销待完成时为 `null`。安全闸门拒绝请求时不登记意图。
   - 节点已注销后，负责人可用 `confirm_machine_retained(machine_id)`，主人可用 `POST /api/machines/:id/retained`。两者复用同一条保留审计，重复确认返回首次时间。实际销毁后用 `confirm_machine_destroyed(machine_id)` 或 `POST /api/machines/:id/destroyed` 填写销毁时间。
3. **池化任务直接派到目标。** 总控或分管按任务目标、档位、机器和标签选择派发范围，独立复核按绑定产物选择执行器。

---

## 6. 账本版本 57 → 58 迁移与分步落地计划

- **Milestone 1（数据层 + 池管理 + 调度 + 治理工具）**：
  - Schema `v57 → v58`（`node_pool` 表、`machine` 5 列、`task` 3 列、`project_lead` 1 列）；
  - 池 CRUD / 凭据签发轮换 / `POST /api/node/join` 池免审接入；
  - 池级合成登录 `pool:<pool_id>:<executor>`（零 `machine_login` 膨胀）；
  - 调度器 `pool_id` + `target_labels` + `prefer_machine_id` 路由；
  - 总控工具 `list_pools`、`retire_pool_node`、`confirm_machine_destroyed` 及 `create_task`/`update_task`/`create_lead`/`update_lead` 池参数；
  - 节点 CLI `--pool` / `--token-fd` / `--ephemeral` / `--one-shot` / `--labels` / `--external-id` / `--data-dir` / `--workdir-root` / `--home-projection`。
- **Milestone 2（节点侧确定性 SSH Bridge）**：
  - `node/ssh-bridge.ts` 与 `tycho node bridge` 子命令 + 全流程单测（mock SSH 传输）。
- **Milestone 3（控制台 UI 与验收发版）**：
  - 机器页 Pets / Node Pools 分层视图、池创建/编辑/凭据轮换/一键复制接入命令、活跃成员观测与一键退役、历史折叠；
  - 总控通过工具选择目标机器或池；
  - 后端单测 + 前端 Vitest + `check:i18n` + `check:hygiene` + `typecheck` + `build:console` 全绿。

---

## 7. 算力池持久化休眠引擎与资源恢复（账本 v68，Wave 3B-b）

在既有零厂商耦合 `NodePool` 基础上，账本 `v67 → v68` 原地增量接入可插拔算力提供方（`ComputeProvider`）的持久化生命周期状态机与重启恢复：

1. **账本持久化与物理约束（`service/migrate-compute-pool.ts` + `service/ledger-compute-store.ts`）**：
   - 复用 `COMPUTE_POOL_TABLES_AND_INDEXES_DDL` 建表：`compute_instance`（按不透明 `resource_uid` 主键记录 `pool_id`、可选 `machine_uid`、`state`、`revision`、`last_idle_at`、`observed_at`、`needs_verification`、`verification_reason`）与 `compute_operation`（记录 `id`、`pool_id`、`resource_uid`、`expected_revision`、`action`、`state`、`intent_hash`、`provider_op_ref`、`reason`、`next_at`）；
   - 部分唯一索引 `idx_compute_operation_open_resource` 在数据库层硬保证每个 `resource_uid` 至多一条未决操作（`state IN ('queued', 'pending', 'unknown')`），另建 `idx_compute_instance_pool` 与 `idx_compute_operation_pool_created` 服务池级窄查询；
   - `node_pool` 增可空列 `provider_binding_json`（仅保存归一化 `{ kind, config, secretRef }`），所有诊断、错误详情与 `change` 审计只输出 `describeBinding()` 脱敏摘要（`kind` / `hasSecret` / `configKeys`），严禁暴露 `secretRef` 或原始 JSON；
   - `LedgerComputePoolStore` 随 `Db.sqlite` 按需重绑预编译语句，完整兼容 `Db.reopen()` 与降级恢复；两表在 `service/project-home-guard.ts` 中归类为宿主级服务表（同 `node_pool`）。
2. **事务边界、CAS 与崩溃恢复（`service/compute-pool.ts` + `service/compute-provider-factory.ts` + `service/main.ts`）**：
   - 任何外部 `provider.{wake,sleep,destroy}()` 调用前，先同步提交 `queued` 意图并结束 SQLite 写事务，严禁跨网络 `await` 持有数据库锁；
   - `confirmed` 分支经 `store.settleOperation` 在同一 SQLite 事务内原子校验 `current.revision === saved.expectedRevision`、单步推进 `revision` 并提交操作终态，任意一侧失败整体回滚；
   - 同 `operationId` + 同意图幂等返回原结果（含已确认态重放），异意图显式抛 `OPERATION_CONFLICT`；`unknown` 仅按提供方能力（`idempotentOps` / `authoritativeStatus`）经 `provider.status()` 核实，绝不猜测或盲重发；
   - `service/compute-provider-factory.ts` 统一解析与校验 `provider_binding_json`，对尚未注册真实云厂商实现的 `kind` 诚实返回 `unsupported_kind` 并拒绝写操作，绝不伪造成功或硬编码凭据；
   - Host 启动与降级恢复期间，`inventory()` 通过只读 `provider.status()` 对齐未决操作与整池实例（`reconcilePool`），按资源隔离错误且零副作用重发。
3. **真实双门禁、既有退池保真与 Console API（`service/ledger.ts` + `service/http.ts`）**：
   - `requestPark` 与 `requestDestroy` 共用真实账本与在线节点占用探测（`computeGuardFacts`）：必须同时满足无在跑 Run（账本 + 在线节点上报）、无依赖现场的未收口任务或远端 `router_context`、无未读/待核实/节点未释放输出、无近期待用调度（含队列中或窗口内到期的 `waiting_timer` 任务及分管 `default_pool_id`）；`requestPark` 另校验 `idleParkMs` 阈值，`requestDestroy` 另校验显式销毁授权与非空可重建证据；
   - `ledger.retirePoolNode`、`keep_external`、`confirm_machine_retained` 与 `confirm_machine_destroyed` 语义保持完全独立：节点注销或机器名复用绝不充当 `ComputeProvider` 资源状态确认；
   - `service/http.ts` 在既有 `GET /api/pools`、`GET /api/machines` 返回脱敏 `provider` 摘要与 `compute` 汇总计数，并新增 `GET /api/pools/:id/compute`（只读状态与可选 `include_park_eligibility=1`）、`POST /api/pools/:id/compute/park`、`POST /api/pools/:id/compute/wake` 与 `POST /api/pools/:id/compute/reconcile`，全部走同一双门禁引擎与 `ComputePoolError` 状态码映射。

---

## 8. 实例身份、实例级对账与历史清理（账本 v71，Wave B5）

### 8.1 一个远端实例只有一条未注销登记

远端实例的身份是 `(pool_id, external_id)`：`external_id` 是提供方自己对实例的叫法（节点 `--external-id`）。账本 v71 用部分唯一索引 `idx_machine_pool_external_active`（`WHERE pool_id IS NOT NULL AND external_id IS NOT NULL AND left_at IS NULL`）在数据库层保证「一个实例至多一条未注销登记」，辅助索引 `idx_machine_pool_external_all` 服务整段历史的读取；`machine` 另加两列记录从外面看到的事实（§8.2）。

- **迁移（`service/migrate-v71.ts`）**：同一事务内先按最新优先收敛存量重复的未注销行——同组里 `rowid` 最大的一条继续存活，其余补 `left_at` 并记一条 `machine.external_superseded` 审计（`actor='migration'`，`by` 指向存活的那条，`reason='migration_duplicate_live_instance'`）——再建索引。不删除任何行：那一轮 ran 的记录、审计与结案任务都还在。迁移可重跑收敛，升级后的 `machine` 表与全新账本逐列一致。
- **重复接入（`ledger.redeemPoolJoin`）**：同一个实例再次接入时**就地续接**它已有的那条登记——行、可读的机器名与 `uid` 之外的一切（`node_id`、令牌、平台、标签、外部标识、传输）都是新的，`uid` 换新所以「已保留 / 已被取代」这两种针对旧登记的结局不会粘到这次登记上，旧客户端的令牌在这次写入里失效（一个实例不会同时有两个活客户端）。不再为同一个实例累加 `worker@2 … @7` 幽灵行。名称解析在 `service/nodes.ts`（`poolMachineId`）：先问账本「这个池的这个实例是哪条登记」，问不到才走 `freeMachineId` 取名。**不同**远端实例撞名时仍照旧 `@2` 区分。
- 没有 `external_id` 的节点不声明实例身份：它的每一次接入都是一条自己的登记（旧行为不变）。

### 8.2 实例级对账与三态保守判决

`reconcilePool` 除了原有的未决操作（`openOnly`）之外，现在整池对账一遍**池内还没确认销毁的实例**——活跃、排空中、已注销但保留外部实例的都算——按台调用 `provider.status(external_id)`。判定表只有三态，判决在 `service/pool-lifecycle-reconcile.ts`，读写在账本：

| 提供方的回答 | 账本写什么 |
| --- | --- |
| 明确不存在 / 已销毁（`destroyed`，含 HTTP 404） | 无未结束轮次、无待核实轮次、无未收口任务、无未决 `compute_operation` 时写 `destroyed_at`/`destroyed_by='reconcile'`，记审计 `machine.destroyed`（`reason='remote_confirmed_gone'`），并按既有规则结束这次登记；任何一项未闭合就不写 `destroyed_at`，保留原态与告警，留给人和下一遍 |
| 确认存在（`active` / `parked`） | 刷新 `last_remote_confirmed_at` 与 `last_remote_state`；不动 tycho 自己观测到的实例状态 |
| 超时、不可达、5xx、读不懂的回答、未配置的 provider、没有 `external_id`、provider 声明状态不可信 | 一律 `last_remote_state='unknown'`，**绝不写 `destroyed_at`** |

按台隔离：一台失败不影响同池其他台。`GET /api/machines` 与 MCP `list_pools` 的成员带上 `last_remote_state` / `last_remote_confirmed_at`，`GET /api/state` 用 `remote_instances` 汇总同一份事实；从没被问过的机器没有这两个字段——「没问过」不等于「未知」。

**谁在什么时候发起。** 三处：主人在「核对远端状态」按一次；Host 启动与降级恢复的 `inventory()`；以及每个保留期巡检（`retentionPass`，默认每小时的同一趟）。后两处对所有**配置了 provider** 的池都发起，即使一个未决操作都没有——旧行为只在池里有未决操作时才进池，等于没发过操作的实例永远不会被核实。没配 provider 的池不发任何外部请求；一个池的失败只记一行日志，下一个照跑，单池内部再按台隔离。所以当前生产路径以「观察 + `park`/`wake` + 周期自动实例对账收敛」为主：tycho 不代替提供方创建实例，也不猜它的状态，人工的「核对远端状态」只是提前看一次同一份判决。

启动和写库恢复先登记待查池，再按池执行。最多四个池同时核对，每池单独记巡检起点，重复请求共用在途结果。初次核对完成后只放开该池，未决操作和待核实例仍受账本限制。其他池到期可再次核对。备份恢复保留完整清点。

### 8.3 历史池节点登记的受控清理

退役、替换或确认销毁的池节点登记不会永远留着。设置项 `retention.poolHistoryDays`（默认 3 天，`0` 关闭）到期后清掉登记行本身，四道护栏**全部**满足才清，任一不满足就留给下一遍：

1. 它来自算力池：还写着 `pool_id IS NOT NULL`，或者池被删掉后留下 `machine.pool_retired` 审计。主人手动 `join` 进来的常驻机器两样都没有，永远不在候选里——`ephemeral` 不再是这道护栏的条件：旧脚本用 `--ephemeral=false` 接进来的池节点同样是提供方造的，也该走；
2. 已达历史终态：`left_at IS NOT NULL` 且已确认销毁、已被同一实例的新登记取代、已确认保留外部实例，或随它的池一起删掉；
3. 它上面没有任何未闭合的东西：没有未结束的轮次、没有被判失联且输出未处置的轮次、没有未收口任务、没有未决的 `compute_operation`；
4. 终态时刻（`left_at` 与 `destroyed_at` 里较晚的一个）早于保留期。

**删池不搁浅。** `ledger.nodePools.deletePool` 在 `ON DELETE SET NULL` 把 `pool_id` 置空之前，先给每个成员写一条 `machine.pool_retired` 审计（带不会复用的 `machine_uid`、池名与时刻），并把成员标成临时、补 `left_at`、吊销令牌。没有这条审计，池一删，那些行就再也说不清自己从哪来，护栏 1 和 2 都不会再认它们。

清理在账本自己的事务里完成（`ledger.dropPoolMachineHistory`，SQL 与护栏在 `service/machine-retention.ts`），随行清掉的是这条登记自己的东西：`machine_login` 与它们学到的 `login_state`、`machine_login_refusal`、项目机器清单里的这一条、技能绑定里的这台机器。**不删**轮次、任务与 `change` 审计：被清掉的登记仍可从审计与历史轮次读到，清理本身也留一条 `machine.delete`（`reason='pool_history_retention'`）。`tests/pool-lifecycle-v140.test.ts` 与 `tests/pool-retention-v141.test.ts` 对每道护栏、删池审计与 `PRAGMA foreign_key_check` 都有断言。

**运行台账同期限清理。** 同一个保留期巡检按同一期限清掉算力池的纯记账行（`ledger.dropComputeHistory`，在 `service/retention.ts` 的一趟里）：已经是终态（`confirmed` / `refused` / `cancelled`）且 `updated_at` 早于期限的 `compute_operation`，以及已 `destroyed`、`observed_at` 早于期限、且没有任何 `compute_operation` 再指向它的 `compute_instance`。`queued` / `pending` / `unknown` 的操作永远不会被当记账行清掉——它们是「还没核实」；`destroyed` 但没有过期、或者尚有操作引用的实例也留着。`run`、`task`、`change`、`usage` 一律不动，期限为 0 时这半边同样不清。`tests/pool-retention-v141.test.ts` 对这些边界有断言。

`--one-shot` 的容器登记同样走这条路：`node/cli.ts` 在 `join`/`bridge` 上让 `--one-shot` 默认就是 `--ephemeral`，所以单次容器不会被记成常驻机器。

### 8.4 内置 provider 的注册接通

宿主自带的 provider 是配置驱动的 HTTP 集群接口（`service/compute-provider-http.ts`，kind `cluster-api`），由 `service/main.ts` 在启动时登记进账本解析用的那一个注册表（`registerComputeProviderDefaults`）：调用方（测试、舞台、别的模块）已经登记过的同名 kind 优先，内置默认绝不悄悄顶掉它。**没有任何编译进去的地址或凭据**：

- `binding.config.endpoint` 是唯一必需项，必须是裸 `http(s)` 基址；缺失或不合法就是不可用的绑定（`invalid_binding`），绝无默认地址；
- `binding.secretRef` 经宿主自己的秘密存储读取（`<data>/secrets/pools/<名字>`），取不到就拒绝构建这个 provider，不退回任何别的凭据；
- 线上契约：`GET {endpoint}/instances/{resourceUid}` → `{"state":"active"|"parked"|"gone"|"unknown"}`（404 记为 `destroyed`，5xx / 超时 / 读不懂记为 `unknown`）；`POST {endpoint}/instances/{resourceUid}/{wake|sleep|destroy}`，body `{"operation_id","expected_revision"}` → `{"outcome","observed_state"?,"op_ref"?,"reason"?}`。重复 POST 以 `operation_id` 为幂等单位，所以该 provider 声明 `idempotentOps` 与 `authoritativeStatus`。

没有登记的 kind 仍然诚实返回 `unsupported_kind`，不伪造成功。
