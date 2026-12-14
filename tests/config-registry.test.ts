// Guards v68 -> v69 ledger migration (lossless backfill of `setting.config_proposals_v1`,
// fresh/migrated schema isomorphism, crash rollback, project-home guard, terminal pruning),
// unified `service/config-registry.ts` pipeline (strict inner schema, idempotency, secret
// rejection, external-origin refusal, L2 auto-apply block, two-phase CAS approve/revert),
// 3-primitive MCP (`list_config_actions`, `propose_config_change`), and `change-domains.ts`.
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { changedDomainsOf } from '../service/change-domains.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { assertNoSecretMaterial, createConfigRegistry } from '../service/config-registry.ts';
import { Db, SCHEMA_VERSION, verifySnapshot } from '../service/db.ts';
import { openLedger } from '../service/ledger.ts';
import { applyV69Migration, V68_SCHEMA_VERSION, V69_NEW_TABLES, V69_SCHEMA_VERSION } from '../service/migrate-v69.ts';
import { applyV71Migration } from '../service/migrate-v71.ts';
import { V70_SCHEMA_VERSION } from '../service/migrate-v70.ts';
import { createProjectHome } from '../service/project-home.ts';
import { createSettings } from '../service/settings.ts';
import { createTools } from '../service/tools.ts';
import { claudeTier, memoryLogins } from './helpers.ts';

const V68_SQL = readFileSync(new URL('./fixtures/ledger/v68.sql', import.meta.url), 'utf8');
const AT = '2026-12-10T08:00:00.000Z';

