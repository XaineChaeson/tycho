// End-to-end verification of the end-state knowledge & collaboration architecture:
// 1. Git-backed LLM Wiki vaults: commit pinning, FTS5 search, incremental lint, CAS
//    stale_snapshot rejection, human-locked section preservation, and owner approval writing a
//    real Git commit.
// 2. Intra-project task artifact contracts: same-project enforcement, the
//    create/deliver/block/clarify/wake/delete lifecycle, the coalescing guard, bounded
//    clarifications, and the `superseded` vocabulary it declares. The two failures this guards
//    against: a contract losing its state part-way through the lifecycle, and the removal of the
//    old cross-project reference store taking the contract store with it (the dropped
//    `cross_project_ref` table must be gone while `task_contract` stays whole).
// 3. Host-managed remote Wiki: URL normalization, auto-clone, remote pull and auto-push.
// 4. The per-Run Wiki MCP: ephemeral token project scoping, revocation, and Claude/Codex CLI
//    injection.
// 5. Two-level Wiki visibility (all_projects + path_prefixes), patrol persistence, and the
//    Markdown editorial helpers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { until } from './cli-helpers.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';
import { OWNER } from './wiki-seed.ts';
import { createRunKnowledgeAuth } from '../service/run-knowledge-auth.ts';
import { prepareKnowledgeMcpInjection } from '../node/watch.ts';
import {
  extractWikiHeadings,
  isGitHubHttpsUrl,
  normalizeWikiPathPrefixes,
  normalizeWikiRemoteUrl,
  notFoundInScope,
  stripDuplicateLeadingH1,
  WIKI_MCP,
  wikiCitation,
} from '../shared/wiki.ts';
import { MAX_CONTRACT_CLARIFICATIONS, TASK_CONTRACT_STATUSES } from '../shared/collaboration.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempWikiRepo(t: import('node:test').TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-wiki-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Owner');
  git(dir, 'config', 'user.email', 'owner@test.local');
  mkdirSync(join(dir, 'topics'), { recursive: true });
  mkdirSync(join(dir, 'entities'), { recursive: true });
  mkdirSync(join(dir, 'raw'), { recursive: true });

  writeFileSync(join(dir, 'index.md'), '# Domain Wiki Index\n\n- [[topics/dmob-10]]\n- [[entities/clickhouse]]\n', 'utf8');
  writeFileSync(join(dir, 'raw', 'raw-notes.md'), '# Raw Scratch\n\nRAW_SHOULD_NOT_BE_INDEXED\n', 'utf8');
  writeFileSync(
    join(dir, 'topics', 'dmob-10.md'),
    `---
id: topics/dmob-10
title: dmob_10 十档盘口跨仓契约
owner: quant-infra
scope: md-gateway, orderbook-engine
status: active
search_phrases:
  - 十档盘口规范
  - md-book 对账
sources:
  - pr#42
---
# dmob_10 十档盘口跨仓契约

51 列价量交替 Schema，1-5 档与 tyob 对齐，底层使用 [[entities/clickhouse]] 存储。
并引用了一个待建页面 [[topics/missing-doc]]。

## My Notes
主人人工裁定：2026 Q4 以前绝不更改 InstrumentID 字段类型。
`,
    'utf8',
  );
  writeFileSync(
    join(dir, 'entities', 'clickhouse.md'),
    `---
id: entities/clickhouse
title: 团队 ClickHouse 集群拓扑
owner: data-platform
scope: cluster, md-gateway
status: disputed
---
# 团队 ClickHouse 集群拓扑

ReplacingMergeTree 分区按 TradeDate，排序键 (InstrumentID, TradeDate, AppSeq)。
`,
    'utf8',
  );
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init wiki');
  return dir;
}

