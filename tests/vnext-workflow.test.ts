import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db, SCHEMA_VERSION, TASK_SELECT, verifySnapshot } from '../service/db.ts';
import { productStale, type Product } from '../service/review.ts';
import { canonicalTier, resolveTier, TIER_IDS } from '../shared/tiers.ts';
import type { ReviewOf } from '../shared/review.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

const AT = '2026-10-01T00:00:00.000Z';
const LEGACY_SNAPSHOT = '{"tier":"decide","role":{"needs_review":true}}';
const LEGACY_TIERS = '{"operate":{"kind":"content","text":""},"execute":{"kind":"content","text":"{}"},"decide":{"kind":"content","text":"{\\"model\\":\\"different\\"}"},"standard":{"kind":"content","text":"retired"}}';

function v58(t: TestContext): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-v58-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ledger.db');
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('./fixtures/ledger/schema-v58.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO setting VALUES ('schema', ?, 'schema_version', '58')").run(AT);
  db.prepare("INSERT INTO project(id,created_at,name,login_mode) VALUES ('p',?,'Project','all')").run(AT);
  const role = db.prepare("INSERT INTO role VALUES (?, ?, ?, ?, ?, ?, 'write', 'commit', 1)");
  role.run('implement', AT, AT, 'My role', 'My custom description', 'decide');
  role.run('retired', AT, AT, 'Retired', 'Retired tier', 'standard');
  const task = db.prepare(`INSERT INTO task(id,created_at,project_id,title,goal,state,created_by,role_id,tier_override)
    VALUES (?,?,'p','Task','Goal',?,'console',?,?)`);
  task.run('running', AT, 'running', 'implement', null);
  task.run('ready', AT, 'ready', 'implement', 'execute');
  task.run('done', AT, 'done', 'implement', null);
  task.run('retired', AT, 'queued', 'retired', null);
  db.prepare(`INSERT INTO run(id,created_at,task_id,task_revision,host,state,marker,session_ref,snapshot_json)
    VALUES ('run',?,'running',1,'host','running','marker','author-session',?)`).run(AT, LEGACY_SNAPSHOT);
  db.prepare(`INSERT INTO account(id,name,created_at,updated_at,executor,tiers_json)
    VALUES ('login','Account',?,?,'claude',?)`).run(AT, AT, LEGACY_TIERS);
  db.close();
  return { path, dir };
}

test('binary tiers keep legacy inputs distinct and isolate retired keys', () => {
  assert.deepEqual(TIER_IDS, ['light', 'standard']);
  assert.equal(canonicalTier('constructor'), undefined);
  assert.equal(canonicalTier('__proto__'), undefined);
  assert.equal(canonicalTier('operate'), 'light');
  assert.equal(canonicalTier('decide'), canonicalTier('execute'));
  const login = { tiers: JSON.parse(LEGACY_TIERS) };
  assert.deepEqual(resolveTier('light', login), { from: 'operate', value: { kind: 'content', text: '' } });
  assert.equal(resolveTier('standard', login)?.from, 'execute');
  assert.equal(resolveTier('decide', login)?.from, 'decide');
  assert.equal(resolveTier('standard', { tiers: { standard: { kind: 'content', text: 'retired' } } }), undefined);
  const settings = { ...login, tiersV2: { standard: { kind: 'content', text: '' } } };
  assert.equal(resolveTier('standard', settings)?.value.text, '');
  assert.equal(resolveTier('execute', settings)?.value.text, '{}');
});

