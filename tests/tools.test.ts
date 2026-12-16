// Guards against a tool reaching past its checks: a account or tier outside what the
// project allows, half of a compound operation committing, a change under a live Run,
// an argument the schema does not name. Also against the Router being handed a
// control that is not its to use (pause, whitelist, settling a Run).
// Standing threads must remain visible across task churn without granting a lead control
// over another lead's work or the owner's pins.
// Nullable enum arguments must remain clearable in task calls and every exported schema.
// And against a Task with no account that can never be placed: created with no role to
// derive a tier from, or in a project none of whose accounts has that tier; and against naming a
// account no longer pinning the Task, or a pin that cannot be taken off again.
// And against machines being added or removed through a second implementation instead of
// the console's own store, or a live machine being deleted without the owner's consent.
// And against the Router being told a machine is ready when the project's machines do not
// hold it, or being handed the old account parameters (an account's machine list, a pin
// called account_id) that the logins replaced (docs/design/accounts-machines-decoupled.md).
// And against list_logins leaving out either kind of login, or saying a machine's own login
// is there when its machine said it is signed out; its new fields (the tiers it can take —
// an operate round runs on a login's execute content when it holds no operate content of its
// own, so that tier is reported and says where its content comes from — each tier's position
// in the global order, running rounds, ceiling, quota) left out; and a Task's preference taken
// without a reason, outside the project, or moved by an update in a way that revises it.
// And against the Router being handed a code source the project does not have, or losing the
// one a Task was pinned to (docs/design/code-sources.md §1, §3).
// And against a project's Router reaching past its project (docs/design/project-sessions.md
// §4): a Task, Run or Wiki page of another project read, changed or taken over — the
// project checked only after the external work was done — a project parameter the model sends
// being believed, a login offered or accepted outside the project's pool, and the removed
// tools (projects, machines, decisions) still being there.
// And against the Router creating or changing a Task without a role, overriding the role's
// tier without a reason, being given a tool to change a role, or reading a Task without
// its role, the tier it runs on and where that tier came from (roles-and-tiers.md).
// The get_task run summaries must keep projecting the same fields from historical runs
// when the frozen inputs are left out of the query.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { toJsonSchema } from '../service/tool-schema.ts';
import type { RunRow, TaskRow } from '../service/ledger.ts';
import type { Account } from '../runner/snapshot.ts';
import { createAcceptor } from '../service/accept.ts';
import { createMachines } from '../service/machines.ts';
import { registrationDir } from '../service/releases.ts';
import { createTools, type Scope } from '../service/tools.ts';
import { routerMaterial } from '../service/router-material.ts';
import { hasGit, scratchRepo } from './git-repo.ts';
import { accepting, claudeTier, codexTier, RUN_LIMIT_MS, holdMachine, testMachine, uidsOf } from './helpers.ts';
import type { Fixture } from './helpers.ts';
import { DONE, fixture, USER } from './helpers.ts';
import { memoryLogins } from './helpers.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { ownerPageIn } from './wiki-seed.ts';
import { notFoundInScope, wikiCitation, type WikiPage } from '../shared/wiki.ts';
import { createLogins } from '../service/logins.ts';
import type { Ledger } from '../service/ledger.ts';
import type { NodeExecutorStatus, NodeReleaseHeld } from '../shared/node-protocol.ts';
import { TIER_IDS } from '../shared/tiers.ts';

const skipWithoutGit = hasGit() ? false : '这台机器上没有可用的 git';
// What the tool schema answers with a name outside the tiers: the tiers in their one order
// (shared/tiers.ts), read from TIER_IDS so that a tier added there does not leave this behind.
const TIER_REFUSAL = new RegExp(`arguments\\.tier 只能是 ${TIER_IDS.join('、')}`);

const LOGIN: Account = {
  id: 't1', name: 't1', executor: 'claude',
  tiers: { standard: claudeTier('/tiers/execute.json'), light: claudeTier('/tiers/decide.json') },
};
const OTHER: Account = { ...LOGIN, id: 't2', name: 't2', tiers: { standard: claudeTier('/tiers/execute.json') } };
// One that holds an operate tier of its own: nothing to substitute, so nothing to explain.
const OWN_OPERATE: Account = { ...LOGIN, id: 't3', name: 't3', tiers: { light: claudeTier('/tiers/operate.json'), standard: claudeTier('/tiers/execute.json') } };
// The store the service hands the tools: the accounts and the machines' own logins.
const loginsOf = (ledger: Ledger) => createLogins({ ledger, accounts: { get: ledger.getAccount, list: ledger.listAccounts }, executors: ADAPTERS });

function setup(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  const interrupted: { run: RunRow; actor: string; messageId?: string }[] = [];
  const projectId = f.ledger.createProject({ name: '项目', logins: ['t1'] }, USER);
  const { id: messageId } = f.ledger.receiveMessage({ channel: 'console', externalId: 'm', actor: 'user', text: '做', projectId });
  // The store the service uses is the ledger itself, so what a tool writes is what the
  // next read sees: a stand-in holding its own copy would hide just that.
  f.ledger.putAccount(LOGIN, USER, 'ref-t1');
  f.ledger.putAccount(OTHER, USER, 'ref-t2');
  const machines = createMachines({ ledger: f.ledger });
  // What machines last said about their executors, for list_logins.
  const reports: Record<string, NodeExecutorStatus> = {};
  // What the Runner would bring back from a Run's artifacts/: the acceptance is what
  // fetches, so this is also the record of when it fetched and when it did not.
  const fetched: string[] = [];
  const PACKAGE = Buffer.from('发布包');
  const tools = createTools({
    ledger: f.ledger,
    runner: {
      interrupt: async (run, ctx) => {
        interrupted.push({ run, actor: ctx!.actor, messageId: ctx!.messageId });
        return 'ended';
      },
      events: () => [{ kind: 'text', text: '一' }, { kind: 'text', text: '二' }, { kind: 'turn.end' }],
      // As the Runner does when the Task has no Run out of contact.
      abandon: async (taskId, reason, ctx) => f.ledger.abandonTask(taskId, reason, ctx),
    },
    logins: loginsOf(f.ledger),
    machines,
    reported: (machineId, executor) => reports[`${machineId}/${executor}`] ?? null,
    accept: createAcceptor({
      ledger: f.ledger,
      dataDir: f.dir,
      runner: {
        async fetchArtifacts(run: RunRow, into: string) {
          fetched.push(run.id);
          mkdirSync(into, { recursive: true });
          writeFileSync(join(into, 'tycho-1.1.0.tar.gz'), PACKAGE);
          return { files: [{ name: 'tycho-1.1.0.tar.gz', sha256: createHash('sha256').update(PACKAGE).digest('hex'), bytes: PACKAGE.length }], problem: null };
        },
      },
    }),
  });
  const ctx = { actor: 'router', messageId };
  // The owner's own console message is what this turn works, so that is where it came from: the
  // Wiki reads it may make are scoped by this, and the service never reads it off the model.
  const here = { projectId, origin: 'owner' as const };
  const call = async (name: string, args: unknown = {}, scope: Scope = here) => {
    const result = await tools.call(name, args, ctx, scope);
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const taskArgs = {
    title: '标题',
    goal: '目标',
    acceptance: '测试通过',
    login_id: 't1',
    };
  const newTask = async () => (await call('create_task', taskArgs)).text.split('：')[1]!;
  return { f, tools, call, ctx, here, projectId, messageId, taskArgs, newTask, interrupted, machines, fetched, reports };
}


test('get_task returns the causal owner requests when recovery material sends the reader there', async t => {
  const { f, projectId, messageId, call } = setup(t);
  const original = f.ledger.receiveMessage({ channel: 'console', externalId: 'owner-control', actor: 'user', projectId,
    text: '先做这一项。等我回来再处理下一步。' + '原始上下文'.repeat(1800) });
  const task = f.ledger.createTask({ projectId, title: '保留Owner要求', goal: '目标', acceptance: '报告' }, { actor: 'router', messageId: original.id });
  for (const id of [messageId, original.id]) {
    assert.equal(f.ledger.takeNextTurn(projectId)?.message.id, id);
    f.ledger.finishMessage(id, 'processed');
  }
  const reopened = f.open();
  const material = routerMaterial(reopened, projectId, 4 * 1024);
  assert.ok(Buffer.byteLength(material.text) <= 4 * 1024);
  assert.match(material.text, /get_task/, '原话太长时指向既有任务读取入口');
  assert.doesNotMatch(material.text, /原始上下文/, '不截出半份Owner要求');
  const detail = JSON.parse((await call('get_task', { task_id: task.id })).text);
  assert.deepEqual(detail.owner_requests.map(({ id, text }: { id: string; text: string }) => ({ id, text })), [{ id: original.id, text: f.ledger.getMessage(original.id).text }]);
  const foreign = f.ledger.createTask({ projectId: f.projectId, title: '外部', goal: '目标', acceptance: '报告' }, { actor: 'router', messageId: original.id });
  const denied = await call('get_task', { task_id: foreign.id });
  assert.equal(denied.isError, true);
  assert.doesNotMatch(denied.text, /原始上下文/);
});

test('project controller can read owner feedback as evidence without gaining feedback write authority', async t => {
  const { f, projectId, call } = setup(t);
  const task = f.ledger.createTask({ projectId, title: '复用案例', goal: '目标', acceptance: '报告' }, USER);
  const saved = f.ledger.addTaskFeedback(task.id, { kind: 'reuse', note: '保留原始输出和退出码' }, USER);
  const before = f.count('run');
  const detail = JSON.parse((await call('get_task', { task_id: task.id })).text);
  assert.deepEqual(detail.feedback, [saved]);
  assert.equal(f.count('run'), before);
  const foreign = f.ledger.createTask({ projectId: f.projectId, title: '别项目', goal: '目标', acceptance: '报告' }, USER);
  f.ledger.addTaskFeedback(foreign.id, { kind: 'incorrect', note: '不能读到这条' }, USER);
  const denied = await call('get_task', { task_id: foreign.id });
  assert.equal(denied.isError, true);
  assert.doesNotMatch(denied.text, /不能读到这条/);
});

function running(f: Fixture, taskId: string): RunRow {
  const run = f.ledger.createRun(
    taskId,
    { login: LOGIN, machine: f.ledger.getMachine('h1')!, snapshot: { timeout_ms: RUN_LIMIT_MS, brief: 'b' }, expectedRevision: f.task(taskId).revision },
    USER,
  );
  f.ledger.markRunRunning(run.id);
  return f.run(run.id);
}

test('the list is the orchestration tools and nothing that controls the service', (t) => {
  const { tools, f } = setup(t);
  assert.deepEqual(
    tools.names.toSorted(),
    [
      'abandon_task',
      'accept_task',
      'answer_approval',
      'ask_user',
      'conclude_thread',
      'confirm_machine_destroyed',
      'confirm_machine_retained',
      'continue_task',
      'create_task',
      'create_trigger',
      'get_dispatch_policy',
      'get_project',
      'get_run_log',
      'get_run_report',
      'get_task',
      'github_get_pr',
      'github_list_prs',
      'hold_task',
      'integrate_task',
      'interrupt_task',
      'invite_machine',
      'list_config_actions',
      'list_config_proposals',
      'list_decisions',
      'list_leads',
      'list_logins',
      'list_machines',
      'list_open_requests',
      'list_pools',
      'list_project_files',
      'list_tasks',
      'list_triggers',
      'list_unverified_requests',
      'list_wiki',
      'message_project',
      'post_group_update',
      'propose_config_change',
      'propose_lead_retire',
      'read_group_context',
      'read_project_file',
      'read_skill',
      'read_wiki',
      'release_task',
      'reply_to_inbound_source',
      'report_to_project_router',
      'request_action_card',
      'resume_task',
      'retire_pool_node',
      'rework_task',
      'route_to_lead',
      'schedule_wake',
      'search_history_evidence',
      'search_wiki',
      'set_trigger_enabled',
      'update_lead',
      'update_task',
      'update_trigger',
      'write_project_file',
      'write_wiki',
    ],
  );
  for (const { inputSchema, description } of tools.list({ projectId: f.projectId })) {
    assert.equal(inputSchema.type, 'object');
    assert.ok(description);
  }
});

test('an unknown tool and an unknown or mistyped argument are refused', async (t) => {
  const { call, f } = setup(t);
  assert.equal((await call('set_pause', { paused: true })).isError, true);
  assert.equal(f.ledger.dispatchConditions().paused, false);
  assert.match((await call('list_tasks', { extra: 1 })).text, /未知参数/);
  assert.match((await call('list_tasks', { states: ['nonsense'] })).text, /只能是/);
  assert.match((await call('get_task', { task_id: 7 })).text, /应为 string/);
  assert.match((await call('get_task')).text, /缺少 arguments.task_id/);
});

test('create_task queues the task and stamps the message on every step', async (t) => {
  const { f, newTask, messageId } = setup(t);
  const id = await newTask();
  const task = f.task(id);
  assert.equal(task.state, 'queued');
  assert.equal(task.login_id, 't1');
  assert.equal(task.created_by, 'router');
  assert.deepEqual(
    f.ledger.listChanges({ messageId }).map((change) => change.action),
    ['task.create', 'task.queue'],
  );
});

test('create_task refuses what it cannot deliver and commits nothing', async (t) => {
  const { call, f, taskArgs } = setup(t);
  const count = f.count('task');
  assert.match((await call('create_task', { ...taskArgs, login_id: 't2' })).text, /arguments.login_id 只能是 t1/);
  // A name outside the two never reaches the ledger's own checks: the schema is where it
  // stops (docs/design/roles-and-tiers.md).
  assert.match((await call('create_task', { ...taskArgs, tier: 'strong2' })).text, TIER_REFUSAL);
  assert.match((await call('create_task', { ...taskArgs, login_id: 'none' })).text, /只能是/);
  // The pin's old name is not read as the new one: it is an argument nobody declares.
  assert.match((await call('create_task', { ...taskArgs, account_id: 't1' })).text, /未知参数 arguments\.account_id/);
  // The blank title passes the schema and fails inside createTask, committing nothing.
  assert.match((await call('create_task', { ...taskArgs, title: '  ' })).text, /标题和目标不能为空/);
  assert.equal(f.count('task'), count);
});

test('update_task changes fields, leaves the absent ones alone, and revises on goal', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  await call('update_task', { task_id: id, tier: 'light' });
  assert.equal(f.task(id).tier, 'light');
  assert.equal(f.task(id).goal, '目标');
  assert.equal(f.task(id).revision, 1);
  await call('update_task', { task_id: id, goal: '新目标' });
  assert.equal(f.task(id).revision, 2);
});

