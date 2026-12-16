// Prevents regressions in task-detail historical run projection batching (`service/http-task-views.ts`):
//   1. `taskPage` batches placements, reports, models, and per-request login lookups with zero per-run
//      `placementOf`/`runReport` queries across 0/1/30/100/450 (>SQL_IN_CHUNK=400) runs.
//   2. Full historical `runs[]` strictly preserves snapshot-derived `executor`, `worker_receipt`
//      (requested/confirmed model & source), `resume_command`, `placed_by`, `receipt`, `error`,
//      `report_files` (intermittent/saved/truncated/unavailable/same-name/invalid), original order,
//      and hides internal narrow columns (`snapshot_json`, `role_id`, `role_name`, `tier`).
//   3. Missing/disabled/mutated logins never overwrite historical `runs[].executor`, and child summary
//      `children[].latest_run` keeps its narrower `runMetaView` contract without `worker_receipt`/`resume_command`.
//   4. Corrupted report records, concurrent run additions, login changes, and HTTP session revocation
//      behave without cross-request stale state.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Login } from '../runner/snapshot.ts';
import { createTaskViews } from '../service/http-task-views.ts';
import { restingUntil } from '../service/ledger.ts';
import { inForce } from '../service/settings.ts';
import { FINAL_MESSAGE_REF } from '../shared/report.ts';
import type { PlacedBy } from '../shared/tasks.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, codexTier, fixture, memoryLogins, USER } from './helpers.ts';

function seedEndedRun(
  f: ReturnType<typeof fixture>,
  taskId: string,
  opts: {
    index: number;
    login?: Login;
    snapshot?: Record<string, unknown>;
    placedBy?: PlacedBy;
    receipt?: Record<string, unknown> | null;
    exitCode?: number;
    kind?: 'quota' | 'network' | 'lost';
    quota?: { message: string; resetsAt?: string };
    reason?: string;
    sessionRef?: string | null;
    finalReply?: string;
    reportedModel?: string;
  },
) {
  const { ledger } = f;
  const login = opts.login ?? f.login.login;
  const current = ledger.getTask(taskId);
  if (current.state === 'draft') {
    ledger.queueTask(taskId, USER);
  } else if (current.state === 'ready' || current.state === 'done' || current.state === 'held' || current.state === 'waiting_person') {
    ledger.continueTask(taskId, `round ${opts.index}`, undefined, USER);
  }
  const queued = ledger.getTask(taskId);
  const run = ledger.createRun(
    taskId,
    {
      login,
      machine: f.login.machine,
      expectedRevision: queued.revision,
      snapshot: {
        brief: `brief-${opts.index}`,
        executor: login.executor,
        tier: 'standard',
        timeout_ms: 60_000,
        ...opts.snapshot,
      },
      placedBy: opts.placedBy ?? 'order',
    },
    { actor: 'dispatcher' },
  );
  ledger.markRunRunning(run.id);
  const usage = opts.reportedModel
    ? [{ model: opts.reportedModel, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }]
    : undefined;
  if (opts.kind === 'quota') {
    ledger.settleRun(run.id, 1, null, {
      kind: 'quota',
      quota: opts.quota ?? { message: '429 rate limit', resetsAt: '2026-01-02T00:00:00Z' },
      reason: opts.reason ?? '429 rate limit',
      sessionRef: opts.sessionRef ?? undefined,
    });
  } else if (opts.kind === 'network') {
    ledger.settleRun(run.id, opts.exitCode ?? 1, null, {
      kind: 'network',
      reason: opts.reason ?? `net-err-${opts.index}`,
      sessionRef: opts.sessionRef ?? undefined,
    });
  } else {
    ledger.settleRun(
      run.id,
      opts.exitCode ?? 0,
      (opts.receipt ?? { status: 'done', summary: `done-${opts.index}`, artifacts: [] }) as never,
      {
        sessionRef: opts.sessionRef === null ? undefined : (opts.sessionRef ?? `sess-${opts.index}`),
        ...(opts.finalReply !== undefined ? { finalReply: opts.finalReply } : {}),
        ...(usage ? { usage } : {}),
      },
    );
  }
  return ledger.getRun(run.id);
}