test('Git LLM Wiki: pinned commit sync, project grants, FTS5 search, lint, CAS & human-locked preservation', async (t) => {
  const f = fixture(t);
  const pA = f.projectId;
  const pB = f.ledger.createProject({ name: '未授权项目 B', loginMode: 'all' }, USER);
  const repoDir = makeTempWikiRepo(t);

  const { vault, sync } = await f.ledger.wiki.createVault({
    name: '核心域知识库',
    repo_path: repoDir,
    branch: 'main',
    description: '行情与集群共识 Wiki',
  }, OWNER);

  assert.ok(sync);
  assert.equal(sync.indexed, 3, 'raw/ is excluded; index + 2 pages indexed');
  assert.ok(vault.published_commit && vault.published_commit.length === 40);

  // Lint catches broken link and disputed page.
  const codes = new Set(sync.lint.issues.map((i) => i.code));
  assert.ok(codes.has('broken_link'), 'detects broken [[topics/missing-doc]]');
  assert.ok(codes.has('disputed_page'), 'flags status: disputed page');

  // Grant project A (with propose right); project B has NO grant
  await f.ledger.wiki.grantProject(vault.id, { project_id: pA, can_propose: true }, OWNER);

  assert.equal(f.ledger.wiki.searchPages({ query: '十档盘口规范', projectId: pA }).length, 1);
  assert.equal(f.ledger.wiki.searchPages({ query: 'RAW_SHOULD_NOT_BE_INDEXED', projectId: pA }).length, 0);
  assert.equal(f.ledger.wiki.searchPages({ query: '十档盘口规范', projectId: pB }).length, 0, 'unauthorized project sees nothing');
  await assert.rejects(() => f.ledger.wiki.readPage(vault.id, 'topics/dmob-10', { projectId: pB }), /未获授权/);

  const page = await f.ledger.wiki.readPage(vault.id, 'topics/dmob-10', { projectId: pA });
  assert.equal(page.mutation_version, 1);
  assert.deepEqual(page.backlinks, ['index']);
  assert.equal(page.locked_sections.length, 1);

  // 1) Human-locked section protection: trying to alter `## My Notes` is rejected
  await assert.rejects(
    () => f.ledger.wiki.proposeUpdate({
      vault_id: vault.id,
      project_id: pA,
      path: 'topics/dmob-10.md',
      new_content: `---\nid: topics/dmob-10\ntitle: 改写版\nowner: quant-infra\nscope: md-gateway\nstatus: active\n---\n# 改写版\n\n## My Notes\n已被 Agent 篡改！\n`,
      base_commit: page.commit_sha,
      base_mutation_version: page.mutation_version,
      proposed_by: 'worker-1',
      source: 'worker',
    }, USER),
    /人类锁定区块/,
  );

  // 2) CAS stale_snapshot rejection on wrong base_mutation_version
  await assert.rejects(
    () => f.ledger.wiki.proposeUpdate({
      vault_id: vault.id,
      project_id: pA,
      path: 'topics/dmob-10.md',
      new_content: `---\nid: topics/dmob-10\ntitle: 改写版\n---\n## My Notes\n主人人工裁定：2026 Q4 以前绝不更改 InstrumentID 字段类型。\n`,
      base_commit: page.commit_sha,
      base_mutation_version: 99,
      proposed_by: 'worker-1',
      source: 'worker',
    }, USER),
    /stale_snapshot/,
  );

  // 3) Valid proposal preserving `## My Notes` succeeds and applies cleanly as a new Git commit
  const updatedMarkdown = `---
id: topics/dmob-10
title: dmob_10 十档盘口跨仓契约（v2）
owner: quant-infra
scope: md-gateway, orderbook-engine
status: active
search_phrases:
  - 十档盘口规范
  - md-book 对账
---
# dmob_10 十档盘口跨仓契约（v2）

51 列价量交替 Schema，新增 Delta+ZSTD(1) 压缩约束，底层使用 [[entities/clickhouse]]。

## My Notes
主人人工裁定：2026 Q4 以前绝不更改 InstrumentID 字段类型。
`;
  const prop = await f.ledger.wiki.proposeUpdate({
    vault_id: vault.id,
    project_id: pA,
    path: 'topics/dmob-10.md',
    new_content: updatedMarkdown,
    rationale: '补充 ZSTD 压缩条款并修复悬空链接',
    base_commit: page.commit_sha,
    base_mutation_version: page.mutation_version,
    proposed_by: 'router',
    source: 'router',
  }, USER);
  assert.equal(prop.status, 'pending');

  const applied = await f.ledger.wiki.decideProposal(prop.id, { action: 'approve' }, OWNER);
  assert.equal(applied.proposal.status, 'applied');
  assert.ok(applied.proposal.applied_commit && applied.proposal.applied_commit !== page.commit_sha);
  const pageV2 = await f.ledger.wiki.readPage(vault.id, 'topics/dmob-10', { projectId: pA });
  assert.equal(pageV2.mutation_version, 2);
  assert.match(pageV2.body, /Delta\+ZSTD/);

  // Pinned commit read still returns v1 accurately from Git history!
  const pageV1History = await f.ledger.wiki.readPage(vault.id, 'topics/dmob-10', { projectId: pA, commit: page.commit_sha });
  assert.doesNotMatch(pageV1History.body, /Delta\+ZSTD/);
  assert.equal(pageV1History.commit_sha, page.commit_sha);

  // Wiki citation format
  assert.equal(wikiCitation(vault.id, 'topics/dmob-10', pageV2.commit_sha), `wiki:${vault.id}/topics/dmob-10@${pageV2.commit_sha.slice(0, 8)}`);
});