test('v58 upgrade freezes old tier hints and run bytes, isolates settings, and observes state revisions', (t) => {
  const { path, dir } = v58(t);
  const db = new Db(path, false);
  try {
    const rows = db.all<Record<string, unknown>>(`${TASK_SELECT} ORDER BY task.id`).map((row) => [row.id, row.tier, row.legacy_tier_hint, row.owner_accept_required]);
    assert.deepEqual(rows, [['done', 'standard', null, 0], ['ready', 'standard', 'execute', 1], ['retired', null, null, 1], ['running', 'standard', 'decide', 1]]);
    assert.equal(db.get<Record<string, unknown>>('SELECT snapshot_json FROM run')?.snapshot_json, LEGACY_SNAPSHOT);
    assert.equal(db.get<Record<string, unknown>>('SELECT session_ref FROM run')?.session_ref, 'author-session');
    assert.equal(db.get<Record<string, unknown>>('SELECT tiers_json FROM account')?.tiers_json, LEGACY_TIERS);
    assert.equal(db.get<Record<string, unknown>>('SELECT tiers_v2_json FROM account')?.tiers_v2_json, null);
    assert.equal(db.get<Record<string, unknown>>("SELECT name FROM role WHERE id = 'implement'")?.name, 'My role');
    const since = JSON.parse(db.get<{ value_json: string }>("SELECT value_json FROM setting WHERE key = 'perf_state_since'")!.value_json);
    assert.deepEqual(db.all<Record<string, unknown>>('SELECT DISTINCT at FROM perf_task_state').map(row => row.at), [since]);
    assert.notEqual(since, AT);
    db.transaction(() => db.run("UPDATE task SET revision=2 WHERE id='ready'"));
    assert.deepEqual(db.all<Record<string, unknown>>("SELECT revision FROM perf_task_state WHERE task_id='ready' ORDER BY event_seq").map(row => row.revision), [1, 2]);
    assert.throws(() => db.transaction(() => db.run("UPDATE task SET review_policy='unrecognized' WHERE id='ready'")), /CHECK/);
    assert.deepEqual(db.all<Record<string, unknown>>('PRAGMA foreign_key_check'), []);
    assert.equal(db.get<Record<string, unknown>>('PRAGMA integrity_check')?.integrity_check, 'ok');
  } finally {
    db.close();
  }
  assert.equal(SCHEMA_VERSION, 59);
  const backup = join(dir, 'ledger.before-v59.db');
  assert.equal(existsSync(backup), true);
  assert.equal(verifySnapshot(backup).get('schema_version'), '58');
  assert.equal(verifySnapshot(path).get('schema_version'), '59');
  const reopened = new Db(path, false);
  try { assert.equal(reopened.get<Record<string, unknown>>('SELECT count(*) AS n FROM perf_task_state')?.n, 5); } finally { reopened.close(); }
});

for (const when of ['beforeMigrationCommit', 'afterMigrationCommit'] as const) {
  test(`v59 is atomic when opening fails at ${when}`, (t) => {
    const { path } = v58(t);
    assert.throws(() => new Db(path, false, { [when](from: number) {
      if (from === 58) throw new Error('injected migration failure');
    } }), /injected migration failure/);
    assert.equal(verifySnapshot(path).get('schema_version'), when === 'beforeMigrationCommit' ? '58' : '59');
    const db = new Db(path, false);
    try {
      assert.equal(db.get<Record<string, unknown>>('SELECT count(*) AS n FROM perf_task_state')?.n, 4);
      assert.equal(db.get<Record<string, unknown>>('SELECT snapshot_json FROM run')?.snapshot_json, LEGACY_SNAPSHOT);
    } finally { db.close(); }
  });
}

test('review strength gates the same registered product and an old binding keeps strict strength', () => {
  const binding: ReviewOf = { task_id: 't', run_id: 'r', revision: 1, title: 'Title', goal: 'Goal',
    scope: null, acceptance: null, files: [], writers: [], at: AT };
  const strict: Product = { runId: 'r', revision: 1, files: [], needsReview: true, review_policy: 'strict',
    reviewed: null, pinned: null };
  assert.equal(productStale(binding, strict), null);
  assert.match(productStale({ ...binding, review_policy: 'fast_diff' }, strict)!, /审阅级别/);
  assert.equal(productStale({ ...binding, review_policy: 'strict' }, { ...strict, review_policy: 'fast_diff' }), null);
  assert.match(productStale(binding, { ...strict, revision: 2 })!, /修订/);
  assert.match(productStale(binding, { ...strict, files: [{ name: 'proof.txt', bytes: 0, sha256: 'changed' }] })!, /文件/);
});

