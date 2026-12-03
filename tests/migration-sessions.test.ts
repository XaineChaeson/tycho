import { migrationId } from './migration-names.ts';
// Guards against the step to ledger version 20 (docs/design/project-sessions.md §6) going wrong:
// an existing project switched to every login, or its empty list starting to dispatch; the old
// global session resumed, turned into some project's first segment, or its marker forgotten
// while a process of it may still be running; a message of the old conversation claimed for a
// project the ledger cannot tell, or one it can tell left unlinked; a message nobody had taken
// put into a project by a guess, or lost; an unverified one replayed; and a crash at the commit
// leaving a ledger that is neither version.
// And (review of step 1) against the old long-term rulings going quiet: the decision table is
// gone, and by v61 the SQLite knowledge library is gone with it, so the upgrade must either
// carry each ruling into the Wiki — a page carrying it, or a wiki_proposal that would create
// one — or leave an explicit migration.* record naming it as a leftover. Dropping the rows that
// held them with no trace at all is the failure this guards, and opening the ledger again must
// not make a second copy of whatever the first open left.
// And (step 2) against the front desk and the pushes being there in name only after the upgrade: a
// migrated ledger routes a WeCom message, asks about one it cannot place, lets the owner pick, and
// pushes and reminds a question.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Db, SCHEMA_VERSION } from '../service/db.ts';
import { openLedger } from '../service/ledger.ts';
import { peekLedger } from '../service/ledger-peek.ts';
import { HISTORICAL_ROLES } from './synthetic-migration.ts';

const V19 = readFileSync(new URL('./fixtures/ledger/schema-v19.sql', import.meta.url), 'utf8');
const AT = '2026-11-01T00:00:00.000Z';

class Crash extends Error {}

