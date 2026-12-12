// Guards Wave 3B-b compute-pool persistence, transactional CAS, crash recovery, dual occupancy
// gates, retirement fidelity, Db.reopen() safety, provider binding redaction, Console HTTP API,
// and v66 → v67 → v68 physical schema isomorphism.
//
// Failures guarded by this suite:
//   - v67 → v68 or v66 → v67 → v68 upgrade diverging from a fresh v68 Db in tables, columns,
//     defaults, foreign keys, indexes, partial unique indexes, triggers, or PRAGMA user_version;
//   - a SQLite write lock remaining open across any external provider `await`, or `queued` intent
//     not being durably committed before the provider call starts;
//   - non-atomic settlement leaving `compute_instance` updated when `compute_operation` fails,
//     or confirming a stale revision after concurrent revision drift;
//   - duplicate open operations per resource, replaying an operationId re-firing the provider, or
//     reusing an operationId for a different intent without `OPERATION_CONFLICT`;
//   - non-idempotent / non-authoritative providers guessing or resending on `unknown` instead of
//     requiring authoritative verification;
//   - startup / post-restart recovery failing to reconcile open operations via status reads only;
//   - `requestPark` / `requestDestroy` missing any of the four live ledger occupancy gates
//     (active runs, dependent tasks/remote contexts, pending/unread outputs, imminent scheduled
//     wakes), or `requestDestroy` bypassing explicit authorization + rebuildable evidence;
//   - `retirePoolNode` / `keep_external` / `confirmMachineRetained` / `confirmMachineDestroyed`
//     or machine-name reuse fabricating provider resource confirmations;
//   - `node_pool.provider_binding_json` leaking `secretRef` or raw JSON into diagnostics, audit
//     rows, or HTTP error payloads, or faking success for an unregistered provider `kind`;
//   - `Db.reopen()` leaving closed SQLite statement handles in `LedgerComputePoolStore`.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  ComputePoolError,
  DEFAULT_IDLE_PARK_MS,
  impliedStateForAction,
  providerCapabilities,
  type ComputeInstanceState,
  type ComputeOpAction,
  type ComputeProvider,
  type ProviderBinding,
  type ProviderCapabilities,
  type ProviderOpRequest,
  type ProviderOpResult,
  type ProviderStatusResult,
} from '../shared/compute-provider.ts';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { openLedger, type Ledger } from '../service/ledger.ts';
import { createComputeProviderRegistry, describeBinding } from '../service/compute-providers.ts';
import {
  inspectPoolProvider,
  parseProviderBinding,
  parseProviderBindingJson,
  resolvePoolProvider,
  serializeProviderBinding,
} from '../service/compute-provider-factory.ts';
import { createLedgerComputePoolStore } from '../service/ledger-compute-store.ts';
import {
  V67_SCHEMA_VERSION,
  V68_NEW_TABLES,
  V68_SCHEMA_VERSION,
  applyV68Migration,
} from '../service/migrate-compute-pool.ts';
import { createProjectHome } from '../service/project-home.ts';
import { startService } from '../service/main.ts';
import { readSchemaV66Sql } from './v67-store-fixture.ts';
import { consoleApp } from './console-helpers.ts';
import { signIn, stage, until } from './stage.ts';
import { DONE, fixture, OUTPUT_AVAILABLE, USER } from './helpers.ts';

const SCHEMA_V67_URL = new URL('./fixtures/ledger/schema-v67.sql', import.meta.url);
const readSchemaV67Sql = (): string => readFileSync(SCHEMA_V67_URL, 'utf8');

