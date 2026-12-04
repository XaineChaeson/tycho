// Guards against accepting unknown tier names or touching stored overrides on a refused write.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { dshAdapter } from '../adapters/dsh.ts';
import { checkAccount, createAccounts } from '../service/accounts.ts';
import { InputError } from '../service/errors.ts';
import { createMachines } from '../service/machines.ts';
import { serviceSettings } from '../service/service-settings.ts';
import { createTools } from '../service/tools.ts';
import { TIER_IDS, tierNamesText, tierOverrides, tierValueFrom } from '../shared/tiers.ts';
import { accepting, claudeTier, content, fixture, USER } from './helpers.ts';

const EXECUTORS = { claude: claudeAdapter, codex: codexAdapter, dsh: dshAdapter };

function refusal(act: () => unknown): string {
  try {
    act();
  } catch (err) {
    assert.ok(err instanceof InputError, String(err));
    return err.message;
  }
  return '';
}

// --- what an account may hold ---

test('an account can inherit both tiers or override either, without accepting other names', () => {
  const account = (tiers: unknown) =>
    checkAccount({ executor: 'claude', tiers }, EXECUTORS);
  assert.deepEqual(Object.keys(account({ light: claudeTier('/l'), standard: claudeTier('/s') }).tiers), ['light', 'standard']);
  // A name the system does not use is refused as what it is, whatever it came from: one an
  // older layout left, one the owner invented, or one every object has.
  for (const name of ['operate', 'execute', 'decide', 'cheap', 'strong', 'escalation', 'fast', 'constructor', '__proto__']) {
    assert.equal(
      refusal(() => account({ [name]: claudeTier('/t') })),
      `档位只有${tierNamesText}两个，不能有 ${name}`,
      name,
    );
  }
  assert.deepEqual({ ...account({}).tiers }, {});
});

test('light uses standard content only when missing its own setting', () => {
  const light = content('');
  const standard = claudeTier('/standard');
  assert.deepEqual(tierValueFrom({ light, standard }, 'light'), { value: light, from: 'light' });
  assert.deepEqual(tierValueFrom({ standard }, 'light'), { value: standard, from: 'standard' });
  assert.equal(tierValueFrom({ light }, 'standard'), undefined);
});

test('a save through the account store refuses a name outside the tiers and leaves what was there alone', (t) => {
  const f = fixture(t, {}, false);
  const store = createAccounts({ ledger: f.ledger, executors: EXECUTORS, credentialExecutors: ['claude'], dataDir: f.dir, log: () => {} });
  const { account: { id } } = store.put({ name: 'a', executor: 'claude', tiers: { standard: claudeTier('/tiers/standard.json') }, credential: 'token-a' }, USER);
  const overrides = () => { const held = store.get(id)!; return tierOverrides(held.tiers, held.tierSources); };
  assert.deepEqual(overrides(), { standard: claudeTier('/tiers/standard.json') });
  const before = f.dump();
  assert.match(
    refusal(() => store.put({ id, name: 'a', executor: 'claude', tiers: { escalation: claudeTier('/tiers/e.json') } }, USER)),
    /不能有 escalation/,
  );
  assert.deepEqual(f.dump(), before, '被拒的保存什么都不写');
  assert.deepEqual(overrides(), { standard: claudeTier('/tiers/standard.json') });
});

// --- what a Task and the Router may name ---

function toolSetup(t: TestContext) {
  const f = fixture(t, {}, false);
  const projectId = f.ledger.createProject({ name: '项目', logins: ['t1'] }, USER);
  // An account that takes only one of the two: what a Task naming the other is refused by.
  f.ledger.putAccount({ id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } }, USER, 'ref-t1');
  const tools = createTools({
    ledger: f.ledger,
    runner: {
      interrupt: async () => 'ended',
      events: () => [],
      abandon: async (taskId, reason, ctx) => f.ledger.abandonTask(taskId, reason, ctx),
    },
    logins: { get: f.ledger.getAccount, list: f.ledger.listAccounts },
    machines: createMachines({ ledger: f.ledger }),
    accept: accepting(f.ledger),
  });
  const call = async (name: string, args: unknown) => {
    const result = await tools.call(name, args, USER, { projectId });
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const schema = (name: string): Record<string, any> =>
    tools.list({ projectId }).find((tool) => tool.name === name)!.inputSchema.properties as Record<string, any>;
  const args = { title: '标题', goal: '目标', acceptance: '通过', login_id: 't1' };
  return { f, projectId, call, schema, args };
}

test('task tools publish and enforce the two supported tiers', async (t) => {
  const { f, projectId, call, schema, args } = toolSetup(t);
  for (const name of ['create_task', 'update_task']) assert.deepEqual(schema(name).tier.enum, TIER_IDS);
  for (const tier of ['cheap', 'operate', 'execute', 'decide']) {
    assert.equal((await call('create_task', { ...args, tier })).isError, true, tier);
  }
  assert.equal(f.count('task'), 0);
  const result = await call('create_task', { ...args, tier: 'light' });
  assert.equal(result.isError, false, result.text);
  const [task] = f.ledger.listTasks({ projectId });
  assert.equal(task?.tier, 'light');
  assert.equal((await call('update_task', { task_id: task!.id, tier: 'standard' })).isError, false);
  assert.equal(f.ledger.getTask(task!.id).tier, 'standard');
});

test('a Task waiting on an answer is answered, not resumed', (t) => {
  const f = fixture(t);
  // The question was asked for a reason, and "继续" would throw it away.
  const asked = f.ledger.createTask({ projectId: f.projectId, title: '有问题', goal: '目标', acceptance: '通过', loginId: f.login.login.id }, USER);
  f.ledger.queueTask(asked.id, USER);
  f.ledger.openApproval(asked.id, [{ question: '选哪个？' }], USER);
  assert.match(refusal(() => f.ledger.resumeTask(asked.id, USER)), /在等你回答问题/);
  assert.equal(f.task(asked.id).state, 'waiting_person');
});

// --- the Router's own tier ---

test('the Router\'s tier is one of the names, or empty for the executor\'s own default', (t) => {
  const f = fixture(t);
  const settings = () => serviceSettings({ ledger: f.ledger, dataDir: f.dir, log: () => {} });
  for (const id of TIER_IDS) settings().set('router.tier', id, USER);
  assert.equal(settings().get('router.tier'), TIER_IDS.at(-1));
  assert.match(refusal(() => settings().set('router.tier', 'default', USER)), new RegExp(`负责人的档位只能是${tierNamesText}之一`));
  assert.match(refusal(() => settings().set('router.tier', 'cheap', USER)), /只能是/);
  assert.equal(settings().get('router.tier'), TIER_IDS.at(-1), '被拒的值没有写进去');
  settings().set('router.tier', '', USER);
  assert.equal(settings().get('router.tier'), '');
  // A value an older layout left is not accepted by this version and not used either; the
  // Router says why it will not start and the page offers to change or clear it.
  settings().reset('router.tier', USER);
  f.force(`UPDATE setting SET value_json = ? WHERE key = 'tunables'`, JSON.stringify({ 'router.tier': 'default' }));
  const reopened = settings();
  assert.equal(reopened.get('router.tier'), 'default', '账本里的值还在，页面才看得到要改什么');
  assert.equal(reopened.list().find(({ key }) => key === 'router.tier')!.overridden, true);
  reopened.reset('router.tier', USER);
  assert.equal(settings().get('router.tier'), '');
});
