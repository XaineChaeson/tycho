---
title: Wave 2E 内核集成与发布证明：v66 → v67 原地升级、热升级连续性与隔离副本 14 项 GO 判据
date: 2026-12-08
versions: 账本 v66 → v67 · NODE_PROTOCOL 仍 7
tags: Wave 2E, 账本迁移, 热升级, 隔离演练, 发布证明
summary: 总结 Wave 2E-0 至 2E-10 从 schema 契约冻结、三套持久化存储、物理迁移、策略/隔离/工作区/通知/知识整理运行时接线，到热升级运行中长任务连续性与 14 项隔离副本 GO 演练脚本的完整落地状态；附样本副本实测数据，并明确区分样本实测与生产放行前的独立脱机副本演练。
related: docs/guide/operations.md, docs/deploy.md, docs/design/phase1-design.md, docs/guide/architecture.md
---

# Wave 2E 内核集成与发布证明：v66 → v67 原地升级、热升级连续性与隔离副本 14 项 GO 判据

**结论：Wave 2E-0 至 2E-10 全部代码、单测与演练门禁已收口到主线（账本 `v66 → v67` 原地增量升级、`NODE_PROTOCOL = 7` 双向兼容）。生产放行仍须先对真实生产账本的独立脱机副本运行 `scripts/rehearse-ledger-v67.ts` 并取得 14/14 `GO` 判据。**

本文面向准备评审、发版或执行生产升级的维护者，回答三个问题：Wave 2E 每一阶段落了什么、如何复现热升级与 14 项隔离演练、以及样本实测与生产放行之间必须划清的边界。

## 一、Wave 2E-0 至 2E-10 落地总览

整个系列维持单一执行路径，不重命名既有物理表（`project` / `project_lead` / `task` / `run`），不为 `run` 新增物理列，不引入 `execution_mode` 或旁路记忆表。