const T0 = Date.parse('2026-12-08T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const AUTHORIZATION = { authorized: true, rebuildableEvidence: 'immutable VM image + pool bootstrap token' };

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

function tableNames(conn: DatabaseSync): string[] {
  return (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map((row) => row.name);
}

function tableColumns(conn: DatabaseSync, table: string): ColumnInfo[] {
  return (conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${table}') ORDER BY cid`).all() as unknown as ColumnInfo[])
    .map((row) => ({
      name: row.name,
      type: row.type,
      notnull: row.notnull,
      dflt_value: row.dflt_value,
      pk: row.pk,
    }));
}

function foreignKeys(conn: DatabaseSync, table: string): unknown[] {
  return conn.prepare(`SELECT id, seq, "table", "from", "to", on_update, on_delete, match FROM pragma_foreign_key_list('${table}') ORDER BY id, seq`).all()
    .map((row) => ({ ...row }));
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function indexDescriptors(conn: DatabaseSync, table: string): { unique: number; partial: number; columns: string[]; sql: string | null }[] {
  const list = conn.prepare(`SELECT name, "unique", partial FROM pragma_index_list('${table}')`).all() as {
    name: string;
    unique: number;
    partial: number;
  }[];
  return list
    .map((entry) => {
      const cols = (conn.prepare(`SELECT name FROM pragma_index_info('${entry.name}') ORDER BY seqno`).all() as { name: string | null }[])
        .map((c) => c.name ?? '');
      const row = conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(entry.name) as { sql: string | null } | undefined;
      return {
        unique: entry.unique,
        partial: entry.partial,
        columns: cols,
        sql: row?.sql ? normalizeSql(row.sql) : null,
      };
    })
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function triggers(conn: DatabaseSync): { name: string; tbl_name: string; sql: string }[] {
  return (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as {
    name: string;
    tbl_name: string;
    sql: string;
  }[]).map((row) => ({
    name: row.name,
    tbl_name: row.tbl_name,
    sql: normalizeSql(row.sql),
  }));
}

function assertSchemaIsomorphic(actual: DatabaseSync, expected: DatabaseSync, label: string): void {
  assert.equal((actual.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0, `${label}: user_version`);
  assert.equal((expected.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.deepEqual((actual.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check), ['ok']);
  assert.deepEqual(actual.prepare('PRAGMA foreign_key_check').all(), []);
  const aTables = tableNames(actual);
  const eTables = tableNames(expected);
  assert.deepEqual(aTables, eTables, `${label}: table list mismatch`);
  for (const table of eTables) {
    assert.deepEqual(tableColumns(actual, table), tableColumns(expected, table), `${label}: column mismatch on ${table}`);
    assert.deepEqual(foreignKeys(actual, table), foreignKeys(expected, table), `${label}: foreign key mismatch on ${table}`);
    assert.deepEqual(indexDescriptors(actual, table), indexDescriptors(expected, table), `${label}: index mismatch on ${table}`);
  }
  assert.deepEqual(triggers(actual), triggers(expected), `${label}: trigger mismatch`);
}

function deferred() {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

interface RecordingProvider extends ComputeProvider {
  readonly calls: { action: ComputeOpAction; request: ProviderOpRequest }[];
  readonly statusCalls: string[];
  statusOutcome: ProviderStatusResult | Error | ((uid: string) => ProviderStatusResult | Error);
  opOutcomes: Partial<Record<ComputeOpAction, ProviderOpResult | Error>>;
  onCall?: (action: ComputeOpAction, request: ProviderOpRequest) => void | Promise<void>;
  onStatus?: (resourceUid: string) => void | Promise<void>;
}

function makeProvider(options: {
  kind?: string;
  capabilities?: Partial<ProviderCapabilities>;
} = {}): RecordingProvider {
  const provider: RecordingProvider = {
    kind: options.kind ?? 'mock-cloud',
    capabilities: providerCapabilities(options.capabilities),
    calls: [],
    statusCalls: [],
    statusOutcome: { state: 'unknown', observedAt: iso(T0) },
    opOutcomes: {},
    async status(resourceUid) {
      provider.statusCalls.push(resourceUid);
      await provider.onStatus?.(resourceUid);
      const out = typeof provider.statusOutcome === 'function' ? provider.statusOutcome(resourceUid) : provider.statusOutcome;
      if (out instanceof Error) throw out;
      return out;
    },
    async wake(request) { return run('wake', request); },
    async sleep(request) { return run('sleep', request); },
    async destroy(request) { return run('destroy', request); },
  };
  const run = async (action: ComputeOpAction, request: ProviderOpRequest): Promise<ProviderOpResult> => {
    provider.calls.push({ action, request });
    await provider.onCall?.(action, request);
    const out = provider.opOutcomes[action];
    if (out instanceof Error) throw out;
    return out ?? { outcome: 'confirmed', observedState: impliedStateForAction(action) };
  };
  return provider;
}

function makeTempDir(t: TestContext, prefix: string): { dir: string; track: <T extends { close(): void }>(handle: T) => T } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const handles: { close(): void }[] = [];
  t.after(() => {
    for (const handle of handles.toReversed()) {
      try { handle.close(); } catch {}
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    dir,
    track<T extends { close(): void }>(handle: T): T {
      handles.push(handle);
      return handle;
    },
  };
}

function ledgerBytesHash(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of ['', '-wal', '-shm'] as const) {
    if (existsSync(path + suffix)) hash.update(suffix).update(readFileSync(path + suffix));
  }
  return hash.digest('hex');
}

// ---------------------------------------------------------------------------
// 1. v67 → v68 and v66 → v67 → v68 physical migration isomorphism & guards
// ---------------------------------------------------------------------------

test('fresh latest, schema-v67.sql → latest, and schema-v66.sql → v67 → v68 → latest are 100% isomorphic with user_version = 0 and atomic crash rollback', (t) => {
  assert.ok(SCHEMA_VERSION >= 68);
  assert.equal(V67_SCHEMA_VERSION, 67);
  assert.equal(V68_SCHEMA_VERSION, 68);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    tycho: { ledger: number; basis: string };
  };
  assert.equal(pkg.tycho.ledger, SCHEMA_VERSION);
  assert.ok(pkg.tycho.basis.includes(`${SCHEMA_VERSION - 1} → ${SCHEMA_VERSION}`));

  const { dir, track } = makeTempDir(t, 'tycho-v68-mig-');
  const freshPath = join(dir, 'fresh-v68.db');
  const v67Path = join(dir, 'from-v67.db');
  const v66Path = join(dir, 'from-v66.db');

  // Seed authentic v67 database from exported snapshot.
  {
    using conn = new DatabaseSync(v67Path);
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec(readSchemaV67Sql());
    conn.prepare(
      `INSERT INTO node_pool (id, created_at, updated_at, name) VALUES ('legacy-pool', ?, ?, 'Legacy Pool')`,
    ).run(iso(T0), iso(T0));
  }
  // Seed authentic v66 database from exported snapshot.
  {
    using conn = new DatabaseSync(v66Path);
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec(readSchemaV66Sql());
  }

  // Read-only open refuses v67 without writing a single byte.
  const v67BytesBefore = ledgerBytesHash(v67Path);
  assert.throws(() => new Db(v67Path, true), new RegExp(`比程序的 ${SCHEMA_VERSION} 旧`));
  assert.equal(ledgerBytesHash(v67Path), v67BytesBefore);
  assert.equal(existsSync(join(dir, 'from-v67.before-v68.db')), false);

  // Mid-migration crash before commit of step 67 rolls back DDL and schema_version cleanly.
  class Crash extends Error {}
  assert.throws(
    () => new Db(v67Path, false, {
      beforeMigrationCommit(from) {
        if (from === 67) throw new Crash('injected pre-commit crash in step 67');
      },
    }, { log: () => {} }),
    Crash,
  );
  assert.equal(verifySnapshot(v67Path).get('schema_version'), '67');
  assert.equal(existsSync(join(dir, 'from-v67.before-v68.db')), true);
  assert.equal(verifySnapshot(join(dir, 'from-v67.before-v68.db')).get('schema_version'), '67');
  {
    using afterCrash = new DatabaseSync(v67Path, { readOnly: true });
    assert.equal(tableNames(afterCrash).includes('compute_instance'), false);
    assert.equal(tableNames(afterCrash).includes('compute_operation'), false);
    assert.equal(tableColumns(afterCrash, 'node_pool').some((c) => c.name === 'provider_binding_json'), false);
  }

  // Complete upgrades and fresh init.
  const freshDb = new Db(freshPath, false, {}, { log: () => {} });
  freshDb.close();
  const up67Db = new Db(v67Path, false, {}, { log: () => {} });
  up67Db.close();
  const up66Db = new Db(v66Path, false, {}, { log: () => {} });
  up66Db.close();

  assert.equal(verifySnapshot(freshPath).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(verifySnapshot(v67Path).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(verifySnapshot(v66Path).get('schema_version'), String(SCHEMA_VERSION));
  assert.equal(verifySnapshot(join(dir, 'from-v66.before-v67.db')).get('schema_version'), '66');

  using freshConn = new DatabaseSync(freshPath, { readOnly: true });
  using up67Conn = new DatabaseSync(v67Path, { readOnly: true });
  using up66Conn = new DatabaseSync(v66Path, { readOnly: true });
  assertSchemaIsomorphic(up67Conn, freshConn, 'v67 → v68');
  assertSchemaIsomorphic(up66Conn, freshConn, 'v66 → v67 → v68');

  for (const name of V68_NEW_TABLES) {
    assert.ok(tableNames(up67Conn).includes(name), `missing ${name}`);
  }
  const poolRow = up67Conn.prepare("SELECT id, provider_binding_json FROM node_pool WHERE id = 'legacy-pool'").get() as {
    id: string;
    provider_binding_json: string | null;
  };
  assert.deepEqual({ ...poolRow }, { id: 'legacy-pool', provider_binding_json: null });
  // Partial unique index covers queued / pending / unknown.
  const opIndexes = indexDescriptors(up67Conn, 'compute_operation');
  assert.ok(opIndexes.some((idx) => idx.unique === 1 && idx.partial === 1 && idx.sql?.includes('idx_compute_operation_open_resource')));

  // Direct `applyV68Migration` idempotency and version refusal.
  {
    using conn = new DatabaseSync(':memory:');
    conn.exec(readSchemaV67Sql());
    assert.deepEqual(applyV68Migration(conn), { applied: true, fromVersion: 67, toVersion: 68 });
    assert.deepEqual(applyV68Migration(conn), { applied: false, fromVersion: 68, toVersion: 68 });
  }
  for (const badVersion of ['66', '69', 'not-a-number', null]) {
    using bad = new DatabaseSync(':memory:');
    bad.exec(readSchemaV67Sql());
    if (badVersion === null) bad.exec("DELETE FROM setting WHERE key = 'schema_version'");
    else bad.prepare("UPDATE setting SET value_json = ? WHERE key = 'schema_version'").run(badVersion);
    assert.throws(() => applyV68Migration(bad), /schema_version/);
  }

  // `project-home-guard` opens latest cleanly with `compute_instance` and `compute_operation` classified as service tables.
  const home = track(createProjectHome(join(dir, 'guarded-home')));
  const guarded = track(new Db(join(dir, 'guarded.db'), false, {}, { projectHome: home }));
  try {
    assert.equal(guarded.get<{ value_json: string }>("SELECT value_json FROM setting WHERE key = 'schema_version'")?.value_json, String(SCHEMA_VERSION));
  } finally {
    guarded.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Provider binding parser, factory diagnostics & strict secret redaction
// ---------------------------------------------------------------------------

test('provider factory parses/validates bindings, refuses unsupported kinds without faking success, and never leaks secretRef', async (t) => {
  const secret = 'vault://prod/cloud-token-never-leak-42';
  const binding: ProviderBinding = {
    kind: 'future-cloud',
    config: { region: 'ap-east-1', flavor: 'gpu.a100' },
    secretRef: secret,
  };
  const serialized = serializeProviderBinding(binding);
  assert.ok(serialized);
  assert.deepEqual(parseProviderBindingJson(serialized), { binding, error: null });
  assert.deepEqual(parseProviderBinding({ kind: 'future-cloud', secret_ref: secret }), {
    kind: 'future-cloud',
    config: {},
    secretRef: secret,
  });
  assert.throws(() => parseProviderBinding({ kind: 'BadKind' }), { code: 'INVALID_INPUT' });
  assert.throws(() => parseProviderBinding({ kind: 'ok', config: ['not-object'] }), { code: 'INVALID_INPUT' });
  assert.throws(() => parseProviderBinding({ kind: 'ok', config: JSON.parse('{"__proto__":{}}') }), { code: 'INVALID_INPUT' });
  assert.throws(() => parseProviderBinding({ kind: 'ok', secretRef: 'a', secret_ref: 'b' }), { code: 'INVALID_INPUT' });

  const registry = createComputeProviderRegistry();
  const diagUnsupported = inspectPoolProvider(serialized, registry);
  assert.deepEqual(diagUnsupported, {
    status: 'unsupported_kind',
    configured: true,
    supported: false,
    summary: describeBinding(binding),
    capabilities: null,
    reason: 'unknown_kind',
  });
  assert.equal(JSON.stringify(diagUnsupported).includes(secret), false);
  assert.throws(() => resolvePoolProvider(serialized, registry), (error: unknown) => {
    assert.ok(error instanceof ComputePoolError);
    assert.equal(error.code, 'PROVIDER_UNCONFIGURED');
    assert.equal(error.detail.reason, 'unknown_kind');
    assert.equal(error.detail.kind, 'future-cloud');
    assert.equal(error.detail.hasSecret, true);
    assert.equal(JSON.stringify(error.detail).includes(secret), false);
    assert.equal(error.message.includes(secret), false);
    return true;
  });

  // Malformed raw JSON never leaks its text (which could contain secretRef).
  const malformedRaw = `{"kind":"future-cloud","secretRef":"${secret}"`;
  const diagBad = inspectPoolProvider(malformedRaw, registry);
  assert.equal(diagBad.status, 'invalid_binding');
  assert.equal(diagBad.reason, 'invalid_binding_json');
  assert.equal(JSON.stringify(diagBad).includes(secret), false);

  // Wired into real ledger: create pool with unsupported vendor kind -> audit & writes redact secretRef and refuse writes.
  const { dir, track } = makeTempDir(t, 'tycho-provider-factory-');
  const ledgerPath = join(dir, 'ledger.db');
  const ledger = track(openLedger(ledgerPath, { computeProviders: registry, clock: () => T0 }));

  ledger.nodePools.createPool({
    id: 'gpu-cloud',
    name: 'GPU Cloud Pool',
    provider_binding: binding,
  }, USER);

  assert.deepEqual(ledger.describePoolProvider('gpu-cloud'), diagUnsupported);
  ledger.computePool.registerInstance({
    poolId: 'gpu-cloud',
    resourceUid: 'res-gpu-1',
    state: 'active',
    lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
    observedAt: iso(T0),
  });
  // Read works even when vendor kind is unsupported; write explicitly refuses without faking success.
  assert.equal(ledger.computePool.getInstance('res-gpu-1')?.providerConfigured, false);
  await assert.rejects(
    ledger.computePool.requestPark({ poolId: 'gpu-cloud', resourceUid: 'res-gpu-1', operationId: 'park-unsupported', expectedRevision: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof ComputePoolError);
      assert.equal(error.code, 'PROVIDER_UNCONFIGURED');
      assert.equal(error.detail.reason, 'unknown_kind');
      assert.equal(error.detail.kind, 'future-cloud');
      assert.equal(JSON.stringify(error.detail).includes(secret), false);
      return true;
    },
  );
  assert.equal(ledger.computePool.listOperations().length, 0);

  // Audit table (`change`) never contains the raw `secretRef`.
  using auditRead = new DatabaseSync(ledgerPath, { readOnly: true });
  const changes = auditRead.prepare("SELECT detail_json FROM change WHERE action = 'node_pool.create'").all() as { detail_json: string }[];
  assert.equal(changes.length, 1);
  assert.equal(changes[0]!.detail_json.includes(secret), false);
  assert.equal(JSON.parse(changes[0]!.detail_json).provider.hasSecret, true);
});

// ---------------------------------------------------------------------------
// 3. No SQLite lock across provider await + atomic settlement CAS & rollback
// ---------------------------------------------------------------------------

test('queued intent commits before provider await (zero SQLite lock held) and confirmed settlement runs atomic revision CAS', async (t) => {
  const { dir, track } = makeTempDir(t, 'tycho-atomic-cas-');
  const ledgerPath = join(dir, 'ledger.db');
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ kind: 'mock-cloud' });
  registry.register({ kind: 'mock-cloud', create: () => provider });

  let clockMs = T0;
  const ledger = track(openLedger(ledgerPath, {
    computeProviders: registry,
    clock: () => clockMs,
  }));

  ledger.nodePools.createPool({
    id: 'pool-cas',
    name: 'CAS Pool',
    provider_binding: { kind: 'mock-cloud', config: { region: 'cn-sh' }, secretRef: 'sec-cas' },
  }, USER);
  ledger.computePool.registerInstance({
    poolId: 'pool-cas',
    resourceUid: 'res-cas-1',
    state: 'active',
    lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
    observedAt: iso(T0),
  });

  // (a) Verify queued row is committed and readable from a second SQLite connection BEFORE provider await resolves,
  // and another connection can acquire a write transaction while provider is on the wire (proving no SQLite lock is held).
  const gate = deferred();
  let observedQueuedExternally = false;
  let secondWriterSucceededDuringAwait = false;
  provider.onCall = async (_action, request) => {
    using external = new DatabaseSync(ledgerPath);
    const opRow = external.prepare('SELECT state, expected_revision FROM compute_operation WHERE id = ?').get(request.operationId) as {
      state: string;
      expected_revision: number;
    } | undefined;
    observedQueuedExternally = opRow?.state === 'queued' && opRow.expected_revision === 1;
    // Acquire and commit an independent write lock while the provider await is suspended.
    external.exec('BEGIN IMMEDIATE');
    external.exec('COMMIT');
    secondWriterSucceededDuringAwait = true;
    await gate.promise;
  };

  const pendingPark = ledger.computePool.requestPark({
    poolId: 'pool-cas',
    resourceUid: 'res-cas-1',
    operationId: 'park-lock-check',
    expectedRevision: 1,
  });
  // Yield microtask so onCall executes up to `await gate.promise`.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(observedQueuedExternally, true, 'queued intent must commit before provider await');
  assert.equal(secondWriterSucceededDuringAwait, true, 'SQLite write lock must NOT be held across provider await');
  gate.release();

  const parked = await pendingPark;
  assert.equal(parked.operation.state, 'confirmed');
  assert.equal(parked.instance.state, 'parked');
  assert.equal(parked.instance.revision, 2);

  // Same key + same intent replays confirmed result without calling provider again.
  const replayed = await ledger.computePool.requestPark({
    poolId: 'pool-cas',
    resourceUid: 'res-cas-1',
    operationId: 'park-lock-check',
    expectedRevision: 1,
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.operation.state, 'confirmed');
  assert.equal(provider.calls.length, 1);

  // Same key + different intent throws OPERATION_CONFLICT.
  await assert.rejects(
    ledger.computePool.requestWake({
      poolId: 'pool-cas',
      resourceUid: 'res-cas-1',
      operationId: 'park-lock-check',
      expectedRevision: 2,
    }),
    { code: 'OPERATION_CONFLICT' },
  );

  // (b) Concurrent revision drift while provider await is in flight fails CAS atomically on settlement.
  const driftGate = deferred();
  provider.onCall = async () => {
    using external = new DatabaseSync(ledgerPath);
    external.prepare('UPDATE compute_instance SET revision = 9 WHERE resource_uid = ?').run('res-cas-1');
    await driftGate.promise;
  };
  const wakeDrift = ledger.computePool.requestWake({
    poolId: 'pool-cas',
    resourceUid: 'res-cas-1',
    operationId: 'wake-drift',
    expectedRevision: 2,
  });
  driftGate.release();
  await assert.rejects(wakeDrift, { code: 'REVISION_CONFLICT' });
  // Instance stays at rev 9 parked; operation stays queued (not erroneously confirmed).
  assert.equal(ledger.computePool.getInstance('res-cas-1')?.instance.revision, 9);
  assert.equal(ledger.computePool.getInstance('res-cas-1')?.instance.state, 'parked');
  assert.equal(ledger.computePool.getOperation('wake-drift')?.state, 'queued');

  // (c) Mid-settlement write fault rolls back BOTH `compute_instance` and `compute_operation` atomically.
  provider.onCall = undefined;
  ledger.computePool.registerInstance({
    poolId: 'pool-cas',
    resourceUid: 'res-cas-2',
    state: 'parked',
    revision: 1,
    observedAt: iso(T0),
  });
  const db = track(new Db(ledgerPath, false, {}, { log: () => {} }));
  const rawStore = createLedgerComputePoolStore(db);
  db.sqlite.exec(`CREATE TEMP TRIGGER fail_op_confirm BEFORE UPDATE OF state ON compute_operation
    WHEN NEW.id = 'wake-atomic-fault' AND NEW.state = 'confirmed'
    BEGIN SELECT RAISE(ABORT, 'injected settlement fault'); END`);
  const rawPool = ledger.computePool;
  // Use store directly attached to `db` with temp trigger to prove atomic rollback inside `settleOperation`.
  rawStore.writeOperation({
    id: 'wake-atomic-fault',
    poolId: 'pool-cas',
    resourceUid: 'res-cas-2',
    expectedRevision: 1,
    action: 'wake',
    state: 'queued',
    intentHash: 'h',
    providerOpRef: null,
    reason: null,
    nextAt: null,
    createdAt: iso(T0),
    updatedAt: iso(T0),
  });
  assert.throws(
    () => rawStore.settleOperation(
      { ...rawStore.readInstance('res-cas-2')!, state: 'active', revision: 2, observedAt: iso(T0) },
      { ...rawStore.readOperation('wake-atomic-fault')!, state: 'confirmed', updatedAt: iso(T0) },
    ),
    /injected settlement fault/,
  );
  assert.equal(rawPool.getInstance('res-cas-2')?.instance.state, 'parked');
  assert.equal(rawPool.getInstance('res-cas-2')?.instance.revision, 1);
  assert.equal(rawPool.getOperation('wake-atomic-fault')?.state, 'queued');
});

// ---------------------------------------------------------------------------
// 4. Restart recovery (`startService` inventory) + unknown / non-idempotent handling
// ---------------------------------------------------------------------------

test('service restart reconciles open pending/unknown operations via provider status only without resending side effects', async (t) => {
  const { dir: dataDir } = makeTempDir(t, 'tycho-restart-reconcile-');
  const restartAt = T0 + 5_000;
  const historyCutoff = restartAt - 3 * 86_400_000;
  const registry = createComputeProviderRegistry();
  const strictProvider = makeProvider({
    kind: 'strict-cloud',
    capabilities: { idempotentOps: false, authoritativeStatus: true },
  });
  const weakProvider = makeProvider({
    kind: 'weak-cloud',
    capabilities: { idempotentOps: false, authoritativeStatus: false },
  });
  registry.register({ kind: 'strict-cloud', create: () => strictProvider });
  registry.register({ kind: 'weak-cloud', create: () => weakProvider });

  // Phase 1: Issue operations that stay open (`pending` and `unknown`) before shutdown.
  {
    const ledger = openLedger(join(dataDir, 'ledger.db'), { computeProviders: registry, clock: () => T0 });
    try {
      ledger.nodePools.createPool({
        id: 'strict-pool',
        name: 'Strict Pool',
        provider_binding: { kind: 'strict-cloud', config: {}, secretRef: 'sec-1' },
      }, USER);
      ledger.nodePools.createPool({
        id: 'weak-pool',
        name: 'Weak Pool',
        provider_binding: { kind: 'weak-cloud', config: {}, secretRef: 'sec-2' },
      }, USER);
      ledger.computePool.registerInstance({
        poolId: 'strict-pool', resourceUid: 'strict-res-1', state: 'active', revision: 1,
        lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2), observedAt: iso(T0),
      });
      ledger.computePool.registerInstance({
        poolId: 'strict-pool', resourceUid: 'strict-res-2', state: 'parked', revision: 1, observedAt: iso(T0),
      });
      ledger.computePool.registerInstance({
        poolId: 'weak-pool', resourceUid: 'weak-res-1', state: 'parked', revision: 1, observedAt: iso(T0),
      });

      ledger.computePool.registerInstance({
        poolId: 'strict-pool', resourceUid: 'at-cutoff', state: 'destroyed', observedAt: iso(historyCutoff),
      });
      ledger.computePool.registerInstance({
        poolId: 'strict-pool', resourceUid: 'inside-window', state: 'destroyed', observedAt: iso(historyCutoff + 1),
      });

      strictProvider.opOutcomes.sleep = { outcome: 'pending', providerOpRef: 'remote-sleep-1' };
      strictProvider.opOutcomes.wake = new Error('network dropped after send');
      weakProvider.opOutcomes.wake = { outcome: 'unknown' };

      const p1 = await ledger.computePool.requestPark({
        poolId: 'strict-pool', resourceUid: 'strict-res-1', operationId: 'op-sleep-pending', expectedRevision: 1,
      });
      assert.equal(p1.operation.state, 'pending');

      const p2 = await ledger.computePool.requestWake({
        poolId: 'strict-pool', resourceUid: 'strict-res-2', operationId: 'op-wake-unknown', expectedRevision: 1,
      });
      assert.equal(p2.operation.state, 'unknown');
      assert.equal(p2.instance.needsVerification, true);

      const p3 = await ledger.computePool.requestWake({
        poolId: 'weak-pool', resourceUid: 'weak-res-1', operationId: 'op-weak-unknown', expectedRevision: 1,
      });
      assert.equal(p3.operation.state, 'unknown');
      assert.equal(p3.instance.needsVerification, true);
    } finally {
      ledger.close();
    }
  }

  // Clear call counters to prove restart ONLY invokes `status()`, NEVER resends side-effect actions.
  strictProvider.calls.length = 0;
  strictProvider.statusCalls.length = 0;
  weakProvider.calls.length = 0;
  weakProvider.statusCalls.length = 0;

  // Authoritative status on restart: strict-res-1 is parked (confirms sleep), strict-res-2 is still parked (contradicts wake -> refused).
  strictProvider.statusOutcome = (uid) => ({
    state: 'parked',
    observedAt: iso(restartAt),
    evidence: `observed-on-restart:${uid}`,
  });
  weakProvider.statusOutcome = { state: 'active', observedAt: iso(restartAt), evidence: 'non-authoritative-hint' };

  // Phase 2: Start full service — `inventory()` reconciles open compute operations automatically.
  const service = await startService({
    dataDir,
    port: 0,
    computeProviders: registry,
    now: () => restartAt,
  });
  try {
    assert.equal(service.computePool.getInstance('at-cutoff'), null, 'three days old on the host clock');
    assert.equal(service.computePool.getInstance('inside-window')?.instance.state, 'destroyed', 'one millisecond inside the window');
    assert.deepEqual(strictProvider.calls, [], 'restart recovery must NEVER resend sleep/wake/destroy');
    assert.deepEqual(weakProvider.calls, [], 'restart recovery must NEVER resend for weak provider');
    assert.deepEqual(strictProvider.statusCalls.toSorted(), ['strict-res-1', 'strict-res-2']);
    assert.deepEqual(weakProvider.statusCalls, ['weak-res-1']);

    assert.equal(service.computePool.getOperation('op-sleep-pending')?.state, 'confirmed');
    assert.equal(service.computePool.getInstance('strict-res-1')?.instance.state, 'parked');
    assert.equal(service.computePool.getInstance('strict-res-1')?.instance.revision, 2);

    assert.equal(service.computePool.getOperation('op-wake-unknown')?.state, 'refused');
    assert.equal(service.computePool.getInstance('strict-res-2')?.instance.state, 'parked');
    assert.equal(service.computePool.getInstance('strict-res-2')?.instance.revision, 1);

    // Non-authoritative provider keeps operation open as `unknown` + `needsVerification: true`.
    assert.equal(service.computePool.getOperation('op-weak-unknown')?.state, 'unknown');
    assert.equal(service.computePool.getInstance('weak-res-1')?.instance.state, 'parked');
    assert.equal(service.computePool.getInstance('weak-res-1')?.instance.needsVerification, true);
  } finally {
    await service.stop();
  }
});

test('Host crash during sleep, HTTP wake after inventory, replay and dispatcher share one resource fence', async t => {
  const host = stage(t, {});
  const provider = makeProvider({ capabilities: { authoritativeStatus: true, idempotentOps: true } });
  const registry = createComputeProviderRegistry();
  registry.register({ kind: provider.kind, create: () => provider });
  const first = await host.start({ computeProviders: registry });
  const browser = await signIn(first);
  const projectId = first.ledger.createProject({ name: 'Recovery', loginMode: 'all' }, USER);
  const poolId = 'workers';
  const resourceUid = 'resource-1';
  const { token } = first.ledger.nodePools.createPool({
    id: poolId, name: 'Workers', project_ids: [projectId], trust_local_executors: ['claude'],
    provider_binding: { kind: provider.kind, config: {} },
  }, USER);
  const facts = { node_id: '1'.repeat(32), name: 'worker', hostname: 'worker', platform: 'linux' };
  const machine = first.ledger.redeemPoolJoin({
    poolId, poolToken: token, claimHash: hashOf('claim'), facts, machineId: 'worker',
    tokenHash: hashOf('token'), ephemeral: true, externalId: resourceUid,
  }, USER);
  first.computePool.registerInstance({ poolId, resourceUid, machineUid: machine.uid,
    state: 'active', lastIdleAt: iso(Date.now() - DEFAULT_IDLE_PARK_MS * 2) });
  const pollAbort = new AbortController();
  const poll = first.nodes.poll(machine.id, { facts, runs: [], bounded_output: 1,
    output: { capacity: OUTPUT_AVAILABLE.capacity, references: { items: [] }, legacy: { items: [] } },
  }, pollAbort.signal);
  const entered = deferred();
  const answer = deferred();
  provider.onCall = async (action) => {
    if (action === 'sleep') {
      entered.release();
      await answer.promise;
    }
  };
  const sleep = first.computePool.requestPark({ poolId, resourceUid, operationId: 'sleep', expectedRevision: 1 });
  await entered.promise;
  const loginId = first.ledger.listPoolLocalLogins()[0]!.id;
  const task = first.ledger.createTask({ projectId, poolId, loginId, title: 'Recovery test', goal: 'Run' }, USER);
  first.ledger.queueTask(task.id, USER);
  const diagnostics = '/api/tasks/' + task.id + '/dispatch-diagnostics';
  const before = await (await browser.get(diagnostics)).json() as { prediction: unknown };
  assert.equal(before.prediction, null);
  assert.deepEqual(first.ledger.listRunsMeta(task.id), []);
  pollAbort.abort();
  await poll;
  await host.stop(first);
  // The first host never records an acknowledgement. Its old provider call completes after shutdown.
  const obsolete = assert.rejects(sleep);
  answer.release();
  await obsolete;

  provider.statusOutcome = { state: 'unknown', observedAt: iso(Date.now()) };
  const second = await host.start({ computeProviders: registry });
  // The unresolved operation is read once, and the machine that names this very instance is read
  // once too: instance-level reconciliation asks about the pool's machines (Wave B5). The two are
  // told apart by counting the reads of the operation's own resource.
  const opReads = (): number => provider.statusCalls.filter((uid) => uid === resourceUid).length;
  assert.deepEqual(provider.statusCalls, [resourceUid, resourceUid]);
  assert.equal(opReads(), 2);
  assert.deepEqual(provider.calls.map(op => op.action), ['sleep']);
  assert.equal(second.computePool.getOperation('sleep')!.state, 'unknown');
  const client = await signIn(second);
  const probe = deferred();
  const finishProbe = deferred();
  provider.onStatus = async () => {
    if (opReads() === 3) {
      probe.release();
      await finishProbe.promise;
    }
  };
  const path = '/api/pools/' + poolId + '/compute/';
  const oldRead = client.post(path + 'reconcile', { operation_id: 'sleep' });
  await probe.promise;
  const wake = { resource_uid: resourceUid, operation_id: 'wake', expected_revision: 1 };
  provider.statusOutcome = { state: 'parked', observedAt: iso(Date.now()) };
  try {
    const response = await client.post(path + 'wake', wake);
    assert.equal(response.status, 200);
    const handle = await response.json() as { operation: { state: string }; instance: { revision: number } };
    assert.equal(handle.operation.state, 'confirmed');
    assert.equal(handle.instance.revision, 3);
    assert.deepEqual(provider.statusCalls, [resourceUid, resourceUid, resourceUid, resourceUid]);
  } finally {
    // A later failure from an older probe cannot undo the newer confirmed observation.
    provider.statusOutcome = new Error('old status read failed');
    finishProbe.release();
    await oldRead;
  }
  const replay = await client.post(path + 'wake', wake);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
  assert.equal(second.computePool.getInstance(resourceUid)!.instance.needsVerification, false);
  assert.equal(second.computePool.getOperation('sleep')!.state, 'confirmed');
  assert.deepEqual(provider.calls.map(op => op.action), ['sleep', 'wake']);
  const run = await until(() => second.ledger.listRunsMeta(task.id)[0], '恢复后派发');
  assert.equal(run.machine_id, machine.id);
});

// ---------------------------------------------------------------------------
// 5. Real Ledger Dual-Gate Protection (`requestPark` + `requestDestroy`)
// ---------------------------------------------------------------------------

test('requestPark and requestDestroy enforce all four real ledger occupancy gates plus destroy authorization', async (t) => {
  const { dir, track } = makeTempDir(t, 'tycho-dual-gates-');
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ kind: 'gate-cloud' });
  registry.register({ kind: 'gate-cloud', create: () => provider });

  let clockMs = T0;
  let liveFacts: { aliveRuns: number; pendingOutputs: number } | null = null;
  const ledger = track(openLedger(join(dir, 'ledger.db'), {
    computeProviders: registry,
    clock: () => clockMs,
    computeIdleParkMs: DEFAULT_IDLE_PARK_MS,
    computeScheduledWakeLookaheadMs: 15 * 60 * 1000,
    computeLiveMachineFacts: () => liveFacts,
  }));

  const projectId = ledger.createProject({ name: 'Gate Project', loginMode: 'all' }, USER);
  const { token } = ledger.nodePools.createPool({
    id: 'gate-pool',
    name: 'Gate Pool',
    project_ids: [projectId],
    trust_local_executors: ['claude'],
    provider_binding: { kind: 'gate-cloud', config: {}, secretRef: 'sec-gate' },
  }, USER);

  const machine = ledger.redeemPoolJoin({
    poolId: 'gate-pool',
    poolToken: token,
    claimHash: hashOf('claim-gate-1'),
    facts: { node_id: 'f'.repeat(32), name: 'gate-worker-1', hostname: 'gate-worker-1', platform: 'linux' },
    machineId: 'gate-worker-1',
    tokenHash: hashOf('tok-gate-1'),
    ephemeral: true,
    externalId: 'res-gate-1',
  }, USER);
  const poolLogin = ledger.listPoolLocalLogins()[0]!;

  ledger.computePool.registerInstance({
    poolId: 'gate-pool',
    resourceUid: 'res-gate-1',
    machineUid: machine.uid,
    state: 'active',
    revision: 1,
    lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
    observedAt: iso(T0),
  });

  const assertBlockedBy = async (expectedBlock: string, label: string) => {
    await assert.rejects(
      ledger.computePool.requestPark({ poolId: 'gate-pool', resourceUid: 'res-gate-1', operationId: `park-${label}`, expectedRevision: 1 }),
      (err: unknown) => {
        assert.ok(err instanceof ComputePoolError, `park ${label}`);
        assert.equal(err.code, 'PARK_BLOCKED', `park ${label}`);
        assert.ok((err.detail.blocks as string[]).includes(expectedBlock), `park ${label} blocks=${JSON.stringify(err.detail.blocks)}`);
        return true;
      },
    );
    await assert.rejects(
      ledger.computePool.requestDestroy({
        poolId: 'gate-pool',
        resourceUid: 'res-gate-1',
        operationId: `destroy-${label}`,
        expectedRevision: 1,
        authorization: AUTHORIZATION,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ComputePoolError, `destroy ${label}`);
        assert.equal(err.code, 'PARK_BLOCKED', `destroy ${label}`);
        assert.ok((err.detail.blocks as string[]).includes(expectedBlock), `destroy ${label} blocks=${JSON.stringify(err.detail.blocks)}`);
        return true;
      },
    );
    assert.equal(provider.calls.length, 0, `${label}: provider must not be called while blocked`);
  };

  await assertBlockedBy('guard_facts_unavailable', 'unknown-live-occupancy');
  liveFacts = { aliveRuns: 0, pendingOutputs: 0 };
  // Gate 1: Active Run blocks both park & destroy.
  const task1 = ledger.createTask({ projectId, title: 'Active task', goal: 'Run', poolId: 'gate-pool' }, USER);
  ledger.queueTask(task1.id, USER);
  const run1 = ledger.createRun(task1.id, {
    login: poolLogin,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task1.revision,
  }, USER);
  ledger.markRunRunning(run1.id);
  await assertBlockedBy('active_runs', 'active-run');

  // Gate 2a: Run ends -> task is `ready` (unfinished dependent workspace on machine) -> still blocks both!
  ledger.settleRun(run1.id, 0, { status: 'done', summary: 'awaiting acceptance', artifacts: [] });
  await assertBlockedBy('unfinished_dependent_work', 'unfinished-task');
  ledger.acceptTask(task1.id, 'accepted', USER, { withoutReview: true });

  // Gate 2b: Open remote `router_context` hosted on `machine.uid` blocks both!
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare(
      `INSERT INTO router_context (id, created_at, project_id, marker, state, host_machine_uid)
       VALUES ('rc-remote-1', ?, ?, 'mk-1', 'open', ?)`,
    ).run(iso(T0), projectId, machine.uid);
  }
  await assertBlockedBy('unfinished_dependent_work', 'remote-context');
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare("UPDATE router_context SET state = 'closed', live_at = NULL WHERE id = 'rc-remote-1'").run();
  }

  // Gate 3a: Unread lost output (`exit_kind = 'lost'` without confirmed evidence) blocks both!
  const task2 = ledger.createTask({ projectId, title: 'Lost output task', goal: 'Run', poolId: 'gate-pool' }, USER);
  ledger.queueTask(task2.id, USER);
  const run2 = ledger.createRun(task2.id, {
    login: poolLogin,
    machine,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', tier_value: { kind: 'content', text: '' }, timeout_ms: 60_000 },
    expectedRevision: task2.revision,
  }, USER);
  ledger.markRunRunning(run2.id);
  ledger.settleRun(run2.id, 1, null);
  ledger.abandonTask(task2.id, 'abandoned after lost run', USER);
  // Simulate a lost run without settled capture disposition (pending output recovery).
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare("UPDATE run SET exit_kind = 'lost', capture_result_json = NULL WHERE id = ?").run(run2.id);
  }
  await assertBlockedBy('pending_outputs', 'lost-unread-output');
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare(
      `UPDATE run SET capture_result_json = ? WHERE id = ?`,
    ).run(JSON.stringify({ version: 1, source: 'legacy', legacy: true, complete: false, disposition: 'not_adopted' }), run2.id);
  }

  // Gate 3b: Live node unreleased spool output via `computeLiveMachineFacts` also blocks both!
  liveFacts = { aliveRuns: 0, pendingOutputs: 1 };
  await assertBlockedBy('pending_outputs', 'live-node-spool');
  liveFacts = { aliveRuns: 0, pendingOutputs: 0 };

  // Gate 4a: Imminent `waiting_timer` task (10 min ahead <= 15 min lookahead) blocks both!
  const task3 = ledger.createTask({ projectId, title: 'Soon timer task', goal: 'Wait', poolId: 'gate-pool' }, USER);
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare("UPDATE task SET state = 'waiting_timer', wake_at = ? WHERE id = ?").run(iso(T0 + 10 * 60 * 1000), task3.id);
  }
  await assertBlockedBy('scheduled_wake', 'imminent-timer');

  // Move timer outside lookahead (60 min ahead > 15 min) -> NO LONGER blocks!
  {
    using raw = new DatabaseSync(join(dir, 'ledger.db'));
    raw.prepare("UPDATE task SET wake_at = ? WHERE id = ?").run(iso(T0 + 60 * 60 * 1000), task3.id);
  }
  // Gate 4b: Queued task targeting this pool blocks both!
  const task4 = ledger.createTask({ projectId, title: 'Queued pool task', goal: 'Run', poolId: 'gate-pool' }, USER);
  ledger.queueTask(task4.id, USER);
  await assertBlockedBy('scheduled_wake', 'queued-pool-task');
  ledger.abandonTask(task4.id, 'cancelled', USER);

  // Destroy authorization gate: missing or empty evidence -> DESTROY_FORBIDDEN even when idle & clear!
  await assert.rejects(
    ledger.computePool.requestDestroy({
      poolId: 'gate-pool',
      resourceUid: 'res-gate-1',
      operationId: 'destroy-no-auth',
      expectedRevision: 1,
    }),
    { code: 'DESTROY_FORBIDDEN' },
  );

  // Now all gates are clear -> park succeeds, wake succeeds, and authorized destroy succeeds!
  const sleepEntered = deferred();
  const sleepAck = deferred();
  provider.onCall = async (action) => {
    if (action === 'sleep') {
      sleepEntered.release();
      await sleepAck.promise;
    }
  };
  const parking = ledger.computePool.requestPark({
    poolId: 'gate-pool',
    resourceUid: 'res-gate-1',
    operationId: 'park-ok',
    expectedRevision: 1,
  });
  await sleepEntered.promise;
  const late = ledger.createTask({ projectId, title: 'Arrived during park', goal: 'Run', poolId: 'gate-pool' }, USER);
  ledger.queueTask(late.id, USER);
  const allocate = () => ledger.createRun(late.id, {
    login: poolLogin, machine, snapshot: { executor: 'claude' }, expectedRevision: late.revision,
  }, USER);
  try {
    assert.throws(allocate, /机器已停止接收派发/);
  } finally {
    sleepAck.release();
    await parking;
  }
  const parked = await parking;
  assert.throws(allocate, /机器已停止接收派发/);
  ledger.abandonTask(late.id, 'cancelled', USER);
  assert.equal(parked.instance.state, 'parked');
  assert.equal(parked.instance.revision, 2);

  const destroyed = await ledger.computePool.requestDestroy({
    poolId: 'gate-pool',
    resourceUid: 'res-gate-1',
    operationId: 'destroy-ok',
    expectedRevision: 2,
    authorization: AUTHORIZATION,
  });
  assert.equal(destroyed.instance.state, 'destroyed');
  assert.equal(destroyed.instance.revision, 3);
  assert.deepEqual(provider.calls.map((c) => c.action), ['sleep', 'destroy']);
});

// ---------------------------------------------------------------------------
// 6. Retirement fidelity (`keep_external` / human confirmations) never fakes provider confirmation
// ---------------------------------------------------------------------------

test('retirePoolNode keep_external, leaveMachine, confirmMachineDestroyed, and machine-name reuse never confirm provider resources', async (t) => {
  const { dir, track } = makeTempDir(t, 'tycho-retire-fidelity-');
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ kind: 'retire-cloud' });
  registry.register({ kind: 'retire-cloud', create: () => provider });

  const ledger = track(openLedger(join(dir, 'ledger.db'), {
    computeProviders: registry, clock: () => T0, computeLiveMachineFacts: () => ({ aliveRuns: 0, pendingOutputs: 0 }),
  }));

  const projectId = ledger.createProject({ name: 'Retire Project', loginMode: 'all' }, USER);
  const { token } = ledger.nodePools.createPool({
    id: 'retire-pool',
    name: 'Retire Pool',
    project_ids: [projectId],
    provider_binding: { kind: 'retire-cloud', config: {}, secretRef: 'sec-retire' },
  }, USER);

  const m1 = ledger.redeemPoolJoin({
    poolId: 'retire-pool',
    poolToken: token,
    claimHash: hashOf('claim-r1'),
    facts: { node_id: '1'.repeat(32), name: 'shared-pod', hostname: 'shared-pod', platform: 'linux' },
    machineId: 'shared-pod',
    tokenHash: hashOf('tok-r1'),
    ephemeral: false,
    externalId: 'ext-pod-1',
  }, USER);

  ledger.computePool.registerInstance({
    poolId: 'retire-pool',
    resourceUid: 'ext-pod-1',
    machineUid: m1.uid,
    state: 'active',
    revision: 1,
    lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
    observedAt: iso(T0),
  });

  // Start a pending sleep operation.
  provider.opOutcomes.sleep = { outcome: 'pending', providerOpRef: 'op-ref-1' };
  await ledger.computePool.requestPark({
    poolId: 'retire-pool',
    resourceUid: 'ext-pod-1',
    operationId: 'park-pending-retire',
    expectedRevision: 1,
  });

  // Retire with `keepExternal: true`, then leave -> `machine.external_retained` recorded,
  // `destroyedAt` remains undefined, AND `compute_instance` + `compute_operation` stay untouched!
  ledger.retirePoolNode(m1.id, { keepExternal: true, reason: 'keep shared GPU container' }, USER);
  ledger.leaveMachine(m1.id, 'leave', { actor: 'service' });

  const retained = ledger.machineRetained(m1.uid);
  assert.ok(retained, 'keep_external must still write machine.external_retained on leave');
  assert.equal(ledger.getMachine(m1.id)?.destroyedAt, undefined);
  assert.equal(ledger.computePool.getInstance('ext-pod-1')?.instance.state, 'active', 'node leave must NOT confirm park/destroy');
  assert.equal(ledger.computePool.getInstance('ext-pod-1')?.instance.revision, 1);
  assert.equal(ledger.computePool.getOperation('park-pending-retire')?.state, 'pending');
  assert.equal(provider.calls.length, 1);

  // Even manual `confirmMachineDestroyed` on the machine registry does NOT mutate provider-owned `compute_instance`!
  const destroyedMachine = ledger.confirmMachineDestroyed(m1.id, USER);
  assert.ok(destroyedMachine.destroyedAt);
  assert.equal(ledger.computePool.getInstance('ext-pod-1')?.instance.state, 'active');
  assert.equal(ledger.computePool.getOperation('park-pending-retire')?.state, 'pending');
});

// ---------------------------------------------------------------------------
// 7. Db.reopen() safety (direct Db + degraded recovery)
// ---------------------------------------------------------------------------

test('LedgerComputePoolStore and ledger.computePool survive Db.reopen() and degraded recovery without closed handles', async (t) => {
  const { dir, track } = makeTempDir(t, 'tycho-reopen-compute-');
  const dbPath = join(dir, 'ledger.db');

  // (a) Direct Db.reopen() on createLedgerComputePoolStore(db)
  const db = track(new Db(dbPath, false, {}, { log: () => {} }));
  const store = createLedgerComputePoolStore(db);
  store.writeInstance({
    poolId: 'reopen-pool',
    resourceUid: 'res-reopen-1',
    machineUid: null,
    state: 'active',
    revision: 1,
    lastIdleAt: iso(T0),
    observedAt: iso(T0),
    needsVerification: false,
    verificationReason: null,
  });
  store.writeOperation({
    id: 'op-before-reopen',
    poolId: 'reopen-pool',
    resourceUid: 'res-reopen-1',
    expectedRevision: 1,
    action: 'sleep',
    state: 'queued',
    intentHash: 'ih-1',
    providerOpRef: null,
    reason: null,
    nextAt: null,
    createdAt: iso(T0),
    updatedAt: iso(T0),
  });

  // Swap the underlying `DatabaseSync` handle via `Db.reopen()`.
  const oldConn = db.sqlite;
  db.reopen();
  assert.equal(oldConn.isOpen, false);
  assert.notEqual(db.sqlite, oldConn);

  assert.equal(store.readInstance('res-reopen-1')?.state, 'active');
  assert.equal(store.readOperation('op-before-reopen')?.state, 'queued');
  const settled = store.settleOperation(
    { ...store.readInstance('res-reopen-1')!, state: 'parked', revision: 2, observedAt: iso(T0 + 1000) },
    { ...store.readOperation('op-before-reopen')!, state: 'confirmed', updatedAt: iso(T0 + 1000) },
  );
  assert.equal(settled.state, 'confirmed');
  assert.equal(store.readInstance('res-reopen-1')?.state, 'parked');
  db.close();

  // (b) Full `openLedger` + `ledger.recover()` (which invokes `db.reopen()`).
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ kind: 'reopen-cloud' });
  registry.register({ kind: 'reopen-cloud', create: () => provider });
  let failWriteOnce = true;
  const ledger = track(openLedger(dbPath, {
    computeProviders: registry,
    clock: () => T0 + 2000,
    testHooks: {
      beforeCommit() {
        if (!failWriteOnce) return;
        failWriteOnce = false;
        throw Object.assign(new Error('simulated transient disk IO fault'), { errcode: 10 });
      },
    },
  }));

  assert.throws(() => ledger.nodePools.createPool({
    id: 'reopen-pool',
    name: 'Reopen Pool',
    provider_binding: { kind: 'reopen-cloud', config: {}, secretRef: 'sec-r' },
  }, USER), /降级模式/);
  assert.equal(ledger.dispatchConditions().degraded, true);
  assert.equal(ledger.recover(), true);
  assert.equal(ledger.dispatchConditions().degraded, false);

  ledger.nodePools.createPool({
    id: 'reopen-pool',
    name: 'Reopen Pool',
    provider_binding: { kind: 'reopen-cloud', config: {}, secretRef: 'sec-r' },
  }, USER);
  const woke = await ledger.computePool.requestWake({
    poolId: 'reopen-pool',
    resourceUid: 'res-reopen-1',
    operationId: 'wake-after-recover',
    expectedRevision: 2,
  });
  assert.equal(woke.operation.state, 'confirmed');
  assert.equal(woke.instance.state, 'active');
  assert.equal(woke.instance.revision, 3);
});

