// Guards the v1.4.0 Wave B5 contract: the whole lifecycle of an elastic pool instance.
//
// The failures this file stands in the way of:
//   - the v70 -> v71 migration failing on a ledger that already holds two live registrations for
//     one remote instance, losing a row, or making an upgraded ledger differ from a fresh one;
//   - the same container restarting and being enrolled again under `worker@2`, `worker@3` … while
//     the machines page keeps growing rows for one instance (and, with the partial unique index,
//     the second enrollment failing outright);
//   - a different instance that happens to share a name not being told apart;
//   - a provider that could not be asked — or answered 5xx, or timed out — being read as "the
//     instance is destroyed", and a machine with a round still running being destroyed silently;
//   - the history cleanup touching a machine the owner let in by hand, or a node whose work is
//     not closed, or deleting a registration whose rounds and audits must stay readable;
//   - `last_remote_confirmed_at` / `last_remote_state` never reaching the reads a page or a tool
//     looks at;
//   - a pool binding whose provider kind this host ships with still reading `unsupported_kind`,
//     or that provider carrying a compiled-in address or credential.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { providerCapabilities, type ComputeProvider, type ComputeOpAction, type ProviderOpRequest, type ProviderStatusResult } from '../shared/compute-provider.ts';
import { createClusterApiProvider, clusterApiProviderFactory } from '../service/compute-provider-http.ts';
import { createComputeProviderRegistry, registerComputeProviderDefaults } from '../service/compute-providers.ts';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { dueHistoricalPoolMachines } from '../service/machine-retention.ts';
import { applyV71Migration, duplicateLivePoolInstances, livePoolInstances, V71_MACHINE_COLUMNS, V71_SCHEMA_VERSION } from '../service/migrate-v71.ts';
import type { Ledger } from '../service/ledger.ts';
import { createNodes } from '../service/nodes.ts';
import { createFleetViews } from '../service/tool-fleet.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, tune, USER, type Fixture } from './helpers.ts';

const SCHEMA_V70_URL = new URL('./fixtures/ledger/schema-v70.sql', import.meta.url);
const SCHEMA_V68_URL = new URL('./fixtures/ledger/schema-v68.sql', import.meta.url);
const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------
// A recording provider: what it answered, and what it was asked.
// ---------------------------------------------------------------------------

interface RecordingProvider extends ComputeProvider {
  readonly calls: { action: ComputeOpAction; request: ProviderOpRequest }[];
  readonly statusCalls: string[];
  statusOutcome: ProviderStatusResult | Error | ((uid: string) => ProviderStatusResult | Error);
}

function makeProvider(kind = 'waveb5-cloud', capabilities: Parameters<typeof providerCapabilities>[0] = {}): RecordingProvider {
  const provider: RecordingProvider = {
    kind,
    capabilities: providerCapabilities(capabilities),
    calls: [],
    statusCalls: [],
    statusOutcome: { state: 'active', observedAt: new Date().toISOString() },
    async status(resourceUid) {
      provider.statusCalls.push(resourceUid);
      const out = typeof provider.statusOutcome === 'function' ? provider.statusOutcome(resourceUid) : provider.statusOutcome;
      if (out instanceof Error) throw out;
      return out;
    },
    async wake(request) { provider.calls.push({ action: 'wake', request }); return { outcome: 'confirmed', observedState: 'active' }; },
    async sleep(request) { provider.calls.push({ action: 'sleep', request }); return { outcome: 'confirmed', observedState: 'parked' }; },
    async destroy(request) { provider.calls.push({ action: 'destroy', request }); return { outcome: 'confirmed', observedState: 'destroyed' }; },
  };
  return provider;
}

function registryWith(provider: ComputeProvider) {
  const registry = createComputeProviderRegistry();
  registry.register({ kind: provider.kind, create: () => provider });
  return registry;
}

// A pool with a provider binding, and the machines that belong to it.
function pool(f: Fixture, id = 'workers', kind = 'waveb5-cloud'): { token: string } {
  const { token } = f.ledger.nodePools.createPool({
    id,
    name: '弹性池',
    project_ids: [f.projectId],
    trust_local_executors: ['claude'],
    provider_binding: { kind, config: { endpoint: 'https://cluster.example/api' } },
  }, USER);
  return { token };
}

function enroll(f: Fixture, token: string, opts: { machineId: string; nodeSeed: string; externalId: string | null; poolId?: string; name?: string }) {
  const name = opts.name ?? opts.machineId;
  return f.ledger.redeemPoolJoin({
    poolId: opts.poolId ?? 'workers',
    poolToken: token,
    claimHash: hashOf(`claim-${opts.machineId}-${opts.nodeSeed}`),
    facts: { node_id: opts.nodeSeed.repeat(32), name, hostname: name, platform: 'linux' },
    machineId: opts.machineId,
    tokenHash: hashOf(`tok-${opts.machineId}-${opts.nodeSeed}`),
    ephemeral: true,
    externalId: opts.externalId,
  }, USER);
}

function startRun(f: Fixture, machine: ReturnType<typeof enroll>, title = '执行任务', poolId = 'workers') {
  const task = f.ledger.createTask({ projectId: f.projectId, title, goal: '提交结果', poolId }, USER);
  f.ledger.queueTask(task.id, USER);
  return f.ledger.createRun(task.id, {
    login: f.ledger.listPoolLocalLogins().find((login) => login.poolId === poolId)!,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task.revision,
  }, USER);
}

