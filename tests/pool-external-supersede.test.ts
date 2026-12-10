// Guards what happens when one external instance enrolls into a pool again: without this, every
// previous registration of that instance stays in the machine list looking like a live sibling
// (the console cannot tell the ghosts from the real node), while folding a registration that still
// has a round running would hide that round's output. Since ledger v71 one instance has at most
// one live registration — the pair `(pool_id, external_id)` is the instance, and the partial
// unique index enforces it — so a live registration is folded too, and the row a node keeps is
// its instance's readable name rather than a new `@2`. And guards the three endings staying
// apart: superseded is neither destroyed nor a deliberately kept instance. A machine the owner
// let in by hand has no pool and must never be touched by any of it.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { machineEndLines } from '../shared/labels.ts';
import { machineEnds } from '../service/ledger.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, USER, type Fixture } from './helpers.ts';

const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

function pool(f: Fixture, id = 'workers') {
  const { token } = f.ledger.nodePools.createPool({
    id,
    name: '执行池',
    project_ids: [f.projectId],
    trust_local_executors: ['claude'],
  }, USER);
  return token;
}

// The same external instance, enrolled again: the node identity is new (the container restarted),
// the external id names the same instance.
function join(f: Fixture, token: string, opts: { machineId: string; nodeSeed: string; externalId: string; poolId?: string }) {
  return f.ledger.redeemPoolJoin({
    poolId: opts.poolId ?? 'workers',
    poolToken: token,
    claimHash: hashOf(`claim-${opts.machineId}`),
    facts: { node_id: opts.nodeSeed.repeat(32), name: opts.machineId, hostname: opts.machineId, platform: 'linux' },
    machineId: opts.machineId,
    tokenHash: hashOf(`tok-${opts.machineId}`),
    ephemeral: false,
    externalId: opts.externalId,
  }, USER);
}

// A round that has not ended, on the machine as it stands.
function startRun(f: Fixture, machine: ReturnType<typeof join>, title = '执行任务') {
  const task = f.ledger.createTask({ projectId: f.projectId, title, goal: '提交结果', poolId: 'workers' }, USER);
  f.ledger.queueTask(task.id, USER);
  return f.ledger.createRun(task.id, {
    login: f.ledger.listPoolLocalLogins()[0]!,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task.revision,
  }, USER);
}

