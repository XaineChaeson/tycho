# 账本 v72 的受理记录与机器登记

## 决策与边界

同名机器可重新登记。旧任务只记了名字，当前恰好只有一行也不能证明它是原机。任务显式固定时在原写事务同时存 machine_id 和 machine_uid。修改其他字段时重复提交同名保留原 UID。原登记不明或已变更，候选筛选与建轮都拒绝。主人核实后可先解除固定，再明确选择。项目目录的绑定仍单独校验，不能靠改任务绕过。旧轮次按原快照结算。

迁移只采信旧任务自身固定的目录 UID，且必须匹配当前同名、在籍、常驻、非池机器。旧轮次曾在哪跑、当前同名、同一登录都不构成授权。消息没有独立来源证据时保持空值。旧的本机登录、设备、放置、项目机器范围和控制权限都不随名称继承。

## 写入与读取

| 事实 | 唯一位置与入口 |
| --- | --- |
| 任务当前选择 | service/worker-model.ts 的 setWorkerModel(task, raw, ctx) 在事务内改 task.model_selection_json 和 model_selection_version 并记 task.model。迁移取最后一次选择，清空也计入次数。 |
| 已受理输入 | 同文件 insertQueuedInputWithModel(db, kind, id, at, taskId, text, actor, messageId) 随受理写 input.kind 与 worker_model_json。旧记录按任务、输入编号和最后受理审计回填。null 由默认路径解释。 |
| 聊天 | 话题选择沿用 setting。service/messages.ts 受理或指派时调 chat-topic.ts 的 freeze(id, project, lead) 写 message.router_model_json。迁移按消息、时间和项目核对。原文不变。 |
| 轮次与续接 | 保留 run.login_id、原快照与 router_context 的 login_id、credential_ref、host_machine_uid、session_ref。无需第二份登录或快照。 |
| 后续会话写入 | WP1 负责 router_segment.model_selection_version、message.attempt_seq 和 task.pending_round_json。初始序号 0 不能证明已尝试。旧请求按当时选择受理。版本冲突返回 409，旧客户端无版本请求保留兼容标记。 |
| 设备与接替 | WP3 经本机 desktop_client、machine_replacement_plan 写设备和计划。来源核实后才可写 input、message 的 origin_json。计划包含操作者、范围、决定、摘要、状态指纹、期限、幂等键及结果，apply 只收计划号和操作键。接替与单独退役分别核对绑定。 |
| 修复 | WP4 沿用升级作业，负责 task.recovery_json 与 recovery_consumed_epoch 同修订、同登记核实和原子消费。读取候选不授权执行。 |

## 接口与兼容

- WP1 使用 shared/session-contract.ts、router-model.ts。ledger.workerModelStore 提供 workerModel(task)、workerSelection(task)、workerBatch(task)、setWorkerModel，原顶层入口仍可用。
- WP2 通过 adapters/registry.ts 的 registry.get(id)、capabilitiesOf(id)、supports(id, role)、isolationOf(id) 查询。声明见 shared/adapter-capabilities.ts。既有 ADAPTERS 保持原路径，未声明新能力就不授予。registerTestAdapter 仅供受保护测试。
- 共享权限摘要 `executionPermissionSummary(executor, mode, permission_modes)` 使用账号接口从 ADAPTERS 投影的目录，只认自身条目。目录未到、执行器或模式未核实均显示「权限未确认」，不回显原文。兼容的两参数调用仅描述内置模式，模式为 null 或 undefined 时沿用已知默认值。空白字符串不代表默认值。摘要不写登录和轮次，也不能用于授权。
- WP3 使用 shared/client-device.ts、machine-replacement.ts。service/ledger-desktop-store.ts 的 ledger.desktopStore.get(hostId, installId) 不返回公钥。service/machine-replacement-store.ts 的 ledger.replacementStore.get(actorId, scopeHash, planId) 只按原身份和范围读取。写入前仍须独立授权，重放先核身份与提交记录。
- WP4 使用 shared/dispatch-diagnostics.ts 的 classifyBlockingLayer(signals)、shared/executor-updates.ts 的 RecoveryIntent 和 service/executor-repair-store.ts 的 ledger.repairStore.pending(taskId)。节点协议 7 的扩展见 shared/node-protocol.ts。缺失或未知探测结果不能推断命令缺失，旧节点不自动获得修复权。
- 任务列表与详情读路径按请求复用只读查询事实：service/message-origin.ts 的 createOriginLookupScope 仅在单次视图渲染内共享 desktop_client、listMachines 与 machineRange，逐条保留输入快照并按 UID 核验，严禁跨请求缓存或替代派发/恢复实时复核；service/executor-repair-store.ts 的 heldClassificationFacts 分块批量查询挂起任务分类三项事实（未结审批、最后 task.hold 操作者、有效恢复意图），由 classifyHeldTaskFromFacts 与 classifyHeldTask 共用；service/worker-model.ts 的 taskModelSnapshot 复用已读 task 与 listInputs 行，readTaskInputOrigins 仅在存在空 origin_json 时按需回读历史 change。
- HTTP 组合入口依次由 service/http-chat-choice.ts、http-desktop-device.ts、http-machine-replacement.ts、http-executor-repair.ts 各自返回 Route[]，在原位置展开。路由门禁按静态清单检查。新增的设备、接替与协助入口均按路由表明确限定访问权限。控制台类型在 console/src/lib/types/ 的 session、desktop、machines、executors 子文件，由 types.ts 导出。

## 跨模块提交顺序

- 桌面与独立命令行可共享机器，无法从机器在线推断桌面授权。按来源建任务在 task.origin_message_id 记录原消息。建轮事务只取同项目原消息的原生来源，重查安装、授权、UID 和连接。历史空值不按名字回填。来源任务不随移交带走。
- 接替计划冻结绑定对象集合。读取请求与异步探测后复验原操作者和监听范围。退役按原登记经 revokeForMachineUid 吊销会话与节点，回执与原集合不符整笔回滚。提交后再清认证缓存、断开事件流与原节点。保留旧机时不撤销。项目范围与负责人放置各走独立 L2。
- 本机与反向通道从同一份消息尝试序号开始，工具入口在等待正文前固定序号。结算按序号先关闭过程再发布终稿，重启以账本答复为准。断线补读不得把上次工具结果带回新尝试。
- 执行器作业保留最近 30 件已结束记录及全部未结束记录。清理已结束作业时同事务更新修复请求索引中的最终回执，并保留已用编号与作业号。详细索引保留 200 件，超出且无原作业可核时拒绝重发。编号标记随历史增长，无输出、无凭据。

## 迁移检查

service/db.ts 统一建库与逐版提交。service/migrate-v72.ts 只在 v71 事务里执行增量。版本号在 setting，PRAGMA user_version 保持 0。run 无新增列，snapshot_json 仍在末尾。移交表清单排除设备与接替计划，携带本机绑定或恢复意图的任务不得移交。见[运维手册](../guide/operations.md)与[隔离演练](../notes/2026-12-14-ledger-registration.md)。
