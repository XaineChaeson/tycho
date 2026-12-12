// Guards against the named dispatch presets (docs/design/roles-and-tiers.md) becoming a
// second dispatch model: `dispatch.presets` is one setting holding a tag -> `{tier,
// prefer_executor}` map, strictly checked (tag shape, at most 32 entries, the two tiers only,
// this program's executors only) and empty by default, so nothing here needs a manual step.
// `create_task` expands the tag it is given into those two fields, an explicit `tier` or
// `prefer_executor` of the same call wins over the preset's, an unknown tag fails loudly with
// what is configured, and `get_dispatch_policy` reads the map back.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Account, LoginStore } from '../runner/snapshot.ts';
import type { Ctx } from '../service/ledger.ts';
import { serviceSettings } from '../service/service-settings.ts';
import { DISPATCH_PRESETS_KEY, presetsOf, problem, SETTINGS, type DispatchPresets } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import { claudeTier, codexTier, fixture, USER } from './helpers.ts';

const CO: Account = {
  id: 'a', name: 'a', executor: 'claude',
  tiers: { standard: claudeTier('/a.json'), light: claudeTier('/ad.json') },
};
const CX: Account = { id: 'b', name: 'b', executor: 'codex', tiers: { standard: codexTier('standard'), light: codexTier('light') } };

const GOOD: DispatchPresets = {
  quick: { tier: 'light', prefer_executor: 'codex' },
  deep: { tier: 'standard' },
};

function setup(t: TestContext, initial: DispatchPresets = {}) {
  const f = fixture(t);
  const settings = serviceSettings({ ledger: f.ledger, dataDir: f.dir, log: () => {} });
  if (Object.keys(initial).length > 0) settings.set(DISPATCH_PRESETS_KEY, initial, USER);
  f.ledger.putAccount(CO, USER, 'ref-a');
  f.ledger.putAccount(CX, USER, 'ref-b');
  const store: LoginStore = {
    get: (id) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const tools = createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: store,
    machines: { list: () => f.ledger.listMachines() },
    dispatchPresets: () => settings.get(DISPATCH_PRESETS_KEY),
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
  });
  const call = async (name: string, args: unknown = {}) => {
    const result = await tools.call(name, args, { actor: 'router' } as Ctx, { projectId: f.projectId });
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  const made = async (args: Record<string, unknown>): Promise<string> => {
    const result = await call('create_task', { title: '标题', goal: '目标', acceptance: '测试通过', ...args });
    assert.equal(result.isError, false, result.text);
    return result.text.split('：')[1]!.split('\n')[0]!;
  };
  const setPresets = (value: unknown): void => settings.set(DISPATCH_PRESETS_KEY, value as never, USER);
  const refused = (value: unknown): string => {
    try {
      setPresets(value);
    } catch (err) {
      return String((err as Error).message);
    }
    return '';
  };
  return { f, settings, tools, call, made, setPresets, refused };
}

test('dispatch.presets is empty by default, hidden from the ordinary settings list, and strictly checked', (t) => {
  const { settings, setPresets, refused } = setup(t);
  assert.deepEqual(SETTINGS[DISPATCH_PRESETS_KEY].default, {}, '零内置预设：谁也没配就一条都没有');
  assert.deepEqual(settings.get(DISPATCH_PRESETS_KEY), {});
  assert.equal(settings.list().some(item => item.key === DISPATCH_PRESETS_KEY), false);
  const listed = settings.list({ includeInternal: true }).find(item => item.key === DISPATCH_PRESETS_KEY);
  assert.equal(listed?.visibility, 'internal');
  assert.equal(listed.type, 'presets');
  assert.deepEqual(listed.value, {}, '读了就要与存的一致');

  // The shapes a tag may not have, and what a bad one is told.
  for (const bad of ['Bad', '-x', 'a'.repeat(33), 'a b', '', 'A-B', 'x/']) {
    assert.match(refused({ [bad]: { tier: 'light' } }), /预设名/, JSON.stringify(bad));
  }
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`p${index}`, { tier: 'light' }]));
  assert.match(refused(many), /最多 32 条/);
  assert.match(refused({ x: null }), /预设 x 应写成/);
  assert.match(refused({ x: 'light' }), /预设 x 应写成/);
  assert.match(refused({ x: { tier: 'strong' } }), /tier 只能是 light 或 standard/);
  assert.match(refused({ x: { tier: 'light', prefer_executor: 'nope' } }), /prefer_executor 只能是已注册的执行器（claude、codex、dsh、gemini）/);
  assert.match(refused({ x: { tier: 'light', unknown: 1 } }), /不认识的字段：unknown/);
  // The whole value has to be that map, not something that merely looks like it.
  for (const bad of ['light', 7, null, [], ['light']]) {
    assert.match(refused(bad), /应为“预设名/, JSON.stringify(bad));
  }
  assert.equal(problem(SETTINGS[DISPATCH_PRESETS_KEY], { x: { tier: 'standard' } }), null);

  setPresets(GOOD);
  // Absent and null are the one stored form: a preset that names no executor carries no field.
  assert.deepEqual(settings.get(DISPATCH_PRESETS_KEY), GOOD);
  assert.deepEqual(settings.list({ includeInternal: true }).find(({ key }) => key === DISPATCH_PRESETS_KEY)?.value, GOOD);
  assert.deepEqual(presetsOf({ x: { tier: 'light', prefer_executor: null } }), { x: { tier: 'light' } });
  assert.deepEqual(presetsOf({ x: { tier: 'light', prefer_executor: 'dsh' } }), { x: { tier: 'light', prefer_executor: 'dsh' } });
  // A value this version would not accept is not in force, and a refused write leaves the
  // stored one as it was.
  const before = settings.get(DISPATCH_PRESETS_KEY);
  refused({ quick: { tier: 'strong' } });
  assert.deepEqual(settings.get(DISPATCH_PRESETS_KEY), before);
});