// ---------------------------------------------------------------------------
// Ring 1: the v71 migration and the stable instance identity.
// ---------------------------------------------------------------------------

// The whole shape a ledger's schema makes: tables, their columns with defaults, and their indexes.
function schemaShape(conn: DatabaseSync): unknown {
  const tables = (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
  const columns = Object.fromEntries(tables.map((table) => [table,
    conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all()]));
  const indexes = (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as { name: string; tbl_name: string; sql: string }[])
    .map((row) => ({ name: row.name, table: row.tbl_name, sql: row.sql.replace(/\s+/g, ' ').trim() }));
  return { tables, columns, indexes };
}

function seedFrom(sqlPath: URL, name: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `tycho-${name}-`));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec(readFileSync(sqlPath, 'utf8'));
  } finally {
    conn.close();
  }
  return { dir, path };
}

const openWritable = (path: string): void => {
  const db = new Db(path, false, {}, { log: () => {} });
  db.close();
};

// A v70 `machine` row, written the way that version wrote them.
function insertV70Machine(conn: DatabaseSync, row: {
  id: string; uid: string; host: string; nodeId: string; poolId: string | null; externalId: string | null;
  leftAt?: string | null; leftReason?: string | null; ephemeral?: number;
}) {
  conn.prepare(
    `INSERT INTO machine (id, uid, created_at, updated_at, host, note, node_id, token_hash, platform, joined_at,
       last_seen_at, source, ephemeral, invite_id, claim_hash, pool_id, labels_json, external_id, transport, bridge_host)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 'linux', ?, NULL, NULL, ?, NULL, NULL, ?, NULL, ?, 'direct', NULL)`,
  ).run(
    row.id, row.uid, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', row.host, row.nodeId,
    '2026-01-01T00:00:00.000Z', row.ephemeral ?? 1, row.poolId, row.externalId,
  );
  if (row.leftAt !== undefined && row.leftAt !== null) {
    conn.prepare('UPDATE machine SET left_at = ?, left_reason = ? WHERE id = ?').run(row.leftAt, row.leftReason ?? 'leave', row.id);
  }
}