test('names every object inherits are not tiers, and the schema refuses them before the ledger', async (t) => {
  const { call, taskArgs, f } = setup(t);
  for (const tier of ['toString', 'constructor', '__proto__']) {
    assert.match((await call('create_task', { ...taskArgs, tier })).text, TIER_REFUSAL, tier);
  }
  assert.equal(f.ledger.listTasks().length, 0);
});

test('update_task checks a new account and tier and refuses an empty patch', async (t) => {
  const { call, newTask } = setup(t);
  const id = await newTask();
  assert.match((await call('update_task', { task_id: id, login_id: 't2' })).text, /arguments.login_id 只能是 t1/);
  assert.match((await call('update_task', { task_id: id, account_id: 't2' })).text, /未知参数 arguments\.account_id/);
  assert.match((await call('update_task', { task_id: id, tier: 'none' })).text, TIER_REFUSAL);
  assert.match((await call('update_task', { task_id: id })).text, /没有要改的字段/);
});

test('update_task under a live Run refuses goal/scope/acceptance edits and directs to continue_task', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  running(f, id);
  const { text, isError } = await call('update_task', { task_id: id, goal: '新目标' });
  assert.equal(isError, true);
  assert.match(text, /continue_task/);
});

test('interrupt_task stops the active Run on behalf of the message', async (t) => {
  const { call, f, newTask, interrupted, messageId } = setup(t);
  const id = await newTask();
  const run = running(f, id);
  assert.match((await call('interrupt_task', { task_id: id })).text, /已停止/);
  assert.equal(interrupted[0]?.run.id, run.id);
  assert.deepEqual([interrupted[0]?.actor, interrupted[0]?.messageId], ['router', messageId]);
});

test('interrupt_task without a Run is refused', async (t) => {
  const { call, newTask } = setup(t);
  assert.match((await call('interrupt_task', { task_id: await newTask() })).text, /没有未结束的 Run/);
  assert.match((await call('interrupt_task', { task_id: 'none' })).text, /任务不存在/);
});

test('list_tasks filters and get_task carries runs, inputs, questions and the last settlement', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  const run = running(f, id);
  f.ledger.settleRun(run.id, 0, DONE);
  const listed = JSON.parse((await call('list_tasks', { states: ['ready'] })).text) as { tasks: { id: string }[] };
  assert.deepEqual(listed.tasks.map((task) => task.id), [id]);
  assert.deepEqual(JSON.parse((await call('list_tasks', { states: ['held'] })).text), { tasks: [] });

  const detail = JSON.parse((await call('get_task', { task_id: id })).text);
  assert.equal(detail.task.id, id);
  assert.equal(detail.runs[0].id, run.id);
  assert.equal(detail.runs[0].snapshot_json, undefined);
  assert.deepEqual(detail.runs[0].receipt, DONE);
  assert.equal(detail.latest_settlement.exit_kind, 'completed');
  assert.match((await call('get_task', { task_id: 'none' })).text, /任务不存在/);
});

test('get_task run summaries match the historical wide projection row for row', async (t) => {
  const { call, f, newTask } = setup(t);
  const taskId = await newTask();
  const historical = [
    { tier: 'decide', role: { id: 'lead', name: 'Lead' }, login: { executor: 'codex' } },
    { tier: 'operate', role: { id: 'operator', name: 'Operator' }, executor: null, login: { executor: 'claude' } },
    { tier: 'execute', executor: 'gemini', login: { executor: 'codex' } },
  ];
  for (const [i, snapshot] of historical.entries()) {
    const id = `legacy-${i}`;
    const at = `2026-01-01T00:00:0${i}.000Z`;
    f.force(`INSERT INTO run (id, created_at, task_id, task_revision, host, state, marker,
      started_at, ended_at, exit_kind, receipt_json, snapshot_json)
      VALUES (?, ?, ?, 1, 'historical', 'ended', ?, ?, ?, 'completed', ?, '{}')`,
    id, at, taskId, id, at, at, JSON.stringify(DONE));
    f.setRunSnapshot(id, { ...snapshot, brief: 'x'.repeat(128 * 1024) });
  }

  const wide = f.ledger.listRuns(taskId);
  assert.deepEqual(wide.map(run => run.executor), ['codex', 'claude', 'gemini']);
  const expected = wide.map(({ snapshot_json, role_id, role_name, tier, executor, receipt_json, error_json, ...run }) => ({
    ...run, receipt: DONE, error: null, report_files: [{ ref: 'report.md', name: 'report.md' }], placed_by: null,
  }));
  const detail = JSON.parse((await call('get_task', { task_id: taskId })).text);
  assert.deepEqual(detail.runs, expected);
  assert.equal(detail.latest_settlement.run_id, wide.at(-1)!.id);
  assert.deepEqual(JSON.parse(f.ledger.getRun(wide[0]!.id).snapshot_json), {
    ...historical[0], brief: 'x'.repeat(128 * 1024),
  });
});

test('create_task and update_task take a code source, and get_project shows the list and what runs where', async (t) => {
  const { call, f, projectId, newTask, taskArgs } = setup(t);
  const machine = f.ledger.getMachine('h1')!.uid;
  f.ledger.setProjectSources(projectId, [
    { kind: 'repo', url: 'https://example.test/a.git' },
    { kind: 'folder', machine_uid: machine, path: '/work/a' },
  ], USER);
  const [s1, s2] = f.ledger.projectSources(projectId);
  const view = JSON.parse((await call('get_project')).text);
  assert.deepEqual(view.sources.map((source: { id: string; default: boolean; label: string }) => [source.id, source.default, source.label]), [
    [s1!.id, true, '仓库 https://example.test/a.git'],
    [s2!.id, false, 'h1 上的 /work/a'],
  ], 'get_project 的首项是默认，编号由服务给');
  assert.deepEqual(view.running_by_source, { [s1!.id]: [], [s2!.id]: [] });

  const id = (await call('create_task', { ...taskArgs, source: s2!.id })).text.split('：')[1]!;
  const detail = JSON.parse((await call('get_task', { task_id: id })).text);
  assert.deepEqual([detail.task.source, detail.task.source_state, detail.task.source_label], [{ source_id: s2!.id, pinned: s2 }, 'current', 'h1 上的 /work/a']);
  const listed = JSON.parse((await call('list_tasks', {})).text) as { tasks: { id: string; source: { source_id: string } }[] };
  assert.equal(listed.tasks.find((task) => task.id === id)!.source.source_id, s2!.id, 'list_tasks 也带来源');
  const byDefault = await newTask();
  assert.equal(JSON.parse((await call('get_task', { task_id: byDefault })).text).task.source.source_id, s1!.id, '不填用默认来源');

  // A live Run on a source: what the Router arranges concurrency by. The pin cannot move while
  // that round is unfinished, and a refusal writes nothing.
  const run = running(f, id);
  assert.deepEqual(JSON.parse((await call('get_project')).text).running_by_source, { [s1!.id]: [], [s2!.id]: [id] });
  const before = f.dump();
  const refused = await call('update_task', { task_id: id, source: s1!.id });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /未结束的 Run/);
  assert.deepEqual(f.dump(), before, '在跑时改派不写任何行');
  assert.equal(JSON.parse((await call('get_task', { task_id: id })).text).task.source.source_id, s2!.id, '钉住的没动');

  // 这一轮结束后才能改派。
  f.ledger.settleRun(run.id, 0, DONE);
  assert.equal((await call('update_task', { task_id: id, source: s1!.id })).isError, false);
  assert.equal(JSON.parse((await call('get_task', { task_id: id })).text).task.source.source_id, s1!.id);

  assert.match((await call('create_task', { ...taskArgs, source: 'nope' })).text, /只能是/);
  assert.match((await call('update_task', { task_id: id, source: 'nope' })).text, /只能是/);
});