test('task history joins only frozen instructions and executor preferences in effect at each run.create', async (t) => {
  const f = fixture(t);
  const { get } = await consoleApp(t, { f });
  const task = f.ledger.createTask({ projectId: f.projectId, title: '历史', prefer: { executor: 'codex' }, goal: '原目标', acceptance: '原验收' }, USER);
  const first = seedEndedRun(f, task.id, { index: 1, snapshot: {
    brief: '# 标题\n\n## 目标\n\n原目标\n\n## 验收标准\n\n原验收\n\n## 范围\n\n内部材料',
    project_files: [{ name: '原图.png', text: '附件正文', path: 'private/path' }],
  } });
  f.ledger.updateTask(task.id, { goal: '新目标', acceptance: '新验收', prefer: { executor: 'dsh' } }, USER);
  const second = seedEndedRun(f, task.id, { index: 2, snapshot: { brief: '## 目标\n\n新目标' } });
  f.ledger.updateTask(task.id, { prefer: { executor: null } }, USER);
  const res = await get('/api/tasks/' + task.id);
  assert.equal(res.status, 200);
  const { runs } = await res.json() as { runs: { instruction: import('../shared/round-instruction.ts').RoundInstruction; prefer_executor?: string; placed_by: string }[] };
  assert.deepEqual(runs[0]!.instruction, { goal: '原目标', acceptance: '原验收', inputs: [], files: ['原图.png'] });
  assert.equal(runs[0]!.prefer_executor, 'codex');
  assert.equal(runs[0]!.placed_by, 'order');
  assert.equal(runs[1]!.prefer_executor, 'dsh');
  assert.equal(runs[1]!.instruction.goal, '新目标');
  assert.equal(runs[1]!.instruction.acceptance, null);
  assert.deepEqual(runs[1]!.instruction.inputs.map(i => i.text), ['round 2']);
  assert.doesNotMatch(JSON.stringify(runs), /附件正文|private\/path|内部材料/);
  for (const run of [first, second]) assert.equal(f.ledger.getRun(run.id).snapshot_json, run.snapshot_json);
});

test('taskPage batches placements and reports across 0, 1, 30, 100, and 450 (>SQL_IN_CHUNK) runs with zero per-run lookups', (t) => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const { ledger } = f;
  const logins = memoryLogins({ [f.login.login.id]: f.login.login }, ledger);
  const views = createTaskViews({
    ledger,
    session: { status: () => ({ projects: [] }) },
    settings: { get: (key) => inForce({}, key) },
    logins,
    machines: { get: ledger.getMachine },
    lostGraceMs: () => 60_000,
    releaseView: () => ({}),
    restingUntil,
  });

  const seeded = new Map<number, { taskId: string; runIds: string[] }>();
  for (const count of [0, 1, 30, 100, 450]) {
    const task = f.newTask();
    const runIds: string[] = [];
    for (let i = 0; i < count; i += 1) {
      clock += 600_000;
      const hasReport = i % 3 === 0;
      const run = seedEndedRun(f, task.id, {
        index: i,
        placedBy: i % 2 === 0 ? 'order' : 'pinned',
        snapshot: { worker_model: { model: 'claude-sonnet-4-5', effort: i % 2 === 0 ? 'medium' : 'high' } },
        receipt: {
          status: 'done',
          summary: `summary-${i}`,
          artifacts: hasReport
            ? [{ kind: 'report', ref: FINAL_MESSAGE_REF }, { kind: 'report', ref: 'report.md' }]
            : [{ kind: 'report', ref: 'report.md' }],
        },
        finalReply: hasReport ? `final report #${i}` : undefined,
      });
      runIds.push(run.id);
    }
    seeded.set(count, { taskId: task.id, runIds });
  }

  let placementOfCalls = 0;
  let placementsOfCalls = 0;
  let runReportCalls = 0;
  let reportsOfRunsCalls = 0;
  const origPlacementOf = ledger.placementOf;
  const origPlacementsOf = ledger.placementsOf;
  const origRunReport = ledger.runReport;
  const origReportsOfRuns = ledger.reportsOfRuns;
  ledger.placementOf = ((...args: Parameters<typeof origPlacementOf>) => {
    placementOfCalls += 1;
    return origPlacementOf(...args);
  }) as typeof origPlacementOf;
  ledger.placementsOf = ((...args: Parameters<typeof origPlacementsOf>) => {
    placementsOfCalls += 1;
    return origPlacementsOf(...args);
  }) as typeof origPlacementsOf;
  ledger.runReport = ((...args: Parameters<typeof origRunReport>) => {
    runReportCalls += 1;
    return origRunReport(...args);
  }) as typeof origRunReport;
  ledger.reportsOfRuns = ((...args: Parameters<typeof origReportsOfRuns>) => {
    reportsOfRunsCalls += 1;
    return origReportsOfRuns(...args);
  }) as typeof origReportsOfRuns;

  for (const [count, { taskId, runIds }] of seeded) {
    placementOfCalls = 0;
    placementsOfCalls = 0;
    runReportCalls = 0;
    reportsOfRunsCalls = 0;
    let placementBatchSql = 0;
    let placementSingleSql = 0;
    let reportBatchSql = 0;
    const origPrepare = DatabaseSync.prototype.prepare;
    const spy = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
      if (sql.includes("action = 'run.create'") && sql.includes('run_id IN (')) placementBatchSql += 1;
      if (sql.includes("action = 'run.create'") && sql.includes('run_id = ?')) placementSingleSql += 1;
      if (sql.includes('FROM change WHERE action = ? AND run_id IN (')) reportBatchSql += 1;
      return origPrepare.call(this, sql);
    });

    const page = views.taskPage(taskId) as {
      runs: {
        id: string;
        placed_by: string | null;
        executor: string | null;
        report_files: { ref: string; kind?: string; state?: string; name: string }[];
        snapshot_json?: unknown;
        role_id?: unknown;
        role_name?: unknown;
        tier?: unknown;
      }[];
    };
    spy.mock.restore();

    const expectedChunks = Math.ceil(count / 400);
    assert.equal(placementOfCalls, 0, `${count} runs: must never call per-run placementOf`);
    assert.equal(runReportCalls, 0, `${count} runs: must never call per-run runReport`);
    assert.equal(placementsOfCalls, 1, `${count} runs: placementsOf called once`);
    assert.equal(reportsOfRunsCalls, 1, `${count} runs: reportsOfRuns called once`);
    assert.equal(placementSingleSql, 0, `${count} runs: zero per-run placement SQL`);
    assert.equal(placementBatchSql, expectedChunks, `${count} runs: placement batch SQL chunk count`);
    assert.equal(reportBatchSql, expectedChunks, `${count} runs: report batch SQL chunk count`);

    assert.equal(page.runs.length, count);
    assert.deepEqual(page.runs.map((r) => r.id), runIds, `${count} runs: original order preserved`);
    for (let i = 0; i < count; i += 1) {
      const run = page.runs[i]!;
      assert.equal(run.placed_by, i % 2 === 0 ? 'order' : 'pinned');
      assert.equal(run.executor, 'claude');
      assert.equal('snapshot_json' in run, false);
      assert.equal('role_id' in run, false);
      assert.equal('role_name' in run, false);
      assert.equal('tier' in run, false);
      if (i % 3 === 0) {
        assert.equal(run.report_files.length, 2);
        assert.equal(run.report_files[0]!.ref, FINAL_MESSAGE_REF);
        assert.equal(run.report_files[0]!.state, 'saved');
        assert.equal(run.report_files[1]!.name, 'report.md');
      } else {
        assert.equal(run.report_files.length, 1);
        assert.equal(run.report_files[0]!.name, 'report.md');
      }
    }
  }
});