test('legacy slot branches stay separate and standard projects conflict by actual login', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const v1 = '/api/dispatch/slots';
  const v2 = `${v1}?tier_contract=2`;
  assert.equal((await send('PUT', v1, { tier: 'execute', p1: ['t1'] })).status, 200);
  assert.equal((await send('PUT', v1, { tier: 'decide', off: ['t1'] })).status, 200);
  assert.deepEqual(f.ledger.taskDispatchPolicy('execute', null).slots?.p1, ['t1']);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', null).slots?.off, ['t1']);
  const before = await (await get('/api/accounts?tier_contract=2')).json() as { dispatch_config_version: string; dispatch_slot_conflicts: Record<string, [1 | 2 | 'off', 1 | 2 | 'off']> };
  assert.deepEqual(before.dispatch_slot_conflicts.t1, [1, 'off']);
  assert.equal((await send('PUT', v2, { tier: 'standard', p1: ['t1'], config_version: before.dispatch_config_version })).status, 200);
  assert.equal((await send('PUT', v2, { tier: 'light', off: ['t1'], config_version: before.dispatch_config_version })).status, 409);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', null).slots?.p1, ['t1']);
  assert.deepEqual(f.ledger.dispatchSlots()?.decide?.off, ['t1']);
});

test('task policy mutation requires a revision and the owner may weaken explicitly', async (t) => {
  const { f, send } = await consoleApp(t);
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'Work', goal: 'Goal' }, { actor: 'console' });
  const path = `/api/tasks/${task.id}/role?tier_contract=2`;
  assert.equal(task.effective_review_policy, 'strict');
  assert.equal((await send('PUT', path, { review_policy: 'invalid', expected_revision: 1 })).status, 400);
  assert.equal((await send('PUT', path, { review_policy: 'none', expected_revision: 2 })).status, 409);
  assert.throws(() => f.ledger.updateTask(task.id, { reviewPolicy: 'none', expectedRevision: 1 }, { actor: 'router' }), /只有主人/);
  assert.equal((await send('PUT', path, { review_policy: 'fast_diff', expected_revision: 1, owner_accept_required: true })).status, 200);
  const changed = f.ledger.getTask(task.id);
  assert.deepEqual([changed.revision, changed.review_policy, changed.effective_review_policy, changed.owner_accept_required], [2, 'fast_diff', 'fast_diff', 1]);
  assert.equal((await send('PUT', path, { review_policy: null, expected_revision: 2 })).status, 200);
  assert.equal(f.ledger.getTask(task.id).effective_review_policy, 'strict');
});

test('a role change cannot silently replace the inherited review policy', (t) => {
  const f = fixture(t);
  const task = f.newTask();
  const before = f.ledger.listChanges({ taskId: task.id });
  for (const patch of [{ roleId: 'analyse' }, { roleId: 'verify', expectedRevision: task.revision }]) {
    assert.throws(() => f.ledger.updateTask(task.id, patch, { actor: 'router' }), /只有主人/);
    const current = f.ledger.getTask(task.id);
    assert.deepEqual([current.revision, current.role_id, current.review_policy, current.effective_review_policy],
      [task.revision, 'implement', null, 'strict']);
    assert.deepEqual(f.ledger.listChanges({ taskId: task.id }), before);
  }
  const changed = f.ledger.updateTask(task.id, { roleId: 'analyse' }, { actor: 'console' });
  assert.deepEqual([changed.role_id, changed.review_policy, changed.effective_review_policy], ['analyse', null, 'none']);
});

