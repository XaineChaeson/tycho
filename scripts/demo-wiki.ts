import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const englishPages: Record<string, [string, string]> = {
  'index': ['Engineering knowledge', 'See [[env/workstation-topology]] for machine placement and [[domains/payments/webhook-backoff]] for callback retries.'],
  'SCHEMA': ['Wiki page format', 'Record the owner, scope and lifecycle of each entry. Keep operator notes under a protected heading.\n\n## My Notes\nOwner-maintained observations.'],
  'env/workstation-topology': ['Machine topology', 'Linux builds the candidate. The Mac handles independent review. Windows verifies desktop behavior. On Windows, distinguish desktop apps from working commands. Pick an allowed project and cancel installation with Escape. Check that focus returns. In Desktop, check the original CLI node, confirm the first link and send a local task. Unlink Desktop and verify the CLI stays online. In a disposable project, link two desktop clients to their own nodes. Send local tasks from A, B and A in the same topic. Disconnect and reconnect A’s node before the third request. Check that B never receives A’s task. Revoke A and restart it with its original profile. Check that only B can still send local tasks.\n\nIn the cluster project, compare the GPU subscription with the incomplete Mac report. Tap the machine name to change the selection. Numbers show priority. Tab through long machine names. If the controls disappear, check the result by priority number. Choose **View this result** to return to a message outside the visible area. Recheck the target after a new registration. Press Shift+Tab from the offline policy to return to **Execution placement**. Check the field name and value together. Tab to the installation button to highlight selected machines. Check the name beside the button before pressing Enter. If the failure message is off screen, choose **View failed installation** to return to it. Review unsaved changes at the bottom before saving. If a machine needs installation and sign-in, watch progress beside its name. Choose **Cancel Follow-up Authorization** to skip sign-in. The submitted installation continues. Retry manually only after a confirmed failure. In ty, open the Frontend lead. It inherits the standalone managed account Demo Codex from the project and needs no local sign-in on the GPU machine.\n\nOn your own Host, name a project-authorized dsh account in chat to reuse its gateway. Verify the full address, protocol and models on the security card. Switching routes clears the key. Scroll up and check that **Back to bottom** stays below the messages and the full address is readable. Never enter a real key in this demo.'],
  'domains/payments/webhook-backoff': ['Webhook retry policy', 'Cap the exponential backoff window at 300 seconds.\n\n- At 10,000 concurrent callbacks, P99 latency must stay below 60 ms.\n\n## My Notes\nKeep new measurements with the release report.'],
  'domains/payments/webhook-retry-legacy': ['Earlier retry policy', 'Use [[domains/payments/webhook-backoff]] for the active retry cap.'],
  'env/legacy-proxy-notes': ['Previous proxy configuration', 'Historical connectivity observations.'],
  'playbooks/cross-model-review': ['Independent review checklist', '1. Freeze the deliverable.\n2. Review with an independent executor.\n3. **Record what worked** in the project Wiki.'],
  'callback-release': ['Payment release checklist', 'Replay one duplicate webhook and confirm that the ledger records it once.'],
  'runner-drain': ['Drain a worker safely', 'Check active runs before retiring the machine.'],
};
function englishPage(path: string, original: string): string {
  if (path.startsWith('raw/')) return original;
  const id = /^id: (.+)$/m.exec(original)?.[1] ?? '';
  const entry = englishPages[id];
  if (!entry) throw Error('Missing English demo page: ' + path);
  const frontmatter = original.split('---')[1]!.replace(/^title:.*$/m, 'title: ' + entry[0])
    .replace(/^search_phrases:\n(?:  - .*\n)+/m, '').replace(/^summary:.*$/m, 'summary: ' + entry[0]);
  return '---' + frontmatter + '---\n\n# ' + entry[0] + '\n\n' + entry[1] + '\n';
}