| 阶段 | 合并 PR / 提交 | 核心落地内容 | 关键验收入口 |
| --- | --- | --- | --- |
| **2E-0 · 冻结 v67 端口** | [#67](https://github.com/XaineChaeson/tycho/pull/67) (`2293920`) | 冻结 `service/migrate-v67.ts` 单一 DDL 事实源、`tests/fixtures/ledger/schema-v66.sql` 与 `tests/v67-store-fixture.ts` | `tests/v67-store-schema.test.ts` |
| **2E-1 · v66 调度解释** | [#66](https://github.com/XaineChaeson/tycho/pull/66) (`55ae45a`) | 修复额度帮助文案反转、提取单一候选构造与解释、`GET /api/tasks/:id/dispatch-diagnostics` 与全局/项目占用拆分 | `tests/dispatch-slots.test.ts`, `tests/tools.test.ts` |
| **2E-2a · 事件与熔断存储** | [#69](https://github.com/XaineChaeson/tycho/pull/69) (`0ca6135`) | SQLite `accepted_event`、`breaker_scope` 与 `approval` 修订投影（`service/ledger-policy-store.ts`） | `tests/ledger-policy-store.test.ts` |
| **2E-2b · 逻辑通知存储** | [#68](https://github.com/XaineChaeson/tycho/pull/68) (`606dbd7`) | 复用 `push` 并新增 `notification_batch` 与熔断单次中断部分唯一索引（`service/ledger-notification-store.ts`） | `tests/ledger-notification-store.test.ts` |
| **2E-2c · 整理证据与游标** | [#71](https://github.com/XaineChaeson/tycho/pull/71) (`d3b79ef`) + [#76](https://github.com/XaineChaeson/tycho/pull/76) (`e6346b1`) | `consolidation_cursor` / `consolidation_attempt` 与两阶段 SQL 分页下推（`service/ledger-consolidation-store.ts`） | `tests/ledger-consolidation-store.test.ts` |
| **2E-3 · 新版控制台旁路与目录 API** | [#70](https://github.com/XaineChaeson/tycho/pull/70) (`3e13279`) + [#75](https://github.com/XaineChaeson/tycho/pull/75)–[#79](https://github.com/XaineChaeson/tycho/pull/79) | `GET /api/projects/:id/file-catalog` 与独立分包新版控制台旁路预览，不改变既有主页与写 API | `tests/project-file-catalog.test.ts` |
| **2E-4 · v67 物理迁移** | [#74](https://github.com/XaineChaeson/tycho/pull/74) (`d9bdbaa`) | `SCHEMA_VERSION = 67`、`MIGRATIONS[66]`、一次性关闭旧跨项目确认卡并移除启动扫描、适配 `migrate-v66` 与项目移交边界 | `tests/migration-v67.test.ts` |
| **2E-5 · 受理到首次结算** | [#80](https://github.com/XaineChaeson/tycho/pull/80) (`0fa3487`) | 入站与消息原事务幂等受理、整批 `external > owner > internal` 来源、单调暂停代次、双硬熔断与 Host `internal` 结算 | `tests/policy-settlement.test.ts` |
| **2E-6 · v7 执行隔离** | [#81](https://github.com/XaineChaeson/tycho/pull/81) (`8324553`) | 保持 `NODE_PROTOCOL = 7` 双向兼容的可选 `isolation` 探测、Host 独立信任配置、内置适配器诚实声明与 `node/isolated-launch.ts` | `tests/node-isolated-launch.test.ts` |
| **2E-7 · 新线程工作区** | [#82](https://github.com/XaineChaeson/tycho/pull/82) (`f9f271e`) | 新建可写 Git 仓库绑定分配按线程独立 linked worktree 与看管 PID 租约，旧脏检出原路径不动 | `tests/wave-2e-7-thread-worktree-wiring.test.ts` |
| **2E-8 · 一次物理发送** | [#83](https://github.com/XaineChaeson/tycho/pull/83) (`7b73360`) | 逻辑通知分级与免打扰/熔断去重接线，`service/outbox.ts` 与 `outbox-sender.ts` 保持唯一物理发送路径 | `tests/notification-delivery.test.ts` |
| **2E-9 · 有证据的 Wiki 整理** | [#84](https://github.com/XaineChaeson/tycho/pull/84) (`4356828`) | `service/wiki-consolidation.ts` 接入维护时钟、`pre_compact` 与 `pre_archive`，事务外走 `wiki.submitUpdate` 与 `revert` 防复活 | `tests/wiki-consolidation.test.ts` |
| **2E-10 · 发布证明** | 本 PR | 热升级运行中旧节点长任务连续性与 §11 七类故障证明测试、显式副本 14 项隔离演练脚本及发布文档 | `tests/upgrade-live-worker.test.ts`, `scripts/rehearse-ledger-v67.ts` |

## 二、14 项隔离副本 GO 判据与自动化证明入口

`scripts/rehearse-ledger-v67.ts` 对任意独立脱机 v66 副本逐项核验 14 条 GO 判据；涉及跨进程真实 Worker / 节点通道重启与 §11 七类提交前后崩溃的场景，同步由 `tests/upgrade-live-worker.test.ts` 提供持续集成证明。

| # | 判据 | 演练脚本检查键 (`rehearse-ledger-v67.ts`) | 集成测试证明 (`upgrade-live-worker.test.ts`) |
| --- | --- | --- | --- |
| 1 | 规模对账（表与行数增量核验） | `scale_inventory` | 样本副本演练用例 |
| 2 | 与新建 v67 表/列/默认值/FK/部分唯一索引 100% 同形（`schema_version=67`, `user_version=0`） | `schema_isomorphism` | 联合 `tests/migration-v67.test.ts` |
| 3 | 存量列按主键有序 SHA-256 保真 + `integrity_check=ok` + `foreign_key_check=0` | `column_hash_fidelity` | 样本副本演练用例 |
| 4 | 存量快照 / 回执 / 报告 / 文件一致 | `snapshots_receipts_reports_files` | 样本副本演练用例 |
| 5 | 历史兼容（技能原文 / 用量报表 / 历史回放 / 旧卡仅关一次零外投且无启动复扫） | `historical_compatibility` | 联合 `tests/migration-v67.test.ts` |
| 6 | 启动差分对齐 v66 | `startup_diff_vs_v66` | 样本副本演练用例 |
| 7 | 热升级运行中旧包长任务连续完成与 `run_one_active` 约束 | `active_run_continuity_guard` | 真实 watch + Worker 跨 v66→v67 主机重启连续完成用例 |
| 8 | 混合 v7 双向兼容（旧节点无 `isolation`、外部降级 `typed`/`suspend_unisolated`、换 boot 与过期探测识别） | `mixed_v7_compatibility` | 混合 v7 双向兼容与换 boot/过期探测用例 |
| 9 | 启动确认前后失联、修订变更与迟到结果不误采纳 | `disconnect_late_result_guard` | 启动确认前后失联、修订变更与停止意图保护用例 |
| 10 | 因果受理与答卷序号 / 纠正 | `causal_and_approval_revision` | §11 故障 5 双通道答复与主人修订覆盖用例 |
| 11 | 崩溃与磁盘故障（副本创建失败、DDL 中途失败、`schema_version` 已写未提交、提交后退出、提交与回写中断） | `crash_and_disk_faults` | §11 故障 1–5 提交前/后崩溃恢复用例 |
| 12 | 暂停代次与熔断跨重启及启动竞争撤回 | `pause_and_breaker_restart` | §11 故障 6 全局/项目/分管暂停与熔断跨重启用例 |
| 13 | 旧包恢复 `ledger.before-v67.db` 与 Wiki `migrate-v66` 重跑幂等及 v68+ 拒绝 | `rollback_before_v67_and_wiki_idempotency` | §11 故障 7 恢复崩溃与 Wiki 收敛幂等用例 |
| 14 | 维护窗峰值磁盘 / 迁移持锁 / 耗时 / 窄读延迟实测 | `maintenance_window_measurements` | 样本副本演练用例 |

<!-- historical -->
说明：第 4、5 项同时核对存量 `run.role_id` / `run.role_name`、`task.skills_json` 与历史 `project_ask` 消息回放的逐字节保真，以及未绑定任务的旧 `deliver_project_message` 确认卡仅在 `66 → 67` 迁移事务内关闭一次。
<!-- /historical -->

## 三、演练脚本安全护栏与复现命令

`scripts/rehearse-ledger-v67.ts` 严格只接受**显式独立的离线副本**和**空隔离工作目录**，在打开任何 SQLite 文件前执行以下硬拦截：

1. 必须同时显式传入 `--source <path>`（或 `--copy <path>`）与 `--workdir <isolated-dir>`；缺任一项即拒绝退出。
2. 解析符号链接与真实路径后，凡 `--source`、`--workdir` 或报告路径落入 `~/.tycho`、`TYCHO_DATA`、`TYCHO_PREFIX` 之内，一律拒绝。
3. 若 `--source` 所在目录存在 `lock` 或 `service.json`，判定为疑似在线数据目录并拒绝。
4. 若 `--workdir` 与 `--source` 目录重叠、互为父子目录或非空，一律拒绝；演练结束复算 `--source` 的 SHA-256，证明输入副本零字节改写。
5. 全程离线运行，不启动任何外部 IM 通道、门牌隧道或模型提供商连接；输出的 JSON / Markdown 报告自动脱敏，不写项目名、正文、密钥或宿主绝对路径。

在仓库根目录复现测试与演练：

```bash
# 1. 运行热升级连续性与 §11 七类故障证明（连续 2 遍，并发上限 4）
node --test --test-concurrency=4 --import=./tests/guard.ts tests/upgrade-live-worker.test.ts

# 2. 对独立的离线 v66 账本副本运行 14 项隔离演练（切勿指向 ~/.tycho 或在线数据目录）
node scripts/rehearse-ledger-v67.ts \
  --source /path/to/offline-copy/ledger-v66.db \
  --workdir /path/to/empty-isolated-workdir \
  --label production-copy \
  --samples 15
```

## 四、CI / 样本副本实测数据（非生产账本数据）

> **口径声明**：下表数据全部来自在独立临时目录中基于 `tests/fixtures/ledger/schema-v66.sql` 生成的 synthetic 样本副本实测（`--label fixture --samples 15`，退出码 `0`）。它仅用于验证演练脚本与迁移逻辑正确性，**绝不代表也不替代**对真实生产账本独立脱机副本的放行演练。

样本构造：4 个项目、4 个领域分管、3 台机器、100 轮 Run（每轮 64 KiB `snapshot_json`，含 1 轮活跃 `running` 与 99 轮已结束 `ended`）、99 条 `usage`、20 条 `run.report`、10 份 `project_file`、33 条非空 `task.skills_json`、1 条历史回放消息、1 条存量 `push`、2 张待关闭历史跨项目确认卡与 2 张应保留确认卡。

| 实测项 | 样本副本实测结果 (`--label fixture`) | 生产真实账本副本状态 |
| --- | --- | --- |
| 综合判据 | `GO`（14/14 通过，0 失败，退出码 `0`） | **待生产真实账本副本独立演练** |
| 输入副本大小 / 字节保真 | `7,397,376 bytes`（`7224.0 KiB`），演练前后 SHA-256 一致（`untouched: true`） | 待实测 |
| 规模对账 | v66 45 表（447 行）→ v67 50 表（449 行，仅 `change` 增加 2 条 `approval.close`） | 待实测 |
| Schema 100% 同形 | 50 表、634 列、59 外键、126 索引、2 触发器与新建 v67 完全同形（`schema_version=67`, `user_version=0`） | 待实测 |
| 存量列 SHA-256 保真 | 42 张表 100% 逐字节一致，`setting`/`approval`/`change` 仅含预期迁移增量，`integrity_check=ok`，`foreign_key_check=0` | 待实测 |
| 升级前副本 `ledger.before-v67.db` | `7,397,376 bytes`（`7224.0 KiB`），校验为独立 v66 且 `restoreBackup` 封存恢复通过 | 待实测 |
| 升级后账本（checkpoint 后） | `7,462,912 bytes`（`7288.0 KiB`） | 待实测 |
| 升级目录峰值磁盘 | `14,955,272 bytes`（`14604.8 KiB`，`2.02×` 源副本） | 待实测（建议生产维护窗预留 ≥ 2.5× 账本体积） |
| 完整升级打开耗时（含 `VACUUM INTO`） | `44.60 ms` | 待实测 |
| 纯 SQLite 迁移写锁耗时 (`applyV67Migration`) | `7.88 ms` | 待实测 |
| `usageReport` 窄读延迟 P50 / P95（15 采样） | v66 `1.025 / 1.092 ms` → v67 `0.856 / 1.042 ms`（报表 JSON 100% 一致） | 待实测 |
| `run` 窄列扫描 P50（15 采样） | v66 `0.149 ms` → v67 `0.136 ms` | 待实测 |

## 五、生产放行与回退检查单

1. **停服或取一致性快照制作独立副本**：从最近一次已验证的自动备份取 `ledger.db`（或停服后经 `VACUUM INTO` 导出），复制到 `~/.tycho` 与 `TYCHO_DATA` 之外的独立临时路径。
2. **执行 14 项隔离演练**：运行 `node scripts/rehearse-ledger-v67.ts --source <副本> --workdir <空隔离目录> --label production-copy`，确认退出码为 `0`、报告结论为 `GO`，并按实测峰值磁盘与升级耗时安排维护窗。
3. **正式升级与回退**：按 [生产运维手册](../guide/operations.md#v66-升到-v67) 升级；v67 程序首次打开 v66 账本会自动留存 `<dataDir>/ledger.before-v67.db`（POSIX 权限 `0600`）。如需回退至 v66，先执行 `tycho stop`，将 `ledger.before-v67.db` 放回 `<dataDir>/ledger.db` 并删除旁边的 `ledger.db-wal` / `ledger.db-shm`，再安装 v66 发布包启动。
