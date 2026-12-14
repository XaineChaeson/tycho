// Guards against v72 read-path amplification regressions across task detail & task list views:
// Path A: per-request desktop-origin lookup sharing without caching full ResolvedMessageOrigin
//         (preserving per-input snapshot fields, strict UID matching, live revocation/disconnect/scope).
// Path B: batched held-task classification facts without full change/report scans or N+1 queries,
//         including large IN-clause chunking and full hold-category parity.
// Paths C & D: reusing already-fetched task & input rows in taskPage (single input scan, zero
//         redundant task model/pending_round queries, zero per-approval workerModelVersion queries).
// Path E: on-demand legacy change fallback only when origin_json is NULL, preserving ordering,
//         malformed handling, missing origins, and stripping internal columns.
import './loopback-net-guard.ts';
import './guard.ts';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { classifyHeldTask } from '../service/executor-recovery-guard.ts';
import { createTaskViews } from '../service/http-task-views.ts';
import { restingUntil } from '../service/ledger.ts';
import { inForce } from '../service/settings.ts';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, memoryLogins, memoryMachines, testMachine, USER } from './helpers.ts';

interface SqlCapture {
  total: number;
  queries: string[];
  count(pattern: RegExp): number;
}

function captureSql<T>(fn: () => T): { result: T; sql: SqlCapture } {
  const queries: string[] = [];
  const orig = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql: string) {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    return orig.call(this, sql);
  };
  try {
    const result = fn();
    return {
      result,
      sql: {
        total: queries.length,
        queries,
        count: (re) => queries.filter((q) => re.test(q)).length,
      },
    };
  } finally {
    DatabaseSync.prototype.prepare = orig;
  }
}

async function captureSqlAsync<T>(fn: () => Promise<T>): Promise<{ result: T; sql: SqlCapture }> {
  const queries: string[] = [];
  const orig = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql: string) {
    queries.push(sql.replace(/\s+/g, ' ').trim());
    return orig.call(this, sql);
  };
  try {
    const result = await fn();
    return {
      result,
      sql: {
        total: queries.length,
        queries,
        count: (re) => queries.filter((q) => re.test(q)).length,
      },
    };
  } finally {
    DatabaseSync.prototype.prepare = orig;
  }
}

function seedBase(t: TestContext, extraMachineCount = 11) {
  const f = fixture(t);
  const machinesMap: Record<string, ReturnType<typeof testMachine>> = {
    [f.login.machine.id]: f.login.machine,
  };
  for (let i = 1; i <= extraMachineCount; i += 1) {
    const m = testMachine(`m-fleet-${i}`);
    machinesMap[m.id] = m;
  }
  memoryMachines(machinesMap, f.ledger);
  memoryLogins({ [f.login.login.id]: f.login.login }, f.ledger);
  const dbPath = join(f.dir, 'ledger.db');
  return { f, dbPath };
}

function insertDesktopClient(
  dbPath: string,
  args: {
    installId: string;
    name: string;
    platform?: string;
    executionOptIn: 0 | 1;
    machineUid: string | null;
    nodeId: string | null;
    revokedAt?: string | null;
  },
) {
  using raw = new DatabaseSync(dbPath);
  raw.prepare(
    `INSERT INTO desktop_client (install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id, revoked_at)
     VALUES (?, 'local', ?, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, ?, ?)`,
  ).run(
    args.installId,
    args.installId + args.installId,
    args.name,
    args.platform ?? 'linux',
    args.executionOptIn,
    args.machineUid,
    args.nodeId,
    args.revokedAt ?? null,
  );
}