test('create_task expands the preset into tier and prefer_executor, and explicit fields win', async (t) => {
  const { f, made } = setup(t, GOOD);
  const quick = await made({ preset: 'quick' });
  assert.equal(f.task(quick).tier, 'light');
  assert.deepEqual(parseTaskPrefer(f.task(quick).prefer_json), { login_ids: [], reason: '', executor: 'codex' });

  // An explicit tier over the preset's, and an explicit executor over the preset's.
  const stronger = await made({ preset: 'quick', tier: 'standard' });
  assert.equal(f.task(stronger).tier, 'standard');
  assert.equal(parseTaskPrefer(f.task(stronger).prefer_json)?.executor, 'codex');
  const other = await made({ preset: 'quick', prefer_executor: 'claude' });
  assert.equal(parseTaskPrefer(f.task(other).prefer_json)?.executor, 'claude');
  // `null` is an explicit value too: it overrides the preset rather than being "not sent".
  const cleared = await made({ preset: 'quick', prefer_executor: null });
  assert.equal(parseTaskPrefer(f.task(cleared).prefer_json), null);
  assert.equal(f.task(cleared).tier, 'light');
  // A preset that names no executor leaves the Task without a preference.
  const deep = await made({ preset: 'deep' });
  assert.equal(f.task(deep).tier, 'standard');
  assert.equal(parseTaskPrefer(f.task(deep).prefer_json), null);
});

test('no preset leaves create_task exactly as it was', async (t) => {
  const { f, made } = setup(t, GOOD);
  const plain = await made({});
  assert.equal(f.task(plain).tier, 'standard', '默认档位不受新增参数影响');
  assert.equal(parseTaskPrefer(f.task(plain).prefer_json), null);
  // And the update surface does not take a preset: a tag is a creation-time name.
  const { call } = setup(t, GOOD);
  const updated = await call('update_task', { task_id: plain, preset: 'quick' });
  assert.equal(updated.isError, true);
  assert.match(updated.text, /未知参数 arguments\.preset/);
});

test('an unknown preset fails loudly and lists what is configured', async (t) => {
  const { call, settings } = setup(t, GOOD);
  const missing = await call('create_task', { title: '标题', goal: '目标', preset: 'nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有这个派发预设：nope（已配置的是：quick、deep）/);
  // With none configured there is nothing to list, and it says so.
  settings.set(DISPATCH_PRESETS_KEY, {} as never, USER);
  const empty = await call('create_task', { title: '标题', goal: '目标', preset: 'nope' });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /还没有配置任何派发预设，用不了 preset=nope/);
  // Nothing was created either way.
  assert.equal(settings.get(DISPATCH_PRESETS_KEY).quick, undefined);
});

test('get_dispatch_policy reads the configured presets back', async (t) => {
  const { call } = setup(t, GOOD);
  const policy = JSON.parse((await call('get_dispatch_policy')).text) as { presets: DispatchPresets };
  assert.deepEqual(policy.presets, GOOD);
  const { call: empty } = setup(t);
  const none = JSON.parse((await empty('get_dispatch_policy')).text) as { presets: DispatchPresets };
  assert.deepEqual(none.presets, {}, '没配置时回显空对象，不报错也不兜底');
});

test('a stored preset survives reopening and stays out of the ordinary list', t => {
  const { f } = setup(t, GOOD);
  const ledger = f.open();
  const settings = serviceSettings({ ledger, dataDir: f.dir, log: () => {} });
  assert.equal(settings.list().some(item => item.key === DISPATCH_PRESETS_KEY), false);
  assert.deepEqual(settings.list({ includeInternal: true }).find(item => item.key === DISPATCH_PRESETS_KEY)?.value, GOOD);
  assert.deepEqual(settings.get(DISPATCH_PRESETS_KEY), GOOD);
});
