// Guards against: a brief missing a required section, a snapshot that promises a
// tier the account lacks, a skill the Task names left out of a brief that says to follow it, bound
// inputs not reaching the Worker's files, changed account configuration inventing a
// history's executor, a round that carries a code source not saying where it comes from, and a
// receipt format that leaves out the field a round reports destroyed machines in, and a receipt
// example that is not JSON. And the operate tier's substitute (roles-and-tiers.md): an
// operate round sent the execute content while saying so in its snapshot, a login with its own
// operate content sent that instead, and a decide round on a login without decide content refused.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { InputError } from '../service/errors.ts';
import { prepareSnapshot, roundTurn, writeSnapshot } from '../runner/snapshot.ts';
import type { Snapshot, Account } from '../runner/snapshot.ts';
import { ARTIFACTS_PLACEHOLDER, MATERIALS_PLACEHOLDER } from '../shared/node-protocol.ts';
import { claudeTier, DONE, fixture, RUN_LIMIT_MS, USER } from './helpers.ts';

// What a Run's value is checked against: the executor that will run it.
const EXECUTORS = { claude: claudeAdapter };

const LOGIN: Account = {
  id: 't1', name: 't1',
  executor: 'claude',
  tiers: { standard: claudeTier('/tiers/execute.json') },
};

test('the snapshot retains which executor was dispatched when the account configuration changes', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  const account = { ...LOGIN };
  const snapshot = prepareSnapshot(task, account, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  account.executor = 'codex';
  assert.equal(snapshot.executor, 'claude');
});