test('taskPage preserves historical snapshot executor, model/effort, resume, intermittent reports, missing/disabled logins, running state, and parent-child contract differences', (t) => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const { ledger, projectId } = f;

  const codexLogin: Login = {
    id: 'login-codex',
    name: 'Codex Original',
    executor: 'codex',
    tiers: { standard: codexTier('/tiers/codex.json') },
  };
  const disabledLogin: Login = {
    id: 'login-disabled',
    name: 'Disabled Claude',
    executor: 'claude',
    tiers: { standard: claudeTier('/tiers/disabled.json') },
  };
  const deletedLogin: Login = {
    id: 'login-deleted',
    name: 'Ephemeral Login',
    executor: 'claude',
    tiers: { standard: claudeTier('/tiers/deleted.json') },
  };
  const loginStore = new Map<string, Login | undefined>([
    [f.login.login.id, f.login.login],
    [codexLogin.id, codexLogin],
    [disabledLogin.id, disabledLogin],
    [deletedLogin.id, deletedLogin],
  ]);
  memoryLogins(
    {
      [f.login.login.id]: f.login.login,
      [codexLogin.id]: codexLogin,
      [disabledLogin.id]: disabledLogin,
      [deletedLogin.id]: deletedLogin,
    },
    ledger,
  );
  ledger.setProjectLogins(projectId, [f.login.login.id, codexLogin.id, disabledLogin.id, deletedLogin.id], USER);

  let loginLookups = 0;
  const countingLogins = {
    get(id: string) {
      loginLookups += 1;
      return loginStore.get(id);
    },
  };

  const parent = f.newTask();

  // Round 0: legacy snapshot (`login.executor` only, no top-level `executor`), reported model + worker_model effort,
  // same-name report files + saved final_message + invalid report ref.
  clock += 600_000;
  const r0 = seedEndedRun(f, parent.id, {
    index: 0,
    login: codexLogin,
    placedBy: 'pinned',
    snapshot: {
      executor: undefined,
      login: { executor: 'codex' },
      worker_model: { model: 'gpt-5.4', effort: 'high' },
    },
    receipt: {
      status: 'done',
      summary: 'r0',
      artifacts: [
        { kind: 'report', ref: FINAL_MESSAGE_REF },
        { kind: 'report', ref: '../artifacts/report.md' },
        { kind: 'report', ref: 'artifacts/report.md' },
        { kind: 'report', ref: '../escape.md' },
      ],
    },
    sessionRef: 'codex-sess-0',
    finalReply: 'round 0 final text',
    reportedModel: 'gpt-5.4-reported',
  });
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify({
    brief: 'legacy-r0',
    login: { executor: 'codex' },
    worker_model: { model: 'gpt-5.4', effort: 'high' },
  }), r0.id);

  // Round 1: quota error on a login that will later be deleted, preserving historical `quota.login_name`.
  clock += 600_000;
  const r1 = seedEndedRun(f, parent.id, {
    index: 1,
    login: deletedLogin,
    placedBy: 'order',
    kind: 'quota',
    quota: { message: 'quota hit' },
  });
  f.force('UPDATE run SET login_name = NULL WHERE id = ?', r1.id);

  // Round 2 & 2b: legacy quota errors without `login_name` on the SAME deleted login
  // (exercises `已删除的登录` fallback AND per-request memoization of missing login lookups).
  clock += 600_000;
  const r2 = seedEndedRun(f, parent.id, {
    index: 2,
    login: deletedLogin,
    placedBy: 'order',
    kind: 'quota',
    quota: { message: 'quota hit legacy 1' },
  });
  f.force('UPDATE run SET login_name = NULL, error_json = ? WHERE id = ?', JSON.stringify({ quota: { login_id: deletedLogin.id }, reason: 'quota hit legacy 1' }), r2.id);

  clock += 600_000;
  const r2b = seedEndedRun(f, parent.id, {
    index: 21,
    login: deletedLogin,
    placedBy: 'order',
    kind: 'quota',
    quota: { message: 'quota hit legacy 2' },
  });
  f.force('UPDATE run SET login_name = NULL, error_json = ? WHERE id = ?', JSON.stringify({ quota: { login_id: deletedLogin.id }, reason: 'quota hit legacy 2' }), r2b.id);

  // Round 3: login later revoked from project & disabled in dispatch, recovered final report, configured-only model (confirmed should be `{}`).
  clock += 600_000;
  const r3 = seedEndedRun(f, parent.id, {
    index: 3,
    login: disabledLogin,
    placedBy: 'prefer',
    snapshot: {
      executor: 'claude',
      tier_model: 'claude-sonnet-4-5',
      worker_model: { model: 'claude-sonnet-4-5', effort: 'low' },
    },
    receipt: {
      status: 'done',
      summary: 'r3',
      artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
    },
    sessionRef: 'claude-sess-3',
  });
  ledger.recordRecoveredRunReport(
    r3.id,
    { status: 'done', summary: 'r3', artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }] },
    'recovered report body',
  );
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify({
    brief: 'r3-configured',
    executor: 'claude',
    tier_model: 'claude-sonnet-4-5',
    worker_model: { model: 'claude-sonnet-4-5', effort: 'low' },
  }), r3.id);

  // Round 4: snapshot with NO executor (`{}`), unavailable final_message report (no saved `run.report`).
  clock += 600_000;
  const r4 = seedEndedRun(f, parent.id, {
    index: 4,
    login: f.login.login,
    receipt: {
      status: 'done',
      summary: 'r4',
      artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
    },
    sessionRef: 'no-exec-sess',
  });
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify({ brief: 'no executor' }), r4.id);

  // Round 5: currently running run (`state: 'running'`, `receipt_json: null`, `resume_command: null`).
  clock += 600_000;
  ledger.continueTask(parent.id, 'running round', undefined, USER);
  const queuedParent = ledger.getTask(parent.id);
  const r5 = ledger.createRun(
    parent.id,
    {
      login: f.login.login,
      machine: f.login.machine,
      expectedRevision: queuedParent.revision,
      snapshot: {
        brief: 'live run',
        executor: 'claude',
        tier: 'standard',
        worker_model: { model: 'claude-sonnet-4-5' },
        timeout_ms: 60_000,
      },
      placedBy: 'same_executor',
    },
    { actor: 'dispatcher' },
  );
  ledger.markRunRunning(r5.id);

  // Child tasks: one with an ended run + saved report, one with zero runs.
  const childWithRun = ledger.createTask({ projectId, parentId: parent.id, title: 'child-with-run', goal: 'g' }, USER);
  clock += 600_000;
  const childRun = seedEndedRun(f, childWithRun.id, {
    index: 10,
    login: codexLogin,
    placedBy: 'spread',
    snapshot: { worker_model: { model: 'gpt-5.4', effort: 'medium' } },
    receipt: {
      status: 'done',
      summary: 'child done',
      artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }],
    },
    finalReply: 'child final report',
    reportedModel: 'gpt-5.4',
  });
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify({
    brief: 'child-run',
    executor: 'codex',
    worker_model: { model: 'gpt-5.4', effort: 'medium' },
  }), childRun.id);
  const childEmpty = ledger.createTask({ projectId, parentId: parent.id, title: 'child-empty', goal: 'g' }, USER);

  // Mutate live login registry & project grants AFTER history was written:
  //   - Revoke `disabledLogin` from the project and mark its login state paused/disabled
  //   - Delete `deletedLogin` completely
  //   - Mutate `codexLogin` in live registry to claim a different executor (`claude`) & name
  //     to prove historical `runs[0].executor` stays `'codex'` from snapshot!
  ledger.setProjectLogins(projectId, [f.login.login.id, codexLogin.id], USER);
  loginStore.delete(deletedLogin.id);
  loginStore.set(codexLogin.id, { ...codexLogin, name: 'Mutated Login', executor: 'claude' });

  const views = createTaskViews({
    ledger,
    session: { status: () => ({ projects: [] }) },
    settings: { get: (key) => inForce({}, key) },
    logins: countingLogins,
    machines: { get: ledger.getMachine },
    lostGraceMs: () => 60_000,
    releaseView: () => ({}),
    restingUntil,
  });

  loginLookups = 0;
  const page = views.taskPage(parent.id) as {
    task: { id: string };
    work: { id: string };
    runs: {
      id: string;
      state: string;
      executor: string | null;
      placed_by: string | null;
      model: { name: string; source: string } | null;
      worker_receipt?: { executor: string; requested: Record<string, unknown>; confirmed: Record<string, unknown> };
      resume_command: string | null;
      receipt: unknown;
      report_files: { ref: string; name: string; kind?: string; state?: string }[];
      error: { quota?: { login_id: string; login_name: string } } | null;
    }[];
    children: {
      id: string;
      latest_run: Record<string, unknown> | null;
    }[];
  };

  assert.equal(page.task.id, parent.id);
  assert.equal(page.work.id, parent.id);
  assert.deepEqual(page.runs.map((r) => r.id), [r0.id, r1.id, r2.id, r2b.id, r3.id, r4.id, r5.id]);

  // r0: historical executor from `snapshot.login.executor` ('codex'), NOT mutated live login ('claude').
  assert.equal(page.runs[0]!.executor, 'codex');
  assert.equal(page.runs[0]!.placed_by, 'pinned');
  assert.deepEqual(page.runs[0]!.model, { name: 'gpt-5.4-reported', source: 'reported' });
  assert.deepEqual(page.runs[0]!.worker_receipt, {
    executor: 'codex',
    requested: { model: 'gpt-5.4', effort: 'high' },
    confirmed: { model: 'gpt-5.4-reported' },
  });
  assert.match(page.runs[0]!.resume_command ?? '', /codex-sess-0/);
  assert.equal(page.runs[0]!.report_files.length, 4);
  assert.equal(page.runs[0]!.report_files[0]!.state, 'saved');
  assert.equal(page.runs[0]!.report_files[1]!.name, 'report.md');
  assert.equal(page.runs[0]!.report_files[2]!.name, 'report.md');
  assert.equal(page.runs[0]!.report_files[3]!.kind, 'invalid');

  // r1: deleted login with recorded `quota.login_name` preserves historical name;
  // r2 & r2b: legacy quota error without `login_name` falls back to '已删除的登录' with 1 memoized lookup.
  assert.equal(page.runs[1]!.executor, 'claude');
  assert.equal(page.runs[1]!.error?.quota?.login_name, 'Ephemeral Login');
  assert.equal(page.runs[2]!.error?.quota?.login_name, '已删除的登录');
  assert.equal(page.runs[2]!.error?.quota?.login_id, '已删除的登录');
  assert.equal(page.runs[3]!.error?.quota?.login_name, '已删除的登录');

  // r3: disabled/revoked login, recovered final report saved, configured model keeps confirmed `{}`.
  assert.equal(page.runs[4]!.executor, 'claude');
  assert.equal(page.runs[4]!.placed_by, 'prefer');
  assert.equal(page.runs[4]!.report_files[0]!.state, 'saved');
  assert.deepEqual(page.runs[4]!.worker_receipt, {
    executor: 'claude',
    requested: { model: 'claude-sonnet-4-5', effort: 'low' },
    confirmed: {},
  });

  // r4: snapshot with NO executor stays `null` (must NOT fall back to live login's executor), unavailable final report.
  assert.equal(page.runs[5]!.executor, null);
  assert.equal(page.runs[5]!.worker_receipt, undefined);
  assert.equal(page.runs[5]!.resume_command, null);
  assert.equal(page.runs[5]!.report_files[0]!.state, 'unavailable');

  // r5: running run has null receipt and null resume_command.
  assert.equal(page.runs[6]!.state, 'running');
  assert.equal(page.runs[6]!.placed_by, 'same_executor');
  assert.equal(page.runs[6]!.receipt, null);
  assert.equal(page.runs[6]!.resume_command, null);

  // Children: `latest_run` uses narrower `runMetaView` (no `worker_receipt`, no `resume_command`),
  // while empty child has `latest_run: null`.
  const child1View = page.children.find((c) => c.id === childWithRun.id)!;
  const child2View = page.children.find((c) => c.id === childEmpty.id)!;
  assert.ok(child1View.latest_run);
  assert.equal(child1View.latest_run!.id, childRun.id);
  assert.equal('worker_receipt' in child1View.latest_run!, false);
  assert.equal('resume_command' in child1View.latest_run!, false);
  assert.equal((child1View.latest_run!.report_files as { state?: string }[])[0]!.state, 'saved');
  assert.equal(child2View.latest_run, null);

  // Deleted login queried at most once across r1 and r2 + 2 live logins (f.login.login & codexLogin) = 3 total.
  assert.equal(loginLookups, 3, `expected deduplicated per-request login lookups (3), got ${loginLookups}`);

  // Reading child's own taskPage keeps `work.id === parent.id` and `task.id === childWithRun.id`.
  const childPage = views.taskPage(childWithRun.id) as {
    task: { id: string };
    work: { id: string };
    runs: { id: string; worker_receipt?: unknown }[];
  };
  assert.equal(childPage.task.id, childWithRun.id);
  assert.equal(childPage.work.id, parent.id);
  assert.equal(childPage.runs.length, 1);
  assert.ok(childPage.runs[0]!.worker_receipt);
});

