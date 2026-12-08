# 派发档位与跨模型独立复核

## v60 当前规则

任务保存一个算力档位 `tier`。默认 `standard`，较轻的工作可选 `light`。负责人选择机器、池和适用技能。复杂单机任务由 Skill 与原生 Harness 使用本机工具、内部 subagent 和 CI 自行完成。需要异质机器并行时可按目标扇出。

普通任务按需提交代码、PR、报告或文件。系统按 `review_of_json`、`landing_json`、`knowledge_json` 识别复核、合入和知识任务。历史轮次继续展示当时冻结的快照。

## 登录的有效档位

在「设置 → 执行器默认档位」按执行器设置两档的模型和推理强度。Host 在账本读登录的边界，按**该登录该档覆盖 → Host 该执行器该档默认 → 适配器该档默认**解析托管账号、机器登录和池逻辑登录。轻量档仍无内容时沿用同一登录的标准档。派发候选、路由、展示和创建 Run 重检使用相同解析。新 Run 把有效档位冻结到现有 `tier_value`，供节点执行。

账号、机器登录和池原有的档位内容均保留为覆盖。新自动采用的机器登录直接继承。清空登录的一档覆盖后，该档恢复继承。全局设置存现有 `setting` 表，留空时使用适配器默认。

## 软偏好与派发预设

任务按唯一的 `light` / `standard` 与 `P1` / `P2` / 停用矩阵派发：P1 挑不出可用登录才切 P2，停用槽位永不绕过，`quota.warnPercent` 是唯一的高水位阈值。在这张矩阵不变的前提下，`create_task` / `update_task` 可传可选的 `prefer_executor`（本程序已注册的执行器之一，传 `null` 清空）。它存在任务既有的 `task.prefer` 列里（`shared/tasks.ts` 的 `parseTaskPrefer` 是唯一读法），与历史上总控写下的登录优先名单共用同一 JSON：只写执行器时保留原有名单，只清执行器不影响名单，读到旧程序留下的或形状无法识别的值一律当作没有偏好。

从内网或门牌登录控制台后可以读取 `GET /api/tasks/:id/dispatch-diagnostics`。`as_of`、`revision` 和 `tier` 标明观察时点与任务版本。`policy_source` 按档位区分项目槽位、项目旧顺序、全局槽位和全局旧顺序。`candidates` 报告命中的槽键、资格、阻塞原因、当前占用和有效额度窗口。未配置的键默认落 P2，旧顺序的槽位为空；显式固定登录时仍展示配置的槽位。`prediction` 给出此刻可尝试的登录和偏好是否回退，任务未排队或受阻时为空。读取不探测机器。后续探测失败或容量变化可改变最终安置，实际登录和机器以 `registered_runs` 中对应轮次的记录为准。

挑选顺序（`service/pick.ts`）：会话亲和（续跑沿用上一轮的登录与机器）先试；随后在**当前胜出的活跃槽位内**，若存在健康、在线、未冷却、未到并发上限、未过高水位阈值且匹配 `prefer_executor` 的候选登录，就在这个子集里按既有的「最少在跑轮次 → 燃尽压力最低 → 列表顺序」挑；子集为空（目标执行器不在任何槽位、被停用、冷却中、到并发上限、没有机器，或这台机器没装它）时静默退回该槽位全部候选的常规挑选，绝不阻塞或拒绝任务。偏好不会把 P2 的目标执行器拉到健康 P1 前面。

任务详情会显示偏好执行器，并说明同槽候选可能因此优先于按剩余额度排序的账号。