// The whole task-contract chain in one real ledger: create -> block with a bounded question ->
// the owner answers -> deliver -> the Router takes the wake notice -> delete. Each hop asserts its
// own state and invariant, including the create-idempotence rule and the clarification cap. The
// failure this guards is a contract losing its state part-way through, or the cutover that removed
// the cross-project reference store taking the contract store with it.
test('Task artifact contracts keep their whole lifecycle while the retired cross-project ref store is gone', (t) => {
  const f = fixture(t);
  const p = f.projectId;

  // The retired store is gone from the schema; the contract table that replaced its wake path is
  // not.
  const tableNames = new Set(f.peek<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`).map(({ name }) => name));
  assert.equal(tableNames.has('cross_project_ref'), false, '跨项目只读引用表已删');
  assert.equal(tableNames.has('task_contract'), true, '任务交付契约表仍在');

  const prod = f.ledger.createTask({ projectId: p, title: '后端接口开发', goal: '输出 OpenAPI', acceptance: '单测通过' }, USER);
  const cons = f.ledger.createTask({ projectId: p, title: '前端页面对接', goal: '对接接口', acceptance: '联调通过' }, USER);
  const otherProject = f.ledger.createProject({ name: '外部项目', loginMode: 'all' }, USER);
  const foreign = f.ledger.createTask({ projectId: otherProject, title: '外部项目任务', goal: '其他', acceptance: '通过' }, USER);

  // A contract binds two tasks of ONE project.
  assert.throws(
    () => f.ledger.collaboration.createTaskContract({
      project_id: p,
      producer_task_id: prod.id,
      consumer_task_id: foreign.id,
      contract_name: 'illegal-cross',
    }, USER),
    /同一项目/,
  );

  const contract = f.ledger.collaboration.createTaskContract({
    project_id: p,
    producer_task_id: prod.id,
    consumer_task_id: cons.id,
    contract_name: 'openapi-v2',
    artifact_path: 'docs/openapi.json',
  }, USER);
  assert.equal(contract.status, 'pending');
  assert.equal(contract.registered_version, 0);
  assert.equal(contract.notified_version, 0);

  // The same (project, producer, consumer, contract_name) is one contract, not two.
  assert.throws(
    () => f.ledger.collaboration.createTaskContract({
      project_id: p, producer_task_id: prod.id, consumer_task_id: cons.id, contract_name: 'openapi-v2',
    }, USER),
    /已存在同名的任务交付契约/,
  );

  // The consumer blocks with a structured question pinned to the producer's revision.
  const blocked = f.ledger.collaboration.blockTaskContract(contract.id, {
    question: 'quota 字段返回的是已用百分比还是剩余百分比？',
    expected_project_id: p,
  }, USER);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.clarifications.length, 1);
  assert.equal(blocked.clarifications[0]!.producer_revision, prod.revision);
  assert.equal(blocked.clarifications[0]!.contract_version, 0);
  assert.equal(blocked.clarifications[0]!.answer, undefined);

  // The producer answers: the contract moves to clarified and the answer is kept.
  const clarified = f.ledger.collaboration.clarifyTaskContract(contract.id, {
    answer: '统一返回 remainingPercent（0-100 整数剩余量）。',
    expected_project_id: p,
  }, USER);
  assert.equal(clarified.status, 'clarified');
  assert.match(clarified.clarifications[0]!.answer ?? '', /remainingPercent/);
  assert.equal(clarified.clarifications[0]!.answered_by, USER.actor);

  // Another project cannot touch it, however the id was learnt.
  assert.throws(
    () => f.ledger.collaboration.blockTaskContract(contract.id, { question: '越权', expected_project_id: otherProject }, USER),
    /不属于当前项目/,
  );

  // The producer delivers version 1. The wake entry is `registered_version > notified_version`;
  // the Router is told in the same transaction.
  const delivered = f.ledger.collaboration.deliverTaskContract(contract.id, {
    delivery_summary: '交付 OpenAPI v1',
    expected_project_id: p,
  }, USER);
  assert.equal(delivered.contract.registered_version, 1);
  assert.equal(delivered.contract.status, 'delivered');
  assert.equal(delivered.coalesced, false);
  assert.deepEqual(f.ledger.collaboration.pendingTaskContracts(p).map(({ id }) => id), [contract.id]);
  const wake = f.ledger.listMessages({ projectId: p, limit: 50 })
    .find((message) => message.external_id === `contract:${contract.id}:after:0`)!;
  assert.ok(wake, '交付后应当有一条待认领的内部唤醒消息');
  assert.ok(f.ledger.listChanges({ messageId: wake.id }).some(({ action }) => action === 'collab.contract_wake'));

  // The Router takes it: the notice is claimed, the version advances, and nothing is pending.
  const claimed = f.ledger.attachSteeredMessages(p, null, 'turn-contract', null, [wake.id]);
  assert.equal(claimed.length, 1);
  assert.match(claimed[0]!.text, /上游任务已登记契约交付/);
  assert.equal(f.ledger.collaboration.listTaskContracts({ projectId: p })[0]!.notified_version, 1);
  assert.deepEqual(f.ledger.collaboration.pendingTaskContracts(p), []);

  // The coalescing guard: a second version after a claimed notice wakes once; a third version
  // while that one is still unclaimed is merged into it instead of fanning out.
  assert.equal(f.ledger.collaboration.deliverTaskContract(contract.id, { delivery_summary: 'v2', expected_project_id: p }, USER).coalesced, false);
  assert.equal(f.ledger.collaboration.deliverTaskContract(contract.id, { delivery_summary: 'v3', expected_project_id: p }, USER).coalesced, true, '未认领的版本合并进同一次通知');
  assert.equal(f.ledger.collaboration.listTaskContracts({ projectId: p })[0]!.registered_version, 3);

  // Clarifications are bounded.
  while (f.ledger.collaboration.listTaskContracts({ projectId: p })[0]!.clarifications.length < MAX_CONTRACT_CLARIFICATIONS) {
    f.ledger.collaboration.blockTaskContract(contract.id, { question: '再确认一处边界', expected_project_id: p }, USER);
  }
  assert.throws(
    () => f.ledger.collaboration.blockTaskContract(contract.id, { question: '再来一条', expected_project_id: p }, USER),
    new RegExp(`最多保留 ${MAX_CONTRACT_CLARIFICATIONS} 条澄清`),
  );

  // `superseded` stays one of the lifecycle's declared states; deletion is how a contract leaves.
  assert.ok(TASK_CONTRACT_STATUSES.includes('superseded'));
  f.ledger.collaboration.deleteTaskContract(contract.id, p, USER);
  assert.deepEqual(f.ledger.collaboration.listTaskContracts({ projectId: p }), []);
  assert.throws(() => f.ledger.collaboration.blockTaskContract(contract.id, { question: '已经没了' }, USER), /交付契约不存在/);
});

test('Host-managed remote Wiki: normalize URL, auto-clone, remote pull, auto-push on approve, and staleness/deprecated lint', async (t) => {
  assert.equal(normalizeWikiRemoteUrl('XaineChaeson/team-wiki'), 'https://github.com/XaineChaeson/team-wiki.git');
  assert.equal(normalizeWikiRemoteUrl('https://github.com/XaineChaeson/team-wiki'), 'https://github.com/XaineChaeson/team-wiki.git');
  assert.equal(isGitHubHttpsUrl('https://github.com/XaineChaeson/team-wiki.git'), true);
  assert.equal(isGitHubHttpsUrl('git@github.com:XaineChaeson/team-wiki.git'), false);
  assert.throws(() => normalizeWikiRemoteUrl('https://user:secret@github.com/a/b.git'), /不能内嵌/);

  // Create a real local bare Git remote and seed it with an initial commit
  const bareDir = mkdtempSync(join(tmpdir(), 'tycho-wiki-bare-'));
  const seedDir = mkdtempSync(join(tmpdir(), 'tycho-wiki-seed-'));
  t.after(() => {
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(seedDir, { recursive: true, force: true });
  });
  git(bareDir, 'init', '--bare', '-b', 'main');
  git(seedDir, 'init', '-b', 'main');
  git(seedDir, 'config', 'user.name', 'Seed Owner');
  git(seedDir, 'config', 'user.email', 'seed@test.local');
  writeFileSync(
    join(seedDir, 'stale-guide.md'),
    `---
id: stale-guide
title: 过期巡检文档
owner: platform
scope: cluster
status: active
review_after: 2020-01-01
---
# 过期巡检文档

初始内容。
`,
    'utf8',
  );
  writeFileSync(
    join(seedDir, 'old-doc.md'),
    `---
id: old-doc
title: 已废弃旧规范
owner: platform
scope: cluster
status: deprecated
---
# 已废弃旧规范

LEGACY_DEPRECATED_TOKEN_XYZ
`,
    'utf8',
  );
  const remoteUrl = pathToFileURL(bareDir).href;
  git(seedDir, 'add', '.');
  git(seedDir, 'commit', '-m', 'seed initial wiki');
  git(seedDir, 'remote', 'add', 'origin', remoteUrl);
  git(seedDir, 'push', '-u', 'origin', 'main');

  const f = fixture(t);

  // Register vault using ONLY `remote_url` (Host auto-clones into `<dataDir>/wikis/<id>` with auto_push=true)
  const { vault, sync } = await f.ledger.wiki.createVault({
    name: 'GitHub 托管 Wiki',
    remote_url: remoteUrl,
    branch: 'main',
  }, OWNER);
  assert.equal(vault.remote_url, remoteUrl);
  assert.equal(vault.auto_push, true);
  assert.ok(existsSync(vault.repo_path));
  assert.ok(sync);
  assert.equal(sync.indexed, 2);

  // Staleness & deprecated-without-replacement lint checks
  const lintCodes = new Set(sync.lint.issues.map((i) => i.code));
  assert.ok(lintCodes.has('stale_page'), 'flags review_after past today');
  assert.ok(lintCodes.has('deprecated_without_replacement'), 'flags deprecated page missing superseded_by');

  // Deprecated pages are excluded by default FTS5 search, included only when explicitly requested
  assert.equal(f.ledger.wiki.searchPages({ query: 'LEGACY_DEPRECATED_TOKEN_XYZ', vaultId: vault.id }).length, 0);
  assert.equal(f.ledger.wiki.searchPages({ query: 'LEGACY_DEPRECATED_TOKEN_XYZ', vaultId: vault.id, includeDeprecated: true }).length, 1);

  // Push a new remote commit from another clone and verify `syncVault` pulls it cleanly
  writeFileSync(
    join(seedDir, 'new-from-remote.md'),
    `---\nid: new-from-remote\ntitle: 远端新增文档\nowner: platform\nscope: cluster\nstatus: active\n---\n# 远端新增文档\n\nREMOTE_PULL_VERIFIED\n`,
    'utf8',
  );
  git(seedDir, 'add', 'new-from-remote.md');
  git(seedDir, 'commit', '-m', 'remote addition');
  git(seedDir, 'push', 'origin', 'main');

  const pulled = await f.ledger.wiki.syncVault(vault.id, OWNER);
  assert.ok(pulled.added.includes('new-from-remote'));
  assert.equal(f.ledger.wiki.searchPages({ query: 'REMOTE_PULL_VERIFIED', vaultId: vault.id }).length, 1);

  // Delivery follows the bound URL even when the local origin has a separate push destination.
  git(vault.repo_path, 'remote', 'set-url', '--push', 'origin', pathToFileURL(join(bareDir, 'unused.git')).href);
  // Approve a proposal -> Host commits AND auto-pushes back to bare remote!
  await f.ledger.wiki.grantProject(vault.id, { project_id: f.projectId, can_propose: true }, OWNER);
  const current = await f.ledger.wiki.readPage(vault.id, 'stale-guide', { projectId: f.projectId });
  const prop = await f.ledger.wiki.proposeUpdate({
    vault_id: vault.id,
    project_id: f.projectId,
    path: 'stale-guide.md',
    new_content: `---\nid: stale-guide\ntitle: 已复核文档\nowner: platform\nscope: cluster\nstatus: active\nreview_after: 2099-01-01\n---\n# 已复核文档\n\nAUTO_PUSHED_BODY_123\n`,
    rationale: '完成季度复核',
    base_commit: current.commit_sha,
    base_mutation_version: current.mutation_version,
    proposed_by: 'worker:claude',
    source: 'mcp',
  }, USER);
  const decision = await f.ledger.wiki.decideProposal(prop.id, { action: 'approve' }, OWNER);
  assert.equal(decision.pushed, false);
  await until('等待 Wiki 推送到远端', () => f.ledger.wiki.getVault(vault.id).last_pushed_commit === decision.proposal.applied_commit);
  assert.equal(f.ledger.wiki.getVault(vault.id).push_error, null);

  // Bare remote HEAD now equals the approved commit!
  const remoteHead = git(bareDir, 'rev-parse', 'refs/heads/main');
  assert.equal(remoteHead, decision.proposal.applied_commit);
  await until('等待本地跟踪引用快进到已推送提交', () => git(vault.repo_path, 'rev-parse', 'refs/remotes/origin/main') === remoteHead);
});