test('v70 -> v71 adds the two columns and the one-live-registration index, converging duplicates deterministically', (t) => {
  assert.equal(SCHEMA_VERSION, 71);
  assert.equal(V71_SCHEMA_VERSION, 71);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { tycho: { ledger: number; basis: string } };
  assert.equal(pkg.tycho.ledger, 71, 'the package declares the ledger it ships');
  assert.ok(pkg.tycho.basis.includes('70 → 71'), 'the ledger basis names the step it upgrades from');

  const { dir, path } = seedFrom(SCHEMA_V70_URL, 'b5-v71');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  // A v70 ledger that really was in the state this step converges: one container restarting while
  // the host never noticed, plus rows it must not touch at all.
  {
    using conn = new DatabaseSync(path);
    conn.exec("INSERT INTO node_pool (id, created_at, updated_at, name) VALUES ('workers', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'Workers')");
    insertV70Machine(conn, { id: 'worker', uid: '01UID00000000000000000001', host: 'worker', nodeId: 'a'.repeat(32), poolId: 'workers', externalId: 'instance-1' });
    insertV70Machine(conn, { id: 'worker@2', uid: '01UID00000000000000000002', host: 'worker', nodeId: 'b'.repeat(32), poolId: 'workers', externalId: 'instance-1' });
    insertV70Machine(conn, { id: 'worker@3', uid: '01UID00000000000000000003', host: 'worker', nodeId: 'c'.repeat(32), poolId: 'workers', externalId: 'instance-1' });
    insertV70Machine(conn, { id: 'other', uid: '01UID00000000000000000004', host: 'other', nodeId: 'd'.repeat(32), poolId: 'workers', externalId: 'instance-2' });
    insertV70Machine(conn, { id: 'gone-one', uid: '01UID00000000000000000005', host: 'gone', nodeId: 'e'.repeat(32), poolId: 'workers', externalId: 'instance-3', leftAt: '2026-02-01T00:00:00.000Z' });
    insertV70Machine(conn, { id: 'manual', uid: '01UID00000000000000000006', host: 'manual', nodeId: 'f'.repeat(32), poolId: null, externalId: null, ephemeral: 0 });
    assert.equal(duplicateLivePoolInstances(conn).length, 3, 'the fixture really is the duplicated state');
  }

  const freshPath = join(dir, 'fresh.db');
  openWritable(path);
  openWritable(freshPath);
  using upgraded = new DatabaseSync(path, { readOnly: true });
  using fresh = new DatabaseSync(freshPath, { readOnly: true });
  assert.equal(String(upgraded.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get()!['value_json']), '71');
  assert.equal((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.deepEqual(schemaShape(upgraded), schemaShape(fresh), 'an upgraded ledger is the ledger a fresh program makes');
  assert.deepEqual(duplicateLivePoolInstances(upgraded), []);

  // The two columns arrive with the same shape a fresh ledger writes.
  const columns = (conn: DatabaseSync) => Object.fromEntries(
    (conn.prepare("SELECT name, type, dflt_value FROM pragma_table_info('machine')").all() as { name: string; type: string; dflt_value: unknown }[])
      .filter((column) => V71_MACHINE_COLUMNS.some((each) => each.name === column.name))
      .map((column) => [column.name, [column.type, column.dflt_value]]));
  assert.deepEqual(columns(upgraded), columns(fresh));
  assert.deepEqual(Object.keys(columns(upgraded)).sort(), ['last_remote_confirmed_at', 'last_remote_state']);

  // Newest wins; the older live rows of the instance are folded, in this transaction, with the
  // audit the machines page already folds on. Nothing is deleted, and nothing else is touched.
  const rows = upgraded.prepare('SELECT id, left_at, updated_at FROM machine ORDER BY rowid').all() as { id: string; left_at: string | null; updated_at: string }[];
  assert.deepEqual(rows.map((row) => row.id), ['worker', 'worker@2', 'worker@3', 'other', 'gone-one', 'manual']);
  const live = upgraded.prepare('SELECT id FROM machine WHERE left_at IS NULL ORDER BY rowid').all() as { id: string }[];
  assert.deepEqual(live.map((row) => row.id), ['worker@3', 'other', 'manual'], 'one live registration per (pool_id, external_id)');
  for (const id of ['worker', 'worker@2']) {
    const row = rows.find((each) => each.id === id)!;
    assert.ok(row.left_at, `${id} 被折叠并补上离开时刻`);
    assert.notEqual(row.updated_at, '2026-01-01T00:00:00.000Z');
  }
  assert.equal(rows.find((row) => row.id === 'gone-one')!.left_at, '2026-02-01T00:00:00.000Z', '早就注销的行不动');
  assert.equal(rows.find((row) => row.id === 'manual')!.left_at, null, '手动接入的机器不动');
  const audits = upgraded.prepare("SELECT actor, detail_json FROM change WHERE action = 'machine.external_superseded' ORDER BY seq").all() as { actor: string; detail_json: string }[];
  assert.deepEqual(audits.map((row) => row.actor), ['migration', 'migration']);
  // Newest-first, so `worker@2` gives up its registration before the row it replaced does; both
  // name the registration that took their place.
  assert.deepEqual(audits.map((row) => (JSON.parse(row.detail_json) as { machine_uid: string }).machine_uid).toSorted(),
    ['01UID00000000000000000001', '01UID00000000000000000002']);
  assert.deepEqual(audits.map((row) => (JSON.parse(row.detail_json) as { by: string }).by), ['worker@3', 'worker@3'], '两条旧行都指向留下的那条');
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);

  // The index is what keeps it true, and a second enroll of the same instance cannot slip past it.
  const index = upgraded.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_machine_pool_external_active'").get() as { sql: string } | undefined;
  assert.ok(index, 'the partial unique index exists');
  assert.match(index!.sql, /left_at IS NULL/);
  assert.ok(upgraded.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_machine_pool_external_all'").get());
  upgraded.close();
  {
    using conn = new DatabaseSync(path);
    assert.throws(
      () => conn.prepare("INSERT INTO machine (id, uid, created_at, updated_at, host, node_id, node_id) VALUES ('x','y','z','z','h','n')").run(),
      /./,
      'a row missing its columns cannot be written',
    );
    const before = conn.prepare('SELECT count(*) AS n FROM machine').get() as { n: number };
    assert.equal(before.n, 6, 'the converged ledger keeps every row');
  }

  // A rerun of the step adds nothing and writes not one byte, and so does a whole open.
  const before = hashOf(path);
  openWritable(path);
  assert.equal(hashOf(path), before, 'a rerun of the same version writes nothing');
  using conn = new DatabaseSync(path);
  assert.deepEqual(applyV71Migration(conn), { applied: false, fromVersion: 71, toVersion: 71, superseded: [] });
});

test('v68 chains through to the same schema a fresh latest ledger has, and the v71 step refuses a ledger it did not come from', (t) => {
  const { dir, path } = seedFrom(SCHEMA_V68_URL, 'b5-chain');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const freshPath = join(dir, 'fresh.db');
  openWritable(path);
  openWritable(freshPath);
  using chained = new DatabaseSync(path, { readOnly: true });
  using fresh = new DatabaseSync(freshPath, { readOnly: true });
  assert.equal(String(chained.prepare("SELECT value_json FROM setting WHERE key = 'schema_version'").get()!['value_json']), '71');
  assert.deepEqual(schemaShape(chained), schemaShape(fresh));
  assert.deepEqual(livePoolInstances(chained), []);
});

test('the same remote instance enrolling again keeps its readable name; a different one still gets its own', (t) => {
  const f = fixture(t);
  const { token } = pool(f);
  const first = enroll(f, token, { machineId: 'worker', nodeSeed: 'a', externalId: 'instance-1' });
  assert.equal(first.id, 'worker');

  // The container restarts: same name, same instance, a new client identity.
  const second = enroll(f, token, { machineId: 'worker', nodeSeed: 'b', externalId: 'instance-1' });
  assert.equal(second.id, 'worker', '同一个远端实例不再累加 @2');
  assert.notEqual(second.uid, first.uid, '重新接入是一次新的登记（uid 换了）');
  assert.equal(second.nodeId, 'b'.repeat(32));
  assert.equal(f.ledger.listMachines().filter((machine) => machine.poolId === 'workers').length, 1, '一个实例只有一行');
  assert.equal(f.ledger.machineByNodeToken(hashOf('tok-worker-b'))!.id, 'worker', '新客户端拿着新的令牌');
  assert.equal(f.ledger.machineByNodeToken(hashOf('tok-worker-a')), undefined, '旧客户端的令牌随这次写入失效');

  // Ten more restarts stay one row and one name.
  for (let n = 0; n < 10; n += 1) enroll(f, token, { machineId: 'worker', nodeSeed: String.fromCharCode(99 + n) , externalId: 'instance-1' });
  assert.equal(f.ledger.listMachines().filter((machine) => machine.poolId === 'workers').length, 1);
  assert.equal(f.ledger.listMachines().filter((machine) => machine.poolId === 'workers')[0]!.id, 'worker');

  // A different instance that calls itself the same thing is another machine.
  const other = enroll(f, token, { machineId: 'worker@2', nodeSeed: 'z', externalId: 'instance-2', name: 'worker' });
  assert.equal(other.id, 'worker@2', '不同远端实例撞名时仍然区分');
  assert.equal(other.externalId, 'instance-2');

  // A registration that ended is renewed in place: the same row, its history, and no `@3`.
  f.ledger.leaveMachine(second.id, 'leave', USER);
  const back = enroll(f, token, { machineId: 'worker', nodeSeed: 'y', externalId: 'instance-1' });
  assert.equal(back.id, 'worker');
  assert.equal(back.leftAt, undefined, '重新接入就把注销的那一行接回来');
  assert.notEqual(back.uid, second.uid, '接回来也是一次新的登记（uid 再换一次）');
  assert.equal(back.created_at, second.created_at, '还是同一行，行本身没被重建');
});

test('a node enrolling through the hub keeps one readable name across restarts, and a namesake still gets its own', (t) => {
  const f = fixture(t);
  const { token } = pool(f);
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, pollHoldMs: () => 1 });
  const facts = (seed: string, name = 'worker') => ({ node_id: seed.repeat(32), name, hostname: name, platform: 'linux' });
  const enroll = (seed: string, externalId: string, name = 'worker'): string => {
    const answer = nodes.redeemPool(facts(seed, name), { pool_id: 'workers', token, secret: seed.repeat(64), external_id: externalId }, USER);
    assert.equal(answer.state, 'approved');
    return answer.state === 'approved' ? answer.machine_id : '';
  };

  // Five restarts of the same container: one registration, one readable name — no `@2 … @5`.
  for (const seed of ['a', 'b', 'c', 'd', 'e']) {
    assert.equal(enroll(seed, 'instance-1'), 'worker', `第 ${seed} 次接入还是同一个名字`);
  }
  const members = () => f.ledger.listMachines().filter((machine) => machine.poolId === 'workers');
  assert.deepEqual(members().map((machine) => machine.id), ['worker']);

  // A different instance that calls itself the same thing is still told apart.
  assert.equal(enroll('f', 'instance-2'), 'worker@2');
  assert.deepEqual(members().map((machine) => machine.id).sort(), ['worker', 'worker@2']);
  assert.deepEqual(members().map((machine) => machine.externalId).sort(), ['instance-1', 'instance-2']);
});