// ---------------------------------------------------------------------------
// 8. Console HTTP API: redacted provider summary, read-only status & dual-gated park/wake
// ---------------------------------------------------------------------------

test('Console HTTP API exposes redacted provider diagnostics, read-only compute status, and dual-gated park/wake/reconcile endpoints', async (t) => {
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ kind: 'http-cloud' });
  registry.register({ kind: 'http-cloud', create: () => provider });

  let clockMs = T0;
  const f = fixture(t, {
    computeProviders: registry,
    clock: () => clockMs,
    computeIdleParkMs: DEFAULT_IDLE_PARK_MS,
  });
  const app = await consoleApp(t, { f, now: () => clockMs });
  const secret = 'secret://do-not-expose-over-http';

  // Create pool with registered provider binding via HTTP.
  const created = await app.post('/api/pools', {
    id: 'http-pool',
    name: 'HTTP Compute Pool',
    provider_binding: { kind: 'http-cloud', config: { region: 'us-west-2', tier: 'gpu' }, secret_ref: secret },
  });
  assert.equal(created.status, 201);
  const createdText = await created.text();
  assert.equal(createdText.includes(secret), false, 'POST /api/pools must never echo secretRef');
  const createdBody = JSON.parse(createdText) as {
    pool: {
      id: string;
      provider: { status: string; configured: boolean; supported: boolean; kind: string; has_secret: boolean; config_keys: string[] };
      compute: { instances: number; open_operations: number };
    };
  };
  assert.equal(createdBody.pool.provider.status, 'ready');
  assert.equal(createdBody.pool.provider.kind, 'http-cloud');
  assert.equal(createdBody.pool.provider.has_secret, true);
  assert.deepEqual(createdBody.pool.provider.config_keys, ['region', 'tier']);

  // Create a second pool with an unregistered vendor kind -> honest `unsupported_kind`, zero secret leak.
  const unsupported = await app.post('/api/pools', {
    id: 'unwired-pool',
    name: 'Unwired Vendor Pool',
    provider_binding: { kind: 'unregistered-vendor', config: { cluster: 'c1' }, secret_ref: secret },
  });
  assert.equal(unsupported.status, 201);
  const unwiredText = await unsupported.text();
  assert.equal(unwiredText.includes(secret), false);
  const unwiredBody = JSON.parse(unwiredText) as { pool: { provider: { status: string; supported: boolean; reason: string } } };
  assert.equal(unwiredBody.pool.provider.status, 'unsupported_kind');
  assert.equal(unwiredBody.pool.provider.supported, false);
  assert.equal(unwiredBody.pool.provider.reason, 'unknown_kind');

  // Register an instance that is NOT yet idle long enough -> park check & POST /park refuse with 409 PARK_BLOCKED.
  f.ledger.computePool.registerInstance({
    poolId: 'http-pool',
    resourceUid: 'http-res-1',
    state: 'active',
    revision: 1,
    lastIdleAt: iso(T0 - 5 * 60 * 1000),
    observedAt: iso(T0),
  });

  const statusRes = await app.get('/api/pools/http-pool/compute?include_park_eligibility=1');
  assert.equal(statusRes.status, 200);
  const statusText = await statusRes.text();
  assert.equal(statusText.includes(secret), false);
  const statusBody = JSON.parse(statusText) as {
    pool_id: string;
    provider: { status: string; kind: string; has_secret: boolean };
    instances: { resource_uid: string; state: string; revision: number; park_eligibility: { eligible: boolean; blocks: string[] } }[];
    open_operations: unknown[];
  };
  assert.equal(statusBody.pool_id, 'http-pool');
  assert.equal(statusBody.provider.status, 'ready');
  assert.equal(statusBody.instances.length, 1);
  assert.equal(statusBody.instances[0]!.park_eligibility.eligible, false);
  assert.deepEqual(statusBody.instances[0]!.park_eligibility.blocks, ['idle_too_short']);

  // Guarded park rejects with 409 PARK_BLOCKED when idle threshold not met.
  const blockedPark = await app.post('/api/pools/http-pool/compute/park', {
    resource_uid: 'http-res-1',
    operation_id: 'http-park-1',
    expected_revision: 1,
  });
  assert.equal(blockedPark.status, 409);
  const blockedBody = await blockedPark.json() as { code: string; detail: { blocks: string[] } };
  assert.equal(blockedBody.code, 'PARK_BLOCKED');
  assert.deepEqual(blockedBody.detail.blocks, ['idle_too_short']);

  // Advance clock past idle threshold -> park succeeds!
  clockMs = T0 + DEFAULT_IDLE_PARK_MS;
  const okPark = await app.post('/api/pools/http-pool/compute/park', {
    resource_uid: 'http-res-1',
    operation_id: 'http-park-1',
    expected_revision: 1,
  });
  assert.equal(okPark.status, 200);
  const parkBody = await okPark.json() as { ok: boolean; operation: { state: string }; instance: { state: string; revision: number }; replayed: boolean };
  assert.equal(parkBody.ok, true);
  assert.equal(parkBody.operation.state, 'confirmed');
  assert.equal(parkBody.instance.state, 'parked');
  assert.equal(parkBody.instance.revision, 2);
  assert.equal(parkBody.replayed, false);

  // Replay same operation_id + same intent -> 200 replayed: true.
  const replayPark = await app.post('/api/pools/http-pool/compute/park', {
    resource_uid: 'http-res-1',
    operation_id: 'http-park-1',
    expected_revision: 1,
  });
  assert.equal(replayPark.status, 200);
  assert.equal((await replayPark.json() as { replayed: boolean }).replayed, true);

  // Wake with stale revision -> 409 REVISION_CONFLICT.
  const staleWake = await app.post('/api/pools/http-pool/compute/wake', {
    resource_uid: 'http-res-1',
    operation_id: 'http-wake-stale',
    expected_revision: 1,
  });
  assert.equal(staleWake.status, 409);
  assert.equal((await staleWake.json() as { code: string }).code, 'REVISION_CONFLICT');

  // Wake returns pending -> reconcile via POST /api/pools/:id/compute/reconcile settles it.
  provider.opOutcomes.wake = { outcome: 'pending', providerOpRef: 'wake-remote-9' };
  const pendingWake = await app.post('/api/pools/http-pool/compute/wake', {
    resource_uid: 'http-res-1',
    operation_id: 'http-wake-1',
    expected_revision: 2,
  });
  assert.equal(pendingWake.status, 200);
  assert.equal((await pendingWake.json() as { operation: { state: string } }).operation.state, 'pending');

  provider.statusOutcome = { state: 'active', observedAt: iso(clockMs + 1000), evidence: 'vm-running' };
  const rec = await app.post('/api/pools/http-pool/compute/reconcile', { operation_id: 'http-wake-1' });
  assert.equal(rec.status, 200);
  const recBody = await rec.json() as { ok: boolean; outcomes: { settled: boolean; state: string; instance: { state: string; revision: number } }[] };
  assert.equal(recBody.outcomes[0]!.settled, true);
  assert.equal(recBody.outcomes[0]!.state, 'confirmed');
  assert.equal(recBody.outcomes[0]!.instance.state, 'active');
  assert.equal(recBody.outcomes[0]!.instance.revision, 3);

  // Unknown pool -> 404; unwired vendor pool park -> 409 PROVIDER_UNCONFIGURED without secret leak.
  assert.equal((await app.get('/api/pools/missing-pool/compute')).status, 404);
  f.ledger.computePool.registerInstance({
    poolId: 'unwired-pool',
    resourceUid: 'unwired-res-1',
    state: 'active',
    revision: 1,
    lastIdleAt: iso(T0 - DEFAULT_IDLE_PARK_MS * 2),
    observedAt: iso(T0),
  });
  const unwiredPark = await app.post('/api/pools/unwired-pool/compute/park', {
    resource_uid: 'unwired-res-1',
    operation_id: 'unwired-park-1',
    expected_revision: 1,
  });
  assert.equal(unwiredPark.status, 409);
  const unwiredParkText = await unwiredPark.text();
  assert.equal(unwiredParkText.includes(secret), false);
  assert.equal(JSON.parse(unwiredParkText).code, 'PROVIDER_UNCONFIGURED');
});