test('an instance enrolling again supersedes what it replaces, once each, and leaves one live registration', (t) => {
  const f = fixture(t);
  const token = pool(f);
  const first = join(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-1' });
  f.ledger.leaveMachine(first.id, 'leave', USER);
  assert.equal(f.ledger.machineSuperseded(first.uid), null, '离开本身还不是被取代');

  const second = join(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-1' });
  const fact = f.ledger.machineSuperseded(first.uid);
  assert.ok(fact, '同一个外部实例再次接入，旧登记要记成被取代');
  assert.equal(fact!.by, second.id);
  assert.equal(f.ledger.machineSuperseded(second.uid), null, '新登记自己不是幽灵');
  assert.deepEqual([...f.ledger.supersededMachinesByUid().keys()], [first.uid], '批量读和单读是同一件事');

  const rows = f.peek<{ detail_json: string; actor: string }>(
    "SELECT detail_json, actor FROM change WHERE action = 'machine.external_superseded'");
  assert.equal(rows.length, 1);
  const detail = JSON.parse(rows[0]!.detail_json) as { machine_id: string; machine_uid: string; by: string };
  assert.equal(detail.machine_id, first.id);
  assert.equal(detail.machine_uid, first.uid);
  assert.equal(detail.by, second.id);

  // The same instance coming back yet again does not re-mark what is already marked, and this
  // time folds the registration that was live until now: one remote instance has one live
  // registration (ledger v71's partial unique index is what says so).
  const third = join(f, token, { machineId: 'worker-c', nodeSeed: 'c', externalId: 'instance-1' });
  assert.equal(f.peek("SELECT seq FROM change WHERE action = 'machine.external_superseded'").length, 2);
  assert.equal(f.ledger.machineSuperseded(first.uid)!.by, second.id, '先记下的那条不改写');
  assert.equal(f.ledger.machineSuperseded(second.uid)!.by, third.id, '一直活着的那条这次才折叠');
  assert.equal(f.ledger.getMachine(second.id)!.leftAt !== undefined, true, '折叠就是给它补上离开的时刻');
  assert.equal(third.externalId, 'instance-1');
  assert.deepEqual(
    f.ledger.listMachines().filter((machine) => machine.poolId === 'workers' && machine.leftAt === undefined).map((machine) => machine.id),
    [third.id],
    '同一实例只留一条未注销登记',
  );

  // A machine the owner let in by hand has no pool and no external instance: the non-pool
  // invariant is untouched, and no audit row names it.
  f.ledger.joinMachine({ id: 'manual', host: 'manual', nodeId: 'm'.repeat(32), tokenHash: hashOf('tok-manual'), platform: 'linux', source: null, ephemeral: false }, USER);
  const manual = f.ledger.getMachine('manual')!;
  assert.equal(manual.poolId, undefined);
  assert.equal(manual.externalId, undefined);
  assert.equal(f.ledger.machineSuperseded(manual.uid), null);
  assert.equal(f.peek<{ n: number }>("SELECT count(*) AS n FROM change WHERE action = 'machine.external_superseded'")[0]!.n, 2);
});

test('a left registration with a round still running is not folded away', (t) => {
  const f = fixture(t);
  const token = pool(f);
  const first = join(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-2' });
  const run = startRun(f, first);
  f.ledger.leaveMachine(first.id, 'leave', USER);

  join(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-2' });
  assert.equal(f.ledger.machineSuperseded(first.uid), null, '还有轮在跑就不折叠，否则那轮的结果会看不见');

  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '待验收' });
  const third = join(f, token, { machineId: 'worker-c', nodeSeed: 'c', externalId: 'instance-2' });
  assert.equal(f.ledger.machineSuperseded(first.uid)!.by, third.id, '轮结束后才收敛历史幽灵行');
});

test('the three endings stay apart, and a superseded ghost is never read as destroyed or kept', (t) => {
  const f = fixture(t);
  const token = pool(f);
  const first = join(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-3' });
  const kept = join(f, token, { machineId: 'worker-kept', nodeSeed: 'k', externalId: 'instance-5' });
  const doomed = join(f, token, { machineId: 'worker-doomed', nodeSeed: 'd', externalId: 'instance-6' });
  f.ledger.leaveMachine(first.id, 'leave', USER);
  f.ledger.leaveMachine(kept.id, 'leave', USER);
  f.ledger.confirmMachineRetained(kept.id, USER);
  f.ledger.confirmMachineDestroyed(doomed.id, USER);
  const second = join(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-3' });
  const fact = f.ledger.machineSuperseded(first.uid)!;

  const ends = machineEnds(f.ledger.getMachine(first.id)!, undefined, 0, null, fact);
  assert.ok(ends.left_at, '离开的时刻还在');
  assert.equal(ends.destroyed_at, null, '被取代不等于实例销毁');
  assert.equal(ends.retained_at ?? null, null, '被取代不等于主人明确保留');
  assert.equal(ends.superseded_at, fact.at);
  assert.equal(ends.superseded_by_id, second.id);

  const keptEnds = machineEnds(f.ledger.getMachine(kept.id)!, undefined, 0, f.ledger.machineRetained(kept.uid), null);
  assert.ok(keptEnds.retained_at);
  assert.equal(keptEnds.superseded_at, null);
  const destroyedEnds = machineEnds(f.ledger.getMachine(doomed.id)!, undefined, 0, null, null);
  assert.ok(destroyedEnds.destroyed_at);
  assert.equal(destroyedEnds.superseded_at, null);

  const line = (each: ReturnType<typeof machineEnds>) => machineEndLines(each).find((entry) => entry.key === 'destroyed')!;
  assert.match(line(ends).text, /取代/, '人读的那一行也要说清是被同一实例的新登记取代');
  assert.match(line(keptEnds).text, /保留/);
  assert.match(line(destroyedEnds).text, /销毁/);
  assert.equal(line(ends).done, true);
  assert.notEqual(line(ends).text, line(keptEnds).text);
  assert.notEqual(line(ends).text, line(destroyedEnds).text);
});

test('the machines page carries superseded_at and superseded_by_id, told apart from destroyed and retained', async (t) => {
  const f = fixture(t);
  const token = pool(f);
  const first = join(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-4' });
  f.ledger.leaveMachine(first.id, 'leave', USER);
  const second = join(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-4' });
  const fact = f.ledger.machineSuperseded(first.uid)!;

  const { get } = await consoleApp(t, { f });
  const page = await (await get('/api/machines')).json() as { machines: { id: string; node: { ends: Record<string, unknown> | null } }[] };
  const ghost = page.machines.find((machine) => machine.id === first.id)!;
  const ends = ghost.node.ends!;
  assert.equal(ends.superseded_at, fact.at);
  assert.equal(ends.superseded_by_id, second.id);
  assert.equal(ends.destroyed_at, null);
  assert.equal(ends.retained_at, null);
  assert.ok(ends.left_at, '离开了的登记仍然带着它离开的时刻');
  const live = page.machines.find((machine) => machine.id === second.id)!;
  assert.equal(live.node.ends!.superseded_at, null, '接上来的新登记不是幽灵');
});