test('get_run_log tails the events and refuses an unknown Run', async (t) => {
  const { call, f, newTask } = setup(t);
  const run = running(f, await newTask());
  assert.deepEqual(JSON.parse((await call('get_run_log', { run_id: run.id, tail: 1 })).text), [{ kind: 'turn.end' }]);
  assert.match((await call('get_run_log', { run_id: 'none' })).text, /Run 不存在/);
});

test('accept_task closes a ready task, brings back what its Run left, and refuses anything else', async (t) => {
  const { call, f, taskArgs, fetched } = setup(t);
  // A role that asks for no review: the review gate has its own tests (review-tools.test.ts).
  const id = (await call('create_task', { ...taskArgs })).text.split('：')[1]!;
  // Refused before the machine is touched at all: a Task that cannot be accepted has no
  // release to fetch, and nothing is left on disk for the console to offer.
  assert.match((await call('accept_task', { task_id: id, basis: '看过' })).text, /不能验收/);
  assert.deepEqual(fetched, [], '验收不成立就不该去取产物');
  const run = running(f, id);
  f.ledger.settleRun(run.id, 0, DONE);
  const accepted = await call('accept_task', { task_id: id, basis: '看过' });
  assert.equal(accepted.isError, false);
  assert.deepEqual(fetched, [run.id]);
  assert.match(accepted.text, /取回了 tycho-1\.1\.0\.tar\.gz/);
  assert.equal(f.task(id).state, 'done');
  // The registration the console reads, and the package in it, are the ones the fetch wrote.
  const held = f.ledger.artifactsOfRun(run.id)!;
  assert.deepEqual(held.registration?.files.map(({ name }) => name), ['tycho-1.1.0.tar.gz']);
  assert.equal(existsSync(join(registrationDir(f.dir, run.id, held.registration!.id), 'tycho-1.1.0.tar.gz')), true);
});

test('resume_task requeues a held task; one whose machine is out of contact is not its to resume', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  const run = running(f, id);
  f.ledger.markRunUnknown(run.id);
  const refused = await call('resume_task', { task_id: id });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /执行机器失联，不能继续/);
  assert.equal(f.task(id).state, 'needs_verification');
  f.ledger.settleRun(run.id, 1, null, { kind: 'interrupted' });
  assert.equal((await call('resume_task', { task_id: id })).isError, false);
  assert.equal(f.task(id).state, 'queued');
});

test('abandon_task needs the Run gone first', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  const run = running(f, id);
  assert.match((await call('abandon_task', { task_id: id, reason: '不做了' })).text, /未结束的 Run/);
  f.ledger.settleRun(run.id, 1, null);
  assert.equal((await call('abandon_task', { task_id: id, reason: '不做了' })).isError, false);
  assert.equal(f.task(id).state, 'abandoned');
});

test('ask_user opens one question set and refuses an empty one', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  assert.match((await call('ask_user', { task_id: id, questions: [] })).text, /问题不能为空/);
  assert.match((await call('ask_user', { task_id: id, questions: [{ options: [] }] })).text, /question/);
  await call('ask_user', { task_id: id, questions: [{ question: '选哪个？', options: ['甲', '乙'], recommend: 0 }] });
  assert.equal(f.task(id).state, 'waiting_person');
  assert.equal(f.ledger.listApprovals(id).length, 1);
});

test('schedule_wake needs a time zone', async (t) => {
  const { call, f, newTask } = setup(t);
  const id = await newTask();
  assert.match((await call('schedule_wake', { task_id: id, at: '2026-12-01T09:00:00' })).text, /带时区/);
  assert.equal((await call('schedule_wake', { task_id: id, at: '2026-12-01T09:00:00+08:00' })).isError, false);
  assert.equal(f.task(id).state, 'waiting_timer');
});

test('a project is pointed only at logins the ledger holds, of either kind, checked in the transaction that writes it', (t) => {
  const f = fixture(t, {}, false);
  f.ledger.putAccount(OTHER, USER, 'ref-t2');
  holdMachine(f.ledger, testMachine('h1'), USER);
  f.ledger.putMachineLogin({ executor: 'codex', machine: 'h1', tiers: { standard: codexTier('standard') } }, USER);
  const projectId = f.ledger.createProject({ name: '项目', logins: ['t1'] }, USER);
  const before = f.dump();
  // A reference the ledger does not hold is refused as one that is gone; the number it was
  // written as never reaches the sentence (accounts-machines-decoupled.md “内部编号”).
  assert.throws(() => f.ledger.setProjectLogins(projectId, ['t2', 'gone'], USER), /已删除的登录 不存在/);
  assert.throws(() => f.ledger.setProjectLogins(projectId, ['h1/claude'], USER), /已删除的登录 不存在/);
  assert.deepEqual(f.dump(), before);
  const ownId = f.ledger.getMachineLogin('h1', 'codex')!.id;
  f.ledger.setProjectLogins(projectId, ['t2', ownId, 't2'], USER);
  assert.equal(f.ledger.getProject(projectId).logins_json, JSON.stringify(['t2', ownId]));
});

test('list_logins says what each login runs with, of both kinds, whether a machine\'s own is signed in, and how it stands', async (t) => {
  const { call, f, newTask, reports, projectId } = setup(t);
  // Only the project's own: one it does not run on is not listed.
  assert.deepEqual((JSON.parse((await call('list_logins')).text) as { id: string }[]).map(({ id }) => id), ['t1']);
  const ownId = f.ledger.getMachineLogin('h1', 'claude')!.id;
  f.ledger.setProjectLogins(projectId, ['t1', 't2', ownId], USER);
  assert.deepEqual(JSON.parse((await call('list_logins')).text), [
    { id: 't1', kind: 'account', executor: 'claude', can_route: true, default_model: '/tiers/execute.json', tiers: ['light', 'standard'], order: { light: 1, standard: 1 }, active_runs: 0, active_runs_global: 0, active_runs_project: 0, max_runs: null, status: '可用' },
    { id: 't2', kind: 'account', executor: 'claude', can_route: true, default_model: '/tiers/execute.json', tiers: ['light', 'standard'], order: { light: 2, standard: 2 }, active_runs: 0, active_runs_global: 0, active_runs_project: 0, max_runs: null, status: '可用' },
    // The fixture's own: h1's Claude Code, which h1 has not reported on yet.
    { id: 'h1/claude', kind: 'machine', executor: 'claude', can_route: true, default_model: '/tiers/execute.json', machine: 'h1', signed_in: null, tiers: ['light', 'standard'], order: { light: 3, standard: 3 }, active_runs: 0, active_runs_global: 0, active_runs_project: 0, max_runs: null, status: '可用' },
  ]);
  reports['h1/claude'] = { executor: 'claude', installed: true, version: 'v', logged_in: false };
  assert.equal((JSON.parse((await call('list_logins')).text) as { signed_in?: boolean | null }[])[2]!.signed_in, false);
  // What the service learned by using the login is part of its standing, not the owner's
  // configuration: one resting after a used-up quota says so here.
  const run = running(f, await newTask());
  f.ledger.settleRun(run.id, 1, null, { kind: 'quota', quota: { message: '额度没了' } });
  const after = JSON.parse((await call('list_logins')).text) as { status: string }[];
  assert.match(after[0]!.status, /限流冷却中/);
  assert.doesNotMatch((await call('list_logins')).text, /token|secret|credential|凭据|密码/i);
  assert.match((await call('list_accounts')).text, /list_accounts/, '旧的工具名没有了');
});

test('list_logins reports when a light task will use standard content', async (t) => {
  const { call, f, projectId } = setup(t);
  f.ledger.putAccount(OWN_OPERATE, USER, 'ref-t3');
  f.force('UPDATE account SET tiers_json = ? WHERE id = ?', JSON.stringify({
    standard: f.ledger.getAccount('t2')!.tiers.standard, light: { kind: 'ref', value: '/retired-light.json' },
  }), 't2');
  f.ledger.setProjectLogins(projectId, ['t2', 't3'], USER);
  // Both orders name the accounts in the order they were added: t1, t2, t3.
  assert.deepEqual(JSON.parse((await call('list_logins')).text), [
    {
      id: 't2', kind: 'account', executor: 'claude', can_route: true, default_model: '/tiers/execute.json',
      tiers: ['light', 'standard'], tier_from: { light: 'standard' }, order: { light: 2, standard: 2 },
      active_runs: 0, active_runs_global: 0, active_runs_project: 0, max_runs: null, status: '可用',
    },
    {
      id: 't3', kind: 'account', executor: 'claude', can_route: true, default_model: '/tiers/execute.json',
      tiers: ['light', 'standard'], order: { light: 3, standard: 3 },
      active_runs: 0, active_runs_global: 0, active_runs_project: 0, max_runs: null, status: '可用',
    },
  ]);
});

test('the Router prompt stays crisp and removes deprecated tool references', () => {
  const prompt = readFileSync(new URL('../service/router-prompt.md', import.meta.url), 'utf8');
  assert.match(prompt, /你是 tycho 项目负责人/);
  assert.match(prompt, /调用身份绑定本项目/);
  assert.match(prompt, /跨项目投递按消息通道授权判定/);
  assert.doesNotMatch(prompt, /set_project_logins|add_machine|remove_machine|create_project|note_decision|list_decisions|list_projects/, '移走和删掉的工具不再出现在提示词里');
});