test('taskPage returns 400 on corrupted run.report, rejects unauthenticated requests with 401, and reflects sequential run additions without cross-request cache', async (t) => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const app = await consoleApp(t, { f });
  const { get } = app;
  const task = f.newTask();

  clock += 600_000;
  const r0 = seedEndedRun(f, task.id, {
    index: 0,
    receipt: { status: 'done', summary: 'first', artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }] },
    finalReply: 'first report',
  });

  const res1 = await get(`/api/tasks/${task.id}`);
  assert.equal(res1.status, 200);
  const body1 = await res1.json() as { runs: { id: string }[] };
  assert.deepEqual(body1.runs.map((r) => r.id), [r0.id]);

  // Sequential addition of a second run is immediately visible on the next request.
  clock += 600_000;
  const r1 = seedEndedRun(f, task.id, {
    index: 1,
    receipt: { status: 'done', summary: 'second', artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }] },
    finalReply: 'second report',
  });
  const res2 = await get(`/api/tasks/${task.id}`);
  assert.equal(res2.status, 200);
  const body2 = await res2.json() as { runs: { id: string }[] };
  assert.deepEqual(body2.runs.map((r) => r.id), [r0.id, r1.id]);

  // Unauthenticated request (no Cookie) is rejected with 401.
  const unauth = await fetch(`${app.url}/api/tasks/${task.id}`);
  assert.equal(unauth.status, 401);

  // Corrupted `run.report` row surfaces as 400 (consistent with `runReport`).
  f.force("UPDATE change SET detail_json = ? WHERE action = 'run.report' AND run_id = ?", '{"corrupt":true}', r1.id);
  const corruptRes = await get(`/api/tasks/${task.id}`);
  assert.equal(corruptRes.status, 400);
});