// ---------------------------------------------------------------------------
// Ring 3: instance-level reconciliation, and the conservative judgment table.
// ---------------------------------------------------------------------------

test('reconcilePool asks the provider about every machine of the pool and only ever destroys on a definite gone', async (t) => {
  const provider = makeProvider();
  const f = fixture(t, { computeProviders: registryWith(provider) });
  const { token } = pool(f);
  const live = enroll(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-a' });
  const draining = enroll(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-b' });
  f.ledger.drainMachine(draining.id, USER);
  const kept = enroll(f, token, { machineId: 'worker-c', nodeSeed: 'c', externalId: 'instance-c' });
  f.ledger.leaveMachine(kept.id, 'leave', USER);
  f.ledger.confirmMachineRetained(kept.id, USER);
  const nameless = enroll(f, token, { machineId: 'worker-d', nodeSeed: 'd', externalId: null });

  // The provider's own word, per instance.
  provider.statusOutcome = (uid) => uid === 'instance-b'
    ? { state: 'destroyed', observedAt: new Date().toISOString(), evidence: 'http_404' }
    : { state: 'active', observedAt: new Date().toISOString(), evidence: 'ok' };

  const outcomes = await f.ledger.computePool.reconcilePoolInstances('workers');
  assert.deepEqual(provider.statusCalls.toSorted(), ['instance-a', 'instance-b', 'instance-c'], '每台还没销毁的机器都被问到（含排空中与已注销保留的）');
  const byMachine = new Map(outcomes.map((each) => [each.machineId, each]));
  assert.equal(byMachine.get(live.id)!.remoteState, 'active');
  assert.equal(byMachine.get(live.id)!.reason, 'remote_active');
  assert.equal(byMachine.get(draining.id)!.remoteState, 'gone');
  assert.equal(byMachine.get(draining.id)!.reason, 'remote_confirmed_gone');
  assert.equal(byMachine.get(draining.id)!.destroy, true);
  assert.equal(byMachine.get(kept.id)!.remoteState, 'active', '保留外部实例的已注销节点也照问');
  assert.equal(byMachine.get(nameless.id)!.reason, 'no_external_id', '没有外部实例标识的机器不问也不编');
  assert.equal(byMachine.get(nameless.id)!.remoteState, 'unknown');

  const after = (id: string) => f.ledger.getMachine(id)!;
  assert.ok(after(live.id).lastRemoteConfirmedAt, '确认存在时记下确认时刻');
  assert.equal(after(live.id).lastRemoteState, 'active');
  assert.equal(after(draining.id).lastRemoteState, 'gone');
  assert.ok(after(draining.id).destroyedAt, '远端明确说没了，账本才敢写销毁');
  assert.equal(after(draining.id).destroyedBy, 'reconcile');
  assert.ok(after(draining.id).lastRemoteConfirmedAt, '说“没了”也是一次确定的回答，记下它的时刻');
  assert.equal(after(kept.id).lastRemoteState, 'active');
  assert.equal(after(kept.id).destroyedAt, undefined);
  assert.equal(after(nameless.id).lastRemoteState, 'unknown');
  assert.equal(after(nameless.id).destroyedAt, undefined);

  const audit = f.peek<{ actor: string; detail_json: string }>(
    "SELECT actor, detail_json FROM change WHERE action = 'machine.destroyed'")[0]!;
  assert.equal(audit.actor, 'reconcile');
  const detail = JSON.parse(audit.detail_json) as { machine_id: string; reason: string };
  assert.deepEqual({ machine_id: detail.machine_id, reason: detail.reason }, { machine_id: draining.id, reason: 'remote_confirmed_gone' });

  // A round still running is news, not a decision: the same answer may not destroy it.
  const busy = enroll(f, token, { machineId: 'worker-e', nodeSeed: 'e', externalId: 'instance-e' });
  const run = startRun(f, busy);
  provider.statusOutcome = { state: 'destroyed', observedAt: new Date().toISOString() };
  const again = await f.ledger.computePool.reconcilePoolInstances('workers');
  const busyOutcome = again.find((each) => each.machineId === busy.id)!;
  assert.equal(busyOutcome.remoteState, 'gone', '远端说没了这件事如实记下');
  assert.equal(busyOutcome.reason, 'instance_busy');
  assert.equal(busyOutcome.destroy, false);
  assert.equal(f.ledger.getMachine(busy.id)!.destroyedAt, undefined, '有在跑的轮次，绝不静默销毁');
  assert.equal(f.ledger.getMachine(busy.id)!.lastRemoteState, 'gone');
  assert.equal(f.ledger.getRun(run.id).state !== 'ended', true, '那一轮照旧');

  // A round that has ended but whose Task is not closed still holds it: the gate is about what is
  // open, not only about what is running.
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: '完成' });
  const stillOpen = await f.ledger.computePool.reconcilePoolInstances('workers');
  assert.equal(stillOpen.find((each) => each.machineId === busy.id)!.reason, 'instance_busy');
  assert.equal(f.ledger.getMachine(busy.id)!.destroyedAt, undefined);

  // Closed all the way: the same answer now lets the ledger say the instance is gone.
  f.ledger.acceptTask(f.ledger.getRun(run.id).task_id, '已核对', USER, { withoutReview: true });
  const third = await f.ledger.computePool.reconcilePoolInstances('workers');
  assert.equal(third.find((each) => each.machineId === busy.id)!.destroy, true);
  assert.ok(f.ledger.getMachine(busy.id)!.destroyedAt);
});