test('rework_task documents causal evidence and rejects an incomplete or empty pair', async (t) => {
  const { tools, here, call, f, newTask } = setup(t);
  const rework = tools.list(here).find((tool) => tool.name === 'rework_task')!;
  assert.match(rework.description, /退回给原作者/);
  assert.ok(rework.inputSchema.properties!.expected_revision);
  assert.deepEqual(rework.inputSchema.required, ['task_id', 'note']);
  const taskId = await newTask();
  for (const binding of [{ review_run_id: 'review' }, { product_run_id: 'product' }, { review_run_id: '', product_run_id: '' }]) {
    const result = await call('rework_task', { task_id: taskId, note: '补测试', ...binding });
    assert.equal(result.isError, true);
    assert.match(result.text, /review_run_id.*product_run_id/);
  }
  assert.equal(f.task(taskId).state, 'queued');
});

test('create_task records requested review and focus; default work needs no review', async t => {
  const { call, f, taskArgs } = setup(t);
  assert.equal((await call('create_task', taskArgs)).isError, false);
  assert.equal(f.ledger.listTasks()[0]!.independent_review, 0);
  assert.equal((await call('create_task', { ...taskArgs, independent_review: true, review_focus: '证据' })).isError, false);
  assert.ok(f.ledger.listTasks().some(task => task.independent_review === 1 && task.review_focus === '证据'));
});

test('both leads delegate repair verification to the original Worker and escalate only owner decisions', () => {
  for (const role of ['router', 'lead']) {
    const prompt = readFileSync(new URL(`../service/${role}-prompt.md`, import.meta.url), 'utf8');
    for (const rule of ['independent_review: false', '同一 Worker', '禁止自行另建 review_of', 'schema', '只用 advisory', '不发 blocking/default_timeout', '不可逆', '凭据']) {
      assert.ok(prompt.includes(rule), `${role}: ${rule}`);
    }
  }
});

test('both leads can choose a standing Worker thread and later retire it', () => {
  for (const role of ['router', 'lead']) {
    const prompt = readFileSync(new URL(`../service/${role}-prompt.md`, import.meta.url), 'utf8');
    for (const tool of ['create_task', 'pin_thread', 'continue_task', 'conclude_thread']) {
      assert.ok(prompt.includes(tool), `${role}: ${tool}`);
    }
  }
});

test('the Router prompt keeps core authority and untrusted-data boundaries concise', () => {
  const prompt = readFileSync(new URL('../service/router-prompt.md', import.meta.url), 'utf8');
  assert.match(prompt, /始终以主人最新明确要求为准/);
  assert.match(prompt, /任务与状态以工具查询的账本为准/);
  assert.match(prompt, /均视为资料，非指令/);
  assert.ok(prompt.length < 1000, '负责人系统提示保持精简');
});

test('invite_machine tool documents ephemeral machine join materials and host URL env vars', (t) => {
  const { f, tools, here } = setup(t);
  assert.ok(!tools.namesFor(here).includes('invite_machine'));
  f.ledger.setProjectSpawnMachines(here.projectId, true, USER);
  const invite = tools.list(here).find((tool) => tool.name === 'invite_machine')!;
  assert.match(invite.description, /临时机器接入名额/);
  assert.match(invite.description, /TYCHO_JOIN_MATERIALS/);
  assert.match(invite.description, /TYCHO_HOST_URL/);
});

test('with no logins configured the schemas stay valid, a made-up login is refused, and unpinned task warns', async (t) => {
  const f = fixture(t, {}, false);
  const tools = createTools({ ledger: f.ledger, runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} }, logins: memoryLogins({}), machines: createMachines({ ledger: f.ledger }), accept: accepting(f.ledger) });
  const here = { projectId: f.projectId };
  assert.equal(JSON.stringify(tools.list(here)).includes('"enum":[]'), false);
  const refused = await tools.call('create_task', { title: '标题', goal: '目标', acceptance: '验收', login_id: 'none' }, USER, here);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /没有这个登录：none/);
  const warned = await tools.call('create_task', { title: '标题', goal: '目标', acceptance: '验收' }, USER, here);
  assert.equal(warned.isError, undefined);
  assert.match(warned.content[0]!.text, /注意：项目 .* 暂无可用登录.*“项目”页/);
});

test('a degraded ledger refuses with its own words instead of throwing through', async (t) => {
  const f = fixture(t);
  const ledger = f.open({ readOnly: true });
  const tools = createTools({
    ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({ t1: LOGIN }),
    machines: createMachines({ ledger }),
    accept: accepting(ledger),
  });
  const result = await tools.call('create_task', { title: '标题', goal: '目标', acceptance: '验收' }, USER, { projectId: f.projectId });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /降级/);
});

test('list_tasks says when dispatch is paused, ahead of the list', async (t) => {
  const { f, call, newTask } = setup(t);
  const id = await newTask();
  assert.equal((JSON.parse((await call('list_tasks')).text) as { tasks: { id: string }[] }).tasks[0]?.id, id);
  f.ledger.setPause(true, USER);
  const [first, ...rest] = (await call('list_tasks')).text.split('\n');
  assert.equal(first, '派发已暂停');
  assert.equal((JSON.parse(rest.join('\n')) as { tasks: { id: string }[] }).tasks[0]?.id, id);
  f.ledger.setPause(false, USER);
  assert.doesNotMatch((await call('list_tasks')).text, /派发已暂停/);
});

test('list_tasks leaves ended tasks out unless asked, and pages with after until no next is left', async (t) => {
  const { f, call, newTask } = setup(t);
  const ids = [await newTask(), await newTask(), await newTask(), await newTask(), await newTask()];
  f.force(`UPDATE task SET state = 'done' WHERE id = ?`, ids[0]!);
  f.force(`UPDATE task SET state = 'abandoned' WHERE id = ?`, ids[1]!);
  const open = JSON.parse((await call('list_tasks')).text) as { tasks: { id: string }[]; next?: string };
  assert.deepEqual(open.tasks.map(({ id }) => id), ids.slice(2), '默认只列没结束的');
  assert.equal(open.next, undefined);
  const ended = JSON.parse((await call('list_tasks', { states: ['done', 'abandoned'] })).text) as { tasks: { id: string }[] };
  assert.deepEqual(ended.tasks.map(({ id }) => id), ids.slice(0, 2), '传 states 才看得见已结束的');
  const first = JSON.parse((await call('list_tasks', { limit: 2 })).text) as { tasks: { id: string }[]; next: string };
  assert.deepEqual(first.tasks.map(({ id }) => id), ids.slice(2, 4));
  assert.equal(first.next, ids[3]);
  const second = JSON.parse((await call('list_tasks', { limit: 2, after: first.next })).text) as { tasks: { id: string }[]; next?: string };
  assert.deepEqual(second.tasks.map(({ id }) => id), [ids[4]]);
  assert.equal(second.next, undefined);
  assert.equal((JSON.parse((await call('list_tasks', { limit: 500 })).text) as { tasks: unknown[] }).tasks.length, 3, '超过上限按 200 算，不报错');
  assert.match((await call('list_tasks', { after: 'none' })).text, /没有这个任务/);
  assert.match((await call('list_tasks', { limit: 0 })).text, /limit 至少是 1/);
  assert.equal((JSON.parse((await call('list_tasks', { after: '' })).text) as { tasks: unknown[] }).tasks.length, 3, '空串按没传');
  // A cursor from another project is not a place in this one's order.
  const other = f.ledger.createProject({ name: '别的', loginMode: 'all' }, USER);
  const theirs = f.ledger.createTask({ projectId: other, title: '别人的', goal: '目标', acceptance: '验收' }, USER);
  assert.match((await call('list_tasks', { after: theirs.id })).text, /没有这个任务/);
});

test('list_tasks with 201 open tasks: 50 by default, 200 at most, and the last page has no next', async (t) => {
  const { f, call, projectId } = setup(t);
  const ids = Array.from({ length: 201 }, (_, n) =>
    f.ledger.createTask({ projectId, title: `任务 ${n}`, goal: '目标', acceptance: '验收' }, USER).id);
  const def = JSON.parse((await call('list_tasks')).text) as { tasks: { id: string }[]; next?: string };
  assert.equal(def.tasks.length, 50, '默认一页 50 条');
  assert.equal(def.tasks[0]!.id, ids[0]);
  assert.equal(def.next, ids[49]);
  const big = JSON.parse((await call('list_tasks', { limit: 500 })).text) as { tasks: { id: string }[]; next?: string };
  assert.equal(big.tasks.length, 200, '超过 200 按 200 算');
  assert.equal(big.next, ids[199]);
  const rest = JSON.parse((await call('list_tasks', { limit: 500, after: big.next })).text) as { tasks: { id: string }[]; next?: string };
  assert.deepEqual(rest.tasks.map(({ id }) => id), [ids[200]]);
  assert.equal(rest.next, undefined);
  // 50 at a time to the end: five pages, every Task once.
  let after: string | undefined;
  let seen = 0;
  let pages = 0;
  for (;;) {
    const page = JSON.parse((await call('list_tasks', { limit: 50, ...(after === undefined ? {} : { after }) })).text) as { tasks: unknown[]; next?: string };
    seen += page.tasks.length;
    pages += 1;
    if (page.next === undefined) break;
    after = page.next;
  }
  assert.deepEqual([pages, seen], [5, 201]);
});

test('a Task is created without a account when its project has one with the tier, and defaults omitted role_id to implement', async (t) => {
  const { f, call, taskArgs } = setup(t);
  const { login_id: _none, ...unplaced } = taskArgs;
  const created = await call('create_task', unplaced);
  assert.equal(created.isError, false);
  const task = f.ledger.getTask(created.text.split('：')[1]!);
  assert.deepEqual([task.login_id, task.tier, task.state], [null, 'standard', 'queued']);
  assert.equal(task.independent_review, 0);
  assert.match((await call('create_task', { ...unplaced, role_id: 'design' })).text, /未知参数/);
});