test('revoking an authenticated console session rejects subsequent taskPage and report reads on that cookie while independent valid sessions still succeed', async (t) => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const app = await consoleApp(t, { f });
  const task = f.newTask();

  clock += 600_000;
  const reportText = 'synthetic-secret-history-report-body';
  const r0 = seedEndedRun(f, task.id, {
    index: 0,
    placedBy: 'order',
    receipt: { status: 'done', summary: 'session-check', artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }] },
    finalReply: reportText,
  });

  const signIn = async (): Promise<{ cookie: string; sessionId: string }> => {
    const link = await app.newLink();
    const res = await fetch(`${app.url}/login`, {
      method: 'POST',
      headers: { Origin: app.url, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ credential: link.slice('/login#'.length) }),
      redirect: 'manual',
    });
    assert.equal(res.status, 303);
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    const rawSecret = cookie.split('=')[1]!;
    const sessionId = createHash('sha256').update(rawSecret).digest('hex');
    return { cookie, sessionId };
  };

  const victim = await signIn();
  const sibling = await signIn();
  const reportPath = `/api/runs/${r0.id}/report?ref=${encodeURIComponent(FINAL_MESSAGE_REF)}`;

  // 1. Before revocation: victim session gets 200 and sees task history + saved report.
  const beforeTask = await fetch(`${app.url}/api/tasks/${task.id}`, { headers: { Cookie: victim.cookie } });
  assert.equal(beforeTask.status, 200);
  const beforeBody = await beforeTask.json() as { runs: { id: string; report_files: { state?: string }[] }[] };
  assert.deepEqual(beforeBody.runs.map((r) => r.id), [r0.id]);
  assert.equal(beforeBody.runs[0]!.report_files[0]!.state, 'saved');

  const beforeReport = await fetch(`${app.url}${reportPath}`, { headers: { Cookie: victim.cookie } });
  assert.equal(beforeReport.status, 200);
  assert.equal((await beforeReport.json() as { text: string }).text, reportText);

  // 2. Revoke victim session via the supported session revocation endpoint.
  const revokeRes = await app.post(`/api/console-sessions/${victim.sessionId}/revoke`, {});
  assert.equal(revokeRes.status, 200);
  assert.deepEqual(await revokeRes.json(), { ok: true });

  // 3. Re-reading with the SAME old victim cookie is rejected with 401 and leaks no history or report.
  const afterTask = await fetch(`${app.url}/api/tasks/${task.id}`, { headers: { Cookie: victim.cookie } });
  assert.equal(afterTask.status, 401);
  const afterTaskText = await afterTask.text();
  assert.equal(afterTaskText.includes(r0.id), false);
  assert.equal(afterTaskText.includes('report_files'), false);

  const afterReport = await fetch(`${app.url}${reportPath}`, { headers: { Cookie: victim.cookie } });
  assert.equal(afterReport.status, 401);
  assert.equal((await afterReport.text()).includes(reportText), false);

  // 4. Other independent valid sessions (primary app session + sibling session) continue working normally.
  for (const cookie of [app.cookie, sibling.cookie]) {
    const okTask = await fetch(`${app.url}/api/tasks/${task.id}`, { headers: { Cookie: cookie } });
    assert.equal(okTask.status, 200);
    const okBody = await okTask.json() as { runs: { id: string; report_files: { state?: string }[] }[] };
    assert.deepEqual(okBody.runs.map((r) => r.id), [r0.id]);
    assert.equal(okBody.runs[0]!.report_files[0]!.state, 'saved');

    const okReport = await fetch(`${app.url}${reportPath}`, { headers: { Cookie: cookie } });
    assert.equal(okReport.status, 200);
    assert.equal((await okReport.json() as { text: string }).text, reportText);
  }
});