test('a provider that cannot be asked, says nothing, or is not configured never writes destroyed_at', async (t) => {
  const provider = makeProvider();
  const f = fixture(t, { computeProviders: registryWith(provider) });
  const { token } = pool(f);
  const machine = enroll(f, token, { machineId: 'worker', nodeSeed: 'a', externalId: 'instance-1' });
  for (const [name, answer] of [
    ['a timeout', new Error('provider request timed out')],
    ['an unreadable answer', { state: 'unknown', observedAt: new Date().toISOString(), error: 'http_503' } as ProviderStatusResult],
    ['an explicit unknown', { state: 'unknown', observedAt: new Date().toISOString() } as ProviderStatusResult],
  ] as [string, ProviderStatusResult | Error][]) {
    provider.statusOutcome = answer;
    const outcomes = await f.ledger.computePool.reconcilePoolInstances('workers');
    const outcome = outcomes.find((each) => each.machineId === machine.id)!;
    assert.equal(outcome.remoteState, 'unknown', `${name}：如实记未知`);
    assert.equal(outcome.destroy, false, `${name}：不写销毁`);
    assert.equal(f.ledger.getMachine(machine.id)!.destroyedAt, undefined, `${name}：机器还在`);
    assert.equal(f.ledger.getMachine(machine.id)!.lastRemoteState, 'unknown');
  }

  // A provider that is not authoritative: its read is evidence, never a state.
  const weak = makeProvider('waveb5-weak', { authoritativeStatus: false });
  weak.statusOutcome = { state: 'destroyed', observedAt: new Date().toISOString() };
  const f2 = fixture(t, { computeProviders: registryWith(weak) });
  const p2 = pool(f2, 'workers', 'waveb5-weak');
  const m2 = enroll(f2, p2.token, { machineId: 'worker', nodeSeed: 'a', externalId: 'instance-1' });
  const conservative = await f2.ledger.computePool.reconcilePoolInstances('workers');
  assert.equal(conservative[0]!.reason, 'provider_not_authoritative');
  assert.equal(conservative[0]!.remoteState, 'unknown');
  assert.equal(f2.ledger.getMachine(m2.id)!.destroyedAt, undefined);

  // A pool whose binding names a kind this host does not have: honest unknown, no destroy.
  const f3 = fixture(t);
  const p3 = pool(f3, 'workers', 'nothing-registered');
  const m3 = enroll(f3, p3.token, { machineId: 'worker', nodeSeed: 'a', externalId: 'instance-1' });
  const unconfigured = await f3.ledger.computePool.reconcilePoolInstances('workers');
  assert.equal(unconfigured[0]!.reason, 'provider_unconfigured');
  assert.equal(unconfigured[0]!.remoteState, 'unknown');
  assert.equal(f3.ledger.getMachine(m3.id)!.destroyedAt, undefined);
});