test('task summaries and their HTTP projections share the ledger tier including legacy hints', async (t) => {
  const { f, get, post, browser } = await consoleApp(t);
  const message = await (await post('/api/messages', { project_id: f.projectId, text: '安排验证和交付' })).json() as { id: string };
  const ctx = { actor: 'router', messageId: message.id };
  const pinned = f.ledger.createTask({ projectId: f.projectId, title: '旧标准档', goal: '源代码交付', tierOverride: { tier: 'decide' } }, ctx);
  const inherited = f.ledger.createTask({ projectId: f.projectId, title: '旧操作档', goal: '运行检查', roleId: 'analyse' }, ctx);
  // A v58 migration can freeze a hint that differs from today's default for the role.
  f.force('UPDATE task SET legacy_tier_hint = ? WHERE id = ?', 'operate', inherited.id);
  f.ledger.putRole({ id: 'legacy-decide', name: '旧决策', description: '保留原档位', default_tier: 'decide',
    permission: 'read', deliverable: 'report', needs_review: false }, USER);
  const custom = f.ledger.createTask({ projectId: f.projectId, title: '自定义旧档', goal: '只读核查', roleId: 'legacy-decide' }, ctx);
  const expected = new Map([[pinned.id, 'standard'], [inherited.id, 'light'], [custom.id, 'standard']]);
  for (const [id, tier] of expected) {
    assert.equal(f.ledger.getTask(id).tier, tier);
    assert.equal(f.ledger.listTaskSummaries({ ids: [id] })[0]!.tier, f.ledger.getTask(id).tier);
  }
  for (const path of ['/api/tasks', '/api/tasks?top=1', `/api/messages/${message.id}/changes`]) {
    const response = await get(path, { ...browser, 'X-Tycho-Tier-Contract': '2' });
    assert.equal(response.status, 200);
    const { tasks } = await response.json() as { tasks: { id: string; tier: string }[] };
    assert.deepEqual(new Map(tasks.map(({ id, tier }) => [id, tier])), expected);
    assert.ok(tasks.every((task) => !Object.hasOwn(task, 'tier_raw') && !Object.hasOwn(task, 'legacy_tier_hint')));
  }
  const detail = await (await get(`/api/tasks/${pinned.id}?tier_contract=2`)).json() as { task: { tier: string; tier_raw: string; legacy_tier_hint: string } };
  assert.deepEqual([detail.task.tier, detail.task.tier_raw, detail.task.legacy_tier_hint], ['standard', 'decide', 'decide']);
  const { tasks } = await (await get('/api/tasks')).json() as { tasks: { id: string; tier: string }[] };
  assert.deepEqual(new Map(tasks.map(({ id, tier }) => [id, tier])), new Map([[pinned.id, 'decide'], [inherited.id, 'operate'], [custom.id, 'decide']]));
});

test('the dispatch policy tool projects the canonical Router tier ahead of retained legacy configuration', async (t) => {
  const { f, post, state } = await consoleApp(t);
  f.ledger.setProjectRouter(f.projectId, 't1', 'operate', USER);
  f.ledger.setProjectRouter(f.projectId, 't1', 'standard', USER);
  assert.equal(f.ledger.getProject(f.projectId).router_tier, 'operate');
  state.current = f.ledger.receiveMessage({
    channel: 'console', externalId: 'dispatch-policy', actor: 'console', text: '查看派发配置', projectId: f.projectId,
  }).id;
  for (const [contract, tier] of [[1, 'execute'], [2, 'standard']] as const) {
    const result = await post('/tools/call', { name: 'get_dispatch_policy', arguments: { tier_contract: contract } },
      { Authorization: `Bearer ${TOOL_TOKEN}` });
    assert.equal(result.status, 200);
    const { content } = await result.json() as { content: { text: string }[] };
    assert.deepEqual(JSON.parse(content[0]!.text).project_router, { account: 't1', tier });
  }
});