test('Zero-config per-Run Wiki MCP: ephemeral token scoping, revocation, and Claude/Codex CLI injection', async (t) => {
  const f = fixture(t);
  const pA = f.projectId;
  const pB = f.ledger.createProject({ name: '隔离项目 B', loginMode: 'all' }, USER);
  const repoA = makeTempWikiRepo(t);
  const { vault: vaultA } = await f.ledger.wiki.createVault({ name: '项目A专属Wiki', repo_path: repoA, branch: 'main' }, OWNER);
  await f.ledger.wiki.grantProject(vaultA.id, { project_id: pA, can_propose: true }, OWNER);
  const pageA = await f.ledger.wiki.readPage(vaultA.id, 'topics/dmob-10', { projectId: pA });
  const citeA = wikiCitation(vaultA.id, pageA.page_id, pageA.commit_sha);

  const repoB = makeTempWikiRepo(t);
  const { vault: vaultB } = await f.ledger.wiki.createVault({ name: '项目B专属Wiki', repo_path: repoB, branch: 'main' }, OWNER);
  await f.ledger.wiki.grantProject(vaultB.id, { project_id: pB, can_propose: false }, OWNER);
  const pageB = await f.ledger.wiki.readPage(vaultB.id, 'topics/dmob-10', { projectId: pB });
  const citeB = wikiCitation(vaultB.id, pageB.page_id, pageB.commit_sha);

  let active = true;
  const runKnowledgeAuth = createRunKnowledgeAuth({ isRunActive: () => active });
  const app = await consoleApp(t, { f, runKnowledgeAuth });

  const runToken = runKnowledgeAuth.issue({
    runId: 'run-ephemeral-1',
    taskId: 'task-1',
    projectId: pA,
    executor: 'claude',
    grants: ['read', 'write'],
  });

  const call = async (name: string, args: unknown) => {
    const response = await fetch(`${app.url}/api/wiki/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'tools/call', name, arguments: args }),
    });
    assert.equal(response.status, 200);
    return await response.json() as { isError?: boolean; content: { text: string }[] };
  };

  // 1) Project A's run token lists project A's Wiki and reads its own page.
  const listed = await call('list_wiki', {});
  assert.notEqual(listed.isError, true);
  assert.match(listed.content[0]!.text, /项目A专属Wiki/);
  assert.doesNotMatch(listed.content[0]!.text, /项目B专属Wiki/);

  const readA = await call('read_wiki', { cite: citeA });
  assert.notEqual(readA.isError, true);
  assert.match(readA.content[0]!.text, /51 列价量交替 Schema/);

  // 2) It cannot reach project B's vault: the project comes from the token, never an argument.
  // A scope refusal is this service's own answer, spoken as content, not a tool error.
  const readB = await call('read_wiki', { cite: citeB });
  assert.ok(readB.content[0]!.text.includes(notFoundInScope()), `跨项目读取应当按“不在授权范围”回答：${readB.content[0]!.text}`);
  assert.equal(readB.isError, undefined);

  // 3) The token's grants are the whole menu: a read-only round cannot write.
  const readOnlyToken = runKnowledgeAuth.issue({ runId: 'run-ephemeral-readonly', taskId: 'task-2', projectId: pA, executor: 'claude', grants: ['read'] });
  const write = await fetch(`${app.url}/api/wiki/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${readOnlyToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'tools/call', name: 'write_wiki', arguments: { path: 'note.md', rationale: 'x', content: '# x' } }),
  });
  const writeJson = (await write.json()) as { isError?: boolean; content: { text: string }[] };
  assert.equal(writeJson.isError, true);
  assert.match(writeJson.content[0]!.text, /没有写入的授权/);

  // 4) The Streamable HTTP endpoint speaks the MCP tool list.
  const listRes = await fetch(`${app.url}/api/wiki/mcp/stream`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  });
  const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
  assert.ok(listJson.result.tools.some((tool) => tool.name === 'read_wiki'));
  assert.ok(listJson.result.tools.some((tool) => tool.name === 'write_wiki'));

  // 5) Revoking (or the run ending) invalidates the ephemeral token immediately.
  active = false;
  runKnowledgeAuth.revoke('run-ephemeral-1');
  const afterRevoke = await fetch(`${app.url}/api/wiki/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'tools/list' }),
  });
  assert.equal(afterRevoke.status, 401);

  // 6) Zero-config CLI injection for Claude and Codex, and a clean no-op for Gemini/DSH.
  const scratch = mkdtempSync(join(tmpdir(), 'tycho-mcp-inject-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const claudeArgv = ['claude', '-p', 'hi'];
  const claudeInjected = prepareKnowledgeMcpInjection({
    argv: claudeArgv,
    scratchDir: join(scratch, 'claude'),
    dataDir: f.dir,
    knowledgeToken: 'ephemeral-secret-token-xyz',
    hostOrigin: 'http://127.0.0.1:8799',
  });
  assert.equal(claudeInjected.injected, true);
  assert.equal(claudeInjected.executor, 'claude');
  const cfgIdx = claudeArgv.indexOf('--mcp-config');
  assert.ok(cfgIdx >= 0);
  const cfgPath = claudeArgv[cfgIdx + 1]!;
  const cfgJson = JSON.parse(readFileSync(cfgPath, 'utf8')) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
  assert.ok(cfgJson.mcpServers[WIKI_MCP]);
  assert.ok(cfgJson.mcpServers[WIKI_MCP]!.args.includes('--node'));
  const tokenFile = cfgJson.mcpServers[WIKI_MCP]!.env.TYCHO_KNOWLEDGE_TOKEN_FILE!;
  assert.equal(readFileSync(tokenFile, 'utf8').trim(), 'ephemeral-secret-token-xyz');
  claudeInjected.cleanup();
  assert.equal(existsSync(cfgPath), false);
  assert.equal(existsSync(tokenFile), false);

  const codexArgv = ['codex', 'exec', '--json', 'prompt'];
  const codexInjected = prepareKnowledgeMcpInjection({
    argv: codexArgv,
    scratchDir: join(scratch, 'codex'),
    dataDir: f.dir,
    knowledgeToken: 'ephemeral-codex-secret-999',
    hostOrigin: 'http://127.0.0.1:8799',
  });
  assert.equal(codexInjected.injected, true);
  assert.equal(codexInjected.executor, 'codex');
  // Plaintext token MUST NEVER appear in Codex CLI argv!
  assert.equal(codexArgv.join(' ').includes('ephemeral-codex-secret-999'), false);
  assert.ok(codexArgv.some((arg) => arg.startsWith(`mcp_servers.${WIKI_MCP.replace(/-/g, '_')}.command=`)));
  assert.ok(codexArgv.some((arg) => arg.includes('TYCHO_KNOWLEDGE_TOKEN_FILE=')));
  codexInjected.cleanup();

  const agyArgv = ['agy', '-p', 'hi'];
  const agyInjected = prepareKnowledgeMcpInjection({
    argv: agyArgv,
    scratchDir: join(scratch, 'agy'),
    dataDir: f.dir,
    knowledgeToken: 'secret',
  });
  assert.equal(agyInjected.injected, false);
  assert.deepEqual(agyArgv, ['agy', '-p', 'hi']);
});

test('Wiki two-level visibility (all_projects + path_prefixes), Host patrol persistence, and Markdown editorial helpers', async (t) => {
  // 1) Shared helpers: path prefix normalization, H1 deduplication, and H2/H3 TOC extraction
  assert.deepEqual(normalizeWikiPathPrefixes('env, domains/cluster/ , env/'), ['domains/cluster/', 'env/']);
  assert.deepEqual(normalizeWikiPathPrefixes(['playbooks', 'index.md']), ['index.md', 'playbooks/']);
  assert.throws(() => normalizeWikiPathPrefixes(['../escape']), /无效的 Wiki 目录前缀/);
  assert.equal(
    stripDuplicateLeadingH1('DP-DM Controller', '# DP-DM Controller\n\nBody paragraph.\n'),
    'Body paragraph.\n',
  );
  assert.equal(
    stripDuplicateLeadingH1('DP-DM Controller', '# Different Heading\n\nBody.\n'),
    '# Different Heading\n\nBody.\n',
  );
  const headings = extractWikiHeadings('## 目录分层\n\n```md\n## Ignored In Fence\n```\n\n### 复核周期\n\n## 目录分层\n');
  assert.deepEqual(headings.map((h) => [h.level, h.text, h.slug]), [
    [2, '目录分层', '目录分层'],
    [3, '复核周期', '复核周期'],
    [2, '目录分层', '目录分层-2'],
  ]);

  // 2) Live layered Wiki repo with env/, playbooks/, domains/cluster/
  const repoDir = mkdtempSync(join(tmpdir(), 'tycho-wiki-layered-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.name', 'Test Owner');
  git(repoDir, 'config', 'user.email', 'owner@test.local');
  mkdirSync(join(repoDir, 'env'), { recursive: true });
  mkdirSync(join(repoDir, 'domains', 'cluster'), { recursive: true });
  mkdirSync(join(repoDir, 'domains', 'billing'), { recursive: true });

  writeFileSync(
    join(repoDir, 'env', 'workstation.md'),
    `---\nid: env/workstation\ntitle: Controller Workstation Rules\nowner: ops\nscope: global\nstatus: active\nreview_after: 2027-06-01\n---\n# Controller Workstation Rules\n\nSHARED_WORKSTATION_KEYWORD\n`,
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'domains', 'cluster', 'alerts.md'),
    `---\nid: domains/cluster/alerts\ntitle: Cluster Alert Runbook\nowner: cluster\nscope: cluster\nstatus: active\nreview_after: 2020-01-01\n---\n# Cluster Alert Runbook\n\nCLUSTER_ONLY_KEYWORD\n`,
    'utf8',
  );
  writeFileSync(
    join(repoDir, 'domains', 'billing', 'ledger.md'),
    `---\nid: domains/billing/ledger\ntitle: Billing Ledger Spec\nowner: billing\nscope: billing\nstatus: active\n---\n# Billing Ledger Spec\n\nBILLING_PRIVATE_KEYWORD\n`,
    'utf8',
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init layered wiki');

  const f = fixture(t);
  const pCluster = f.ledger.createProject({ name: 'ClusterOps' }, USER);
  const pLifestyle = f.ledger.createProject({ name: 'LifestyleApp' }, USER);

  const { vault } = await f.ledger.wiki.createVault({
    name: 'Layered Org Wiki',
    repo_path: repoDir,
    branch: 'main',
    default_access: 'all_projects',
    default_path_prefixes: ['env/'],
  }, USER);
  assert.equal(vault.default_access, 'all_projects');
  assert.deepEqual(vault.default_path_prefixes, ['env/']);

  // Ungranted project (LifestyleApp) sees ONLY `env/` via default_all (read-only)
  const lifeVaults = f.ledger.wiki.listProjectVaults(pLifestyle);
  assert.equal(lifeVaults.length, 1);
  assert.equal(lifeVaults[0]!.access_source, 'default_all');
  assert.equal(lifeVaults[0]!.grant.can_propose, false);
  assert.deepEqual(lifeVaults[0]!.effective_path_prefixes, ['env/', `projects/${pLifestyle}/`]);
  assert.equal(lifeVaults[0]!.page_count, 1);

  assert.equal(f.ledger.wiki.searchPages({ query: 'SHARED_WORKSTATION_KEYWORD', projectId: pLifestyle }).length, 1);
  assert.equal(f.ledger.wiki.searchPages({ query: 'CLUSTER_ONLY_KEYWORD', projectId: pLifestyle }).length, 0);
  assert.equal((await f.ledger.wiki.readPage(vault.id, 'env/workstation', { projectId: pLifestyle })).title, 'Controller Workstation Rules');
  await assert.rejects(
    () => f.ledger.wiki.readPage(vault.id, 'domains/cluster/alerts', { projectId: pLifestyle }),
    /目录授权未覆盖路径/,
  );

  // Explicit grant for ClusterOps adds `domains/cluster/` (unioned with default `env/`) + propose right
  await f.ledger.wiki.grantProject(vault.id, {
    project_id: pCluster,
    can_propose: true,
    path_prefixes: ['domains/cluster/'],
  }, USER);
  const clusterVaults = f.ledger.wiki.listProjectVaults(pCluster);
  assert.equal(clusterVaults.length, 1);
  assert.equal(clusterVaults[0]!.access_source, 'grant');
  assert.deepEqual(clusterVaults[0]!.effective_path_prefixes, ['domains/cluster/', 'env/', `projects/${pCluster}/`]);
  assert.equal(clusterVaults[0]!.page_count, 2);
  assert.equal(f.ledger.wiki.searchPages({ query: 'CLUSTER_ONLY_KEYWORD', projectId: pCluster }).length, 1);
  assert.equal(f.ledger.wiki.searchPages({ query: 'SHARED_WORKSTATION_KEYWORD', projectId: pCluster }).length, 1);
  assert.equal(f.ledger.wiki.searchPages({ query: 'BILLING_PRIVATE_KEYWORD', projectId: pCluster }).length, 0);
  await assert.rejects(
    () => f.ledger.wiki.proposeUpdate({
      vault_id: vault.id,
      project_id: pCluster,
      path: 'domains/billing/ledger.md',
      new_content: '# Blocked',
      proposed_by: 'worker',
      source: 'worker',
    }, USER),
    /目录授权未覆盖路径/,
  );

  // 3) Host-level patrol detects overdue `review_after: 2020-01-01` and persists summary onto vault
  const patrol = await f.ledger.wiki.patrolAll({ actor: 'timer' }, { syncRemote: false });
  assert.equal(patrol.vaults.length, 1);
  assert.ok(patrol.total_issues >= 1);
  assert.ok(patrol.vaults[0]!.issues.some((i) => i.code === 'stale_page' && i.page_id === 'domains/cluster/alerts'));
  const persisted = f.ledger.wiki.getVault(vault.id);
  assert.ok(persisted.last_patrol_at);
  assert.equal(persisted.last_patrol_issues, patrol.total_issues);
  assert.ok(persisted.last_patrol_summary && persisted.last_patrol_summary.includes('待处理问题'));
});