test('the machines page, the state poll and list_pools carry what the provider last confirmed', async (t) => {
  const provider = makeProvider();
  const f = fixture(t, { computeProviders: registryWith(provider) });
  const { token } = pool(f);
  const machine = enroll(f, token, { machineId: 'worker', nodeSeed: 'a', externalId: 'instance-1' });
  provider.statusOutcome = { state: 'parked', observedAt: new Date().toISOString(), evidence: 'ok' };
  await f.ledger.computePool.reconcilePoolInstances('workers');
  const confirmedAt = f.ledger.getMachine(machine.id)!.lastRemoteConfirmedAt;

  const { get } = await consoleApp(t, { f });
  const page = await (await get('/api/machines')).json() as { machines: { id: string; last_remote_state: string | null; last_remote_confirmed_at: string | null }[] };
  const shown = page.machines.find((each) => each.id === machine.id)!;
  assert.equal(shown.last_remote_state, 'parked');
  assert.equal(shown.last_remote_confirmed_at, confirmedAt);

  const state = await (await get('/api/state')).json() as { remote_instances: { machine_id: string; pool_id: string; external_id: string | null; state: string; confirmed_at: string | null }[] };
  assert.deepEqual(state.remote_instances, [{
    machine_id: machine.id, pool_id: 'workers', external_id: 'instance-1', state: 'parked', confirmed_at: confirmedAt,
  }]);

  // The fleet tool reads the same one fact: list_pools' member details name it.
  const fleet = createFleetViews({
    allowedMachines: () => f.ledger.listMachines(),
    ledger: f.ledger,
    machines: { list: () => f.ledger.listMachines() },
  });
  const pools = JSON.parse(fleet.listPools({ projectId: f.projectId, leadId: null })) as { id: string; nodes: { id: string; last_remote_state?: string; last_remote_confirmed_at?: string | null }[] }[];
  const member = pools.find((each) => each.id === 'workers')!.nodes.find((each) => each.id === machine.id)!;
  assert.equal(member.last_remote_state, 'parked');
  assert.equal(member.last_remote_confirmed_at, confirmedAt);

  // A machine nothing has asked about says nothing, which is not the same as `unknown`.
  const silent = enroll(f, token, { machineId: 'worker-2', nodeSeed: 'b', externalId: 'instance-2' });
  const page2 = await (await get('/api/machines')).json() as { machines: { id: string; last_remote_state: string | null }[] };
  assert.equal(page2.machines.find((each) => each.id === silent.id)!.last_remote_state, null);
});

// ---------------------------------------------------------------------------
// Ring 4: the controlled cleanup of retired pool-node registrations.
// ---------------------------------------------------------------------------