test('interleaved async HTTP reads and run writes preserve per-run placement/report pairing without cross-request stale cache', async (t) => {
  // Note: `GET /api/tasks/:id` (`service/http.ts`) and `taskPage()` (`service/http-task-views.ts`)
  // execute synchronously over `node:sqlite` (`DatabaseSync`), so within one Node.js event loop
  // no JS write interleaves mid-`taskPage`. This test exercises controlled interleaving across
  // event-loop turns (in-flight HTTP reads overlapping multi-round writes) to verify monotonic
  // prefix visibility, zero cross-run placement/report mixups, and zero stale caching.
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const app = await consoleApp(t, { f });
  const task = f.newTask();

  const placements: PlacedBy[] = ['order', 'pinned', 'prefer', 'spread', 'same_executor'];
  const expectedById = new Map<string, { placedBy: PlacedBy; hasReport: boolean; sha256?: string }>();
  const writtenOrder: string[] = [];

  const writeOne = (index: number): void => {
    clock += 600_000;
    const placedBy = placements[index % placements.length]!;
    const hasReport = index % 2 === 0;
    const body = `interleaved-report-${index}`;
    const run = seedEndedRun(f, task.id, {
      index,
      placedBy,
      receipt: {
        status: 'done',
        summary: `interleaved-${index}`,
        artifacts: hasReport ? [{ kind: 'report', ref: FINAL_MESSAGE_REF }] : [{ kind: 'report', ref: 'report.md' }],
      },
      finalReply: hasReport ? body : undefined,
    });
    writtenOrder.push(run.id);
    expectedById.set(run.id, {
      placedBy,
      hasReport,
      ...(hasReport ? { sha256: createHash('sha256').update(body).digest('hex') } : {}),
    });
  };

  // Seed initial round before starting interleaved reads/writes.
  writeOne(0);

  const inFlightReads: Promise<{ status: number; runs: { id: string; placed_by: string | null; report_files: { ref: string; state?: string; sha256?: string }[] }[] }>[] = [];
  for (let i = 1; i < 10; i += 1) {
    // Launch an HTTP read before writing round `i`, and another right after writing round `i`.
    inFlightReads.push(
      app.get(`/api/tasks/${task.id}`).then(async (res) => ({
        status: res.status,
        runs: ((await res.json()) as { runs: { id: string; placed_by: string | null; report_files: { ref: string; state?: string; sha256?: string }[] }[] }).runs,
      })),
    );
    writeOne(i);
    inFlightReads.push(
      app.get(`/api/tasks/${task.id}`).then(async (res) => ({
        status: res.status,
        runs: ((await res.json()) as { runs: { id: string; placed_by: string | null; report_files: { ref: string; state?: string; sha256?: string }[] }[] }).runs,
      })),
    );
    await new Promise((resolve) => setImmediate(resolve));
  }

  const snapshots = await Promise.all(inFlightReads);
  assert.ok(snapshots.length === 18);
  for (const snap of snapshots) {
    assert.equal(snap.status, 200);
    assert.ok(snap.runs.length >= 1 && snap.runs.length <= writtenOrder.length);
    // Every snapshot must be an exact prefix of `writtenOrder` with exact per-run placement & report sha256.
    assert.deepEqual(snap.runs.map((r) => r.id), writtenOrder.slice(0, snap.runs.length));
    for (const run of snap.runs) {
      const expected = expectedById.get(run.id)!;
      assert.equal(run.placed_by, expected.placedBy);
      if (expected.hasReport) {
        assert.equal(run.report_files.length, 1);
        assert.equal(run.report_files[0]!.ref, FINAL_MESSAGE_REF);
        assert.equal(run.report_files[0]!.state, 'saved');
        assert.equal(run.report_files[0]!.sha256, expected.sha256);
      } else {
        assert.equal(run.report_files.length, 1);
        assert.equal(run.report_files[0]!.ref, 'report.md');
      }
    }
  }

  // Final read after all writes complete must see every run immediately.
  const finalRes = await app.get(`/api/tasks/${task.id}`);
  assert.equal(finalRes.status, 200);
  const finalBody = await finalRes.json() as { runs: { id: string }[] };
  assert.deepEqual(finalBody.runs.map((r) => r.id), writtenOrder);
});