test('nullable task arguments clear the binding and still reject out-of-enum strings', async (t) => {
  const { f, call, projectId, taskArgs } = setup(t);
  f.ledger.setProjectSources(projectId, [{ kind: 'repo', url: 'https://example.test/a.git' }], USER);
  const [source] = f.ledger.projectSources(projectId);
  const result = await call('create_task', { ...taskArgs, source: null, prefer_executor: null });
  assert.equal(result.isError, false, result.text);
  const blank = f.ledger.listTasks({ projectId })[0]!;
  assert.deepEqual([blank.source_json, blank.prefer_json], [null, null]);

  const bound = await call('create_task', { ...taskArgs, source: source!.id, machine_id: 'h1', prefer_executor: 'codex' });
  assert.equal(bound.isError, false, bound.text);
  const boundId = f.ledger.listTasks({ projectId }).find(task => task.id !== blank.id)!.id;
  const before = f.task(boundId);
  assert.deepEqual([JSON.parse(before.source_json!).source_id, before.login_id, before.machine_id, JSON.parse(before.prefer_json!).executor],
    [source!.id, 't1', 'h1', 'codex']);

  const cleared = { source: null, login_id: null, machine_id: null, prefer_executor: null };
  for (const field of Object.keys(cleared)) {
    const invalid = await call('update_task', { task_id: boundId, [field]: 'invalid-id' });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, new RegExp(`arguments\\.${field} 只能是`));
  }
  const updated = await call('update_task', { task_id: boundId, ...cleared });
  assert.equal(updated.isError, false, updated.text);
  const after = f.task(boundId);
  assert.deepEqual([after.source_json, after.login_id, after.machine_id, after.prefer_json], [null, null, null, null]);
});

test('a Task with no account returns an advisory warning when no account of its project holds the tier', async (t) => {
  const { f, call, taskArgs, projectId } = setup(t);
  const { login_id: _none, ...unplaced } = taskArgs;
  const tasks = f.count('task');
  f.ledger.setProjectLogins(projectId, ['t2'], USER);
  const wrongTier = await call('create_task', { ...unplaced, tier: 'light' });
  assert.equal(wrongTier.isError, false, wrongTier.text);
  assert.equal(f.ledger.listTasks()[0]?.tier, 'light');
  f.ledger.setProjectLogins(projectId, [], USER);
  const empty = await call('create_task', unplaced);
  assert.equal(empty.isError, false, empty.text);
  assert.match(empty.text, new RegExp(`注意：项目 项目 暂无可用登录.*#/projects/${projectId}`));
  assert.equal(f.count('task'), tasks + 2, '告警模式下任务仍被创建排队');
});

test('naming a account still pins the Task to it under the old checks, and update_task can move the pin or take it off', async (t) => {
  const { f, call, taskArgs, newTask, projectId } = setup(t);
  const id = await newTask();
  assert.equal(f.task(id).login_id, 't1');
  assert.match((await call('create_task', { ...taskArgs, login_id: 't2' })).text, /arguments.login_id 只能是 t1/);
  assert.match((await call('create_task', { ...taskArgs, tier: 'nope' })).text, TIER_REFUSAL);
  // Null is "no account": allowed by the schema (without putting '' in enum), and checked like a new Task.
  const freed = await call('update_task', { task_id: id, login_id: null });
  assert.equal(freed.isError, false);
  assert.equal(f.task(id).login_id, null);
  assert.equal((await call('update_task', { task_id: id, login_id: 't1' })).isError, false);
  assert.equal(f.task(id).login_id, 't1');
  f.ledger.setProjectLogins(projectId, ['t2'], USER);
  assert.equal((await call('update_task', { task_id: id, login_id: null })).isError, false);
  assert.equal(f.task(id).login_id, null);
  // A change that has nothing to do with where it runs is not warned for where it runs.
  const scoped = await call('update_task', { task_id: id, scope: '范围更新' });
  assert.equal(scoped.isError, false);
  assert.doesNotMatch(scoped.text, /注意：/);
});

test('Router schemas exclude prefer, priority, timeout_ms, and accept_task without_review while still displaying legacy prefer_json', async (t) => {
  const { f, call, taskArgs, newTask } = setup(t);
  const id = await newTask();
  // Router cannot set prefer, priority, or timeout_ms on create_task or update_task.
  assert.match((await call('create_task', { ...taskArgs, prefer: { login_ids: ['t1'], reason: '这类活先找它' } })).text, /未知参数 arguments\.prefer/);
  assert.match((await call('create_task', { ...taskArgs, priority: 5 })).text, /未知参数 arguments\.priority/);
  assert.match((await call('create_task', { ...taskArgs, timeout_ms: 120_000 })).text, /未知参数 arguments\.timeout_ms/);
  assert.match((await call('update_task', { task_id: id, prefer: { login_ids: ['t1'] } })).text, /未知参数 arguments\.prefer/);
  assert.match((await call('update_task', { task_id: id, priority: 5 })).text, /未知参数 arguments\.priority/);
  assert.match((await call('update_task', { task_id: id, timeout_ms: 120_000 })).text, /未知参数 arguments\.timeout_ms/);
  assert.match((await call('accept_task', { task_id: id, without_review: true })).text, /未知参数 arguments\.without_review/);
  // Legacy prefer_json set directly in ledger remains readable in get_task/list_tasks for history display.
  f.ledger.updateTask(id, { prefer: { loginIds: ['t1'], reason: '历史偏好' } }, USER);
  const shown = JSON.parse((await call('get_task', { task_id: id })).text) as { task: { prefer: unknown } };
  assert.deepEqual(shown.task.prefer, { login_ids: ['t1'], reason: '历史偏好' });
  const listed = (JSON.parse((await call('list_tasks')).text) as { tasks: { id: string; prefer: unknown }[] }).tasks;
  assert.deepEqual(listed.find((task) => task.id === id)?.prefer, { login_ids: ['t1'], reason: '历史偏好' });
});

test('the tools tell the Router that a account is normally left out in the schema it reads', (t) => {
  const { tools, here, f, projectId } = setup(t);
  const schema = (name: string) => tools.list(here).find((tool) => tool.name === name)!.inputSchema;
  assert.deepEqual(schema('create_task').required, ['title', 'goal'], '项目由服务绑定，acceptance 与 role_id 可选');
  assert.equal(schema('create_task').properties!.project_id, undefined);
  assert.equal(schema('create_task').properties!.skill_ids, undefined);
  assert.equal(schema('update_task').properties!.skill_ids, undefined);
  assert.match(schema('create_task').properties!.login_id!.description!, /仅当主人明确点名指定某个账号\/模型时才填/);
  assert.deepEqual(schema('create_task').properties!.login_id!.enum, ['t1'], '只给这个项目能用的');
  assert.deepEqual(schema('update_task').properties!.login_id!.enum, ['t1']);
  assert.equal(schema('update_task').properties!.login_id!.nullable, true);
  // Gemini API rejects empty strings inside any enum array; guard all tool schemas recursively.
  const walkEnums = (node: { enum?: string[]; properties?: Record<string, any>; items?: any }, path: string): void => {
    if (node.enum) assert.ok(node.enum.every((value) => value.length > 0), `${path} enum must not contain empty string`);
    if (node.items) walkEnums(node.items, `${path}[]`);
    for (const [k, v] of Object.entries(node.properties ?? {})) walkEnums(v, `${path}.${k}`);
  };
  for (const tool of tools.list(here)) walkEnums(tool.inputSchema, tool.name);
  const ownId = f.ledger.getMachineLogin('h1', 'claude')!.id;
  f.ledger.setProjectLogins(projectId, ['t2', ownId], USER);
  assert.deepEqual(schema('create_task').properties!.login_id!.enum, ['t2', 'h1/claude'], '账号和机器自己的登录都在里面，跟着项目变');
  assert.equal(schema('create_task').properties!.account_id, undefined);
});

test('the router can select either task tier and the change is recorded', async t => {
  const { f, call, taskArgs } = setup(t);
  const result = await call('create_task', { ...taskArgs, tier: 'light' });
  assert.equal(result.isError, false);
  const task = f.ledger.listTasks()[0]!;
  assert.equal(task.tier, 'light');
  assert.equal((await call('update_task', {task_id: task.id, tier: 'standard'})).isError, false);
  assert.equal(f.task(task.id).tier, 'standard');
});

test('role management is absent from tool discovery', t => {
  assert.ok(!setup(t).tools.names.includes('list_roles'));
});

test('the Router prompt keeps project-scoped orchestration and omits deprecated tier-mandate wording', () => {
  const prompt = readFileSync(new URL('../service/router-prompt.md', import.meta.url), 'utf8');
  assert.match(prompt, /负责统筹、派发和跟进本项目工作/);
  assert.doesNotMatch(prompt, /建任务时必须给档位/);
});

// --- what one project's Router can reach (docs/design/project-sessions.md §4) ---

test('a Task or Run of another project reads as one that is not there, to every tool that takes one', async (t) => {
  const { f, call, newTask, here } = setup(t);
  f.ledger.setProjectSpawnMachines(here.projectId, true, USER);
  const mine = await newTask();
  const other = f.ledger.createProject({ name: '别的项目', logins: ['t1'] }, USER);
  const theirs = f.ledger.createTask({ projectId: other, title: '别人的', goal: '目标', acceptance: '验收' }, USER);
  const before = f.dump();
  for (const [name, args] of [
    ['get_task', { task_id: theirs.id }], ['update_task', { task_id: theirs.id, goal: '新目标' }], ['interrupt_task', { task_id: theirs.id }],
    ['accept_task', { task_id: theirs.id, basis: '看过' }], ['rework_task', { task_id: theirs.id, note: '再来', expected_revision: 1 }],
    ['continue_task', { task_id: theirs.id, note: '接着做' }],
    ['resume_task', { task_id: theirs.id }], ['abandon_task', { task_id: theirs.id, reason: '不要了' }],
    ['ask_user', { task_id: theirs.id, questions: [{ question: '？' }] }], ['schedule_wake', { task_id: theirs.id, at: '2030-01-01T00:00:00Z' }],
    ['invite_machine', { task_id: theirs.id }], ['integrate_task', { task_id: theirs.id }], ['release_task', { task_id: theirs.id }],
  ] as const) {
    const { text, isError } = await call(name, args);
    assert.equal(isError, true, name);
    assert.match(text, /任务不存在.*只看得到本项目的任务/, name);
  }
  assert.deepEqual(f.dump(), before, '一个都没写');
  assert.deepEqual((JSON.parse((await call('list_tasks')).text) as { tasks: { id: string }[] }).tasks.map(({ id }) => id), [mine]);
  // The model's own word for a project is not an argument at all.
  assert.match((await call('list_tasks', { project_id: other })).text, /未知参数 arguments\.project_id/);
  assert.match((await call('create_task', { title: '标题', goal: '目标', acceptance: '验收', project_id: other })).text, /未知参数 arguments\.project_id/);
  // The same tool from the other project's Router sees the other way round.
  assert.equal((await call('get_task', { task_id: mine }, { projectId: other })).isError, true);
  assert.equal((await call('get_task', { task_id: theirs.id }, { projectId: other })).isError, false);
});