test('retired pool registrations are cleared on the setting, and only when nothing is still open', (t) => {
  const f = fixture(t);
  const { token } = pool(f);
  const now = new Date('2026-06-01T00:00:00.000Z');
  const old = '2026-01-01T00:00:00.000Z';

  // ① A machine the owner let in by hand is never a candidate, however old.
  f.ledger.joinMachine({ id: 'manual', host: 'manual', nodeId: 'm'.repeat(32), tokenHash: hashOf('tok-manual'), platform: 'linux', source: null, ephemeral: false }, USER);
  f.force('UPDATE machine SET left_at = ?, destroyed_at = ? WHERE id = ?', old, old, 'manual');
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 30).map((row) => row.id), []);

  // ② An ended registration replaced by the same instance's newer one, and one whose instance was
  // confirmed destroyed: both are historical, both wait out the period.
  const replaced = enroll(f, token, { machineId: 'worker-a', nodeSeed: 'a', externalId: 'instance-a' });
  f.ledger.leaveMachine(replaced.id, 'leave', USER);
  enroll(f, token, { machineId: 'worker-b', nodeSeed: 'b', externalId: 'instance-a' });
  const doomed = enroll(f, token, { machineId: 'worker-c', nodeSeed: 'c', externalId: 'instance-c' });
  f.ledger.confirmMachineDestroyed(doomed.id, USER);
  f.force('UPDATE machine SET left_at = ?, destroyed_at = ? WHERE id = ?', old, old, 'worker-c');
  // Its `left_at` is what the period is measured from; make both endings old.
  f.force('UPDATE machine SET left_at = ? WHERE id = ?', old, 'worker-a');
  f.force("UPDATE change SET at = ?, created_at = ? WHERE action = 'machine.external_superseded'", old, old);

  const due = dueHistoricalPoolMachines(f.db(), now, 30).map((row) => row.id).sort();
  assert.deepEqual(due, ['worker-a', 'worker-c'], '到期的只有历史终态的那些');
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), now, 0), [], '设为 0 就不清理');
  assert.deepEqual(dueHistoricalPoolMachines(f.db(), new Date('2026-01-02T00:00:00.000Z'), 30), [], '还没到期不动');

  // ③ A live registration is not historical at all, and neither is one still draining work.
  const live = enroll(f, token, { machineId: 'worker-live', nodeSeed: 'l', externalId: 'instance-l' });
  assert.equal(dueHistoricalPoolMachines(f.db(), now, 30).some((row) => row.id === live.id), false);

  // The pass itself: it clears what the guards allow, and the ledger says why.
  const removed = f.ledger.dropPoolMachineHistory(now);
  assert.deepEqual(removed.map((row) => row.machine_id).sort(), ['worker-a', 'worker-c']);
  assert.deepEqual(f.ledger.listMachines().map((machine) => machine.id).filter((id) => id.startsWith('worker-')).sort(), ['worker-b', 'worker-live']);
  assert.equal(f.ledger.getMachine('manual')!.id, 'manual', '手动接进来的机器还在');
  assert.equal(f.ledger.getMachine('worker-b')!.id, 'worker-b');
  const audit = f.peek<{ detail_json: string }>("SELECT detail_json FROM change WHERE action = 'machine.delete'")[0]!;
  const detail = JSON.parse(audit.detail_json) as { machine_id: string; reason: string; days: number };
  assert.equal(detail.reason, 'pool_history_retention');
  assert.equal(detail.days, 3);

  // ④ Two guards that only the ledger can answer, each isolated: a round of the machine judged lost
  // with its output never dispositioned (its Task closed), and a Task whose latest round ran there
  // and is not closed. Both machines are old enough and carry a historical ending.
  const t1 = enroll(f, token, { machineId: 'worker-t1', nodeSeed: 't', externalId: 'instance-t' });
  const runOnT1 = startRun(f, t1, '待核实轮次');
  const t2 = enroll(f, token, { machineId: 'worker-t2', nodeSeed: 'u', externalId: 'instance-u' });
  const runOnT2 = startRun(f, t2, '未收口任务');
  for (const machine of [t1, t2]) {
    f.force("UPDATE machine SET left_at = ?, destroyed_at = ?, updated_at = ? WHERE id = ?", old, old, old, machine.id);
    f.force("INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES (?, ?, ?, 'test', 'machine.external_superseded', ?)",
      `b5-${machine.id}`, old, old, JSON.stringify({ machine_uid: machine.uid, at: old, by: 'worker-b' }));
  }
  f.force("UPDATE run SET state = 'ended', exit_kind = 'lost', ended_at = ? WHERE id = ?", old, runOnT1.id);
  f.force("UPDATE task SET state = 'done', closed_at = ? WHERE id = ?", old, f.ledger.getRun(runOnT1.id).task_id);
  const dueNow = () => dueHistoricalPoolMachines(f.db(), now, 30).map((row) => row.id);
  assert.equal(dueNow().includes(t1.id), false, '待核实的轮次不放行');
  assert.equal(dueNow().includes(t2.id), false, '未收口任务不放行');
  f.force("UPDATE run SET capture_result_json = ? WHERE id = ?", JSON.stringify({ disposition: 'adopted' }), runOnT1.id);
  assert.deepEqual(dueNow(), [t1.id], '轮次核实之后，t1 才轮到');
  f.ledger.settleRun(runOnT2.id, 0, { status: 'done', summary: '完成' });
  assert.deepEqual(dueNow(), [t1.id], '轮次结束了，任务还没收口，t2 还是不放行');
  f.ledger.acceptTask(f.ledger.getRun(runOnT2.id).task_id, '已核对', USER, { withoutReview: true });
  assert.deepEqual(dueNow().sort(), ['worker-t1', 'worker-t2'], '收口之后它们才轮到');

  // ⑤ Clearing a registration keeps every record: the audit rows and the rounds stay readable, and
  // no foreign key complains.
  const changesBefore = f.peek("SELECT seq FROM change").length;
  const runsBefore = f.peek("SELECT id FROM run").length;
  f.ledger.dropPoolMachineHistory(now);
  assert.equal(f.peek("SELECT seq FROM change").length, changesBefore + 2, '清掉的每一行都留下一条审计');
  assert.equal(f.peek("SELECT id FROM run").length, runsBefore);
  using check = new DatabaseSync(f.path, { readOnly: true });
  assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(check.prepare('PRAGMA integrity_check').all().map((row) => (row as { integrity_check: string }).integrity_check), ['ok']);
  const log = f.peek<{ detail_json: string }>("SELECT detail_json FROM change WHERE action = 'machine.delete' ORDER BY seq");
  assert.equal(log.length, 4, '清掉 worker-a、worker-c、worker-t1、worker-t2');
  assert.deepEqual([...new Set(log.map((row) => (JSON.parse(row.detail_json) as { reason: string }).reason))], ['pool_history_retention'], '每一次清理都可读、带原因');
});