test('v72 taskPage batching preserves per-input desktop origin live revocation, hold_kind, worker model CAS, and hides v72 internal columns', async (t) => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const f = fixture(t, { clock: () => clock });
  const app = await consoleApp(t, { f });
  const { ledger, projectId } = f;
  const machine = ledger.getMachine(f.login.machine.id)!;

  // Register a v72 desktop client bound to the test machine.
  const installId = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  f.force(
    `INSERT INTO desktop_client (install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id, revoked_at)
     VALUES (?, 'local', ?, 'Desk-V72', 'darwin', '2026-01-01T00:00:00.000Z', 1, ?, ?, NULL)`,
    installId,
    installId + installId,
    machine.uid,
    machine.nodeId ?? 'node-1',
  );

  const task = ledger.createTask({ projectId, title: 'v72-multi-round', goal: 'verify v72 parity' }, USER);
  const run0 = seedEndedRun(f, task.id, {
    index: 0,
    placedBy: 'order',
    receipt: { status: 'done', summary: 'r0', artifacts: [{ kind: 'report', ref: FINAL_MESSAGE_REF }] },
    finalReply: 'v72-round-0-report',
  });
  clock += 600_000;
  const run1 = seedEndedRun(f, task.id, {
    index: 1,
    placedBy: 'pinned',
    receipt: { status: 'done', summary: 'r1', artifacts: [] },
  });

  // Set v72 worker model selection, queue follow-ups with per-message v72 desktop origins, and hold by owner.
  ledger.setWorkerModel(task.id, { executor: 'claude', model: 'sonnet', effort: 'high' }, USER);
  ledger.continueTask(task.id, 'first desktop follow-up', undefined, USER);
  const in0 = ledger.listInputs(task.id).at(-1)!.id;
  const in1 = ledger.addInput(task.id, 'second desktop follow-up', USER);
  f.force(
    `UPDATE input SET origin_json = ? WHERE id = ?`,
    JSON.stringify({
      kind: 'desktop',
      channel: 'console',
      install_id: installId,
      machine_uid: machine.uid,
      device_label: 'Desk-V72-A',
      platform: 'darwin',
      via: 'local_desktop',
      captured_at: '2026-01-01T01:00:00.000Z',
    }),
    in0,
  );
  f.force(
    `UPDATE input SET origin_json = ? WHERE id = ?`,
    JSON.stringify({
      kind: 'desktop',
      channel: 'console',
      install_id: installId,
      machine_uid: machine.uid,
      device_label: 'Desk-V72-B',
      platform: 'darwin',
      via: 'local_desktop',
      captured_at: '2026-01-01T02:00:00.000Z',
    }),
    in1,
  );
  ledger.holdTask(task.id, 'owner pause check', { actor: 'owner' });

  const beforeRes = await app.get(`/api/tasks/${task.id}`);
  assert.equal(beforeRes.status, 200);
  const beforeText = await beforeRes.text();
  const before = JSON.parse(beforeText) as {
    task: Record<string, unknown>;
    runs: { id: string; placed_by: string | null; report_files: { state?: string }[] }[];
    inputs: { id: string; sender_origin?: { device_label?: string; captured_at?: string; state?: string } | null; [k: string]: unknown }[];
    worker_model: { executor: string; model: string; effort?: string } | null;
    worker_model_version: number;
  };

  // Internal v72 task columns & narrow run columns must never leak.
  for (const forbidden of [
    'machine_uid', 'model_selection_json', 'pending_round_json', 'recovery_json', 'recovery_consumed_epoch',
    'snapshot_json', 'role_id', 'role_name',
  ]) {
    assert.ok(!(forbidden in before.task), `task must not leak ${forbidden}`);
  }
  assert.equal(before.task.hold_kind, 'owner_paused');
  assert.equal(before.task.attention_owner, 'none');
  assert.deepEqual(before.runs.map((r) => r.id), [run0.id, run1.id]);
  assert.equal(before.runs[0]!.placed_by, 'order');
  assert.equal(before.runs[0]!.report_files[0]?.state, 'saved');
  assert.equal(before.runs[1]!.placed_by, 'pinned');
  assert.deepEqual(before.worker_model, { executor: 'claude', model: 'sonnet', effort: 'high' });
  assert.ok(before.worker_model_version >= 1);

  const byInput = new Map(before.inputs.map((inp) => [inp.id, inp]));
  for (const inp of before.inputs) {
    assert.ok(!('origin_json' in inp), 'input must not leak origin_json');
    assert.ok(!('worker_model_json' in inp), 'input must not leak worker_model_json');
  }
  assert.equal(byInput.get(in0)?.sender_origin?.device_label, 'Desk-V72-A');
  assert.equal(byInput.get(in0)?.sender_origin?.captured_at, '2026-01-01T01:00:00.000Z');
  assert.equal(byInput.get(in1)?.sender_origin?.device_label, 'Desk-V72-B');
  assert.equal(byInput.get(in1)?.sender_origin?.captured_at, '2026-01-01T02:00:00.000Z');
  const prevOriginState = byInput.get(in0)?.sender_origin?.state;
  assert.notEqual(prevOriginState, 'revoked_or_superseded');

  // Revoke the desktop client and verify immediate reflection on the next taskPage read (zero stale cache).
  f.force(`UPDATE desktop_client SET revoked_at = '2026-01-02T00:00:00.000Z' WHERE install_id = ?`, installId);
  const afterRes = await app.get(`/api/tasks/${task.id}`);
  assert.equal(afterRes.status, 200);
  const after = await afterRes.json() as typeof before;
  const afterIn0 = after.inputs.find((inp) => inp.id === in0);
  assert.equal(afterIn0?.sender_origin?.state, 'revoked_or_superseded', 'revoking desktop_client must reflect immediately in sender_origin.state');
});