派发预设是设置项 `dispatch.presets`（默认 `{}`，零内置预设）：`名字 → { tier, prefer_executor? }`。名字匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`，最多 32 条，`tier` 只能是 `light` / `standard`，`prefer_executor` 只能是已注册执行器、`null` 或省略；不满足的值在写入时被拒。`create_task` 的可选 `preset` 按它展开这两个字段，同一次调用里显式传入的 `tier` 或 `prefer_executor`（含 `null`）覆盖预设对应的字段；未登记的名字直接报错并列出已配置的名字，一条都没有时说明尚未配置。`get_dispatch_policy` 回显整张映射。它是常规（`advanced`）可见性：控制台的普通设置读取路径（`GET /api/settings`）就能读回整张映射，所以聊天页的「派发意图」在槽位页保存后立刻看得到；设置页按名字跳过这一项，编辑入口仍在「算力与模型」的槽位页。

## 独立复核与验收

`independent_review` 默认关闭。修复与常规开发由原 Worker 按 brief 的边界用例和真实接口自证。负责人仅在主人明确要求或极少数不可逆高危边界启用独立复核，可逆选型与授权内补修自行推进。开启后，就绪产物按任务修订、轮次、文件散列和代码提交或正式报告内容绑定复核。主人也可对就绪产物显式发起复核。`review_focus` 可指定需要复核的证据、风险或结论。复核使用新会话，排除所有可能参与制作产物的执行器，无异源执行器时等待合适的资源或由主人决策。复核回执给出 pass、reject 或 cannot。通过后按项目验收授权及 `owner_accept_required` 判断是否自动验收。外部副作用按项目 grants 和 ask_user 决定。

## 迁移和凭据

v59 升级时将旧任务默认值、审阅意愿与配置合并到任务及派发配置。旧三档折算到 light 和 standard，历史 Run 快照保留原文。迁移后回退需要升级前的备份。普通任务和系统复核均可用托管 HTTPS 与 askpass 取源；系统复核在自己的副本定位提交，启动 Worker 前剥离托管 Token。 旧版节点可以继续处理普通任务；节点升级并声明支持独立复核后，主机才向它派发复核。

升级前的账本副本保留原始配置。两个旧档折算到同一档、旧键已退役或配置格式无法采用时，账本会在 `migration.tier_entries_discarded` 中记录来源对象、列名、资源池内的执行器及舍弃的键名。复核绑定损坏时，未结束任务停住等主人核对。无法读取的裁决清空，参数损坏的触发规则停用。

## Pause 代次、双硬熔断与 Host 结算边界

**全局、项目、分管暂停与备份恢复都推进单调 `pause_epoch`，新执行必须过熔断闸门，而 `external` 来源的 Run 由 Host 以内部身份安全结算。**

- **单调 Pause 代次**：`setPause`（更新设置项 `pause.epoch`）、`setProjectPaused`（递增 `project.pause_epoch`）、`setLeadPaused`（递增 `project_lead.pause_epoch`）与 `sealRestore` 均在状态实际改变的同一事务递增代次并持久化。调度预留（`createRun`）、改派换机（`rehostRun`）和 `Runner.launch` 实际调用 `host.start` 之前均核验 `pauseEpochToken`：启动前命中过期代次或暂停时直接撤回为 `not_started` 且不发起远端启动；已经发往节点但尚未回执的 Run 保持原启动意图，交由后续核实与结算收口。
- **双硬熔断**：`service/ledger-policy.ts` 在 `beginEffect` 首次准入时执行两道硬阈值（由 6 项 `internal` 级 `policy.breaker*` 设置控制）：
  1. 速率熔断：60 秒滑动窗内单条根事件链达 30 次、或同作用域同来源达 120 次即拒绝该件，并在同一事务持久化开路状态、`breaker.open` 审计与同代次唯一一次 `breaker_open` 通知；
  2. 技术失败熔断：10 分钟窗内累计 5 次已结算技术失败开路，冷却后进入 `half_open` 仅授出 1 个严格绑定 `(scope, generation, runId)` 的试探租约；被主人取消、等待人答复、预约定时、额度歇息、网络恢复重试、业务回执失败及 `not_started` 与未知原因均不计入技术失败。
- **Host `internal` 结算与旧快照兼容**：`service/execution-policy.ts` 的 `external` 白名单保持不变（外部调用 `settle_run` 始终返回 `EXTERNAL_READ_ONLY`），且不向模型暴露 `settle_run` 工具。`runner/runner.ts → ledger.settleRun` 由 Host 在原事务内以 `internal` 身份发起 `settle_run`，读取 Run 快照中冻结的业务 `origin`（含 `external`）、`probe_lease_id` 与代次结算熔断，并把该冻结来源透传给结算唤醒消息与新开审批卡；已结束重放与迟到修订不重复计数。升级前遗留的旧 v66 无策略字段 Run 照常结算，既不凭空创建熔断行也不提升权限。