test('Path A: desktop-origin taskPage shares per-request lookup facts, preserves per-input snapshot fields, and reflects live state changes without cross-request cache', async (t) => {
  const { f, dbPath } = seedBase(t, 11);
  const mMain = f.ledger.getMachine(f.login.machine.id)!;
  const mSecond = f.ledger.getMachine('m-fleet-1')!;
  const mOther = f.ledger.getMachine('m-fleet-2')!;

  const installA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const installB = 'b2c3d4e5f60718293a4b5c6d7e8f90a1';
  const installRevoked = 'c3d4e5f60718293a4b5c6d7e8f90a1b2';
  const installConsoleOnly = 'd4e5f60718293a4b5c6d7e8f90a1b2c3';

  insertDesktopClient(dbPath, { installId: installA, name: 'Workstation A', platform: 'linux', executionOptIn: 1, machineUid: mMain.uid, nodeId: mMain.nodeId ?? 'node-main' });
  insertDesktopClient(dbPath, { installId: installB, name: 'Laptop B', platform: 'darwin', executionOptIn: 1, machineUid: mSecond.uid, nodeId: mSecond.nodeId ?? 'node-second' });
  insertDesktopClient(dbPath, { installId: installRevoked, name: 'Revoked Desk', platform: 'win32', executionOptIn: 1, machineUid: mOther.uid, nodeId: mOther.nodeId ?? 'node-other', revokedAt: '2026-01-02T00:00:00.000Z' });
  insertDesktopClient(dbPath, { installId: installConsoleOnly, name: 'Console Only', platform: 'darwin', executionOptIn: 0, machineUid: null, nodeId: null });

  // 1. Same-client 40 inputs with DISTINCT captured_at / channel / device_label / platform / via
  const t40 = f.ledger.createTask({ projectId: f.projectId, title: 'desk-40', goal: 'g' }, USER).id;
  f.ledger.queueTask(t40, USER);
  const inputIds40: string[] = [];
  for (let i = 0; i < 40; i += 1) {
    inputIds40.push(f.ledger.addInput(t40, `desk-input-${i}`, USER));
  }
  {
    using raw = new DatabaseSync(dbPath);
    const stmt = raw.prepare('UPDATE input SET origin_json = ? WHERE id = ?');
    for (let i = 0; i < 40; i += 1) {
      stmt.run(JSON.stringify({
        kind: 'desktop',
        channel: i % 2 === 0 ? 'console' : 'desktop_quick',
        install_id: installA,
        machine_uid: mMain.uid,
        device_label: `Label-${i}`,
        platform: i % 3 === 0 ? 'linux' : (i % 3 === 1 ? 'darwin' : 'win32'),
        captured_at: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`,
        ...(i % 5 === 0 ? { via: 'router' } : {}),
      }), inputIds40[i]!);
    }
  }

  let connectedMachines = new Set<string>([mMain.id]);
  const views = createTaskViews({
    ledger: f.ledger,
    session: { status: () => ({ projects: [] }) },
    settings: { get: (k) => inForce({}, k) },
    logins: { get: (id) => (id === f.login.login.id ? f.login.login : undefined) },
    machines: { get: f.ledger.getMachine },
    isMachineConnected: (id) => connectedMachines.has(id),
    lostGraceMs: () => 60_000,
    releaseView: () => ({}),
    restingUntil,
  });

  const { result: page40, sql: sql40 } = captureSql(() => views.taskPage(t40) as { inputs: Array<Record<string, unknown>> });
  assert.equal(page40.inputs.length, 40);
  // Path A SQL assertions: per-request fact sharing must NOT execute 40x lookups.
  assert.equal(sql40.count(/FROM desktop_client/i), 1, 'must query desktop_client once per distinct install_id');
  assert.equal(sql40.count(/FROM machine LEFT JOIN machine_invite/i), 1, 'must query machine list at most once per request');
  assert.equal(sql40.count(/SELECT machines_json FROM project/i), 1, 'must query project machine range at most once per request');
  // Path E SQL assertions: all origin_json non-null -> zero input re-scan and zero legacy change fallback.
  assert.equal(sql40.count(/SELECT id, origin_json FROM input/i), 0, 'must not re-scan input for origin_json');
  assert.equal(sql40.count(/json_extract\(detail_json, '\$\.sender_origin'\)/i), 0, 'must not scan change when all origin_json present');

  // Verify every single input preserved its OWN snapshot fields (forbidding caching ResolvedMessageOrigin by originSignature).
  for (let i = 0; i < 40; i += 1) {
    const inp = page40.inputs[i]!;
    assert.equal('origin_json' in inp, false, 'must strip internal origin_json');
    assert.equal('worker_model_json' in inp, false, 'must strip internal worker_model_json');
    const origin = inp.sender_origin as Record<string, unknown>;
    assert.equal(origin.kind, 'desktop');
    assert.equal(origin.state, 'ready');
    assert.equal(origin.can_execute_here, true);
    assert.equal(origin.machine_id, mMain.id);
    assert.equal(origin.machine_uid, mMain.uid);
    assert.equal(origin.channel, i % 2 === 0 ? 'console' : 'desktop_quick');
    assert.equal(origin.device_label, `Label-${i}`);
    assert.equal(origin.platform, i % 3 === 0 ? 'linux' : (i % 3 === 1 ? 'darwin' : 'win32'));
    assert.equal(origin.captured_at, `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z`);
    assert.equal(origin.via, i % 5 === 0 ? 'router' : undefined);
  }

  // 2. Live state changes between requests: disconnect -> unauthorized_project -> revoked (independent CLI intact)
  connectedMachines = new Set<string>();
  const pageOffline = views.taskPage(t40) as { inputs: Array<{ sender_origin: { state: string; can_execute_here: boolean } }> };
  assert.equal(pageOffline.inputs[0]!.sender_origin.state, 'offline');
  assert.equal(pageOffline.inputs[0]!.sender_origin.can_execute_here, false);

  connectedMachines = new Set<string>([mMain.id]);
  f.ledger.setProjectMachines(f.projectId, [mSecond.uid], USER);
  const pageUnauth = views.taskPage(t40) as { inputs: Array<{ sender_origin: { state: string; can_execute_here: boolean; machine_id: string | null } }> };
  assert.equal(pageUnauth.inputs[0]!.sender_origin.state, 'unauthorized_project');
  assert.equal(pageUnauth.inputs[0]!.sender_origin.can_execute_here, false);
  assert.equal(pageUnauth.inputs[0]!.sender_origin.machine_id, mMain.id);

  // Cross-project check: a second project still allowing mMain resolves as ready immediately
  const proj2 = f.ledger.createProject({ name: 'proj-2', logins: [f.login.login.id] }, USER);
  f.ledger.setProjectMachines(proj2, [mMain.uid], USER);
  const tProj2 = f.ledger.createTask({ projectId: proj2, title: 'p2-desk', goal: 'g' }, USER).id;
  f.ledger.queueTask(tProj2, USER);
  const inP2 = f.ledger.addInput(tProj2, 'p2-in', USER);
  {
    using raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE input SET origin_json = ? WHERE id = ?').run(JSON.stringify({
      kind: 'desktop', channel: 'console', install_id: installA, machine_uid: mMain.uid,
      device_label: 'Workstation A', platform: 'linux', captured_at: '2026-01-02T00:00:00.000Z',
    }), inP2);
  }
  const pageP2 = views.taskPage(tProj2) as { inputs: Array<{ sender_origin: { state: string; can_execute_here: boolean } }> };
  assert.equal(pageP2.inputs[0]!.sender_origin.state, 'ready');
  assert.equal(pageP2.inputs[0]!.sender_origin.can_execute_here, true);

  // Revoke installA -> revoked_or_superseded while independent CLI machine stays authorized in proj2
  f.ledger.setProjectMachines(f.projectId, [], USER);
  {
    using raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE desktop_client SET revoked_at = '2026-01-03T00:00:00.000Z' WHERE install_id = ?").run(installA);
  }
  const pageRevoked = views.taskPage(t40) as { inputs: Array<{ sender_origin: { state: string; can_execute_here: boolean } }> };
  assert.equal(pageRevoked.inputs[0]!.sender_origin.state, 'revoked_or_superseded');
  assert.equal(pageRevoked.inputs[0]!.sender_origin.can_execute_here, false);
  assert.equal(f.ledger.machineAllowedInRange(f.ledger.machineRange({ project_id: proj2 }), mMain), true, 'independent CLI machine authorization must stay intact after desktop revoke');

  // 3. Mixed devices + mismatched UID (same-name replacement) + browser + malformed + legacy null fallback
  const tMix = f.ledger.createTask({ projectId: f.projectId, title: 'mixed-origins', goal: 'g' }, USER).id;
  f.ledger.queueTask(tMix, USER);
  const mixIds = Array.from({ length: 8 }, (_, i) => f.ledger.addInput(tMix, `mix-${i}`, USER));
  {
    using raw = new DatabaseSync(dbPath);
    const upd = raw.prepare('UPDATE input SET origin_json = ? WHERE id = ?');
    // 0: installB (offline, mSecond not connected)
    upd.run(JSON.stringify({ kind: 'desktop', channel: 'console', install_id: installB, machine_uid: mSecond.uid, device_label: 'Laptop B', platform: 'darwin', captured_at: '2026-01-01T01:00:00.000Z' }), mixIds[0]!);
    // 1: installB with stale/mismatched machine_uid (simulates same-name replaced machine)
    upd.run(JSON.stringify({ kind: 'desktop', channel: 'console', install_id: installB, machine_uid: '01STALEMACHINEUID000000000', device_label: 'Laptop B', platform: 'darwin', captured_at: '2026-01-01T01:01:00.000Z' }), mixIds[1]!);
    // 2: revoked client
    upd.run(JSON.stringify({ kind: 'desktop', channel: 'console', install_id: installRevoked, machine_uid: mOther.uid, device_label: 'Revoked Desk', platform: 'win32', captured_at: '2026-01-01T01:02:00.000Z' }), mixIds[2]!);
    // 3: console_only client
    upd.run(JSON.stringify({ kind: 'desktop', channel: 'console', install_id: installConsoleOnly, machine_uid: null, device_label: 'Console Only', platform: 'darwin', captured_at: '2026-01-01T01:03:00.000Z' }), mixIds[3]!);
    // 4: browser origin
    upd.run(JSON.stringify({ kind: 'browser', channel: 'console', captured_at: '2026-01-01T01:04:00.000Z' }), mixIds[4]!);
    // 5: malformed JSON -> must resolve as no sender_origin (must NOT guess or leak)
    upd.run('{broken-json', mixIds[5]!);
    // 6: NULL origin_json with TWO legacy change rows (must pick earliest seq ASC)
    upd.run(null, mixIds[6]!);
    raw.prepare(
      `INSERT INTO change (id, created_at, at, actor, task_id, action, detail_json) VALUES (?, ?, ?, 'console', ?, 'input.add', ?)`,
    ).run('chg-legacy-1', '2026-01-01T01:06:00.000Z', '2026-01-01T01:06:00.000Z', tMix, JSON.stringify({
      input_id: mixIds[6],
      sender_origin: { kind: 'im', channel: 'wecom', captured_at: '2026-01-01T01:06:00.000Z' },
    }));
    raw.prepare(
      `INSERT INTO change (id, created_at, at, actor, task_id, action, detail_json) VALUES (?, ?, ?, 'console', ?, 'task.continue', ?)`,
    ).run('chg-legacy-2', '2026-01-01T01:07:00.000Z', '2026-01-01T01:07:00.000Z', tMix, JSON.stringify({
      input_id: mixIds[6],
      sender_origin: { kind: 'browser', channel: 'console', captured_at: '2026-01-01T01:07:00.000Z' },
    }));
    // 7: NULL origin_json with NO change fallback -> undefined sender_origin
    upd.run(null, mixIds[7]!);
  }

  const { result: pageMix, sql: sqlMix } = captureSql(() => views.taskPage(tMix) as { inputs: Array<{ sender_origin?: Record<string, unknown> }> });
  assert.equal(sqlMix.count(/SELECT id, origin_json FROM input/i), 0, 'must not re-scan input table when InputRows already loaded');
  assert.equal(sqlMix.count(/FROM machine LEFT JOIN machine_invite/i), 1, 'mixed desktop inputs must share single machine scan');
  assert.equal(sqlMix.count(/json_extract\(detail_json, '\$\.sender_origin'\)/i), 1, 'must fall back to change once when null origin_json exists');

  assert.equal(pageMix.inputs[0]!.sender_origin?.state, 'offline');
  assert.equal(pageMix.inputs[1]!.sender_origin?.state, 'revoked_or_superseded');
  assert.equal(pageMix.inputs[2]!.sender_origin?.state, 'revoked_or_superseded');
  assert.equal(pageMix.inputs[3]!.sender_origin?.state, 'console_only');
  assert.equal(pageMix.inputs[4]!.sender_origin?.kind, 'browser');
  assert.equal(pageMix.inputs[4]!.sender_origin?.state, 'unidentified_client');
  assert.equal(pageMix.inputs[5]!.sender_origin, undefined, 'malformed origin_json must stay undefined');
  assert.equal(pageMix.inputs[6]!.sender_origin?.kind, 'im', 'legacy change fallback must keep earliest seq ASC entry');
  assert.equal(pageMix.inputs[6]!.sender_origin?.channel, 'wecom');
  assert.equal(pageMix.inputs[7]!.sender_origin, undefined, 'missing origin must stay undefined');
});

test('Path B: task list and held taskPage batch held-classification facts without full change scans and match classifyHeldTask across all hold categories', async (t) => {
  const { f } = seedBase(t, 2);
  const mMain = f.ledger.getMachine(f.login.machine.id)!;

  // Create a heavy held task with 20 ended runs + saved reports
  const tHeavyHeld = f.ledger.createTask({ projectId: f.projectId, title: 'heavy-held', goal: 'g' }, USER).id;
  for (let i = 0; i < 20; i += 1) {
    const cur = f.ledger.getTask(tHeavyHeld);
    if (cur.state === 'draft') f.ledger.queueTask(tHeavyHeld, USER);
    else f.ledger.continueTask(tHeavyHeld, `round-${i}`, undefined, USER);
    const taskNow = f.ledger.getTask(tHeavyHeld);
    const run = f.ledger.createRun(tHeavyHeld, {
      login: f.login.login,
      machine: mMain,
      expectedRevision: taskNow.revision,
      snapshot: { brief: 'b'.repeat(1024), executor: 'claude', tier: 'standard', timeout_ms: 60_000 },
      placedBy: 'order',
    }, { actor: 'dispatcher' });
    f.ledger.markRunRunning(run.id);
    f.ledger.settleRun(run.id, 0, {
      status: 'done',
      summary: `done-${i}`,
      artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
    }, { sessionRef: `s-${i}`, finalReply: 'R'.repeat(4096) });
  }
  f.ledger.continueTask(tHeavyHeld, 'before-hold', undefined, USER);
  f.ledger.holdTask(tHeavyHeld, '命令启动失败：找不到 claude', { actor: 'dispatcher' });

  // Cover every hold category:
  // 1) owner_paused ('主人暂停')
  const tOwnerPaused = f.ledger.createTask({ projectId: f.projectId, title: 'owner-paused', goal: 'g' }, USER).id;
  f.ledger.queueTask(tOwnerPaused, USER);
  f.ledger.holdTask(tOwnerPaused, '主人暂停', { actor: 'console' });

  // 2) needs_owner_approval via OWNER_CONFIRM_HOLD_RE
  const tOwnerConfirm = f.ledger.createTask({ projectId: f.projectId, title: 'owner-confirm', goal: 'g' }, USER).id;
  f.ledger.queueTask(tOwnerConfirm, USER);
  f.ledger.holdTask(tOwnerConfirm, '目标、范围、验收或代码来源已变更，请确认后继续', { actor: 'dispatcher' });

  // 3) needs_owner_approval via open approval card
  const tOpenApproval = f.ledger.createTask({ projectId: f.projectId, title: 'open-approval', goal: 'g' }, USER).id;
  f.ledger.queueTask(tOpenApproval, USER);
  f.ledger.openApproval(tOpenApproval, [{ question: 'Proceed?', options: ['yes', 'no'] }], { actor: 'router' });
  f.ledger.holdTask(tOpenApproval, '等待审批', { actor: 'dispatcher' });

  // 4) auto_recovering via valid repairStore.register pending recovery
  const tRecovering = f.ledger.createTask({ projectId: f.projectId, title: 'auto-recovering', goal: 'g' }, USER).id;
  f.ledger.queueTask(tRecovering, USER);
  f.ledger.holdTask(tRecovering, '未检测到 claude 命令', { actor: 'dispatcher' });
  const recTask = f.ledger.getTask(tRecovering);
  const registered = f.ledger.repairStore.register({
    task_id: tRecovering,
    project_id: f.projectId,
    expected_revision: recTask.revision,
    machine_uid: mMain.uid,
    node_id: mMain.nodeId ?? 'node-m-main',
    executor: 'claude',
    attempt_id: 'attempt-1',
  });
  assert.ok(registered, 'pending recovery intent must register cleanly');

  // 5) consumed recovery epoch (must NOT classify as auto_recovering)
  const tConsumed = f.ledger.createTask({ projectId: f.projectId, title: 'consumed-recovery', goal: 'g' }, USER).id;
  f.ledger.queueTask(tConsumed, USER);
  f.ledger.holdTask(tConsumed, '未检测到 claude 命令', { actor: 'dispatcher' });
  const consTask = f.ledger.getTask(tConsumed);
  const reg2 = f.ledger.repairStore.register({
    task_id: tConsumed,
    project_id: f.projectId,
    expected_revision: consTask.revision,
    machine_uid: mMain.uid,
    node_id: mMain.nodeId ?? 'node-m-main',
    executor: 'claude',
    attempt_id: 'attempt-2',
  });
  assert.ok(reg2);
  // Advance recovery_consumed_epoch past blocked_epoch to simulate consumed intent
  {
    using raw = new DatabaseSync(join(f.dir, 'ledger.db'));
    raw.prepare('UPDATE task SET recovery_consumed_epoch = ? WHERE id = ?').run(reg2.blocked_epoch, tConsumed);
  }

  // Add 16 more held tasks to reach 22 held tasks total
  const extraHeldIds: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    const id = f.ledger.createTask({ projectId: f.projectId, title: `held-extra-${i}`, goal: 'g' }, USER).id;
    f.ledger.queueTask(id, USER);
    f.ledger.holdTask(id, '技术阻塞', { actor: 'dispatcher' });
    extraHeldIds.push(id);
  }

  const app = await consoleApp(t, { f });

  // Check GET /api/tasks?limit=200 SQL count and parity
  const { result: listRes, sql: listSql } = await captureSqlAsync(async () => {
    const res = await app.get('/api/tasks?limit=200');
    assert.equal(res.status, 200);
    return (await res.json()) as { tasks: Array<{ id: string; hold_kind?: string; attention_owner: string }> };
  });
  assert.equal(listSql.count(/SELECT seq, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id FROM change WHERE task_id = \?/i), 0, 'listTasks must not run per-task full listChanges');
  assert.equal(listSql.count(/SELECT \* FROM approval WHERE task_id = \?/i), 0, 'listTasks must not run per-task listApprovals');
  assert.equal(listSql.count(/SELECT project_id,recovery_json,revision,recovery_consumed_epoch FROM task WHERE id=\?/i), 0, 'listTasks must not run per-task repairStore.pending');

  const byId = new Map(listRes.tasks.map((row) => [row.id, row]));
  for (const id of [tHeavyHeld, tOwnerPaused, tOwnerConfirm, tOpenApproval, tRecovering, tConsumed, extraHeldIds[0]!]) {
    const expected = classifyHeldTask(f.ledger, f.ledger.getTask(id));
    const expectedHoldKind = expected === 'none' ? 'technical_blocked' : expected;
    assert.equal(byId.get(id)?.hold_kind, expectedHoldKind, `listTasks hold_kind mismatch for ${id}`);
  }
  assert.equal(byId.get(tOwnerPaused)?.hold_kind, 'owner_paused');
  assert.equal(byId.get(tOwnerConfirm)?.hold_kind, 'needs_owner_approval');
  assert.equal(byId.get(tOpenApproval)?.hold_kind, 'needs_owner_approval');
  assert.equal(byId.get(tRecovering)?.hold_kind, 'env_waiting');
  assert.equal(byId.get(tConsumed)?.hold_kind, 'technical_blocked');

  // Check GET /api/tasks/:id on heavy held task: only the route's own `changes` payload query (1),
  // zero extra full `listChanges` from `classifyHeldTask` (was 3 on baseline).
  const { result: detailRes, sql: detailSql } = await captureSqlAsync(async () => {
    const res = await app.get(`/api/tasks/${tHeavyHeld}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { task: { hold_kind?: string }; work: { hold_kind?: string } };
  });
  assert.equal(detailSql.count(/SELECT seq, at, actor, message_id, task_id, run_id, action, detail_json, tool_call_id FROM change WHERE task_id = \?/i), 1, 'held GET /api/tasks/:id must not add extra full listChanges beyond the changes payload');
  assert.equal(detailSql.count(/SELECT \* FROM approval WHERE task_id = \?/i), 1, 'held taskPage should only call listApprovals once for page approvals');
  assert.equal(detailRes.task.hold_kind, byId.get(tHeavyHeld)?.hold_kind);
  assert.equal(detailRes.work.hold_kind, byId.get(tHeavyHeld)?.hold_kind);

  // Large IN-clause chunking test (>250 held task IDs)
  const manyIds: string[] = [];
  for (let i = 0; i < 235; i += 1) {
    const id = f.ledger.createTask({ projectId: f.projectId, title: `chunk-held-${i}`, goal: 'g' }, USER).id;
    f.ledger.queueTask(id, USER);
    f.ledger.holdTask(id, i === 234 ? '主人暂停' : '批次测试', { actor: i === 234 ? 'console' : 'dispatcher' });
    manyIds.push(id);
  }
  const allHeldIds = [tHeavyHeld, tOwnerPaused, tRecovering, ...manyIds];
  assert.ok(allHeldIds.length > 230);
  const facts = f.ledger.repairStore.heldClassificationFacts(allHeldIds);
  assert.equal(facts.size, allHeldIds.length);
  assert.equal(facts.get(tOwnerPaused)?.holdActor, 'console');
  assert.equal(facts.get(tRecovering)?.hasPendingAutoRecovery, true);
  assert.equal(facts.get(manyIds[234]!)?.holdActor, 'console');
});

test('Paths C & D: taskPage reuses already-fetched task & input rows with zero redundant input scans or per-approval model queries and exact worker-model parity', async (t) => {
  const { f } = seedBase(t, 1);
  const mMain = f.ledger.getMachine(f.login.machine.id)!;

  const taskId = f.ledger.createTask({ projectId: f.projectId, title: 'multi-input-approvals', goal: 'g' }, USER).id;
  f.ledger.queueTask(taskId, USER);
  f.ledger.addInput(taskId, 'attached-0', USER);

  // Run one round so we have both attached and queued inputs
  const tNow = f.ledger.getTask(taskId);
  const run = f.ledger.createRun(taskId, {
    login: f.login.login,
    machine: mMain,
    expectedRevision: tNow.revision,
    snapshot: { brief: 'b', executor: 'claude', tier: 'standard', timeout_ms: 60_000 },
    placedBy: 'order',
  }, { actor: 'dispatcher' });
  f.ledger.markRunRunning(run.id);
  f.ledger.settleRun(run.id, 0, { status: 'done', summary: 'ok', artifacts: [] }, { sessionRef: 's1' });

  // Queue inputs with mixed frozen models + bump CAS version
  f.ledger.setWorkerModel(taskId, { executor: 'claude', model: 'model-A', effort: 'high' }, USER);
  f.ledger.continueTask(taskId, 'queued-model-A-1', undefined, USER);
  f.ledger.addInput(taskId, 'queued-model-A-2', USER);
  f.ledger.setWorkerModel(taskId, { executor: 'claude', model: 'model-B', effort: 'medium' }, USER);
  f.ledger.addInput(taskId, 'queued-model-B-3', USER);
  f.ledger.setWorkerModel(taskId, null, USER);
  f.ledger.addInput(taskId, 'queued-default-4', USER);

  // Create 15 answered approvals
  for (let i = 0; i < 15; i += 1) {
    const apId = f.ledger.openApproval(taskId, [{ question: `Q${i}?`, options: ['yes', 'no'] }], { actor: 'router' });
    f.ledger.answerApproval(apId, ['yes'], 'router', 'router');
  }

  // Stamp non-null browser origin on all inputs so Path E legacy change scan is also 0
  {
    using raw = new DatabaseSync(join(f.dir, 'ledger.db'));
    raw.prepare('UPDATE input SET origin_json = ? WHERE task_id = ?').run(
      JSON.stringify({ kind: 'browser', channel: 'console', captured_at: '2026-01-01T00:00:00.000Z' }),
      taskId,
    );
  }

  const expectedModel = f.ledger.workerModel(taskId);
  const expectedVersion = f.ledger.workerModelVersion(taskId);
  const expectedPending = f.ledger.workerPendingRound(taskId);
  const expectedMeta = f.ledger.queuedInputMeta(taskId);

  const app = await consoleApp(t, { f });
  const { result: page, sql } = await captureSqlAsync(async () => {
    const res = await app.get(`/api/tasks/${taskId}`);
    assert.equal(res.status, 200);
    return (await res.json()) as {
      worker_model: unknown;
      worker_model_version: number;
      queued_round: unknown;
      inputs: Array<{ id: string; state: string; worker_model?: unknown; kind?: string }>;
      approvals: Array<{ id: string; task_model_version: number }>;
    };
  });

  // SQL assertions for Paths C & D:
  assert.equal(sql.count(/FROM input WHERE task_id = \?/i), 1, 'must scan input table exactly once (listInputs only)');
  assert.equal(sql.count(/SELECT model_selection_json, model_selection_version FROM task/i), 0, 'must not re-query task model columns');
  assert.equal(sql.count(/SELECT pending_round_json FROM task/i), 0, 'must not re-query task pending_round_json');

  // Exact semantic parity assertions:
  assert.deepEqual(page.worker_model, expectedModel);
  assert.equal(page.worker_model_version, expectedVersion);
  assert.deepEqual(page.queued_round, expectedPending);
  assert.equal(page.approvals.length, 15);
  for (const ap of page.approvals) {
    assert.equal(ap.task_model_version, expectedVersion);
  }
  const queuedInPage = page.inputs.filter((inp) => inp.state === 'queued');
  assert.equal(queuedInPage.length, expectedMeta.size);
  for (const inp of queuedInPage) {
    const exp = expectedMeta.get(inp.id);
    assert.ok(exp);
    assert.deepEqual(inp.worker_model, exp.worker_model);
    assert.equal(inp.kind, exp.kind);
  }

  // Verify CAS expectedModelVersion guard remains enforced on write
  assert.throws(
    () => f.ledger.setWorkerModel(taskId, { executor: 'claude', model: 'model-C', effort: 'high' }, USER, { expectedModelVersion: expectedVersion - 1 }),
    (err: unknown) => err instanceof Error && err.name === 'ModelConflict',
  );
});

test('Paths C & D parity: approval anchor, override anchor, and unattached strict pending_round match workerPendingRound with zero extra SQL', async (t) => {
  const { f } = seedBase(t, 1);
  const app = await consoleApp(t, { f });

  // 1) Strict pending round on queueTask with explicit model selection (zero queued inputs)
  const tStrict = f.ledger.createTask({ projectId: f.projectId, title: 'strict-pending', goal: 'g' }, USER).id;
  f.ledger.queueTask(tStrict, USER, { modelSelection: { executor: 'claude', model: 'model-A', effort: 'high' } });
  const expStrict = f.ledger.workerPendingRound(tStrict);
  assert.equal(expStrict.locked, true);
  assert.equal(expStrict.source, 'queue');
  const { result: pageStrict, sql: sqlStrict } = await captureSqlAsync(async () => {
    const res = await app.get(`/api/tasks/${tStrict}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { queued_round: unknown; worker_model: unknown; worker_model_version: number };
  });
  assert.equal(sqlStrict.count(/SELECT pending_round_json FROM task/i), 0);
  assert.equal(sqlStrict.count(/SELECT model_selection_json, model_selection_version FROM task/i), 0);
  assert.deepEqual(pageStrict.queued_round, expStrict);
  assert.deepEqual(pageStrict.worker_model, f.ledger.workerModel(tStrict));
  assert.equal(pageStrict.worker_model_version, f.ledger.workerModelVersion(tStrict));

  // 2) Approval anchor queued behind an earlier different-model followup
  const tAnchor = f.ledger.createTask({ projectId: f.projectId, title: 'approval-anchor', goal: 'g' }, USER).id;
  f.ledger.queueTask(tAnchor, USER);
  f.ledger.setWorkerModel(tAnchor, { executor: 'claude', model: 'model-A', effort: 'high' }, USER);
  f.ledger.addInput(tAnchor, 'followup-A', USER);
  const apId = f.ledger.openApproval(tAnchor, [{ question: 'Approve?', options: ['yes'] }], { actor: 'router' });
  f.ledger.setWorkerModel(tAnchor, { executor: 'claude', model: 'model-B', effort: 'medium' }, USER);
  f.ledger.answerApproval(apId, ['yes'], 'router', 'router');
  const expAnchor = f.ledger.workerPendingRound(tAnchor);
  assert.equal(expAnchor.source, 'approval');
  const { result: pageAnchor, sql: sqlAnchor } = await captureSqlAsync(async () => {
    const res = await app.get(`/api/tasks/${tAnchor}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { queued_round: unknown; inputs: Array<{ id: string; state: string; kind?: string; worker_model?: unknown }> };
  });
  assert.equal(sqlAnchor.count(/FROM input WHERE task_id = \?/i), 1);
  assert.equal(sqlAnchor.count(/SELECT model_selection_json, model_selection_version FROM task/i), 0);
  assert.deepEqual(pageAnchor.queued_round, expAnchor);
  const expMeta = f.ledger.queuedInputMeta(tAnchor);
  for (const inp of pageAnchor.inputs.filter((x) => x.state === 'queued')) {
    assert.deepEqual(inp.worker_model, expMeta.get(inp.id)?.worker_model);
    assert.equal(inp.kind, expMeta.get(inp.id)?.kind);
  }

  // 3) Override anchor queued behind an earlier different-model followup
  const tOverride = f.ledger.createTask({ projectId: f.projectId, title: 'override-anchor', goal: 'g' }, USER).id;
  f.ledger.queueTask(tOverride, USER);
  f.ledger.setWorkerModel(tOverride, { executor: 'claude', model: 'model-A', effort: 'high' }, USER);
  f.ledger.addInput(tOverride, 'followup-first', USER);
  const ap2 = f.ledger.openApproval(tOverride, [{ question: 'Q?', options: ['yes', 'no'] }], { actor: 'router' });
  f.ledger.answerApproval(ap2, ['yes'], 'router', 'router');
  // Convert the second input to an override with model-B to verify override-anchor parity
  {
    using raw = new DatabaseSync(join(f.dir, 'ledger.db'));
    raw.prepare(`UPDATE input SET kind = 'override', worker_model_json = ? WHERE task_id = ? AND kind = 'approval'`).run(
      JSON.stringify({ executor: 'claude', model: 'model-B', effort: 'medium' }),
      tOverride,
    );
  }
  const expOverride = f.ledger.workerPendingRound(tOverride);
  assert.equal(expOverride.source, 'input');
  assert.deepEqual(expOverride.selection, { executor: 'claude', model: 'model-B', effort: 'medium' });
  const { result: pageOverride, sql: sqlOverride } = await captureSqlAsync(async () => {
    const res = await app.get(`/api/tasks/${tOverride}`);
    assert.equal(res.status, 200);
    return (await res.json()) as { queued_round: unknown };
  });
  assert.equal(sqlOverride.count(/FROM input WHERE task_id = \?/i), 1);
  assert.deepEqual(pageOverride.queued_round, expOverride);
});