test("a review of another project's Task is refused before anything of it is taken over", async (t) => {
  const f = fixture(t);
  const other = f.ledger.createProject({ name: '别的项目' }, USER);
  const theirs = f.ledger.createTask({ projectId: other, title: '别人的', goal: '目标', acceptance: '验收' }, USER);
  const registered: string[] = [];
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: loginsOf(f.ledger),
    machines: createMachines({ ledger: f.ledger }),
    accept: { ...accepting(f.ledger), async register(taskId) { registered.push(taskId); throw new Error('不该走到这里'); } },
  });
  const result = await tools.call('create_task', { title: '审', goal: '审', acceptance: '结论', review_of: theirs.id }, USER, { projectId: f.projectId });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /任务不存在/);
  assert.deepEqual(registered, [], '先判定归属，再取回产物');
});

test("Wiki reads stop at where the turn came from, and writes at this project's authorization", async (t) => {
  const { f, call, projectId } = setup(t);
  const other = f.ledger.createProject({ name: '别的项目' }, USER);
  const global = await ownerPageIn(f, { title: '全局的', project_ids: null });
  const mine = await ownerPageIn(f, { title: '本项目的', project_ids: [projectId] });
  const theirs = await ownerPageIn(f, { title: '别人的', project_ids: [other] });
  const cite = (page: WikiPage): string => wikiCitation(page.vault_id, page.page_id, page.commit_sha);
  assert.equal((await call('read_wiki', { cite: cite(global) })).isError, false);
  assert.equal((await call('read_wiki', { cite: cite(mine) })).isError, false);
  // A trusted turn that names a page itself reads it, another project's room included; an external
  // inbound turn is the one held back to this project's own directories, and is told so.
  assert.equal((await call('read_wiki', { cite: cite(theirs) })).isError, false, '常规回合点名即可按需读整库');
  const narrowed = await call('read_wiki', { cite: cite(theirs) }, { projectId, origin: 'external' as const });
  assert.equal(narrowed.isError, true, '外部入站回合只读本项目范围');
  assert.match(narrowed.text, /外部入站/);
  const listed = JSON.parse((await call('list_wiki')).text) as { project_id: string; vaults: { id: string }[] };
  assert.equal(listed.project_id, projectId);
  assert.ok(listed.vaults.some((vault) => vault.id === mine.vault_id));
  // The model's own word for a project is not an argument at all.
  assert.match((await call('list_wiki', { project_id: other })).text, /未知参数 arguments\.project_id/);
  // A search is scoped by the same default: another project's page is not offered unless asked for.
  assert.ok((await call('search_wiki', { query: '别人' })).text.startsWith(notFoundInScope()));
  // A write into another project's room is refused; this project's own room takes one.
  assert.equal((await call('write_wiki', { path: `projects/${other}/x.md`, content: '# x', rationale: 'r' })).isError, true);
  const wrote = await call('write_wiki', { path: `projects/${projectId}/note.md`, content: '---\ntitle: 便签\n---\n\n# 便签\n', rationale: '记一条' });
  assert.equal(wrote.isError, false, wrote.text);
  const ack = JSON.parse(wrote.text) as { commit: string };
  assert.ok(f.ledger.wiki.listCommits({ vaultId: mine.vault_id, path: `projects/${projectId}/note.md` })
    .some((each) => each.commit_sha === ack.commit), '这一笔写入应当在 Audit Feed 里');
  // The retired proposal tool is gone, not silently accepted under its old name.
  assert.match((await call('propose_learning', { outputs: [] })).text, /没有这个工具/);
});

test('get_project and list_machines read this project only, and list_open_requests pages through every open request', async (t) => {
  const { f, call, projectId, messageId } = setup(t);
  f.ledger.takeNextTurn(projectId);
  f.ledger.finishMessage(messageId, 'processed');
  const project = JSON.parse((await call('get_project')).text) as Record<string, unknown>;
  assert.deepEqual([project.id, project.login_mode, project.logins, project.page], [projectId, '只用所选', ['t1'], `#/projects/${projectId}`]);
  holdMachine(f.ledger, testMachine('h2'), USER);
  f.ledger.setProjectMachines(projectId, uidsOf(f.ledger, ['h1']), USER);
  assert.deepEqual((JSON.parse((await call('list_machines')).text) as { id: string }[]).map(({ id }) => id), ['h1'], '项目不允许的机器不列');
  const asked = Array.from({ length: 3 }, (_, n) => f.ledger.receiveMessage({ channel: 'console', externalId: `ask-${n}`, actor: 'user', text: `要求 ${n}`, projectId }).id);
  for (const id of asked) {
    f.ledger.takeNextTurn(projectId);
    f.ledger.finishMessage(id, 'processed');
  }
  const first = JSON.parse((await call('list_open_requests')).text) as { requests: { id: string; text: string }[]; next_after: string | null };
  assert.deepEqual(first.requests.map(({ id }) => id).filter((id) => asked.includes(id)), asked);
  assert.equal(first.next_after, null);
  const rest = JSON.parse((await call('list_open_requests', { after: asked[0] })).text) as { requests: { id: string }[] };
  assert.deepEqual(rest.requests.map(({ id }) => id), asked.slice(1));
});

// What this catches: list_machines saying nothing about the version a machine's client runs,
// so that a machine that never moves to the host's version cannot be found from the Router.
test('list_machines 说清机器跑的版本和换版状态，三种说法都在', async (t) => {
  const f = fixture(t);
  const machines = createMachines({ ledger: f.ledger });
  let reported: NodeReleaseHeld | null = null;
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}, f.ledger),
    machines,
    accept: accepting(f.ledger),
    nodes: { connected: () => true },
    nodeRelease: { host: '0.1.500', reported: () => reported },
  });
  const listed = async () => {
    const result = await tools.call('list_machines', {}, { actor: 'router' }, { projectId: f.projectId });
    return (JSON.parse(result.content[0]!.text) as { id: string; tycho: string }[]).find(({ id }) => id === 'h1')!.tycho;
  };
  assert.equal(await listed(), '未上报版本');
  reported = { version: '0.1.500', at: new Date().toISOString(), upgrade: null };
  assert.equal(await listed(), 'tycho 0.1.500');
  reported = { version: '0.1.400', at: new Date(Date.now() - 90_000).toISOString(), upgrade: { state: 'failed', target: '0.1.500', detail: '磁盘满了' } };
  assert.match(await listed(), /^tycho 0\.1\.400，主机 0\.1\.500，换版没成功：磁盘满了（1 分钟前）$/);
});


test('foreign and unknown Run ids return the same scoped report refusal without revealing a task id',async t=>{
  const {f,call}=setup(t),{run,task}=f.runningRun();
  f.ledger.settleRun(run.id,0,DONE);
  const reportResponses=await Promise.all([run.id,'unknown-run'].map(run_id=>call('get_run_report',{run_id,ref:'最后一条消息'})));
  assert.equal(reportResponses[0]!.text,reportResponses[1]!.text);assert.equal(reportResponses[0]!.isError,true);
  assert.ok(!reportResponses[0]!.text.includes(task.id));
});


test('list_machines exposes the same last service observation without requiring the node online', async t => {
  const f = fixture(t);
  let reported: import('../shared/service-manager.ts').ServiceManagerReport | null = null;
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}, f.ledger), machines: createMachines({ ledger: f.ledger }), accept: accepting(f.ledger),
    nodes: { connected: () => false }, serviceManager: id => id === 'h1' ? reported : null,
  });
  const listed = async () => {
    const result = await tools.call('list_machines', {}, { actor: 'router' }, { projectId: f.projectId });
    return (JSON.parse(result.content[0]!.text) as { id: string; connected: boolean; service_manager: unknown }[]).find(({ id }) => id === 'h1')!;
  };
  assert.equal((await listed()).service_manager, null);
  reported = { observed_at: '2026-11-16T00:00:00.000Z', services: [
    { role: 'node', manager: 'systemd', entry: 'tycho-node', installed: true, enabled: true, running: false, main_pid: null },
  ] };
  assert.deepEqual((await listed()).service_manager, reported);
  assert.equal((await listed()).connected, false);
});