test('v2 account edits and v1 projected round trips preserve the other physical tier branches', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const endpoint = '/api/accounts/t1';
  const v2 = `${endpoint}?tier_contract=2`;
  const read = async (contract: string) => {
    const response = await get(`/api/accounts${contract}`);
    const page = await response.json() as { accounts: { id: string; config_version?: string; tiers: Record<string, unknown> }[] };
    return page.accounts.find(({ id }) => id === 't1')!;
  };
  const before = await read('?tier_contract=2');
  const canonical = { kind: 'content', text: '' };
  assert.equal((await send('PUT', v2, { name: 't1', executor: 'claude', tiers: { standard: canonical }, config_version: before.config_version })).status, 200);
  assert.equal((await send('PUT', v2, { name: 't1', executor: 'claude', tiers: { light: canonical }, config_version: before.config_version })).status, 409);
  const legacy = await read('');
  assert.deepEqual(Object.keys(legacy.tiers).sort(), ['decide', 'execute']);
  const stored = f.peek('SELECT tiers_json, tiers_v2_json FROM account WHERE id = ?', 't1');
  assert.equal((await send('PUT', endpoint, { name: 't1', executor: 'claude', tiers: legacy.tiers })).status, 200);
  assert.deepEqual(f.peek('SELECT tiers_json, tiers_v2_json FROM account WHERE id = ?', 't1'), stored);
  assert.deepEqual((await read('?tier_contract=2')).tiers.standard, canonical);
  const decision = { kind: 'content', text: '{"model":"previous-decide"}' };
  assert.equal((await send('PUT', endpoint, { name: 't1', executor: 'claude', tiers: { decide: decision } })).status, 200);
  const task = f.ledger.createTask({ projectId: f.projectId, title: '任务', goal: '目标', loginId: 't1', tierOverride: { tier: 'execute' } }, USER);
  f.ledger.queueTask(task.id, USER);
  const beforeEdit = f.ledger.getAccount('t1')!;
  const run = f.ledger.createRun(task.id, { ...f.login, login: beforeEdit }, USER);
  f.ledger.markRunRunning(run.id, { sessionRef: 'in-flight' });
  const snapshot = f.run(run.id).snapshot_json;
  const execute = { kind: 'content', text: '{"model":"next-execute"}' };
  assert.equal((await send('PUT', endpoint, { name: 't1', executor: 'claude', tiers: { execute } })).status, 200);
  const afterEdit = f.ledger.getAccount('t1')!;
  assert.deepEqual({ ...afterEdit.tiers }, { ...beforeEdit.tiers, execute });
  assert.deepEqual(afterEdit.tiers.decide, decision);
  assert.deepEqual(afterEdit.tiersV2, beforeEdit.tiersV2);
  assert.deepEqual([f.run(run.id).state, f.run(run.id).session_ref, f.run(run.id).snapshot_json], ['running', 'in-flight', snapshot]);
});