// A ledger as version 19 left it: two projects — one listing a login, one listing none — the
// one global Router session (open, with its login recorded) and its conversation: a request
// whose turn created a Task of the first project, a request that touched nothing, a reply, an
// internal event about the second project's Task, an unverified request, and messages nobody
// had taken yet.
function version19(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-migrate19-'));
  const path = join(dir, 'ledger.db');
  const opened: { close(): void }[] = [];
  t.after(() => {
    for (const each of opened) each.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const conn = new DatabaseSync(path);
  conn.exec('PRAGMA journal_mode=WAL');
  conn.exec(V19);
  const run = (sql: string, ...params: (string | null)[]) => conn.prepare(sql).run(...params);
  run(`INSERT INTO setting (id, created_at, key, value_json) VALUES ('s-version', ?, 'schema_version', '19')`, AT);
  const role = conn.prepare(`INSERT INTO role (id, created_at, updated_at, name, description, default_tier, permission, deliverable, needs_review) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const each of HISTORICAL_ROLES) role.run(each.id, AT, AT, each.name, each.description, each.default_tier, each.permission, each.deliverable, each.needs_review ? 1 : 0);
  run(`INSERT INTO account (id, created_at, updated_at, executor, config_dir, tiers_json, credential_ref) VALUES ('t1', ?, ?, 'claude', NULL, '{}', 'c1')`, AT, AT);
  run(`INSERT INTO project (id, created_at, name, logins_json, machines_json) VALUES ('p1', ?, 'tycho', '["t1"]', '[]')`, AT);
  run(`INSERT INTO project (id, created_at, name, logins_json, machines_json) VALUES ('p2', ?, '空清单', '[]', '[]')`, AT);
  run(`INSERT INTO task (id, created_at, project_id, title, goal, acceptance, role_id, state, created_by) VALUES ('k1', ?, 'p1', '甲的', '目标', '验收', 'implement', 'queued', 'router')`, AT);
  run(`INSERT INTO task (id, created_at, project_id, title, goal, acceptance, role_id, state, created_by) VALUES ('k2', ?, 'p2', '乙的', '目标', '验收', 'implement', 'queued', 'router')`, AT);
  run(`INSERT INTO router_session (id, created_at, session_ref, pid, marker, state, last_turn_at) VALUES ('old', ?, 'ref-old', 4242, 'marker-old', 'open', ?)`, AT, AT);
  run(`INSERT INTO setting (id, created_at, key, value_json) VALUES ('s-login', ?, 'router_session_login', ?)`, AT, JSON.stringify({ session_id: 'old', account: 't1', config_dir: null }));
  const message = (id: string, fields: { channel?: string; external?: string; direction?: string; text: string; state: string | null }) =>
    run(`INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, final, at) VALUES (?, ?, ?, ?, ?, 'console', ?, ?, 1, ?)`,
      id, AT, fields.channel ?? 'console', fields.external ?? `x-${id}`, fields.direction ?? 'in', fields.text, fields.state, AT);
  message('m1', { text: '建个任务', state: 'processed' });
  run(`INSERT INTO change (id, created_at, at, actor, message_id, task_id, action) VALUES ('c1', ?, ?, 'router', 'm1', 'k1', 'task.create')`, AT, AT);
  message('m2', { direction: 'out', external: 'reply:m1', text: '建好了', state: null });
  message('m3', { text: '随便聊聊', state: 'processed' });
  message('m4', { channel: 'internal', external: 'run:k2', text: `任务“乙的”结算了\n${JSON.stringify({ task_id: 'k2' })}`, state: 'processed' });
  message('m5', { text: '做到一半的', state: 'unverified' });
  message('m6', { text: '还没取走的', state: 'received' });
  message('m7', { channel: 'internal', external: 'input:k2', text: `任务“乙的”收到插话\n${JSON.stringify({ task_id: 'k2' })}`, state: 'received' });
  run(`INSERT INTO decision (id, created_at, task_id, scope_json, text, at) VALUES ('d1', ?, 'k1', '"发布"', '周五不发版', ?)`, AT, AT);
  run(`INSERT INTO decision (id, created_at, task_id, scope_json, text, at) VALUES ('d2', ?, NULL, '"全局"', '先量再改', ?)`, AT, AT);
  conn.close();
  const read = <T>(sql: string): T[] => {
    const peek = new DatabaseSync(path);
    try { return (peek.prepare(sql).all() as T[]).map((row) => ({ ...row })); } finally { peek.close(); }
  };
  const version = (): string => read<{ value_json: string }>(`SELECT value_json FROM setting WHERE key = 'schema_version'`)[0]!.value_json;
  return { path, read, version, closing: <T extends { close(): void }>(thing: T): T => { opened.push(thing); return thing; } };
}

for (const point of ['none', 'before', 'after'] as const) {
  test(`v20 project sessions migration ${point} commit leaves one version or the other`, (t) => {
    const old = version19(t);
    if (point !== 'none') {
      const hooks = point === 'before' ? { beforeMigrationCommit() { throw new Crash(); } } : { afterMigrationCommit() { throw new Crash(); } };
      assert.throws(() => new Db(old.path, false, hooks, { log: () => {} }), Crash);
      assert.equal(old.version(), point === 'before' ? '19' : '20');
      // Before the commit the old table is all there is; after it, all of the new shape.
      const tables = old.read<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'router%' ORDER BY name`).map(({ name }) => name);
      assert.deepEqual(tables, point === 'before' ? ['router_session'] : ['router_context', 'router_segment']);
    }
    const ledger = old.closing(openLedger(old.path, { log: () => {} }));
    assert.equal(old.version(), String(SCHEMA_VERSION));

    // Every project keeps its list, as "only these": the empty one dispatches nothing.
    // v53 orders projects newest-first (p2 before p1).
    assert.deepEqual(ledger.listProjects().map(({ id, login_mode, logins_json }) => [id, login_mode, logins_json]), [['p2', 'selected', '[]'], ['p1', 'selected', JSON.stringify([migrationId(ledger, 't1')])]] );
    assert.deepEqual(ledger.loginPool({ project_id: 'p2' }).ids, []);

    // The old session is the record: closed, its login kept, its marker still to be scanned for.
    const [context] = ledger.listContexts(null);
    assert.deepEqual([context!.id, context!.state, context!.closed_reason, context!.login_id, context!.segment_id, context!.marker], ['old', 'closed', '旧全局记录', migrationId(ledger, 't1'), null, 'marker-old']);
    assert.notEqual(context!.live_at, null);
    assert.deepEqual(ledger.liveContexts().map(({ marker }) => marker), ['marker-old']);
    // The ledger above is still open: a writer may be there.
    const peeked = peekLedger(old.path, 'live');
    assert.ok(peeked.known);
    assert.deepEqual(peeked.routers.map(({ marker }) => marker), ['marker-old'], '回退前的清点照样找得到旧负责人');
    assert.equal(ledger.currentContext('p1'), undefined, '不续接旧会话');
    assert.deepEqual(ledger.listSegments('p1'), [], '旧会话不是任何项目的第一段');
    assert.equal(old.read(`SELECT 1 FROM setting WHERE key = 'router_session_login'`).length, 0);

    // The old conversation: linked where the ledger can tell, left alone where it cannot.
    const row = (id: string) => ledger.getMessage(id);
    assert.deepEqual(['m1', 'm2', 'm3', 'm4', 'm5'].map((id) => [id, row(id).basis, row(id).project_id, row(id).state]), [
      ['m1', 'legacy', 'p1', 'processed'],
      ['m2', 'legacy', 'p1', null],
      ['m3', 'legacy', null, 'processed'],
      ['m4', 'legacy', 'p2', 'processed'],
      ['m5', 'legacy', null, 'unverified'],
    ]);
    assert.deepEqual(ledger.listMessages({ legacy: true, projectId: 'p1', limit: 10 }).map(({ id }) => id), ['m1', 'm2']);
    // Never taken: the owner's waits for a project; an event goes to its Task's project.
    assert.deepEqual([row('m6').state, row('m6').project_id], ['unassigned', null]);
    assert.deepEqual([row('m7').state, row('m7').project_id, row('m7').basis], ['received', 'p2', 'object']);
    assert.deepEqual(ledger.projectsWaiting(), ['p2']);
    // The first message of a project starts a context of its own, in its first segment.
    const taken = ledger.takeNextTurn('p2')!;
    assert.equal(taken.message.id, 'm7');
    assert.equal(ledger.getSegment(taken.message.segment_id!)!.seq, 1);
    assert.equal(ledger.takeNextTurn('p1'), undefined);

    // The rulings must not go quiet. The decision table is gone, and there is no SQLite
    // knowledge library left to hold a knowledge_proposal either, so the only honest endings
    // are: a Wiki record that carries the ruling (a page, or a wiki_proposal that would create
    // one), or an explicit migration.* audit naming it as a leftover. Which of the two the
    // service picks is its call, so the check stays shape-agnostic; deleting the rows that held
    // them and saying nothing is exactly what this guards.
    assert.equal(old.read(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision'`).length, 0, '旧表不留');
    const rulings = [{ id: 'd1', text: '周五不发版' }, { id: 'd2', text: '先量再改' }];
    const traceOf = ({ id, text }: { id: string; text: string }): string[] => old.read<{ at: string }>(`
      SELECT 'wiki_page:' || page_id AS at FROM wiki_page WHERE body LIKE '%${text}%' OR title LIKE '%${text}%' OR summary LIKE '%${text}%'
      UNION ALL
      SELECT 'wiki_proposal:' || id AS at FROM wiki_proposal WHERE new_content LIKE '%${text}%' OR title LIKE '%${text}%' OR summary LIKE '%${text}%'
      UNION ALL
      SELECT 'change:' || action AS at FROM change WHERE detail_json LIKE '%${text}%' OR detail_json LIKE '%"${id}"%'`).map(({ at }) => at);
    const accounted = rulings.map(traceOf);
    assert.deepEqual(accounted.map((each) => each.length > 0), [true, true],
      '旧裁定既没有落进 Wiki，也没有一条 migration.* 审计记下它：v61 把它们无声丢掉了');
    // Opened again: the same trace, nothing made twice.
    old.closing(openLedger(old.path, { log: () => {} }));
    assert.deepEqual(rulings.map(traceOf), accounted, '再打开一次不会重做');
  });
}