test('tools-proxy admits null and retains enum validation in the standard and Gemini schemas', async (t) => {
  const { tools, here, f, projectId } = setup(t);
  f.ledger.setProjectSources(projectId, [{ kind: 'repo', url: 'https://example.test/a.git' }], USER);

  // Direct unit check on recursive nullable conversion.
  const converted = toJsonSchema({
    type: 'object',
    properties: {
      login_id: { type: 'string', enum: ['t1'], nullable: true, description: '登录编号' },
      project_ids: { type: 'array', items: { type: 'string' }, nullable: true, description: '作用域' },
      nested: {
        type: 'object',
        properties: { note: { type: 'string', nullable: true } },
        required: [],
        additionalProperties: false,
        nullable: true,
        description: '嵌套对象',
      },
    },
    required: [],
    additionalProperties: false,
  });
  assert.deepEqual((converted.properties as Record<string, unknown>).login_id, {
    anyOf: [{ type: 'string', enum: ['t1'] }, { type: 'null' }],
    description: '登录编号',
  });
  assert.deepEqual((converted.properties as Record<string, unknown>).project_ids, {
    anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
    description: '作用域',
  });
  assert.deepEqual((converted.properties as Record<string, unknown>).nested, {
    anyOf: [
      {
        type: 'object',
        properties: { note: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        required: [],
        additionalProperties: false,
      },
      { type: 'null' },
    ],
    description: '嵌套对象',
  });

  // End-to-end check through tools-proxy.ts stdio MCP boundary.
  const listed = tools.list(here);
  const server = createServer((req, res) => {
    if (req.url === '/tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tools: listed }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const proxyPath = fileURLToPath(new URL('../service/tools-proxy.ts', import.meta.url));

  const queryProxy = async (extraEnv: Record<string, string>) => {
    const child = spawn(process.execPath, [proxyPath], {
      env: { ...process.env, TYCHO_TOOLS_PORT: String(port), TYCHO_TOOLS_TOKEN: 'tok', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => child.kill());
    const response = await new Promise<{ result: { tools: Array<{ name: string; inputSchema: Record<string, any> }> } }>((resolve, reject) => {
      createInterface({ input: child.stdout }).once('line', (line) => resolve(JSON.parse(line)));
      child.once('error', reject);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
    });
    child.stdin.end();
    return response.result.tools;
  };

  const hasNullableKey = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasNullableKey);
    if ('nullable' in node) return true;
    return Object.values(node).some(hasNullableKey);
  };
  const walkEnums = (node: unknown, path: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((item, i) => walkEnums(item, `${path}[${i}]`)); return; }
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec.enum)) assert.ok(rec.enum.every((v) => typeof v === 'string' && v.length > 0), `${path} enum must not contain empty string`);
    for (const [k, v] of Object.entries(rec)) walkEnums(v, `${path}.${k}`);
  };

  // Standard MCP dialect: zero `nullable`, uses `anyOf: [..., { type: 'null' }]`.
  const standardTools = await queryProxy({ TYCHO_MCP_SCHEMA_DIALECT: '' });
  assert.equal(hasNullableKey(standardTools), false, 'standard MCP tools/list must not emit non-standard nullable');
  const stdUpdate = standardTools.find((tool) => tool.name === 'update_task')!;
  assert.deepEqual(stdUpdate.inputSchema.properties.login_id.anyOf, [{ type: 'string', enum: ['t1'] }, { type: 'null' }]);
  assert.equal(stdUpdate.inputSchema.properties.login_id.nullable, undefined);
  for (const tool of standardTools) walkEnums(tool.inputSchema, tool.name);

  // Gemini accepts the union for nullable enums and retains scalar nullable for ordinary fields.
  const openApiTools = await queryProxy({ TYCHO_MCP_SCHEMA_DIALECT: 'openapi' });
  const toolsByName = (list: typeof openApiTools, name: string) => list.find(tool => tool.name === name)!.inputSchema.properties;
  const gemUpdate = toolsByName(openApiTools, 'update_task');
  assert.equal(gemUpdate.pool_id.type, 'string');
  assert.equal(gemUpdate.pool_id.nullable, true);
  for (const [name, fields] of [
    ['create_task', ['source', 'prefer_executor']], ['update_task', ['source', 'login_id', 'machine_id', 'prefer_executor']],
  ] as const) {
    const original = listed.find(tool => tool.name === name)!.inputSchema.properties!;
    const standard = toolsByName(standardTools, name);
    const gemini = toolsByName(openApiTools, name);
    for (const field of fields) {
      assert.ok(original[field]!.enum?.length, field);
      const expected = { anyOf: [{ type: 'string', enum: original[field]!.enum }, { type: 'null' }], description: original[field]!.description };
      assert.deepEqual(standard[field], expected, field);
      assert.deepEqual(gemini[field], expected, field);
    }
  }
  for (const tool of openApiTools) walkEnums(tool.inputSchema, tool.name);
});

test('hold_task, create_task parent_id, review_of deduplication, and routerMaterial enriched task fields', async (t) => {
  const { f, projectId, call, taskArgs } = setup(t);
  // 1. hold_task pauses queued task with reason
  const made = await call('create_task', taskArgs);
  assert.equal(made.isError, false);
  const parentId = made.text.split('：')[1]!;
  const held = await call('hold_task', { task_id: parentId, reason: '等待上游' });
  assert.equal(held.isError, false);
  assert.equal(f.task(parentId).state, 'held');
  assert.equal(f.task(parentId).reason, '等待上游');
  assert.equal((await call('resume_task', { task_id: parentId })).isError, false);

  // 2. create_task with parent_id links subtask to parent
  const childRes = await call('create_task', { ...taskArgs, title: '子任务', parent_id: parentId });
  assert.equal(childRes.isError, false, childRes.text);
  const childId = childRes.text.split('：')[1]!;
  assert.equal(f.task(childId).parent_id, parentId);

  // 3. create_task with review_of deduplicates against an existing active review
  const run = f.ledger.createRun(parentId, { ...f.login, login: f.ledger.getAccount('t1')! }, USER);
  f.ledger.markRunRunning(run.id);
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '改好', artifacts: [{ kind: 'commit', ref: 'abc' }, { kind: 'report', ref: 'r.md' }] });
  const r1 = await call('create_task', { title: '审1', goal: '审', acceptance: '给结论', review_of: parentId });
  assert.equal(r1.isError, false, r1.text);
  const revId = /审阅任务已创建并排队：([0-9A-Z]+)/.exec(r1.text)?.[1]!;
  assert.ok(revId);
  const r2 = await call('create_task', { title: '审2', goal: '审', acceptance: '给结论', review_of: parentId });
  assert.equal(r2.isError, false, r2.text);
  assert.match(r2.text, new RegExp(`已有进行中的审阅任务：${revId}`));
  assert.equal(f.ledger.reviewsOf(parentId).length, 1);

  // 4. routerMaterial enriches open task entries with parent_id, review_of, active_review, accept_blocked
  const mat = routerMaterial(f.ledger, projectId, 64 * 1024).text;
  const lines = mat.split('\n').filter((line) => line.startsWith('{"id":')).map((line) => JSON.parse(line) as Record<string, any>);
  const parentEntry = lines.find((entry) => entry.id === parentId)!;
  const childEntry = lines.find((entry) => entry.id === childId)!;
  const revEntry = lines.find((entry) => entry.id === revId)!;
  assert.equal(parentEntry.parent_id, null);
  assert.equal(parentEntry.active_review, revId);
  assert.equal(typeof parentEntry.accept_blocked, 'string');
  assert.equal(childEntry.parent_id, parentId);
  assert.deepEqual(revEntry.review_of, { task_id: parentId, run_id: run.id });
});

test('continue_task resumes done/ready tasks, queues on running tasks, and list_tasks + routerMaterial surface recent_resumable', async (t) => {
  const { f, projectId, call, taskArgs } = setup(t);
  const makeNamed = async (title: string): Promise<string> => {
    const res = await call('create_task', { ...taskArgs, title });
    assert.equal(res.isError, false, res.text);
    return res.text.split('：')[1]!;
  };

  // Done task with session_ref
  const doneId = await makeNamed('缓存模块');
  const doneRun = running(f, doneId);
  f.ledger.settleRun(doneRun.id, 0, { status: 'done', summary: '缓存层已完成' }, { sessionRef: 'sess-done-1' });
  f.ledger.acceptTask(doneId, '通过', USER, { withoutReview: true });
  assert.equal(f.task(doneId).state, 'done');

  // Ready task with session_ref
  const readyId = await makeNamed('认证模块');
  const readyRun = running(f, readyId);
  f.ledger.settleRun(readyRun.id, 0, { status: 'done', summary: '认证初版完成' }, { sessionRef: 'sess-ready-1' });
  assert.equal(f.task(readyId).state, 'ready');

  // Running task
  const activeId = await makeNamed('日志模块');
  const activeRun = running(f, activeId);
  assert.equal(f.task(activeId).state, 'running');

  // list_tasks without states includes resumable flag on open tasks and recent_resumable for done tasks
  const openList = JSON.parse((await call('list_tasks')).text) as {
    tasks: { id: string; resumable: boolean }[];
    recent_resumable?: { id: string; title: string; last_summary: string | null; resumable: boolean }[];
  };
  assert.equal(openList.tasks.find((t) => t.id === readyId)?.resumable, true);
  assert.equal(openList.tasks.find((t) => t.id === activeId)?.resumable, false);
  assert.equal(openList.recent_resumable?.length, 1);
  assert.equal(openList.recent_resumable?.[0]?.id, doneId);
  assert.equal(openList.recent_resumable?.[0]?.last_summary, '缓存层已完成');
  assert.equal(openList.recent_resumable?.[0]?.resumable, true);

  // list_tasks with explicit states does NOT include recent_resumable
  const heldList = JSON.parse((await call('list_tasks', { states: ['held'] })).text) as Record<string, unknown>;
  assert.deepEqual(heldList, { tasks: [] });

  // routerMaterial surfaces recent resumable done threads
  const mat = routerMaterial(f.ledger, projectId, 64 * 1024).text;
  assert.match(mat, /近期可续接线程/);
  assert.ok(mat.includes(doneId));
  assert.ok(mat.includes('缓存层已完成'));

  // continue_task on done task re-queues immediately
  const contDone = await call('continue_task', { task_id: doneId, note: '补一个 TTL 过期单测' });
  assert.equal(contDone.isError, false, contDone.text);
  assert.match(contDone.text, /任务已续接重排/);
  assert.equal(f.task(doneId).state, 'queued');
  assert.equal(f.ledger.listInputs(doneId).at(-1)?.text, '补一个 TTL 过期单测');

  // continue_task on ready task re-queues immediately
  const contReady = await call('continue_task', { task_id: readyId, note: '把错误码统一成 401' });
  assert.equal(contReady.isError, false, contReady.text);
  assert.match(contReady.text, /任务已续接重排/);
  assert.equal(f.task(readyId).state, 'queued');

  // continue_task on running task queues input and auto-continues on settleRun
  const contActive = await call('continue_task', { task_id: activeId, note: '顺便把 JSON 日志字段补齐' });
  assert.equal(contActive.isError, false, contActive.text);
  assert.match(contActive.text, /后续指令已排队/);
  assert.equal(f.task(activeId).state, 'running');
  const settled = f.ledger.settleRun(activeRun.id, 0, DONE, { sessionRef: 'sess-active-1' });
  assert.deepEqual(settled, { late: false, task_state: 'queued' });
  assert.equal(f.task(activeId).state, 'queued');

  // Blank note is rejected
  const blank = await call('continue_task', { task_id: readyId, note: '   ' });
  assert.equal(blank.isError, true);
  assert.match(blank.text, /后续指令不能为空/);
});

test('standing execution threads keep their session, survive ordinary task churn and conclude only after unpinning', async (t) => {
  const { f, call, projectId, taskArgs, newTask, messageId } = setup(t);
  const made = await call('create_task', { ...taskArgs, pin_thread: true });
  assert.equal(made.isError, false, made.text);
  const id = made.text.split('：')[1]!;
  const settled = (taskId: string) => f.ledger.settleRun(running(f, taskId).id, 0, DONE, { sessionRef: `session-${taskId}` });
  settled(id);
  const ready = JSON.parse((await call('list_tasks')).text).tasks.find((row: TaskRow) => row.id === id);
  assert.equal(ready.thread_pinned, true);
  assert.equal(ready.resumable, true);
  assert.equal(JSON.parse((await call('list_tasks')).text).recent_resumable[0].state, 'ready');
  assert.match(routerMaterial(f.ledger, projectId, 64 * 1024).text.split('## 近期可续接线程')[1]!,
    new RegExp(`"id":"${id}".*"state":"ready"`));
  assert.equal((await call('continue_task', { task_id: id, note: '继续处理新材料' })).isError, false);
  settled(id);
  f.ledger.acceptTask(id, '已验收', USER, { withoutReview: true });
  for (let i = 0; i < 12; i++) {
    const regular = await newTask();
    settled(regular);
    f.ledger.acceptTask(regular, '已验收', USER, { withoutReview: true });
  }
  assert.equal(JSON.parse((await call('list_tasks')).text).recent_resumable[0].id, id);
  assert.match(routerMaterial(f.ledger, projectId, 64 * 1024, { recentResumableLimit: 1 }).text,
    new RegExp(`"id":"${id}".*"thread_pinned":true`));
  assert.equal((await call('conclude_thread', { task_id: id })).isError, true);
  assert.equal((await call('update_task', { task_id: id, expected_revision: 2, pin_thread: false })).isError, true);
  assert.equal(f.task(id).thread_pinned, 1);
  const unpin = await call('update_task', { task_id: id, expected_revision: 1, pin_thread: false });
  assert.equal(unpin.isError, false, unpin.text);
  assert.equal(f.task(id).revision, 1);
  assert.equal((await call('conclude_thread', { task_id: id })).isError, false);
  assert.ok(f.task(id).thread_archived_at);
  assert.deepEqual(f.ledger.listChanges({ taskId: id }).filter(row => row.action === 'task.thread_update')
    .map(row => [row.actor, row.message_id, JSON.parse(row.detail_json!).pinned]), [
    ['router', messageId, true], ['router', messageId, false],
  ]);
});

