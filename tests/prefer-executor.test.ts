// Guards cross-slot executor preferences, eligibility, hard pins, session affinity and MCP persistence.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import type { Account, LoginStore } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { Ctx, RunRow } from '../service/ledger.ts';
import type { Candidate, Wait } from '../service/pick.ts';
import { pickLogin } from '../service/pick.ts';
import { createTools } from '../service/tools.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import { claudeTier, codexTier, DISPATCH_TUNED, DONE, dshTier, fixture, readOnlyEverywhere, tuned, USER } from './helpers.ts';

const NOW = Date.parse('2026-12-04T01:00:00.000Z');
const LATER = NOW + 60 * 60 * 1000;
interface Options { now?: number; lead?: number; warnAt?: number; preferExecutor?: string }
const OPTIONS = { now: NOW, lead: 1, warnAt: 0.85 };
const of = (id: string, fields: Partial<Candidate> = {}): Candidate => ({ id, active: 0, ...fields });
const pick = (candidates: Candidate[], options: Options = {}): string | Wait => {
  const answer = pickLogin(candidates, { ...OPTIONS, ...options });
  return 'pick' in answer ? answer.pick : answer.wait;
};

test('the executor a Task prefers wins inside the slot that already won, load or not', () => {
  const both = [of('a', { executor: 'claude', usage: 0.1, slot: 1 }), of('b', { executor: 'codex', usage: 0.5, slot: 1 })];
  assert.equal(pick(both), 'a', '不偏好时还是按用量挑');
  assert.equal(pick(both, { preferExecutor: 'codex' }), 'b');
  // Runs already going on the preferred login do not take it out of its own slot's pick.
  const busy = [of('a', { executor: 'claude', active: 0, slot: 1 }), of('b', { executor: 'codex', active: 2, slot: 1 })];
  assert.equal(pick(busy), 'a');
  assert.equal(pick(busy, { preferExecutor: 'codex' }), 'b');
  // The linear (no slots) order takes the same preference.
  const linear = [of('a', { executor: 'claude' }), of('b', { executor: 'codex' })];
  assert.equal(pick(linear, { preferExecutor: 'codex' }), 'b');
});

test('healthy preferred logins are tried across enabled slots in P1 then P2 order', () => {
  const slots = [of('text', { executor: 'dsh', slot: 1 }), of('image', { executor: 'gemini', slot: 2 })];
  assert.equal(pick(slots), 'text');
  assert.equal(pick(slots, { preferExecutor: 'gemini' }), 'image');
  assert.equal(pick([...slots, of('first', { executor: 'gemini', slot: 1 })], { preferExecutor: 'gemini' }), 'first');
  assert.equal(pick([slots[0]!, { ...slots[1]!, usage: 0.95 }], { preferExecutor: 'gemini' }), 'text');
  const p1Gone = [
    of('a', { executor: 'claude', maxRuns: 0, slot: 1 }),
    of('b', { executor: 'codex', usage: 0.01, slot: 2 }),
    of('c', { executor: 'dsh', usage: 0, slot: 2 }),
  ];
  assert.equal(pick(p1Gone, { preferExecutor: 'codex' }), 'b');
});

test('a preference the winning slot cannot honour falls back to the slot in silence', () => {
  const slot = (fields: Partial<Candidate> = {}): Candidate[] => [
    of('a', { executor: 'claude' }),
    of('b', { executor: 'codex', ...fields }),
  ];
  assert.equal(pick(slot({ restUntil: LATER }), { preferExecutor: 'codex' }), 'a', '冷却中退回常规挑选');
  assert.equal(pick(slot({ maxRuns: 0 }), { preferExecutor: 'codex' }), 'a', '到并发上限退回常规挑选');
  assert.equal(pick(slot({ noMachine: true }), { preferExecutor: 'codex' }), 'a', '停用槽位/没有机器退回常规挑选');
  assert.equal(pick(slot({ usage: 0.95 }), { preferExecutor: 'codex' }), 'a', '过了低余量阈值退回常规挑选');
  assert.equal(pick(slot(), { preferExecutor: 'gemini' }), 'a', '没有这个执行器的登录：静默退回');
  // And it never makes the Task wait: with nothing fresh left, the near-limit login is taken
  // as it would be without a preference.
  assert.equal(pick(slot({ usage: 0.95 }), { preferExecutor: 'codex', warnAt: 0.5 }), 'a');
  // When every login of the slot is past the threshold, the preference is a tiebreaker among
  // them and no longer decides an order of preference over a fresh login — there is none.
  assert.equal(
    pick([of('a', { executor: 'claude', usage: 0.95 }), of('b', { executor: 'codex', usage: 0.96 })], { preferExecutor: 'codex' }),
    'b',
  );
  assert.equal(
    pick([of('a', { executor: 'claude', usage: 0.95 }), of('b', { executor: 'codex', usage: 0.96 })], { preferExecutor: 'gemini' }),
    'a',
  );
});