test('after the migration the front desk places, asks and takes a pick, and a question is pushed and reminded', (t) => {
  const old = version19(t);
  const ledger = old.closing(openLedger(old.path, { log: () => {}, pushPolicy: () => ({ remindMs: 60_000, remindMax: 1, resultWindowMs: 0 }) }));
  ledger.setWhitelist({ wecom: ['zhang'] }, { actor: 'test' });
  const say = (externalId: string, text: string) => ledger.frontReceive({ bot: 'bot', externalId, actor: 'zhang', thread: 'zhang', text, material: false });
  const waiting = say('w1', '这是哪个项目的');
  assert.deepEqual(JSON.parse(ledger.getMessage(waiting.id).candidates_json!), { reason: 'none', projects: ['p1', 'p2'] });
  const kinds = () => old.read<{ kind: string }>('SELECT kind FROM outbox ORDER BY rowid').map(({ kind }) => kind);
  assert.ok(kinds().includes('assign'), '问主人的卡片入队');
  assert.deepEqual(ledger.frontChoose({ bot: 'bot', messageId: waiting.id, projectId: 'p1', actor: 'zhang' }).ids, [waiting.id]);
  assert.equal(ledger.frontCurrent('bot', 'zhang', 'zhang'), 'p1');
  const next = say('w2', '接着说');
  assert.deepEqual([ledger.getMessage(next.id).project_id, ledger.getMessage(next.id).basis], ['p1', 'current']);
  ledger.openApproval('k1', [{ question: '用哪个？' }], { actor: 'test' });
  ledger.pushTick(new Date(Date.now() + 61_000));
  assert.ok(kinds().includes('approval') && kinds().includes('remind'), '问题推出、到点提醒');
});