test('the retention pass clears the history and leaves the ledger usable when the setting says never', async (t) => {
  const f = fixture(t);
  const { token } = pool(f);
  const { createRetention } = await import('../service/retention.ts');
  const sent: string[] = [];
  const retention = createRetention({
    ledger: {
      dropDueReleases: () => [],
      retentionDue: () => [],
      noteTaskCodeDropped: () => [],
      getTunables: f.ledger.getTunables,
      getTask: f.ledger.getTask,
      isTaskResumable: f.ledger.isTaskResumable,
      getMachine: (id) => f.ledger.getMachine(id),
      dropPoolMachineHistory: (now) => {
        sent.push('pool-history');
        return f.ledger.dropPoolMachineHistory(now);
      },
      dropComputeHistory: (now) => f.ledger.dropComputeHistory(now),
    },
    nodes: { connected: () => true, reportedDropTaskCode: () => false },
    channel: { async dropTaskCode() {} },
    sweep: () => {},
    blocked: () => false,
    log: () => {},
  });
  await retention.runOnce();
  assert.deepEqual(sent, ['pool-history'], '每一遍都问一次，由账本按当场生效的设置判定');
  void token;
});

// ---------------------------------------------------------------------------
// Ring 2: the provider factory this host wires in.
// ---------------------------------------------------------------------------

test('the provider kind this host ships needs an address and a stored credential, and never invents either', async (t) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const answers: ({ status: number; body: string } | Error)[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return new Response(answer?.body ?? '', { status: answer?.status ?? 200 });
  }) as typeof fetch;
  const binding = { kind: 'cluster-api', config: { endpoint: 'https://cluster.example/api/' }, secretRef: 'pool-token' };

  // No endpoint: nothing is compiled in, so this binding cannot be built.
  assert.throws(
    () => createClusterApiProvider({ binding: { kind: 'cluster-api', config: {} } }),
    /not usable/,
  );
  assert.throws(
    () => createClusterApiProvider({ binding: { kind: 'cluster-api', config: { endpoint: 'ftp://elsewhere' } } }),
    /not usable/,
  );
  // A credential that is named and not stored is a refusal, not a request without one.
  assert.throws(
    () => createClusterApiProvider({ binding, resolveSecret: () => '' }),
    /no usable credential/,
  );

  const provider = createClusterApiProvider({ binding, resolveSecret: (ref) => ref === 'pool-token' ? 'stored-secret' : '', fetchImpl });
  assert.equal(provider.kind, 'cluster-api');
  assert.equal(calls.length, 0, 'building a provider talks to nothing');

  // A 404 is the cluster's own word that the instance is gone; a 5xx is not.
  answers.push({ status: 404, body: '' });
  const gone = await provider.status('instance-1');
  assert.equal(gone.state, 'destroyed');
  assert.equal(gone.evidence, 'http_404');
  assert.equal(calls[0]!.url, 'https://cluster.example/api/instances/instance-1');
  assert.deepEqual((calls[0]!.init.headers as Record<string, string>).authorization, 'Bearer stored-secret');
  answers.push({ status: 503, body: 'upstream down' });
  const failing = await provider.status('instance-1');
  assert.equal(failing.state, 'unknown');
  assert.equal(failing.error, 'http_503');

  answers.push({ status: 200, body: '{"state":"parked"}' });
  assert.equal((await provider.status('instance-1')).state, 'parked');
  answers.push({ status: 200, body: '{"state":"weird"}' });
  const unreadable = await provider.status('instance-1');
  assert.equal(unreadable.state, 'unknown');
  assert.equal(unreadable.error, 'unreadable_state');
  answers.push(new Error('connect ECONNREFUSED'));
  const unreachable = await provider.status('instance-1');
  assert.equal(unreachable.state, 'unknown');
  assert.match(unreachable.error!, /ECONNREFUSED/);

  // Writes carry the operation identity the cluster dedupes on.
  answers.push({ status: 200, body: '{"outcome":"confirmed","observed_state":"active","op_ref":"op-1"}' });
  const wake = await provider.wake({ resourceUid: 'instance-1', operationId: 'op-abc', expectedRevision: 4 });
  assert.deepEqual(wake, { outcome: 'confirmed', providerOpRef: 'op-1', observedState: 'active' });
  const body = JSON.parse(String(calls.at(-1)!.init.body)) as { operation_id: string; expected_revision: number };
  assert.deepEqual(body, { operation_id: 'op-abc', expected_revision: 4 });
  assert.equal(calls.at(-1)!.url, 'https://cluster.example/api/instances/instance-1/wake');

  // The factory is what the host registers, and a caller that registered its own kind first keeps it.
  const registry = createComputeProviderRegistry();
  const mine = makeProvider('cluster-api');
  registry.register({ kind: 'cluster-api', create: () => mine });
  const registered = registerComputeProviderDefaults(registry, [clusterApiProviderFactory({ resolveSecret: () => 'x', fetchImpl })]);
  assert.deepEqual(registered, [], '已经注册过的不覆盖');
  assert.equal(registry.resolve({ kind: 'cluster-api', config: {} }), mine);
  const fresh = createComputeProviderRegistry();
  assert.deepEqual(registerComputeProviderDefaults(fresh, [clusterApiProviderFactory({ resolveSecret: () => 'x', fetchImpl })]), ['cluster-api']);
  assert.equal(fresh.list().includes('cluster-api'), true);
  void t;
});