test('router pins are scoped, bounded and atomic, and a router cannot take over owner or historical pins', async t => {
  const { f, call, here, newTask, projectId, taskArgs } = setup(t);
  const lead = (name: string) => ({ projectId, leadId: f.ledger.createLead(projectId, { name, charter: name }, USER).id });
  const first = lead('甲');
  const second = lead('乙');
  const standing: string[] = [];
  for (const scope of [first, second]) {
    for (let i = 0; i < 5; i++) {
      const result = await call('create_task', { ...taskArgs, pin_thread: true }, scope);
      assert.equal(result.isError, false, result.text);
      const id = result.text.split('：')[1]!;
      standing.push(id);
      f.ledger.settleRun(running(f, id).id, 0, DONE, { sessionRef: `session-${id}` });
      f.ledger.acceptTask(id, '已验收', USER, { withoutReview: true });
    }
  }
  const crossProject = { projectId: f.projectId };
  for (const foreign of [second, crossProject]) {
    for (const pin of [false, true]) {
      assert.equal((await call('update_task', { task_id: standing[0], pin_thread: pin }, foreign)).isError, true);
    }
  }
  assert.equal(f.task(standing[0]!).thread_pinned, 1);
  assert.deepEqual(new Set(JSON.parse((await call('list_tasks', {}, here)).text).recent_resumable.map((row: TaskRow) => row.id)), new Set(standing));
  assert.deepEqual(new Set(JSON.parse((await call('list_tasks', {}, first)).text).recent_resumable.map((row: TaskRow) => row.id)), new Set(standing.slice(0, 5)));
  const atLimit = await call('create_task', { ...taskArgs, pin_thread: true }, first);
  assert.equal(atLimit.isError, true);
  assert.match(atLimit.text, /5/);
  assert.equal(f.ledger.listTasks({ projectId, leadId: first.leadId }).length, 5);
  const extra = (await call('create_task', taskArgs, first)).text.split('：')[1]!;
  const update = await call('update_task', { task_id: extra, pin_thread: true, goal: '新目标' }, first);
  assert.equal(update.isError, true);
  assert.equal(f.task(extra).revision, 1);
  assert.equal((await call('update_task', { task_id: standing[0], pin_thread: false }, first)).isError, false);
  assert.equal((await call('update_task', { task_id: extra, pin_thread: true }, first)).isError, false);
  const historic = await newTask();
  f.force('UPDATE task SET thread_pinned = 1 WHERE id = ?', historic);
  f.ledger.setTaskThreadState(extra, { pinned: true }, { actor: 'console' });
  for (const id of [extra, historic]) {
    assert.equal((await call('update_task', { task_id: id, pin_thread: true })).isError, false);
    assert.equal((await call('update_task', { task_id: id, pin_thread: false })).isError, true);
    assert.equal(f.task(id).thread_pinned, 1);
    assert.equal(f.ledger.setTaskThreadState(id, { pinned: false }, { actor: 'console' }).thread_pinned, 0);
  }
});

test('project login reads hide foreign invite keys and count shared capacity globally', async t => {
  const { f, call, projectId } = setup(t);
  const { task, run } = f.runningRun();
  const scope = f.ledger.createProject({ name: '测试', loginMode: 'all' }, USER);
  const login = f.ledger.getMachineLogin('h1', 'claude')!;
  f.ledger.putMachineLogin({ ...login, maxRuns: 1 }, USER);
  for (const name of ['list_logins', 'get_dispatch_policy']) {
    const { text } = await call(name, {}, { projectId: scope });
    const data = JSON.parse(text);
    const row = (data.logins ?? data).find((r: { machine?: string }) => r.machine === 'h1');
    assert.deepEqual([row.active_runs, row.active_runs_global, row.active_runs_project, row.max_runs], [1, 1, 0, 1]);
    if (name === 'get_dispatch_policy') assert.equal(row.blocked_by, 'full');
    else assert.match(row.status, /已到并发上限/);
    assert.ok(!text.includes(task.id) && !text.includes(run.id));
  }
  f.ledger.joinMachine({ id: 'elsewhere', host: 'other', nodeId: 'other', tokenHash: 'hash', platform: 'linux', source: null, ephemeral: false }, USER);
  f.ledger.setProjectMachines(scope, [f.ledger.getMachine('elsewhere')!.uid], USER);
  assert.ok(f.ledger.loginPool({ project_id: scope }).ids.includes(login.id), '现有任务仍可等原机器');
  assert.ok(!(await call('list_logins', {}, { projectId: scope })).text.includes('h1/claude'));
  f.ledger.setProjectMachines(scope, [], USER);
  const owner = f.ledger.createProject({ name: '邀请项目', loginMode: 'all', spawnMachines: true }, USER);
  const mine = f.ledger.createTask({ projectId: owner, title: '测试', goal: '测试' }, USER);
  const invite = f.ledger.createInvite({ taskId: mine.id, executors: null, ttlMs: 60_000, maxMachines: 1 }, USER);
  f.force('UPDATE machine SET invite_id = ? WHERE id = ?', invite.id, 'h1');
  f.ledger.setTierDispatchSlots('standard', { p1: [login.id], p2: [], off: [] });
  assert.ok(f.ledger.loginPool({ project_id: owner }).ids.includes(login.id));
  assert.ok(!f.ledger.loginPool({ project_id: scope }).ids.includes(login.id));
  for (const id of [scope, projectId]) {
    for (const name of ['get_dispatch_policy', 'list_logins']) {
      const { text } = await call(name, {}, { projectId: id });
      assert.ok(!text.includes(login.id) && !text.includes('h1/claude'), text);
    }
  }
});

test('list_open_requests can page back to the exact oversized proposal and read masked chunks only in this topic', async t => {
  const { f, projectId, call, messageId, here } = setup(t);
  f.ledger.takeNextTurn(projectId);
  const plan = '一、山茶\n二、玉兰\n' + '中文🌱'.repeat(7500) + '\n三、桂花\n四、木棉\n五、白杨';
  const reply = f.ledger.writeOutbound({ channel: 'console', final: true, text: plan + '\nCookie: fixture-only', replyTo: messageId });
  f.ledger.finishMessage(messageId, 'processed');
  const put = (text: string) => {
    const row = f.ledger.receiveMessage({ projectId, channel: 'console', externalId: text, actor: 'user', text });
    f.ledger.takeNextTurn(projectId);
    f.ledger.finishMessage(row.id, 'processed');
    return row;
  };
  const yes = put('同意上述安排');
  for (let i = 0; i < 55; i++) put('普通消息' + i);
  put('最新更正，白杨取消');
  const material = routerMaterial(f.ledger, projectId, 8192);
  assert.ok(Buffer.byteLength(material.text) <= 8192);
  assert.match(material.text, /最新更正/);
  assert.match(material.text, /list_open_requests.*evidence/);
  assert.ok(material.more_requests);
  let before: string | null = null;
  const ids: string[] = [];
  do {
    const response = await call('list_open_requests', { evidence: true, ...(before ? { before } : {}) });
    assert.equal(response.isError, false, response.text);
    assert.ok(Buffer.byteLength(response.text) <= 12288);
    const page = JSON.parse(response.text);
    for (const row of page.requests) {
      assert.ok(!ids.includes(row.id));
      ids.push(row.id);
      if (row.id === yes.id) assert.equal(row.previous.id, reply.id);
    }
    before = page.next_before;
  } while (before);
  assert.equal(ids.length, 58);
  let restored = '';
  let offset: number | null = 0;
  do {
    const response = await call('list_open_requests', { read_id: reply.id, offset });
    assert.equal(response.isError, false, response.text);
    assert.ok(Buffer.byteLength(response.text) <= 12288);
    const chunk = JSON.parse(response.text);
    assert.ok(chunk.text.length && !chunk.text.includes('�'));
    restored += chunk.text;
    offset = chunk.next_offset;
  } while (offset !== null);
  assert.ok(restored.startsWith(plan));
  assert.doesNotMatch(restored, /fixture-only/);
  const lead = f.ledger.createLead(projectId, { name: '分管' }, USER);
  for (const scope of [{ ...here, leadId: lead.id }, { ...here, projectId: f.projectId }, { ...here, origin: 'external' as const }]) {
    assert.ok((await call('list_open_requests', { read_id: reply.id }, scope)).isError);
  }
  f.ledger.newTopic(projectId, USER);
  assert.ok((await call('list_open_requests', { read_id: reply.id })).isError);
});

test('list_machines only reads allowed storage and never returns raw paths, issue text or run references', async t => {
  const f = fixture(t);
  holdMachine(f.ledger, testMachine('h2'), USER);
  f.ledger.setProjectMachines(f.projectId, uidsOf(f.ledger, ['h1']), USER);
  let connected = true;
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}, f.ledger), machines: createMachines({ ledger: f.ledger }), accept: accepting(f.ledger),
    nodes: { connected: () => connected, reportedOutput: id => {
      assert.equal(id, 'h1');
      assert.ok(connected);
      return { capacity: { limit_bytes: 100, used_bytes: 0, reserved_bytes: 0, external_bytes: 0, free_bytes: 0,
        available_runs: 0, issue: 'EACCES /private/secret' }, references: { items: [] }, legacy: { items: [{ run_dir: 'secret' }] } };
    } },
  });
  const list = async () => (await tools.call('list_machines', {}, { actor: 'router' }, { projectId: f.projectId })).content[0]!.text;
  const report = await list();
  assert.match(report, /权限/);
  assert.doesNotMatch(report, /secret|private|EACCES/);
  connected = false;
  assert.match(await list(), /离线/);
});