test('authenticated task intent takes precedence over the agent request and applies only to its message', async (t) => {
  const { f, post } = await consoleApp(t);
  const body = { text: 'Implement and report', project_id: f.projectId,
    task_intent: { review_policy: 'strict', owner_accept_required: true } };
  const result = await post('/api/messages', body);
  assert.equal(result.status, 201);
  const { id } = await result.json() as { id: string };
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'Task', goal: 'Goal', reviewPolicy: 'none' },
    { actor: 'router', messageId: id });
  assert.deepEqual([task.effective_review_policy, task.owner_accept_required], ['strict', 1]);
  const separate = { projectId: f.projectId, title: 'Separate', goal: 'Goal', roleId: 'implement' };
  for (const reviewPolicy of ['none', 'fast_diff'] as const) {
    assert.throws(() => f.ledger.createTask({ ...separate, reviewPolicy }, { actor: 'router' }), /只有主人/);
    const owner = f.ledger.createTask({ ...separate, reviewPolicy }, { actor: 'console' });
    assert.deepEqual([owner.effective_review_policy, owner.owner_accept_required], [reviewPolicy, 0]);
  }
  for (const roleId of ['analyse', 'verify']) {
    const created = f.ledger.createTask({ ...separate, roleId }, { actor: 'router' });
    assert.equal(created.effective_review_policy, 'none');
    assert.equal(f.ledger.createTask({ ...separate, roleId, reviewPolicy: 'fast_diff' }, { actor: 'router' }).effective_review_policy, 'fast_diff');
  }
  const exception = await post('/api/messages', { ...body, task_intent: { review_policy: 'none' } });
  assert.equal(exception.status, 201);
  const { id: ownerMessage } = await exception.json() as { id: string };
  const authorized = f.ledger.createTask(separate, { actor: 'router', messageId: ownerMessage });
  assert.equal(authorized.effective_review_policy, 'none');
});

test('lead tier reads negotiate the contract and a v1 projected echo preserves the v2 selection', async (t) => {
  const { f, send, get } = await consoleApp(t);
  const path = `/api/projects/${f.projectId}/leads`;
  const result = await send('POST', path + '?tier_contract=2', { name: 'Lead', charter: 'Check work', router_tier: 'standard' });
  assert.equal(result.status, 201);
  const { lead } = await result.json() as { lead: { id: string; router_tier: string } };
  assert.equal(lead.router_tier, 'standard');
  const legacy = await (await get(path)).json() as { leads: { router_tier: string }[] };
  assert.equal(legacy.leads[0]!.router_tier, 'execute');
  const roundTrip = await send('PUT', `${path}/${lead.id}`, { router_tier: legacy.leads[0]!.router_tier });
  assert.equal(roundTrip.status, 200);
  const current = await (await get(path + '?tier_contract=2')).json() as { leads: { router_tier: string }[] };
  assert.equal(current.leads[0]!.router_tier, 'standard');
  assert.deepEqual(f.peek<{ router_tier: string | null; router_tier_v2: string | null }>('SELECT router_tier, router_tier_v2 FROM project_lead WHERE id = ?', lead.id).map((row) => ({ ...row })), [{ router_tier: null, router_tier_v2: 'standard' }]);
});

test('project v1 slot views project an explicit v2 slot without persisting the projection', async (t) => {
  const { f, send, get } = await consoleApp(t);
  const endpoint = `/api/projects/${f.projectId}`;
  const standard = { p1: [], p2: [], off: ['t1'] };
  assert.equal((await send('PUT', endpoint + '?tier_contract=2', { dispatch_slots: { standard } })).status, 200);
  const legacy = await (await get('/api/projects')).json() as { projects: { id: string; dispatch_slots: unknown }[] };
  const oldSlots = legacy.projects.find(({ id }) => id === f.projectId)!.dispatch_slots;
  assert.deepEqual(oldSlots, { execute: standard, decide: standard });
  const before = f.ledger.dispatchConfigVersion(f.projectId);
  assert.equal((await send('PUT', endpoint, { dispatch_slots: oldSlots })).status, 200);
  assert.equal(f.ledger.dispatchConfigVersion(f.projectId), before);
  assert.equal(f.ledger.projectDispatchSlots(f.projectId, 1), null);
  assert.deepEqual(f.ledger.projectDispatchSlots(f.projectId, 2)?.standard, standard);
});