test('slow pool inventory holds its instance while a different project starts and settles', async t => {
  const host = stage(t);
  const registry = createComputeProviderRegistry();
  const provider = makeProvider({ capabilities: { authoritativeStatus: true } });
  registry.register({ kind: provider.kind, create: () => provider });
  const first = await host.start({ computeProviders: registry });
  const poolId = 'delayed';
  const { token } = first.ledger.nodePools.createPool({
    id: poolId, name: poolId, provider_binding: { kind: provider.kind, config: {} },
  }, USER);
  const machine = first.ledger.redeemPoolJoin({
    poolId, poolToken: token, claimHash: hashOf('claim'), machineId: 'slow',
    facts: { node_id: '3'.repeat(32), name: 'slow', hostname: 'slow', platform: 'linux' },
    tokenHash: hashOf('test'), ephemeral: false, externalId: 'slow-instance',
  }, USER);
  await host.stop(first);
  const entered = deferred();
  const release = deferred();
  let expired = false;
  provider.onStatus = async () => { entered.release(); await release.promise; };
  provider.statusOutcome = { state: 'active', observedAt: iso(Date.now()) };
  const boot = host.start({ computeProviders: registry });
  await entered.promise;
  const at = performance.now();
  const timer = setTimeout(() => { expired = true; release.release(); }, 5000);
  try {
    const service = await boot;
    const task = host.queued(service);
    const run = await host.launched(service, task);
    host.remote.finish(run.id, DONE);
    await until(() => service.ledger.getTask(task.id).state === 'ready', '池外结算');
    t.diagnostic(`B finished after ${Math.round(performance.now() - at)} ms, pool still held = ${!expired}`);
    assert.equal(expired, false);
    assert.equal(service.ledger.computeAcceptsDispatch(machine), false);
    release.release();
    await until(() => service.ledger.computeAcceptsDispatch(machine), '恢复池内派发');
    assert.deepEqual(provider.calls, []);
    assert.deepEqual(provider.statusCalls, ['slow-instance']);
  } finally { clearTimeout(timer); release.release(); }
});