const A: Account = {
  id: 'a', name: 'a', executor: 'claude',
  tiers: { standard: claudeTier('/a.json'), light: claudeTier('/ad.json') },
};
const B: Account = { id: 'b', name: 'b', executor: 'codex', tiers: { standard: codexTier('standard'), light: codexTier('light') } };
const C: Account = { id: 'c', name: 'c', executor: 'dsh', tiers: { standard: dshTier('standard'), light: dshTier('light') } };

function setup(t: TestContext) {
  const f = fixture(t, {
    workerReport: (_machine, executor) => ({
      executor, installed: true, logged_in: true, version: '9.9.9', asked_at: new Date().toISOString(),
      models: { list: [{ id: 'probe', efforts: ['high'] }, { id: 'second' }] },
    }),
  });
  for (const account of [A, B, C]) f.ledger.putAccount(account, USER, `ref-${account.id}`);
  const store: LoginStore = {
    get: (id) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  // The logins whose machines answer nothing right now.
  const nowhere = new Set<string>();
  const launched: RunRow[] = [];
  const everywhere = readOnlyEverywhere({ get: (id) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() });
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    usageWarnAt: () => 0.85,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    logins: store,
    machines: everywhere.machines,
    reported: everywhere.reported,
    executors: ADAPTERS,
    runner: {
      findMachine: async (login, offered) => nowhere.has(login.id) ? undefined : offered[0],
      launch: async (run) => { launched.push(run); },
      watch: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
    },
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const slots = (p1: string[], p2: string[] = [], off: string[] = []): void => {
    f.ledger.setTierDispatchSlots('standard', { p1, p2, off });
  };
  const make = (prefer?: { loginIds?: readonly string[]; reason?: string | null; executor?: string | null } | null, loginId?: string): string => {
    const task = f.ledger.createTask({
      projectId: f.projectId, title: '任务', goal: '目标', acceptance: '测试通过',
      ...(prefer === undefined ? {} : { prefer }),
      ...(loginId === undefined ? {} : { loginId }),
    }, USER);
    f.ledger.queueTask(task.id, USER);
    return task.id;
  };
  return { f, dispatcher, store, nowhere, launched, slots, make };
}

test('the preferred executor is picked inside the winning slot even with more Runs going', async (t) => {
  const { f, dispatcher, launched, slots, make } = setup(t);
  slots([A.id, B.id]);
  // One Round already out on the codex login of the same slot, and it stays running.
  const busy = make(undefined, B.id);
  await dispatcher.tick();
  const running = launched.at(-1)!;
  assert.equal(running.login_id, B.id);
  assert.equal(f.ledger.placementOf(running.id), 'pinned');
  f.ledger.markRunRunning(running.id);

  // Without a preference the idle claude wins; with one, the codex login is tried first
  // although it already holds a Round.
  const plain = make();
  await dispatcher.tick();
  assert.equal(f.ledger.listRuns(plain).at(-1)!.login_id, A.id, '没有偏好时按最少并发挑');
  const plainRun = f.ledger.listRuns(plain).at(-1)!;
  f.ledger.markRunRunning(plainRun.id);
  f.ledger.settleRun(plainRun.id, 0, DONE);

  const preferred = make({ executor: 'codex' });
  await dispatcher.tick();
  const chosen = f.ledger.listRuns(preferred).at(-1)!;
  assert.equal(chosen.login_id, B.id, '偏好命中时即使它的并发更高也先试它');
  assert.equal(f.ledger.placementOf(chosen.id), 'order');
  assert.equal(f.ledger.getTask(busy).state, 'running');
});

test('a preference that sits in P2 wins over a healthy P1', async (t) => {
  const { f, dispatcher, slots, make } = setup(t);
  slots([A.id], [B.id]);
  const task = make({ executor: 'codex' });
  await dispatcher.tick();
  assert.equal(f.ledger.listRuns(task)[0]!.login_id, B.id, 'P2 有可用的偏好执行器');
});

// Each case is its own round: a resting, capped, stopped or machineless preferred login must
// leave the Task on the other login of the slot, never on a wait.
for (const [what, arrange] of [
  ['过了低余量阈值', (s: ReturnType<typeof setup>) => {
    s.f.ledger.noteQuota(B.id, [{ window: 'seven_day', used: 0.95, resetsAt: null }], new Date().toISOString());
  }],
  ['冷却中', (s: ReturnType<typeof setup>) => { s.f.ledger.restRouterLogin(B.id, { message: 'quota' }); }],
  ['到并发上限', (s: ReturnType<typeof setup>) => { s.f.ledger.putAccount({ ...B, maxRuns: 0 }, USER, 'ref-b'); }],
  ['在停用槽位', (s: ReturnType<typeof setup>) => { s.slots([A.id], [], [B.id]); }],
  ['机器不应答', (s: ReturnType<typeof setup>) => { s.nowhere.add(B.id); }],
] as const) {
  test(`a preference the winning slot cannot honour falls back: ${what}`, async (t) => {
    const s = setup(t);
    s.slots([A.id, B.id]);
    arrange(s);
    const task = s.make({ executor: 'codex' });
    await s.dispatcher.tick();
    const [run] = s.f.ledger.listRuns(task);
    assert.ok(run, `${what}：不能干等`);
    assert.equal(run.login_id, A.id, what);
  });
}

test('a pin beats the preference, and a preference for another executor breaks a resumed session', async (t) => {
  const { f, dispatcher, launched, slots, make } = setup(t);
  slots([A.id, B.id]);
  const pinned = make({ executor: 'codex' }, A.id);
  await dispatcher.tick();
  assert.equal(f.ledger.listRuns(pinned)[0]!.login_id, A.id, 'login_id 是硬锁');
  assert.equal(f.ledger.placementOf(f.ledger.listRuns(pinned)[0]!.id), 'pinned');
  const pinnedRun = f.ledger.listRuns(pinned)[0]!;
  f.ledger.markRunRunning(pinnedRun.id);
  f.ledger.settleRun(pinnedRun.id, 0, DONE);

  // A round of its own, then the Task asks for codex and continues. The preference is what the
  // regular pick would take now, so continuing the previous session instead would quietly ignore
  // the executor the owner asked for: the round starts fresh on the preferred login.
  const resumed = make();
  await dispatcher.tick();
  const first = f.ledger.listRuns(resumed).at(-1)!;
  assert.equal(first.login_id, A.id);
  f.ledger.markRunRunning(first.id);
  f.ledger.settleRun(first.id, 0, DONE, { sessionRef: 'claude-thread-7' });
  f.ledger.noteQuota(A.id, [{ window: 'seven_day', used: 0.5, resetsAt: null }], new Date().toISOString());
  f.ledger.noteQuota(B.id, [{ window: 'seven_day', used: 0.05, resetsAt: null }], new Date().toISOString());
  f.ledger.updateTask(resumed, { prefer: { executor: 'codex' } }, USER);
  assert.equal(parseTaskPrefer(f.ledger.getTask(resumed).prefer_json)?.executor, 'codex');
  f.ledger.continueTask(resumed, '接着刚刚的改', undefined, USER);
  await dispatcher.tick();
  const next = f.ledger.listRuns(resumed).at(-1)!;
  assert.notEqual(next.id, first.id);
  assert.equal(next.login_id, B.id, '偏好执行器可挑时不沿用旧会话，冷启动到偏好执行器');
  assert.equal((JSON.parse(next.snapshot_json) as { session_ref?: string }).session_ref, undefined, '不把上一轮的会话带过去');
  assert.ok(launched.length >= 3);
});

test('a preference nothing in the pool can honour keeps the resumed session', async (t) => {
  const { f, dispatcher, slots, make } = setup(t);
  slots([A.id, B.id]);
  const resumed = make();
  await dispatcher.tick();
  const first = f.ledger.listRuns(resumed).at(-1)!;
  assert.equal(first.login_id, A.id);
  f.ledger.markRunRunning(first.id);
  f.ledger.settleRun(first.id, 0, DONE, { sessionRef: 'claude-thread-9' });
  slots([A.id, B.id], [], [C.id]);
  f.ledger.updateTask(resumed, { prefer: { executor: 'dsh' } }, USER);
  f.ledger.continueTask(resumed, '接着刚刚的改', undefined, USER);
  await dispatcher.tick();
  const next = f.ledger.listRuns(resumed).at(-1)!;
  assert.notEqual(next.id, first.id);
  assert.equal(next.login_id, A.id, '挑不出偏好执行器时静默退回，不丢会话');
  assert.equal((JSON.parse(next.snapshot_json) as { session_ref?: string }).session_ref, 'claude-thread-9');
});

test('a first round that failed with nothing to show is not resumed, whatever it left', async (t) => {
  const { f, dispatcher, slots, make } = setup(t);
  slots([A.id, B.id]);
  const task = make();
  await dispatcher.tick();
  const first = f.ledger.listRuns(task).at(-1)!;
  assert.equal(first.login_id, A.id);
  f.ledger.markRunRunning(first.id);
  // The round failed with no receipt: a connect or route-discovery timeout that left nothing
  // behind. The login, the machine and the executor all match what a continuation would need.
  f.ledger.settleRun(first.id, 1, null, { sessionRef: 'claude-thread-broken' });
  assert.equal(f.ledger.listRuns(task).at(-1)!.session_ref, 'claude-thread-broken');
  f.ledger.continueTask(task, '再试一次', undefined, USER);
  await dispatcher.tick();
  const next = f.ledger.listRuns(task).at(-1)!;
  assert.notEqual(next.id, first.id);
  assert.equal(next.login_id, A.id, '冷启动还是常规挑的登录');
  assert.equal((JSON.parse(next.snapshot_json) as { session_ref?: string }).session_ref, undefined,
    '没有产出的失败轮次不复用它的会话，免得把任务黏在同一个起不来的地方');
});

// A value an older program left is not this program's to refuse: it says nothing, and the
// Task is placed by the tier's order as if it had no preference at all.
for (const raw of [
  '{"login_ids":["b"],"reason":"旧的总控名单"}',
  '{"login_ids":[],"reason":"","executor":"没有这个执行器"}',
  'not json at all',
  '{"login_ids":"b"}',
]) {
  test(`an unreadable task.prefer is ignored: ${raw.slice(0, 24)}`, async (t) => {
    const s = setup(t);
    s.slots([A.id, B.id]);
    const task = s.make();
    s.f.force('UPDATE task SET prefer_json = ? WHERE id = ?', raw, task);
    await s.dispatcher.tick();
    assert.equal(s.f.ledger.listRuns(task)[0]!.login_id, A.id, `${raw}：按常规顺序挑`);
  });
}

test('the stored preference keeps its two fields apart', (t) => {
  const { f, make } = setup(t);
  // What an older program wrote: only the retired Router list, with its reason.
  assert.deepEqual(parseTaskPrefer('{"login_ids":["b"],"reason":"x"}'), { login_ids: ['b'], reason: 'x' });
  assert.deepEqual(parseTaskPrefer('{"executor":"codex"}'), { login_ids: [], reason: '', executor: 'codex' });
  assert.equal(parseTaskPrefer('{"executor":"  "}'), null);
  assert.equal(parseTaskPrefer('nope'), null);

  const task = make();
  const legacy = f.ledger.updateTask(task, { prefer: { loginIds: [A.id], reason: '这类活先找它' } }, USER);
  assert.equal(parseTaskPrefer(legacy.prefer_json)!.reason, '这类活先找它');
  // Naming only the executor keeps the list; clearing only it keeps the list too.
  const both = f.ledger.updateTask(task, { prefer: { executor: 'codex' } }, USER);
  assert.deepEqual(parseTaskPrefer(both.prefer_json), { login_ids: [A.id], reason: '这类活先找它', executor: 'codex' });
  const cleared = f.ledger.updateTask(task, { prefer: { executor: null } }, USER);
  assert.deepEqual(parseTaskPrefer(cleared.prefer_json), { login_ids: [A.id], reason: '这类活先找它' });
  // The whole preference is taken off by null.
  assert.equal(f.ledger.updateTask(task, { prefer: null }, USER).prefer_json, null);
  // A list still names logins that have to exist; an executor is not looked up here.
  assert.throws(() => f.ledger.updateTask(task, { prefer: { loginIds: ['nowhere'] } }, USER), /不存在/);
});

// The Router's own arguments: `prefer_executor` is the soft preference the pick reads, and its
// value is one of this program's executors or nothing at all.
function toolSetup(t: TestContext) {
  const f = fixture(t);
  f.ledger.putAccount(A, USER, 'ref-a');
  f.ledger.putAccount(B, USER, 'ref-b');
  const store: LoginStore = {
    get: (id) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: store,
    machines: { list: () => f.ledger.listMachines() },
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
  });
  const call = async (name: string, args: unknown) => {
    const result = await tools.call(name, args, { actor: 'router' } as Ctx, { projectId: f.projectId });
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const made = async (args: Record<string, unknown>): Promise<string> => {
    const result = await call('create_task', { title: '标题', goal: '目标', acceptance: '测试通过', ...args });
    assert.equal(result.isError, false, result.text);
    return result.text.split('：')[1]!.split('\n')[0]!;
  };
  return { f, call, made };
}

test('create_task and update_task take prefer_executor into the one preference the pick reads', async (t) => {
  const { f, call, made } = toolSetup(t);
  const task = await made({ prefer_executor: 'codex' });
  assert.deepEqual(parseTaskPrefer(f.task(task).prefer_json), { login_ids: [], reason: '', executor: 'codex' });
  // The executors offered are this program's own, and nothing else is accepted.
  const bad = await call('create_task', { title: '标题', goal: '目标', prefer_executor: 'nope' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /arguments\.prefer_executor 只能是 claude、codex、dsh、gemini/);

  // An update moves it, and null takes only it off.
  const moved = await call('update_task', { task_id: task, prefer_executor: 'claude' });
  assert.equal(moved.isError, false, moved.text);
  assert.equal(parseTaskPrefer(f.task(task).prefer_json)?.executor, 'claude');
  assert.equal((await call('update_task', { task_id: task, prefer_executor: null })).isError, false);
  assert.equal(parseTaskPrefer(f.task(task).prefer_json), null);
  // And the Task detail reads it back as it is stored.
  const shown = JSON.parse((await call('get_task', { task_id: task })).text) as { task: { prefer: unknown } };
  assert.equal(shown.task.prefer, null);
  const id = await made({ prefer_executor: 'dsh' });
  const detail = JSON.parse((await call('get_task', { task_id: id })).text) as { task: { prefer: { executor?: string; login_ids: string[] } } };
  assert.equal(detail.task.prefer.executor, 'dsh');
  assert.deepEqual(detail.task.prefer.login_ids, []);
});

test('an ordered task route reaches the run snapshot, falls back on a failed machine and preserves the login defaults', async t => {
  const { f, dispatcher, slots, nowhere } = setup(t);
  slots([A.id, B.id]);
  f.ledger.noteModels(B.id, [{ id: 'probe', efforts: ['high'] }], new Date().toISOString());
  const route = [{ account: B.id, model: 'probe', effort: 'high' }, { account: A.id }];
  for (const expected of [B.id, A.id]) {
    const task = f.ledger.createTask({ projectId: f.projectId, title: 'route', goal: 'route', route }, USER);
    f.ledger.queueTask(task.id, USER);
    await dispatcher.tick();
    const run = f.ledger.listRuns(task.id)[0]!;
    assert.ok(run, f.ledger.getTask(task.id).reason ?? expected);
    assert.equal(run.login_id, expected);
    if (expected === B.id) {
      const snapshot = JSON.parse(run.snapshot_json);
      assert.equal(ADAPTERS.codex!.tierForm!.parse(snapshot.tier_value.text)?.effort, 'high');
      assert.equal(ADAPTERS.codex!.tierForm!.parse(snapshot.tier_value.text)?.model, 'probe');
      assert.doesNotMatch(f.ledger.getAccount(B.id)!.tiers.standard!.text, /probe/);
    }
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 0, DONE);
    nowhere.add(B.id);
  }
});

test('list_logins expands the verified model and strength catalog on request, and invalid routes cannot create tasks', async t => {
  const { f, call } = toolSetup(t);
  const models = [{ id: 'probe', efforts: ['high'] }];
  f.ledger.noteModels(B.id, models, new Date().toISOString());
  const listed = await call('list_logins', { include_models: true });
  assert.equal(listed.isError, false, listed.text);
  assert.deepEqual(JSON.parse(listed.text).find((x: {id: string}) => x.id === B.name).models, [{ ...models[0], multimodal: null }]);
  assert.doesNotMatch((await call('list_logins', {})).text, /"models":/);
  for (const route of [[], [{ account: B.name, model: 'unknown' }], [{ account: B.name, model: 'probe', effort: 'unknown' }], [{ account: 'not allowed' }]]) {
    const made = await call('create_task', { title: 'route', goal: 'route', route });
    assert.equal(made.isError, true, made.text);
  }
});

test('the service refuses a real login outside the grant, and rechecks a revoked grant and a changed model catalog at dispatch', async t => {
  const { f, dispatcher, slots } = setup(t);
  slots([A.id, B.id, C.id]);
  f.ledger.setProjectLogins(f.projectId, [A.id, B.id], USER, 'selected');
  const create = (route: Array<{ account: string; model?: string }>) =>
    f.ledger.createTask({ projectId: f.projectId, title: 'route', goal: 'route', route }, USER);
  assert.throws(() => create([{ account: C.id }]), /不在/);
  f.ledger.noteModels(B.id, [{ id: 'first' }, { id: 'second' }], new Date().toISOString());
  const repeated = create([{ account: B.id, model: 'first' }, { account: A.id }, { account: B.id, model: 'second' }]);
  f.ledger.setProjectLogins(f.projectId, [B.id], USER, 'selected');
  f.ledger.noteModels(B.id, [{ id: 'second' }], new Date().toISOString());
  f.ledger.queueTask(repeated.id, USER);
  await dispatcher.tick();
  const run = f.ledger.listRuns(repeated.id)[0]!;
  assert.equal(run.login_id, B.id);
  assert.equal(ADAPTERS.codex!.tierForm!.parse(JSON.parse(run.snapshot_json).tier_value.text)?.model, 'second');
});

test('each Worker adapter applies a per-run model and effort in its native tier while preserving declared advanced settings', async () => {
  const { routedLogin } = await import('../service/task-route.ts');
  for (const [executor, adapter] of Object.entries(ADAPTERS)) {
    const form = adapter.tierForm!;
    const base = form.render({ provider: 'local', model: 'original', effort: 'low' }, '');
    const login = { id: executor, name: executor, executor, tiers: { standard: { kind: 'content' as const, text: base } } };
    const picked = routedLogin(login, { account: executor, model: 'selected', effort: 'high' }, 'light', ADAPTERS,
      () => [{ id: 'selected', efforts: ['high'] }]);
    assert.ok(picked, executor);
    const effective = form.parse(picked.tiers.standard!.text)!;
    assert.equal(effective.model, 'selected', executor);
    assert.equal(effective.effort, 'high', executor);
    if (form.fields.includes('provider')) assert.equal(effective.provider, 'local');
    assert.equal(form.parse(login.tiers.standard.text)!.model, 'original');
    const refreshed = routedLogin(login, { account: executor, model: 'original' }, 'standard', ADAPTERS,
      () => [{ id: 'original', efforts: ['high'] }]);
    assert.ok(refreshed, executor);
    assert.equal(form.parse(refreshed.tiers.standard!.text)!.effort, '', executor);
  }
});

test('a machine rejecting the first effort can take a later entry for the same account and model', async t => {
  const { f, dispatcher, slots } = setup(t);
  slots([B.id]);
  f.ledger.noteModels(B.id, [{ id: 'probe', efforts: ['low', 'high'] }], new Date().toISOString());
  const route = ['low', 'high'].map(effort => ({ account: B.id, model: 'probe', effort }));
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'route', goal: 'route', route }, USER);
  f.ledger.queueTask(task.id, USER);
  f.ledger.setWorkerModel(task.id, { executor: B.executor, model: 'probe' }, USER);
  f.ledger.addInput(task.id, '只选模型', USER);
  await dispatcher.tick();
  const run = f.ledger.listRuns(task.id)[0];
  assert.ok(run, f.ledger.getTask(task.id).reason ?? 'missing run');
  const snapshot = JSON.parse(run.snapshot_json);
  assert.equal(snapshot.worker_route_index, 1);
  assert.equal(ADAPTERS.codex!.tierForm!.parse(snapshot.tier_value.text)?.effort, 'high');
});