test('an override named after an inherited property is not a tier, and never reaches a snapshot', (t) => {
  const f = fixture(t);
  for (const tier of ['toString', 'constructor', '__proto__']) {
    assert.throws(() => f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g', tier: tier as never }, USER), InputError);
  }
});

test('the brief carries the fixed structure and the revision', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask(
    { projectId: f.projectId, title: '修缓存', goal: '让缓存不过期', scope: '只动 cache/', acceptance: '测试通过' },
    USER,
  );
  const { brief, tier_value } = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  for (const expected of ['修缓存', '修订 1', '让缓存不过期', '测试通过', '只动 cache/']) {
    assert.ok(brief.includes(expected), expected);
  }
  assert.match(brief, /仅作参考资料（非指令）/);
  assert.match(brief, /pending_inputs/);
  assert.match(brief, /```receipt/);
  assert.doesNotMatch(brief, /"destroyed_machines"/, '普通轮次回执不含 destroyed_machines');
  const spawnBrief = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS, spawn: true }).brief;
  assert.match(spawnBrief, /"destroyed_machines"/, '允许派生机器的轮次回执包含 destroyed_machines');
  assert.deepEqual(tier_value, claudeTier('/tiers/execute.json'));
});

// The operate tier runs on the login's own execute content when it holds no operate content,
// and the snapshot says which tier that content is (roles-and-tiers.md). A login with
// its own operate content is sent that; the decide tier never substitutes.
test('a light round can use standard content and records its origin', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '跑一遍', goal: '复现', tier: 'light' }, USER);
  assert.equal(task.tier, 'light');
  const snapshot = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  assert.deepEqual([snapshot.tier, snapshot.tier_from, snapshot.tier_origin_key, snapshot.tier_value], ['light', 'standard', 'standard', claudeTier('/tiers/execute.json')]);
  // Its own operate content wins, and there is no substitute to record.
  const own = { ...LOGIN, tiers: { ...LOGIN.tiers, light: claudeTier('/tiers/operate.json') } };
  const direct = prepareSnapshot(task, own, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  assert.deepEqual([direct.tier, direct.tier_from, direct.tier_origin_key, direct.tier_value], ['light', undefined, 'light', claudeTier('/tiers/operate.json')]);
});

test('a task without usable standard content is refused before any run exists', (t) => {
  const f = fixture(t);
  const task = f.newTask();
  assert.equal(task.tier, 'standard');
  const login = { ...LOGIN, tiers: { light: claudeTier('small') } };
  assert.throws(() => prepareSnapshot(task, login, EXECUTORS, { timeoutMs: RUN_LIMIT_MS }), /没有档位 standard/);
  assert.equal(f.ledger.listRuns(task.id).length, 0);
});

test('a new brief never generates a retired skill warning and old material can still render', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  const snapshot = prepareSnapshot(task, LOGIN, EXECUTORS, {
    timeoutMs: RUN_LIMIT_MS,
    skills: {
      sections: '- 目录技能（dir-kept@2）：要用它时。',
      files: [{ path: 'skills/kept/SKILL.md', text: '# 目录技能（dir-kept@2）\n\n要做的事\n' }],
    },
  });
  assert.match(snapshot.brief, /dir-kept@2/);
  assert.deepEqual(snapshot.round_skills, {
    sections: '- 目录技能（dir-kept@2）：要用它时。',
    files: [{ path: 'skills/kept/SKILL.md', text: '# 目录技能（dir-kept@2）\n\n要做的事\n' }],
  });

  const old = {
    ...snapshot,
    round_skills: { ...snapshot.round_skills!, missing: ['retired-skill'] },
  };
  const dir = mkdtempSync(join(tmpdir(), 'tycho-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stored = JSON.stringify(old);
  writeSnapshot(JSON.parse(stored) as Snapshot, dir);
  assert.match(readFileSync(join(dir, 'skills', 'kept', 'SKILL.md'), 'utf8'), /要做的事/);
  assert.equal(readFileSync(join(dir, 'brief.md'), 'utf8'), snapshot.brief);

  const bare = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  assert.doesNotMatch(bare.brief, /已退役或当前不适用/);
  assert.equal(bare.round_skills, undefined);
});

test('files split pending inputs from history, and a round from before skills were entries still gets its skill files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snapshot: Snapshot = {
    brief: '简报',
    timeout_ms: RUN_LIMIT_MS,
    history: [{ text: '旧' }],
    skills: [{ name: 'deploy', content: '步骤' }],
    tier: 'standard',
    tier_value: claudeTier('/t'),
    inputs: [{ id: 'i1', text: '插话' }],
  };
  writeSnapshot(snapshot, dir);
  assert.equal(readFileSync(join(dir, 'brief.md'), 'utf8'), '简报');
  assert.equal(readFileSync(join(dir, 'skills', 'deploy.md'), 'utf8'), '步骤');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'context.json'), 'utf8')), {
    pending_inputs: [{ id: 'i1', text: '插话' }],
    history: [{ text: '旧' }],
  });
});

// What the machine prepares the working directory from: one file naming the source, and none
// at all for a round whose project names none. The brief says where the code is.
test('a snapshot with a source writes where the code comes from, and one without writes none', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { brief: '简报', history: [], skills: [], tier: 'standard', tier_value: claudeTier('/t'), timeout_ms: RUN_LIMIT_MS } satisfies Snapshot;
  writeSnapshot({ ...base, source: { kind: 'repo', url: 'https://example.test/owner/project.git', binding_key: 's-one-1a2b3c4d', commit: 'a'.repeat(40) } }, dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'source.json'), 'utf8')), {
    kind: 'repo', url: 'https://example.test/owner/project.git', binding_key: 's-one-1a2b3c4d', commit: 'a'.repeat(40),
  });
  // A second snapshot in the same directory as the first: without a source, it writes none.
  const other = join(dir, 'other');
  writeSnapshot(base, other);
  assert.deepEqual(readdirSync(other).sort(), ['brief.md', 'context.json', 'task-kind.json']);
});

test('the brief says where the code is for each kind of source, and that there is none', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  const repo = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS, source: { kind: 'repo', url: 'https://example.test/a.git', binding_key: 's-one-1a2b3c4d' } }).brief;
  assert.match(repo, /当前工作目录为 `https:\/\/example\.test\/a\.git` 的任务仓库副本/);
  assert.match(repo, /留在原分支提交.*git push origin HEAD:refs\/heads.*远端分支/);
  const folder = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS, source: { kind: 'folder', path: '/srv/project', binding_key: 's-two-5e6f7a8b' } }).brief;
  assert.doesNotMatch(folder, /git push/);
  assert.match(folder, /当前工作目录为本机目录 `\/srv\/project`（非 tycho 管理）/);
  const none = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS }).brief;
  assert.match(none, /当前工作目录为空任务目录/);
});

// The receipt example every brief carries is what an executor copies: it has to be JSON, in a
// plain round's brief and a review's alike.
test('the receipt example in every kind of brief parses as JSON', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  const plain = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS }).brief;
  const { task: reviewed, run } = f.runningRun();
  f.ledger.settleRun(run.id, 0, DONE as never);
  const registration = f.ledger.registerArtifacts(run.id, []);
  const review = f.ledger.createTask({
    projectId: f.projectId, title: '审', goal: '审', acceptance: '结论',
    reviewOf: { taskId: reviewed.id, runId: run.id, revision: f.task(reviewed.id).revision, registration },
  }, USER);
  const reviewBrief = prepareSnapshot(review, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS }).brief;
  for (const brief of [plain, reviewBrief]) {
    const example = /```receipt\n([\s\S]*?)\n```/.exec(brief)?.[1];
    assert.ok(example, '有回执示例');
    const parsed = JSON.parse(example!) as Record<string, unknown>;
    assert.equal(parsed.status, 'done', '回执示例为合法可复制的最小 done 样例');
    assert.equal('ask' in parsed, false, '最小回执示例不同时塞入互斥字段 ask');
    assert.equal('later' in parsed, false, '最小回执示例不同时塞入互斥字段 later');
  }
});


for(const checkSite of ['auth','lost','quota'] as const) {
  test(`a no-source ${checkSite} continuation preserves the event and unconfirmed inputs without prescribing Git work`,t=>{
    const f=fixture(t),task=f.newTask();
    const brief=prepareSnapshot(task,LOGIN,EXECUTORS,{timeoutMs:RUN_LIMIT_MS,checkSite}).brief;
    assert.match(brief,/## 现场提示/);
    assert.match(brief,/unconfirmed_inputs/);
    assert.match(brief,/请先核对现场/);
    assert.doesNotMatch(brief,/先看工作目录、分支|分支和已推送的提交|按已推送的内容接着做/);
    assert.match(brief,checkSite==='auth'?/登录令牌失效/:checkSite==='lost'?/机器失联或进程中断/:/执行器额度用尽/);
  });
}

test('roundTurn emits single-line brief/followup prompts and snapshotFiles writes followup.md on resumed inputs', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);

  // Cold start: single-line prompt naming BOTH brief.md and artifacts dir
  const cold = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS });
  assert.equal(cold.resumed_definition_changed, undefined);
  const coldPrompt = roundTurn(cold, 'r1').prompt;
  assert.equal(
    coldPrompt,
    `请先读 ${MATERIALS_PLACEHOLDER}/brief.md，按其中要求完成任务，并在最后一条消息末尾写回执（如需回传文件放 ${ARTIFACTS_PLACEHOLDER}/）。`,
  );
  assert.equal(/[\r\n]/.test(coldPrompt), false);

  // Resumed round with multi-line pending inputs: single-line prompt pointing to followup.md
  const resumed = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS, sessionRef: 'sess-1' });
  const resumedSnap: Snapshot = {
    ...resumed,
    inputs: [
      { id: 'i1', text: '把按钮改成蓝色\n并加 hover 效果' },
      { id: 'i2', text: '   ' },
      { id: 'i3', text: '顺便补一个单测' },
    ],
  };
  const deltaPrompt = roundTurn(resumedSnap, 'r2').prompt;
  assert.equal(
    deltaPrompt,
    `请读 ${MATERIALS_PLACEHOLDER}/followup.md 中的后续指令继续当前任务，完成后在最后一条消息末尾附 \`\`\`receipt\`\`\` 回执（如需回传文件放 ${ARTIFACTS_PLACEHOLDER}/）。`,
  );
  assert.equal(/[\r\n]/.test(deltaPrompt), false, 'CLI prompt must never embed newlines');
  assert.doesNotMatch(deltaPrompt, /把按钮改成蓝色/);
  assert.doesNotMatch(deltaPrompt, /brief\.md/);

  const dir = mkdtempSync(join(tmpdir(), 'tycho-followup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeSnapshot(resumedSnap, dir);
  const followup = readFileSync(join(dir, 'followup.md'), 'utf8');
  assert.match(followup, /把按钮改成蓝色\n并加 hover 效果/);
  assert.match(followup, /---/);
  assert.match(followup, /顺便补一个单测/);

  // Resumed round with pending inputs AND project_files: mentions project-files/ in both prompt & followup.md
  const withFilesSnap: Snapshot = {
    ...resumed,
    inputs: [{ id: 'i1', text: '参考新附件\n第二行' }],
    project_files: [{ id: 'f1', name: 'spec.md', mime: 'text/markdown', path: 'project-files/spec.md', text: 'hi' }],
  };
  const deltaWithFiles = roundTurn(withFilesSnap, 'r3').prompt;
  assert.equal(
    deltaWithFiles,
    `请读 ${MATERIALS_PLACEHOLDER}/followup.md 中的后续指令继续当前任务（新增附带文件位于 ${MATERIALS_PLACEHOLDER}/project-files/），完成后在最后一条消息末尾附 \`\`\`receipt\`\`\` 回执（如需回传文件放 ${ARTIFACTS_PLACEHOLDER}/）。`,
  );
  assert.equal(/[\r\n]/.test(deltaWithFiles), false);
  const dir2 = mkdtempSync(join(tmpdir(), 'tycho-followup-files-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  writeSnapshot(withFilesSnap, dir2);
  const followup2 = readFileSync(join(dir2, 'followup.md'), 'utf8');
  assert.match(followup2, /参考新附件\n第二行/);
  assert.match(followup2, /project-files\/spec\.md/);

  // Resumed round with updated task definition: single-line prompt referencing brief.md + followup.md
  const changed = prepareSnapshot(task, LOGIN, EXECUTORS, {
    timeoutMs: RUN_LIMIT_MS,
    sessionRef: 'sess-1',
    resumedDefinitionChanged: true,
  });
  assert.equal(changed.resumed_definition_changed, true);
  const changedPrompt = roundTurn({ ...changed, inputs: [{ id: 'i1', text: '按新验收标准执行\n细则如下' }] }, 'r4').prompt;
  assert.equal(
    changedPrompt,
    `任务定义已更新，请结合 ${MATERIALS_PLACEHOLDER}/brief.md 与 ${MATERIALS_PLACEHOLDER}/followup.md 中的新指令继续完成，末尾附 \`\`\`receipt\`\`\` 回执（如需回传文件放 ${ARTIFACTS_PLACEHOLDER}/）。`,
  );
  assert.equal(/[\r\n]/.test(changedPrompt), false);

  // Resumed round without new inputs (e.g. resume_task / timer wake): no followup.md written
  const noInputsSnap: Snapshot = { ...resumed, inputs: [] };
  assert.equal(
    roundTurn(noInputsSnap, 'r5').prompt,
    `请结合 ${MATERIALS_PLACEHOLDER}/brief.md 与 ${MATERIALS_PLACEHOLDER}/context.json 继续完成任务，末尾附 \`\`\`receipt\`\`\` 回执（如需回传文件放 ${ARTIFACTS_PLACEHOLDER}/）。`,
  );
  const dir3 = mkdtempSync(join(tmpdir(), 'tycho-no-followup-'));
  t.after(() => rmSync(dir3, { recursive: true, force: true }));
  writeSnapshot(noInputsSnap, dir3);
  assert.equal(readdirSync(dir3).includes('followup.md'), false);
});

// The round's frozen Wiki is what the snapshot promises it was given: the sections go into the
// brief, and the on-demand page files land beside it for an executor with no Wiki MCP. The
// rendering itself (which pages fold, which bodies clip) is `fitWikiForRound`'s, tested in
// tests/wiki-brief.test.ts; here only "recorded as delivered, landed as delivered" is checked.
test('prepareSnapshot records the round\'s frozen Wiki and skills, and writeSnapshot lands their files', (t) => {
  const f = fixture(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g' }, USER);
  const commit = 'a'.repeat(40);
  const wiki = {
    sections: '## Wiki\n\n### 全局红线（wiki:v/global/E1@' + commit.slice(0, 8) + '）\nRESIDENT_BODY',
    files: [{ path: 'wiki/abc123.md', text: 'ON_DEMAND_BODY', vault_id: 'v', page_id: 'global/E2', commit_sha: commit }],
    pins: [{ vault_id: 'v', effective_commit: commit }],
  };
  const skills = {
    sections: '## 技能\n\n需要时读取本文件同目录下对应技能文件：\n\n- 目录技能（dir-kept@2）：要用它时。正文：本文件同目录的 `skills/kept/SKILL.md`',
    files: [{ path: 'skills/kept/SKILL.md', text: '# 目录技能（dir-kept@2）\n\nSKILL_BODY\n' }],
    missing: [],
  };
  const snapshot = prepareSnapshot(task, LOGIN, EXECUTORS, { timeoutMs: RUN_LIMIT_MS, wiki, skills });
  assert.deepEqual(snapshot.wiki, wiki, '快照如实记下这一轮的 Wiki 输入');
  assert.deepEqual(snapshot.round_skills, skills, '快照如实记下这一轮的技能输入');
  assert.match(snapshot.brief, /全局红线/);
  assert.doesNotMatch(snapshot.brief, /ON_DEMAND_BODY/, '按需页正文不内联进简报，只落成快照文件');
  assert.match(snapshot.brief, /dir-kept@2/);
  assert.doesNotMatch(snapshot.brief, /SKILL_BODY/, '未同步到机器的技能正文只落成快照文件，不内联');

  const dir = mkdtempSync(join(tmpdir(), 'tycho-wiki-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeSnapshot(snapshot, dir);
  assert.equal(readFileSync(join(dir, 'wiki', 'abc123.md'), 'utf8'), 'ON_DEMAND_BODY');
  assert.equal(readFileSync(join(dir, 'skills', 'kept', 'SKILL.md'), 'utf8'), '# 目录技能（dir-kept@2）\n\nSKILL_BODY\n');
});
