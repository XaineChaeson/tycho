// Guards against freezing adapter defaults in new logins and retaining stale tier snapshots
// when the Host's defaults change. Existing overrides must survive until explicitly reset.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createAccounts } from '../service/accounts.ts';
import { createLogins } from '../service/logins.ts';
import { createNodes } from '../service/nodes.ts';
import { createSettings } from '../service/settings.ts';
import { resolveTier } from '../shared/tiers.ts';
import { poolLoginId } from '../shared/node-pools.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const tier = (model: string, effort = 'high') => ({
  kind: 'content' as const, text: `model="${model}"\nmodel_reasoning_effort="${effort}"`,
});

test('Host defaults resolve for all login kinds at Run creation, preserving old overrides and snapshots', async (t) => {
  const { ledger, projectId } = fixture(t, {}, false);
  const settings = createSettings({ ledger });
  const accounts = createAccounts({ ledger, executors: ADAPTERS });
  const logins = createLogins({ ledger, accounts, executors: ADAPTERS });
  const nodes = createNodes({ ledger, ...NODES_TUNED, pollHoldMs: () => 1 });
  const facts = { node_id: 'a'.repeat(32), name: 'local', hostname: 'local', platform: 'linux' };
  const local = ledger.joinMachine({
    id: facts.name, host: facts.hostname, platform: facts.platform, nodeId: facts.node_id,
    tokenHash: '1'.repeat(64), source: null, ephemeral: false,
  }, USER);
  await nodes.poll(local.id, { facts, runs: [], executors: {
    at: new Date().toISOString(), executors: [{ executor: 'codex', installed: true, logged_in: true }],
  }});
  const localId = ledger.getMachineLogin(local.id, 'codex')!.id;
  const managedId = 'managed';
  const legacyId = 'legacy';
  const old = tier('legacy', 'medium');
  ledger.putAccount({ id: managedId, executor: 'codex', tiers: {} }, USER, 'credential');
  ledger.putAccount({ id: legacyId, executor: 'codex', tiers: { standard: old } }, USER, 'legacy-credential');
  const { token } = ledger.nodePools.createPool({
    id: 'compute', name: 'Compute', trust_local_executors: ['codex'],
    tier_defaults: { codex: { light: old } },
  }, USER);
  const poolMachine = ledger.redeemPoolJoin({
    poolId: 'compute', poolToken: token, machineId: 'worker', ephemeral: true,
    claimHash: '2'.repeat(64), tokenHash: '3'.repeat(64),
    facts: { ...facts, node_id: 'b'.repeat(32), name: 'worker' },
  }, USER);
  const poolId = poolLoginId('compute', 'codex');
  const first = tier('first');
  const next = tier('next', 'medium');
  assert.throws(() => settings.set('tier.default.codex.standard', 'invalid tier', USER), /档位/);
  assert.equal(logins.get(localId)?.tiers.standard?.text.includes('high'), true);
  settings.set('tier.default.codex.standard', first.text, USER);
  const cases = [[managedId, local], [localId, local], [poolId, poolMachine]] as const;
  const prepareTask = ([id, machine]: (typeof cases)[number]) => {
    const task = ledger.createTask({ projectId, title: id, goal: 'Verify tier', loginId: id }, USER);
    ledger.queueTask(task.id, USER);
    const prepare = () => {
      const login = logins.get(id)!;
      const effective = resolveTier('standard', login)!;
      return { login, machine, expectedRevision: task.revision, snapshot: {
        executor: 'codex', tier: 'standard', tier_origin_key: effective.from, tier_value: effective.value,
        brief: 'Verify tier', timeout_ms: 60_000,
      }};
    };
    return { task, prepare, before: prepare() };
  };
  const prepared = cases.map(prepareTask);
  for (const { before } of prepared) assert.deepEqual(before.snapshot.tier_value, first);
  const initial = ledger.createRun(prepared[0]!.task.id, prepared[0]!.before, USER);
  settings.set('tier.default.codex.standard', next.text, USER);
  assert.deepEqual(JSON.parse(ledger.getRun(initial.id)!.snapshot_json!).tier_value, first);
  for (const { task, prepare, before } of prepared.slice(1)) {
    assert.throws(() => ledger.createRun(task.id, before, USER), /变更|改过/);
    const run = ledger.createRun(task.id, prepare(), USER);
    assert.deepEqual(JSON.parse(run.snapshot_json!).tier_value, next);
  }
  const managedNext = prepareTask(cases[0]);
  const managedRun = ledger.createRun(managedNext.task.id, managedNext.prepare(), USER);
  assert.deepEqual(JSON.parse(managedRun.snapshot_json).tier_value, next);
  assert.deepEqual(logins.get(legacyId)?.tiers.standard, old);
  assert.deepEqual(logins.get(poolId)?.tiers.light, old);
  const light = tier('default-light', 'low');
  settings.set('tier.default.codex.light', light.text, USER);
  ledger.putAccount({ id: legacyId, executor: 'codex', tiers: {} }, USER, undefined, ['standard']);
  ledger.nodePools.updatePool('compute', { tier_defaults: { codex: { light: null } } }, USER);
  assert.deepEqual(logins.get(legacyId)?.tiers.standard, next);
  assert.deepEqual(logins.get(poolId)?.tiers.light, light);
  assert.deepEqual(logins.get(poolId)?.tiers.standard, next);
});