test('canonical project and global slots take precedence over v58 derivation', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const project = '/api/projects/' + f.projectId;
  const off = { p1: [], p2: [], off: ['t1'] };
  const primary = { p1: ['t1'], p2: [], off: [] };
  assert.equal((await send('PUT', project, { dispatch_slots: { execute: primary } })).status, 200);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, primary);
  f.ledger.writeTunable('dispatch.order.standard', { from: [], to: [false], override: true }, USER);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, primary);
  const staleProject = f.ledger.dispatchConfigVersion(f.projectId);
  const settings = await (await get('/api/accounts?tier_contract=2')).json() as { dispatch_config_version: string };
  assert.equal((await send('PUT', '/api/dispatch/slots?tier_contract=2', {
    tier: 'standard', ...off, config_version: settings.dispatch_config_version,
  })).status, 200);
  const effective = f.ledger.taskDispatchPolicy('standard', f.projectId, true);
  assert.equal(effective.source, 'global');
  assert.deepEqual(effective.slots, off);
  assert.equal(effective.conflicts, undefined);
  assert.deepEqual(f.ledger.taskDispatchPolicy('execute', f.projectId).slots, primary);
  const canonical = project + '?tier_contract=2';
  assert.equal((await send('PUT', canonical, { dispatch_slots: { standard: primary }, dispatch_config_version: staleProject })).status, 409);
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, off);
  const currentProject = f.ledger.dispatchConfigVersion(f.projectId);
  assert.equal((await send('PUT', canonical, { dispatch_slots: { standard: primary }, dispatch_config_version: currentProject })).status, 200);
  assert.equal(f.ledger.taskDispatchPolicy('standard', f.projectId).source, 'project');
  assert.deepEqual(f.ledger.taskDispatchPolicy('standard', f.projectId).slots, primary);
});

test('v58 upgrade and fresh v59 create the same SQLite schema objects and constraints', (t) => {
  const { path, dir } = v58(t);
  const freshPath = join(dir, 'fresh.db');
  new Db(path, false).close();
  new Db(freshPath, false).close();
  function schema(dbPath: string) {
    using conn = new DatabaseSync(dbPath, { readOnly: true });
    const objects = conn.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
    assert.deepEqual(conn.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
    assert.deepEqual(conn.prepare('PRAGMA foreign_key_check').all(), []);
    return objects.map(({ sql, ...object }) => ({ ...object,
      sql: typeof sql === 'string' ? sql.replaceAll('"', '').replace(/\s+/g, ' ').replace(/\s*([,()=])\s*/g, '$1').trim() : sql,
    }));
  }
  assert.deepEqual(schema(path), schema(freshPath));
});

test('lead polls aggregate elapsed time by project, minute and outcome', (t) => {
  const f = fixture(t);
  const minute = Date.parse(AT);
  const other = f.ledger.createProject({ name: 'Other' }, USER);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute + 1, 'running', 12), /采样无效/);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute, 'running', -1), /采样无效/);
  assert.throws(() => f.ledger.recordLeadPoll(f.projectId, minute, 'preflight_disconnected', 1), /采样无效/);
  assert.equal(f.count('perf_lead_poll'), 0);
  assert.equal(f.peek("SELECT * FROM setting WHERE key = 'perf_lead_poll_since'").length, 0);
  f.ledger.recordLeadPoll(f.projectId, minute, 'running', 12);
  f.ledger.recordLeadPoll(f.projectId, minute, 'running', 18);
  f.ledger.recordLeadPoll(f.projectId, minute, 'preflight_disconnected', 0);
  f.ledger.recordLeadPoll(f.projectId, minute + 60_000, 'running', 14);
  f.ledger.recordLeadPoll(other, minute, 'running', 16);
  const buckets = f.peek('SELECT minute_ms, outcome, n, total_ms FROM perf_lead_poll WHERE project_id = ? ORDER BY minute_ms, outcome', f.projectId);
  assert.deepEqual(buckets.map(row => Object.values(row as object)), [
    [minute, 'preflight_disconnected', 1, 0], [minute, 'running', 2, 30], [minute + 60_000, 'running', 1, 14],
  ]);
  assert.equal(f.count('perf_lead_poll'), 4);
  assert.equal(f.peek("SELECT * FROM setting WHERE key = 'perf_lead_poll_since'").length, 1);
});