function schemaShape(conn: DatabaseSync) {
  const tables = (conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const cols = Object.fromEntries(tables.map((t) => [t, conn.prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${t}') ORDER BY cid`).all()]));
  const indexes = (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all() as { name: string; tbl_name: string; sql: string }[])
    .map((r) => ({ name: r.name, tbl_name: r.tbl_name, sql: r.sql.replace(/\s+/g, ' ').trim() }));
  const triggers = (conn.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string; tbl_name: string; sql: string }[])
    .map((r) => ({ name: r.name, tbl_name: r.tbl_name, sql: r.sql.replace(/\s+/g, ' ').trim() }));
  return { tables, cols, indexes, triggers };
}

// The caller owns the temp directory's teardown: a project home opened later in the test has to
// be closed before the removal, or Windows refuses to delete a file a SQLite handle still holds.
function seedV68Db(seed?: (conn: DatabaseSync) => void): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v69-mig-'));
  const path = join(dir, 'ledger.db');
  const conn = new DatabaseSync(path);
  try {
    conn.exec('PRAGMA foreign_keys = ON');
    conn.exec(V68_SQL);
    seed?.(conn);
  } finally {
    conn.close();
  }
  return { dir, path };
}

test('v68 -> v69 -> v70 -> v71 migration is isomorphic to a fresh latest Db, losslessly backfills all 6 legacy kinds, deletes old key, and rolls back cleanly on crash', (t) => {
  assert.equal(SCHEMA_VERSION, 72);
  assert.equal(V68_SCHEMA_VERSION, 68);
  assert.equal(V69_SCHEMA_VERSION, 69);
  assert.equal(V70_SCHEMA_VERSION, 70);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; tycho: { ledger: number; basis: string } };
  assert.equal(pkg.version, '1.7');
  assert.equal(pkg.tycho.ledger, 72);
  assert.ok(pkg.tycho.basis.includes('70 → 71'));
  assert.ok(pkg.tycho.basis.startsWith('71 → 72'));
  assert.ok(pkg.tycho.basis.includes('v1.6.5 → v1.7.0'));
  assert.ok(pkg.tycho.basis.includes('v1.6.4 → v1.6.5'));

  const P1 = '01M9PROJ000000000000000001';
  const legacyItems = [
    { id: '01M9PROP000000000000000001', created_at: AT, scope: 'global', project_id: P1, project_name: 'alpha', proposer: 'router', reason: 'r1', status: 'pending', change: { kind: 'global_setting', key: 'quota.warnPercent', value: 75 }, before: { value: 85 }, config_version: '85', summary: 's1', before_text: 'b1', after_text: 'a1', decided_at: null, decided_by: null, decision_note: null },
    { id: '01M9PROP000000000000000002', created_at: AT, scope: 'global', project_id: P1, project_name: 'alpha', proposer: 'router', reason: 'r2', status: 'applied', change: { kind: 'global_dispatch_slots', tier: 'standard', slots: { p1: ['a1'], p2: [], off: [] } }, before: { slots: null }, summary: 's2', before_text: 'b2', after_text: 'a2', decided_at: AT, decided_by: 'console', decision_note: 'ok' },
    { id: '01M9PROP000000000000000003', created_at: AT, scope: 'project', project_id: P1, project_name: 'alpha', proposer: 'router', reason: 'r3', status: 'auto_applied', change: { kind: 'project_dispatch_slots', project_id: P1, tier: 'light', slots: null }, before: { slots: null }, summary: 's3', before_text: 'b3', after_text: 'a3', decided_at: AT, decided_by: 'router', decision_note: 'auto' },
    { id: '01M9PROP000000000000000004', created_at: AT, scope: 'project', project_id: P1, project_name: 'alpha', proposer: 'router', reason: 'r4', status: 'rejected', change: { kind: 'project_router', project_id: P1, account: 'acc-1', tier: 'standard' }, before: { account: null, tier: null }, summary: 's4', before_text: 'b4', after_text: 'a4', decided_at: AT, decided_by: 'system', decision_note: 'stale' },
    { id: '01M9PROP000000000000000005', created_at: AT, scope: 'project', project_id: P1, project_name: 'alpha', proposer: 'router', reason: 'r5', status: 'reverted', change: { kind: 'project_machines', project_id: P1, action: 'add', machine_id: 'm1', machine_uid: 'uid-1' }, before: { machines: [] }, summary: 's5', before_text: 'b5', after_text: 'a5', decided_at: AT, decided_by: 'console', decision_note: 'reverted' },
    { id: '01M9PROP000000000000000006', created_at: AT, scope: 'global', project_id: P1, project_name: 'alpha', proposer: 'owner', reason: 'r6', status: 'pending', change: { kind: 'login_max_runs', login_id: 'acc-1', max_runs: 4 }, before: { max_runs: null }, summary: 's6', before_text: 'b6', after_text: 'a6', decided_at: null, decided_by: null, decision_note: null },
  ];

  const { dir, path } = seedV68Db((conn) => {
    conn.prepare('INSERT INTO project (id, created_at, name) VALUES (?, ?, ?)').run(P1, AT, 'alpha');
    conn.prepare("INSERT INTO setting (id, created_at, key, value_json) VALUES ('legacy-props', ?, 'config_proposals_v1', ?)").run(AT, JSON.stringify(legacyItems));
  });

  // Read-only open refuses the old ledger without mutating it.
  assert.throws(() => new Db(path, true), /比程序的 72 旧/);
  assert.equal(existsSync(join(dir, 'ledger.before-v69.db')), false);

  // Crash right before the v68 -> v69 commit rolls back that step's DDL, backfill, key deletion
  // and schema_version; the later step has not run, so the ledger is still whole at v68.
  class Crash extends Error {}
  assert.throws(() => new Db(path, false, { beforeMigrationCommit(from) { if (from === 68) throw new Crash('pre-commit'); } }, { log: () => {} }), Crash);
  assert.equal(verifySnapshot(path).get('schema_version'), '68');
  // The copy is named for the step it precedes, which is still v68 -> v69.
  assert.equal(existsSync(join(dir, 'ledger.before-v69.db')), true);
  {
    using afterCrash = new DatabaseSync(path, { readOnly: true });
    assert.equal(schemaShape(afterCrash).tables.includes('config_proposal'), false);
    assert.ok(afterCrash.prepare("SELECT value_json FROM setting WHERE key = 'config_proposals_v1'").get());
  }

  // Subsequent open completes v68 -> v69 -> v70 -> v71 atomically.
  const upgraded = new Db(path, false, {}, { log: () => {} });
  upgraded.close();
  assert.equal(verifySnapshot(path).get('schema_version'), '72');

  const freshPath = join(dir, 'fresh-v71.db');
  const fresh = new Db(freshPath, false, {}, { log: () => {} });
  fresh.close();

  using upConn = new DatabaseSync(path, { readOnly: true });
  using frConn = new DatabaseSync(freshPath, { readOnly: true });
  assert.equal((upConn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.equal((frConn.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0);
  assert.deepEqual(schemaShape(upConn), schemaShape(frConn));
  for (const tbl of V69_NEW_TABLES) assert.ok(schemaShape(upConn).tables.includes(tbl));
  assert.deepEqual((upConn.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check), ['ok']);
  assert.deepEqual(upConn.prepare('PRAGMA foreign_key_check').all(), []);

  // Old key retired and all 6 proposals losslessly mapped.
  assert.equal(upConn.prepare("SELECT value_json FROM setting WHERE key = 'config_proposals_v1'").get(), undefined);
  const migrated = upConn.prepare('SELECT id, action_id, domain, risk_level, status, origin, reverted_at, reverted_by FROM config_proposal ORDER BY id').all() as Record<string, unknown>[];
  assert.equal(migrated.length, 6);
  assert.deepEqual(migrated.map((r) => [r.action_id, r.domain, r.risk_level, r.status, r.origin]), [
    ['setting.update', 'settings', 'L1', 'pending', 'internal'],
    ['dispatch.set_global_slots', 'dispatch', 'L1', 'applied', 'internal'],
    ['dispatch.set_project_slots', 'dispatch', 'L1', 'auto_applied', 'internal'],
    ['project.set_router', 'project', 'L1', 'rejected', 'internal'],
    ['project.machines', 'project', 'L2', 'reverted', 'internal'],
    ['account.set_login_max_runs', 'account', 'L1', 'pending', 'owner'],
  ]);
  assert.equal(migrated[4]!.reverted_at, AT);
  assert.equal(migrated[4]!.reverted_by, 'console');

  // Direct idempotency & version guards. v69's own step refuses a ledger it did not come from, so
  // the v71 step is the one asked here; the v70 contract is covered in full by
  // `tests/agent-placement-controller.test.ts`.
  {
    using rw = new DatabaseSync(path);
    assert.throws(() => applyV71Migration(rw), /schema_version 为 72/);
    assert.throws(() => applyV69Migration(rw), /仅支持从 68 升级/);
  }
  const home = createProjectHome(join(dir, 'home'));
  t.after(() => {
    home.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const guarded = new Db(freshPath, false, {}, { projectHome: home });
  guarded.close();
});

test('unified config registry enforces secret rejection, external isolation, strict inner params schema, idempotency, L2 gate, and a directory-only catalog', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-cfg-reg-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  t.after(() => { ledger.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const ctx = { actor: 'test' };
  const settings = createSettings({ ledger });
  ledger.joinMachine({ id: 'm1', host: 'm1', nodeId: 'n1', tokenHash: 'h1', platform: 'linux', source: null, ephemeral: false }, ctx);
  ledger.putAccount({ id: 'acc-1', name: '主力 Codex', executor: 'codex', tiers: { standard: claudeTier('/x') } }, ctx, 'cred-1');
  const projectA = ledger.createProject({ name: 'alpha', loginMode: 'all' }, ctx);
  const logins = {
    get: (id: string) => ledger.getAccount(id) ?? ledger.getMachineLoginById(id),
    list: () => [...ledger.listAccounts(), ...ledger.listMachineLogins()],
    accounts: () => ledger.listAccounts(),
    machineLogins: () => ledger.listMachineLogins(),
  };
  const proposals = createConfigProposals({ ledger, settings, logins, connected: () => true });
  const registry = createConfigRegistry({ ledger, settings, logins, connected: () => true });
  const tools = createTools({
    ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins,
    machines: { list: () => [] },
    accept: { accept: async () => ({ adopted: false, artifacts: [] }), sweep: () => {} } as never,
    configProposals: proposals,
  });

  // 1. Two-level `list_config_actions`: compact catalog; single action returns exact schema + live value.
  const catalogRes = await tools.call('list_config_actions', {}, { actor: 'router' }, { projectId: projectA, origin: 'owner' });
  assert.equal(catalogRes.isError, undefined);
  const catalogText = catalogRes.content[0]!.text;
  // Wave B2 grew the directory to 59 actions, Wave B3 to 83 (`legacy6.ts`'s two actions move into
  // the compute module and 24 new ones join the accounts / pools / machines / executors domains),
  // Wave B4 adds the one placement / local-access action; WP4 adds `executor.assist.trust` (L2).
  // The listing is ids + tier + scope + delivery + title (never prose); the measured size is
  // asserted so the next addition notices.
  assert.ok(catalogText.length / 4 <= 4300, `catalog too large: ~${Math.ceil(catalogText.length / 4)} tokens`);
  const catalog = JSON.parse(catalogText) as { actions: { action_id: string }[] };
  assert.equal(catalog.actions.length, 85);

  const detailRes = await tools.call('list_config_actions', { action_id: 'setting.update' }, { actor: 'router' }, { projectId: projectA, origin: 'owner' });
  assert.equal(detailRes.isError, undefined);
  const detail = JSON.parse(detailRes.content[0]!.text) as { action_id: string; input_schema: { additionalProperties: boolean }; current: Record<string, unknown> };
  assert.equal(detail.action_id, 'setting.update');
  assert.equal(detail.input_schema.additionalProperties, false);
  assert.equal(detail.current['quota.warnPercent'], 85);

  // 2. `propose_config_change` with `action_id + params + idempotency_key` + strict inner schema rejecting unknown keys.
  const unknownField = await tools.call(
    'propose_config_change',
    { action_id: 'setting.update', params: { key: 'quota.warnPercent', value: 75, extra_injected: true }, reason: '调优' },
    { actor: 'router' },
    { projectId: projectA, origin: 'owner' },
  );
  assert.equal(unknownField.isError, true);
  assert.match(unknownField.content[0]!.text, /未知参数 params\.extra_injected/);

  const first = await tools.call(
    'propose_config_change',
    { action_id: 'setting.update', params: { key: 'quota.warnPercent', value: 75 }, reason: '额度吃紧', idempotency_key: 'idem-001' },
    { actor: 'router' },
    { projectId: projectA, origin: 'owner' },
  );
  assert.equal(first.isError, undefined);
  const firstBody = JSON.parse(first.content[0]!.text) as { id: string; action_id: string; risk_level: string; deduped: boolean; diff: unknown[] };
  assert.equal(firstBody.action_id, 'setting.update');
  assert.equal(firstBody.risk_level, 'L1');
  assert.equal(firstBody.deduped, false);
  assert.equal(firstBody.diff.length, 1);

  const second = await tools.call(
    'propose_config_change',
    { action_id: 'setting.update', params: { key: 'quota.warnPercent', value: 75 }, reason: '重试提交', idempotency_key: 'idem-001' },
    { actor: 'router' },
    { projectId: projectA, origin: 'owner' },
  );
  assert.equal(second.isError, undefined);
  const secondBody = JSON.parse(second.content[0]!.text) as { id: string; deduped: boolean };
  assert.equal(secondBody.id, firstBody.id);
  assert.equal(secondBody.deduped, true);

  // 3. `assertNoSecretMaterial` blocks secrets in params, keys, or reason.
  for (const bad of [
    { api_key: 'sk-ant-api03-1234567890abcdefghij' },
    { note: 'Bearer abcdefghijklmnop12345' },
    { note: 'ghp_1234567890abcdef1234567890abcdef1234' },
    { note: '-----BEGIN PRIVATE KEY-----\nabc' },
    { password: 'my-secret-password' },
  ]) {
    assert.throws(() => assertNoSecretMaterial(bad), /安全护栏拒绝/);
  }
  const secretCall = await tools.call(
    'propose_config_change',
    { action_id: 'setting.update', params: { key: 'quota.warnPercent', value: 70 }, reason: '使用 ghp_1234567890abcdef1234567890abcdef1234 调优' },
    { actor: 'router' },
    { projectId: projectA, origin: 'owner' },
  );
  assert.equal(secretCall.isError, true);
  assert.match(secretCall.content[0]!.text, /安全护栏拒绝/);

  // 4. External origin is blocked at BOTH MCP layer (discovery + call) AND registry entry directly.
  const extNames = tools.namesFor({ projectId: projectA, origin: 'external' });
  for (const locked of ['list_config_actions', 'propose_config_change', 'request_action_card', 'list_config_proposals']) {
    assert.equal(extNames.includes(locked), false, `${locked} must be hidden in external turns`);
    const extCall = await tools.call(locked, {}, { actor: 'router' }, { projectId: projectA, origin: 'external' });
    assert.equal(extCall.isError, true, `${locked} must be refused in external turns`);
  }
  assert.throws(
    () => registry.propose({ actionId: 'setting.update', params: { key: 'quota.warnPercent', value: 70 }, projectId: projectA, actor: 'router', origin: 'external', reason: 'from external' }),
    /外部来源/,
  );

  // 5. L2 `project.machines` never auto-applies even with `config.agentAutoApply = true`.
  settings.set('config.agentAutoApply', true, ctx);
  const l2 = registry.propose({ actionId: 'project.machines', params: { project_id: projectA, action: 'add', machine_id: 'm1' }, projectId: projectA, actor: 'router', origin: 'internal', reason: '新增机器' });
  assert.equal(l2.auto_applied, false);
  assert.equal(l2.proposal.status, 'pending');
  assert.equal(l2.proposal.risk_level, 'L2');

  // 6. Change domains map config.*, setting.*, action_card.* -> ['approvals', 'settings'].
  assert.deepEqual(changedDomainsOf(['config.proposal']), ['approvals', 'settings']);
  assert.deepEqual(changedDomainsOf(['setting.update']), ['approvals', 'settings']);
  assert.deepEqual(changedDomainsOf(['action_card.complete']), ['approvals', 'settings']);

  // 7. Terminal retention pruning caps settled rows without deleting pending proposals.
  for (let i = 0; i < 25; i += 1) {
    const p = registry.propose({ actionId: 'setting.update', params: { key: 'dispatch.maxRunsPerMachine', value: (i % 4) + 1 }, projectId: projectA, actor: 'router', origin: 'internal', reason: `auto-${i}` });
    assert.equal(p.proposal.status, 'auto_applied');
  }
  const pruned = ledger.configStore.pruneTerminalRecords({ keepProposals: 20, keepCards: 20 });
  assert.ok(pruned.proposalsPruned >= 5);
  assert.ok(ledger.configStore.listConfigProposals({ status: 'pending' }).some((r) => r.id === l2.proposal.id));
});