export function createDemoWikiRepo(repoDir: string, paymentsId: string, platformId: string, lang: 'en' | 'zh'): void {
  const files: Record<string, string> = {
    'index.md': `---
id: index
title: 工程域知识总览（Domain Wiki）
owner: platform-team
scope: global
status: active
search_phrases:
  - 领域知识总览
  - wiki 目录导航
review_after: 2027-06-01
---

# 工程域知识总览（Domain Wiki）

本仓库由 Tycho Host 作为**唯一事实源**统一同步、索引与推送，承载跨项目共享的环境定位、操作手册与按领域隔离的架构规范。

## 分层目录结构

- **公共基础层（全项目默认可见）**
  - [[env/workstation-topology]] — 多机节点角色、算力分配与 L0 Dotfiles 边界
  - [[playbooks/cross-model-review]] — 跨模型独立审阅流程与交付证据规范
- **领域隔离层（按项目显式授权目录前缀）**
  - [[domains/payments/webhook-backoff]] — EU 集群 Webhook 退避上限与幂等键设计
- **项目目录**：在左侧展开「ty」或「cluster」，按标题查看智能体专属记忆页。
- **元规范**
  - [[SCHEMA]] — 目录分层、Frontmatter 元数据、巡检周期与人类锁定区块约定

## 使用方式

派发给 Claude Code 或 Codex 的每一轮执行都会自动挂载按轮授权的内置 \`tycho-wiki\` MCP：先用 \`list_wiki\` 看有哪些库与常驻页面，再用 \`search_wiki\` 按文字找、\`read_wiki\` 按引用读全文，发现过时或遗漏时通过 \`write_wiki\` 校验后直接提交修订。
`,
    'SCHEMA.md': `---
id: SCHEMA
title: Domain Wiki 规范与生命周期
owner: platform-team
scope: global
status: active
search_phrases:
  - wiki 规范
  - 人类锁定区
  - 巡检生命周期
review_after: 2027-06-01
---

# Domain Wiki 规范与生命周期

本仓库是 Tycho 托管的 **L2 领域知识库（Domain LLM Wiki）**，仅由 Host 拉取与推送；执行节点与 Worker 不直接操作 Git 工作区。

## 目录分层与可见性

- \`env/\`：跨项目通用的工作站定位、节点能力与工具链边界（个人可执行 dotfiles 仍由外部 dotfiles 仓库独占维护）。
- \`playbooks/\`：跨项目通用 SOP 与架构决策记录（ADR）。
- \`domains/<domain>/\`：按专业领域隔离的深度文档（通过项目级 \`path_prefixes\` 显式授权，未授权项目零可见）。
- \`raw/\`：未整理摘录与草稿（索引器自动跳过，不进入 FTS5）。

## 生命周期与 Host 巡检

1. 每篇正文页声明 \`review_after\` 复核日期；超期后 Host 内置的零 Token 定期巡检（默认每 6 小时）会自动标出。
2. 已被替代的文档将 \`status\` 置为 \`deprecated\` 并填写 \`superseded_by\` 指向新页面。
3. 所有自动化写入都执行页级 CAS（内容摘要、修订号与基准提交里目标路径的 Git blob）乐观锁校验，避免覆盖最新提交。

## My Notes

这里属于主人手写锁定区（\`## My Notes\`）：Tycho 引擎在每次自动化 \`write_wiki\` 写入时，都会强制拒绝修改或删除本区块，确保核心架构判断永远不被模型误改。
`,
    'env/workstation-topology.md': `---
id: env/workstation-topology
title: 多机节点定位与 L0 Dotfiles 边界
summary: 各执行节点的平台、可用算力与适合承接的任务。
loading: resident
owner: platform-team
scope: global
status: active
search_phrases:
  - 节点拓扑
  - dotfiles 边界
  - 算力机器分工
review_after: 2027-06-01
---

# 多机节点定位与 L0 Dotfiles 边界

## 节点角色分工

| 节点 | 平台 | 典型职责 | 推荐档位 |
| --- | --- | --- | --- |
| \`linux-gpu-01\` | Linux x64 | 主构建、10k 并发压测与长时间实现任务 | \`standard\` / \`light\` |
| \`macbook-pro\` | macOS arm64 | 跨模型独立审阅、架构设计与本地交互调试 | \`standard\` |
| \`win-workstation\` | Windows x64 | 桌面薄壳验证与跨平台兼容性回归 | \`light\` |

在 Windows 机器管理里区分桌面应用和可用命令。选择授权项目后按 Esc 取消安装，检查焦点回到按钮。桌面端演示时先查原命令行节点，首次关联后发送「在本机写入临时标记」，核对任务落点。解除关联后检查独立节点仍在线。在临时项目中让两个桌面客户端各自关联原节点，在同一话题按甲、乙、甲的顺序核对“本机”任务。第三次发送前让甲的节点断线再重连，核对乙没有代接。撤销甲后用原资料重启，检查只有乙还能发起本机任务。\n\n在 cluster 项目对照 GPU 机已核实的订阅和 Mac 缺少身份的报告。点机名可更改选择，编号表示优先级。用 Tab 逐台核对长机名。操作区消失时按编号看结果。结果没露全时，点「查看本次结果」返回。同名机器换了登记，先重新核对目标机。用 Shift+Tab 从离线策略回到「运行位置」，核对字段名和当前值。用 Tab 移到安装按钮时，已选机名会高亮。核对按钮旁的机名后再按回车。失败时若提示已滚出屏幕，点「查看安装失败的机器」可回到原处。保存前先看底部的未保存更改数。若机器同时缺工具和登录，可在机名旁查看安装进度。点「取消后续授权」可跳过登录，已提交的安装仍会继续。只有确认失败后才手动重试。打开 ty 的「前端架构」分管，查看从项目继承的独立托管账号 Demo Codex。使用这个账号时无需逐机登录。

在自己的主机上，可在聊天里指定本项目已授权的 dsh 账号，复用网关。请在安全卡上核对完整地址、协议和模型。换线路会清空密钥。向上滚动，检查「回到底部」在消息区下方，长地址每一行都能读全。演示中请勿输入真实密钥。

## 与 L0 Dotfiles 的硬边界

- 个人 shell 配置（\`.zshrc\`、Git alias、终端配色、SSH config）属于 **L0 Dotfiles**，继续由外部 \`chezmoi\` / 个人仓库独占维护，**不复制进本 Wiki**。
- 本 Wiki 只记录「各台机器能跑什么活、网络与存储路径约定、排障定位事实」，供所有项目的 Worker 与总控按需检索。
`,
    'domains/payments/webhook-backoff.md': `---
id: domains/payments/webhook-backoff
title: Webhook 指数退避上限与幂等键规范
owner: payments-team
scope: payments
status: active
search_phrases:
  - webhook 重试抖动
  - 指数退避上限
  - 支付回调幂等键
review_after: 2027-03-01
---

# Webhook 指数退避上限与幂等键规范

适用于 \`atlas-payments\` 全部外部支付回调与出站 Webhook 投递链路（参见 [[playbooks/cross-model-review]]）。

## 退避窗口硬约束

1. **最大退避上限**：指数退避延迟必须截断在 \`300_000ms\`（5 分钟）以内，严禁在 \`attempt > 12\` 时无上限放大导致队列堆积。
2. **随机抖动（Jitter）**：每次计算退避时间必须叠加 \`0.85 ~ 1.15\` 随机系数，避免下游恢复瞬间被集中重试洪峰击穿。
3. **联合幂等键**：入站回调统一以 \`(source_id, event_id)\` 作为联合唯一约束，严禁仅按时间戳或 payload 哈希去重。

## 验证基线

- 边界单测：\`node --test tests/retry-backoff.test.ts\`（覆盖 \`attempt = 0..32\`）
- 压测门槛：10,000 并发下 P99 延迟需低于 \`60ms\`，零重复穿透。

## My Notes

EU 集群大促期间如需临时缩短回调窗口，必须同步调整下游限流配额，切勿单方面把上限压低到 30 秒以内。
`,
    // Two pages that are no longer in force: the reader keeps them out of the tree and out of the
    // counts until the owner asks for them, and one of them is also a resident page, which is the
    // pair of facts a deprecated page must never carry at once.
    'domains/payments/webhook-retry-legacy.md': `---
id: domains/payments/webhook-retry-legacy
title: Webhook 重试策略（旧版）
owner: payments-team
scope: payments
status: deprecated
superseded_by: domains/payments/webhook-backoff
search_phrases:
  - 旧重试策略
review_after: 2026-09-01
---

# Webhook 重试策略（旧版）

此规范已被 [[domains/payments/webhook-backoff]] 取代：旧版按固定 30 秒间隔重试，无上限、无抖动，在下游恢复时会造成重试洪峰。

保留本文仅作为历史依据：排查 2026 年之前的回调堆积工单时，需按此处的固定间隔口径核对现场。
`,
    'env/legacy-proxy-notes.md': `---
id: env/legacy-proxy-notes
title: 内网代理出口（旧记录）
owner: platform-team
scope: global
status: deprecated
loading: resident
superseded_by: env/workstation-topology
---

# 内网代理出口（旧记录）

这里曾记录旧的代理出口与本地端口约定，已由 [[env/workstation-topology]] 全面取代，不再随轮次注入。
`,
    'playbooks/cross-model-review.md': `---
id: playbooks/cross-model-review
title: 跨模型独立审阅标准流程
owner: platform-team
scope: global
status: active
search_phrases:
  - 跨模型审阅
  - 独立审阅清单
  - 交付证据规范
review_after: 2027-06-01
---

# 跨模型独立审阅标准流程

当主人要求跨模型独立复核时，按本手册检查已绑定的产物（参考 [[index]]）。

## 触发与账号回避

- 实现任务若由 Codex 完成，独立复核排除参与制作的执行器，从项目允许的异源执行器中派发。
- 独立复核使用异源执行器的新会话，按复核重点核查 Diff、单测或报告，留下结论与证据。

## 必查清单

1. **可复现证据**：交付报告必须附带完整测试命令、退出码与 Commit SHA。
2. **边界与回滚**：核对异常路径、并发幂等性与向后兼容性。
3. **知识沉淀**：确认通用经验已通过 \`write_wiki\` 校验并落地成一次提交，而不是留在本轮对话里。
`,
    [`projects/${paymentsId}/callback-release.md`]: `---
id: callback-release
title: 支付回调发版检查
owner: router
scope: ${paymentsId}
status: active
loading: resident
---

先比较待发布版本与线上版本的回调重试参数，再回放一笔重复通知，核对它只入账一次。
`,
    [`projects/${platformId}/runner-drain.md`]: `---
id: runner-drain
title: 执行机器下线检查
owner: owner
scope: ${platformId}
status: active
---

下线前在「机器」页核对该机器已无活跃轮次，并确认其他机器仍能接手排队任务。
`,
    'raw/scratch-notes.md': `# Scratchpad (auto-excluded)

This raw draft file sits inside \`raw/\` and is intentionally excluded by Tycho's Wiki indexer.
`,
  };

  for (const [rel, content] of Object.entries(files)) {
    const path = join(repoDir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, lang === 'en' ? englishPage(rel, content) : content, 'utf8');
  }

  commitDemoRepo(repoDir);
}

export function createPersonalDemoWiki(repoDir: string) {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "SCHEMA.md"), "# Wiki page format\n\nUse Markdown with a title and summary.\n");
  writeFileSync(join(repoDir, "index.md"), "# Knowledge index\n");
  commitDemoRepo(repoDir);
}

function commitDemoRepo(repoDir: string) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Tycho Demo',
    GIT_AUTHOR_EMAIL: 'demo@tycho.local',
    GIT_COMMITTER_NAME: 'Tycho Demo',
    GIT_COMMITTER_EMAIL: 'demo@tycho.local',
  };
  const git = (args: string[]) => execFileSync('git', args, { cwd: repoDir, env: gitEnv, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['add', '.']);
  git(['commit', '-m', 'docs(wiki): initialize layered Acme Domain Wiki']);
}
