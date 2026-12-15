// Guards permanent-machine succession and stale-registration cleanup across renamed and
// same-name reinstalls: sole-machine fail-closed scope (zero visibility expansion), default
// folder source preservation, live directory verification, queued vs. running tasks, pending
// output preservation, old-machine reconnect / token revocation, concurrent mutation 409,
// idempotent replay, zero-side-effect cancel, partial recovery, and historical attribution.
import './guard.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { isReplacementApply } from '../shared/machine-replacement.ts';
import { createConfigProposals } from '../service/config-proposals.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import { openLedger } from '../service/ledger.ts';
import { createSettings } from '../service/settings.ts';
import { createLogins } from '../service/logins.ts';
import { NodeRefused, type Nodes } from '../service/nodes.ts';
import { createNodes } from '../service/nodes.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, DISPATCH_TUNED, fixture, holdMachine, NODES_TUNED, stripped, testMachine, tuned, USER } from './helpers.ts';

function startRunOn(
  f: Awaited<ReturnType<typeof consoleApp>>['f'],
  taskId: string,
  machineId: string,
) {
  const task = f.ledger.getTask(taskId);
  const machine = f.ledger.getMachine(machineId)!;
  const account = f.ledger.getAccount('t1')!;
  const run = f.ledger.createRun(taskId, {
    login: stripped(account),
    machine,
    expectedRevision: task.revision,
    snapshot: { ...f.login.snapshot, machine_uid: machine.uid },
  }, USER);
  f.ledger.markRunRunning(run.id);
  return run;
}

const json = async (response: Response): Promise<any> => response.json();

async function makeAppWithL2(
  t: Parameters<typeof consoleApp>[0],
  f: Awaited<ReturnType<typeof consoleApp>>['f'],
  customNodes: Nodes,
  extra: Partial<Parameters<typeof consoleApp>[1]> = {},
) {
  const settings = createSettings({ ledger: f.ledger });
  const loginsView = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginsView,
    connected: customNodes.connected,
  });
  const app = await consoleApp(t, { f, nodes: customNodes, configProposals, ...extra });
  return { app, settings, configProposals };
}

async function approveScopeHandoffs(
  app: Awaited<ReturnType<typeof consoleApp>>,
  baseReq: Record<string, unknown>,
  initialPreview?: any,
): Promise<any> {
  const base = initialPreview ?? (await json(await app.send('POST', '/api/machines/replacement/preview', baseReq))).preview;
  if (!base.machine_scope_handoffs || base.machine_scope_handoffs.length === 0) return base;
  const stagedRes = await app.send('POST', '/api/machines/replacement/preview', {
    ...baseReq,
    stage_machine_scope_proposals: true,
    expected_plan_id: base.plan_id,
    expected_decision_hash: base.decision_hash,
    expected_state_fingerprint: base.state_fingerprint,
  });
  assert.equal(stagedRes.status, 200, `staging L2 machine scope proposals failed: ${stagedRes.status}`);
  const staged = (await json(stagedRes)).preview;
  for (const h of staged.machine_scope_handoffs) {
    assert.ok(h.proposal_id, `expected staged proposal_id for ${h.project_id}`);
    const approveRes = await app.send('POST', `/api/config-proposals/${encodeURIComponent(h.proposal_id)}/approve`, { note: 'L2 approved' });
    assert.equal(approveRes.status, 200, `approving L2 proposal ${h.proposal_id} failed`);
  }
  const freshRes = await app.send('POST', '/api/machines/replacement/preview', baseReq);
  assert.equal(freshRes.status, 200);
  return (await json(freshRes)).preview;
}

async function attestPreview(
  app: Awaited<ReturnType<typeof consoleApp>>,
  baseReq: Record<string, unknown>,
  basePreview: any,
  confirmFlags: Record<string, unknown>,
): Promise<any> {
  const res = await app.send('POST', '/api/machines/replacement/preview', {
    ...baseReq,
    ...confirmFlags,
    expected_plan_id: basePreview.plan_id,
    expected_decision_hash: basePreview.decision_hash,
    expected_state_fingerprint: basePreview.state_fingerprint,
  });
  assert.equal(res.status, 200, `attestPreview failed: ${res.status}`);
  return (await json(res)).preview;
}

function businessDump(f: Awaited<ReturnType<typeof consoleApp>>['f']) {
  const { machine_replacement_plan: _plans, ...rest } = f.dump();
  return rest;
}

interface FakeNodeState {
  connected: Set<string>;
  dirsByMachine: Map<string, Set<string>>;
  outputByMachine: Map<string, { reserved_bytes: number; unknown_sources: number }>;
  reportedRunsByMachine: Map<string, { alive: boolean | null }[]>;
}

function makeFakeNodes(
  ledger: Parameters<typeof createNodes>[0]['ledger'],
  state: FakeNodeState,
): Nodes {
  const real = createNodes({ ledger, ...NODES_TUNED });
  return {
    ...real,
    connected: (id) => state.connected.has(id),
    lastSeen: (id) => (state.connected.has(id) ? '2026-12-14T06:00:00.000Z' : '2026-12-13T12:00:00.000Z'),
    reportedRuns: (id) => (state.reportedRunsByMachine.get(id) ?? []).map((r, i) => ({
      run_id: `r-rep-${i}`, task_id: `t-rep-${i}`, alive: r.alive,
    })) as ReturnType<Nodes['reportedRuns']>,
    reportedOutput: (id) => {
      const cfg = state.outputByMachine.get(id);
      if (!cfg) return null;
      return {
        at: '2026-12-14T06:00:00.000Z',
        capacity: {
          used_bytes: cfg.reserved_bytes,
          reserved_bytes: cfg.reserved_bytes,
          external_bytes: 0,
          limit_bytes: 1024 * 1024 * 1024,
          available_runs: cfg.reserved_bytes > 0 ? 0 : 4,
        },
        references: {
          items: Array.from({ length: cfg.unknown_sources }, (_, i) => ({
            source: `unknown-src-${i}`,
            run_dir: `/tmp/runs/unknown-run-${i}`,
            bytes: 1024,
          })),
        },
        legacy: { items: [] },
      } as unknown as ReturnType<Nodes['reportedOutput']>;
    },
    reportedExecutors: (id) => (state.connected.has(id)
      ? {
        at: '2026-12-14T06:00:00.000Z',
        executors: [{ executor: 'claude', installed: true, version: '2.0.0', logged_in: true }],
      }
      : null),
    async send(machineId, command) {
      if (command.kind === 'browse_dirs') {
        const valid = state.dirsByMachine.get(machineId);
        const path = (command as { path?: string }).path ?? '/';
        if (!valid || !valid.has(path)) {
          throw new NodeRefused(`打不开目录 ${path}：不存在`);
        }
        return { path, parent: '/', dirs: [], files: [] };
      }
      return {};
    },
  };
}

function seedMachineWithLogins(
  f: Awaited<ReturnType<typeof consoleApp>>['f'],
  id: string,
  nodeId: string,
): { uid: string; claudeLoginId: string; codexLoginId: string } {
  holdMachine(f.ledger, testMachine(id, id, nodeId));
  const m = f.ledger.getMachine(id)!;
  f.ledger.putMachineLogin({
    machine: id,
    executor: 'claude',
    tiers: { standard: claudeTier('/tiers/execute.json') },
    permissionMode: 'bypassPermissions',
    timeoutMs: 60_000,
    maxRuns: 1,
  }, USER);
  f.ledger.putMachineLogin({
    machine: id,
    executor: 'codex',
    tiers: { standard: claudeTier('/tiers/execute.json') },
    permissionMode: 'bypassPermissions',
    timeoutMs: 60_000,
    maxRuns: 1,
  }, USER);
  return {
    uid: m.uid,
    claudeLoginId: f.ledger.getMachineLogin(id, 'claude')!.id,
    codexLoginId: f.ledger.getMachineLogin(id, 'codex')!.id,
  };
}

test('renamed reinstall: preview -> L2/offline confirm -> apply migrates projects, default/secondary sources, leads, queued task, preserves history, never copies logins/trust, and denies unauthorized third machine', async (t) => {
  const state: FakeNodeState = {
    connected: new Set(['dev-new', 'dev-other']),
    dirsByMachine: new Map([
      ['dev-new', new Set(['/work/app', '/work/docs', '/work/p2', '/work/p3', '/work/p3-docs'])],
      ['dev-other', new Set(['/work/app'])],
    ]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };

  const f = fixture(t);
  const customNodes = makeFakeNodes(f.ledger, state);
  const { app } = await makeAppWithL2(t, f, customNodes);
  const { accounts, machines } = app;
  accounts.setCredential('t1', 'test-fixture-token', USER);

  // Seed old offline machine (with 2 local logins + isolation trust), new online machine, and third unauthorized machine.
  const old = seedMachineWithLogins(f, 'dev-old', 'node-old-1');
  f.ledger.setMachineIsolationTrust('dev-old', {
    nodeId: 'node-old-1',
    trustedForExternalIsolation: true,
    allowedMechanisms: ['linux_namespace'],
    expectedBootId: 'boot-old-1',
    maxProbeAgeMs: 60_000,
  }, USER);
  holdMachine(f.ledger, testMachine('dev-new', 'dev-new', 'node-new-1'));
  const newUid = f.ledger.getMachine('dev-new')!.uid;
  holdMachine(f.ledger, testMachine('dev-other', 'dev-other', 'node-other-1'));
  const otherUid = f.ledger.getMachine('dev-other')!.uid;

  // Project 1: sole allowed machine = dev-old, 2 folder sources (default + secondary), login_mode = selected with managed account + old local login.
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    login_mode: 'selected',
    logins: ['t1', old.claudeLoginId],
    sources: [
      { kind: 'folder', machine_uid: old.uid, path: '/work/app' },
      { kind: 'folder', machine_uid: old.uid, path: '/work/docs' },
    ],
  })).status, 200);
  const p1SourcesBefore = f.ledger.projectSources(f.projectId);
  assert.equal(p1SourcesBefore.length, 2);

  // Project 2: also references dev-old in machines and folder source.
  const p2Id = f.ledger.createProject({ name: 'Second Project' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [old.uid, otherUid],
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/p2' }],
  })).status, 200);

  const third = f.ledger.createProject({ name: 'Third project' }, USER);
  assert.equal((await app.send('PUT', '/api/projects/' + third, {
    sources: ['/work/p3', '/work/p3-docs'].map(path => ({ kind: 'folder', machine_uid: old.uid, path })),
  })).status, 200);
  const before = await json(await app.get('/api/accounts'));
  assert.ok(before.logical_accounts.some((row: { member_login_ids: string[] }) => row.member_login_ids.includes(old.claudeLoginId)));

  // Historical completed task + ended run on dev-old (must stay intact & attributed to dev-old).
  const histTask = f.ledger.createTask({ projectId: f.projectId, title: 'Historical task on old machine', goal: 'hist', acceptance: 'ok' }, USER);
  f.ledger.queueTask(histTask.id, USER);
  const histRun = startRunOn(f, histTask.id, 'dev-old');
  f.ledger.settleRun(histRun.id, 0, { status: 'done', summary: 'done on old' });
  f.ledger.acceptTask(histTask.id, 'done on old', USER);

  // Queued task pinned to P1's default folder source (using project's managed account).
  const queuedTask = f.ledger.createTask({ projectId: f.projectId, title: 'Queued task after reinstall', goal: 'queue', acceptance: 'ok' }, USER);
  f.ledger.queueTask(queuedTask.id, USER);

  // 1. Preview replacement (read-only against all business tables; persists uncommitted v72 plan).
  //    Since P1 & P2 need project.machines.update, preview blocks apply until real L2 proposals are approved.
  const baseReq = {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  };
  const dumpBeforeCancel = businessDump(f);
  const prevResp = await app.send('POST', '/api/machines/replacement/preview', baseReq);
  assert.equal(prevResp.status, 200);
  const { preview: initialPreview } = await json(prevResp);
  assert.equal(initialPreview.can_apply, false, '未完成 project.machines.update L2 审批前不得直接放行 apply');
  assert.equal(initialPreview.machine_scope_handoffs.length, 2);
  assert.equal(initialPreview.confirmed, false);
  assert.equal(initialPreview.requires_l2_confirm, true);
  assert.equal(initialPreview.requires_offline_output_ack, true);
  assert.equal(initialPreview.old_registration.output_state, 'offline_unknown');
  assert.equal(initialPreview.old_registration.machine_logins.length, 2);
  assert.equal(initialPreview.old_registration.has_isolation_trust, true);
  assert.equal(initialPreview.projects.length, 3);
  assert.equal(initialPreview.projects.flatMap((p: { folder_sources: unknown[] }) => p.folder_sources).length, 5);
  assert.equal(initialPreview.historical_summary.completed_tasks_on_old, 1);
  // Cancel has zero side effects on business tables.
  assert.deepEqual(businessDump(f), dumpBeforeCancel, '仅预览不确认对业务表零副作用');

  // Complete real L2 project.machines.update approval for P1 & P2, then re-preview.
  const preview = await approveScopeHandoffs(app, baseReq, initialPreview);
  assert.equal(preview.machine_scope_handoffs.length, 0);
  assert.equal(preview.can_apply, true);

  // 2. Missing L2 confirmation -> refused on strict apply.
  const noL2Prev = await attestPreview(app, baseReq, preview, {
    acknowledge_offline_output_risk: true,
  });
  const noL2 = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noL2Prev.plan_id,
    idempotency_key: 'idem-no-l2',
  });
  assert.equal(noL2.status, 400);
  assert.match((await json(noL2)).error, /完成确认/);

  // 3. Missing offline output risk ack -> refused on strict apply.
  const noAckPrev = await attestPreview(app, baseReq, preview, {
    confirm_l2_changes: true,
  });
  const noAck = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noAckPrev.plan_id,
    idempotency_key: 'idem-no-ack',
  });
  assert.equal(noAck.status, 400);
  assert.match((await json(noAck)).error, /离线输出风险/);

  // 4. Confirmed preview + strict { plan_id, idempotency_key } apply -> succeeds atomically.
  const confirmedPrev = await attestPreview(app, baseReq, preview, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(confirmedPrev.confirmed, true);
  const applyResp = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: confirmedPrev.plan_id,
    idempotency_key: 'idem-renamed-1',
  });
  assert.equal(applyResp.status, 200);
  const applied = await json(applyResp);
  assert.equal(applied.ok, true);
  assert.equal(applied.idempotent_replay, false);
  assert.equal(applied.retired_old, true);
  assert.equal(applied.updated_projects.length, 3);
  const after = await json(await app.get('/api/accounts'));
  assert.ok(!after.logical_accounts.some((row: { member_login_ids: string[] }) =>
    row.member_login_ids.some(id => id === old.claudeLoginId || id === old.codexLoginId)));
  const reopened = openLedger(join(f.dir, 'ledger.db'));
  try {
    assert.equal(reopened.getMachineLogin('dev-old', 'claude'), undefined);
    assert.equal(reopened.listRuns(histTask.id)[0]?.machine_id, 'dev-old');
    assert.deepEqual(reopened.loginPool({ project_id: f.projectId }, true).ids, ['t1']);
    assert.ok(reopened.projectSources(third).every(source => source.kind === 'folder' && source.machine_uid === newUid));
  } finally { reopened.close(); }

  // 5. Repeated submission with same { plan_id, idempotency_key } -> idempotent replay even if target goes offline!
  state.connected.delete('dev-new');
  const replayResp = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: confirmedPrev.plan_id,
    idempotency_key: 'idem-renamed-1',
  });
  assert.equal(replayResp.status, 200);
  const replayed = await json(replayResp);
  assert.equal(replayed.idempotent_replay, true);
  assert.equal(replayed.audit_seq, applied.audit_seq);
  state.connected.add('dev-new');

  // Reusing same idempotency_key for a different plan_id -> 409 IDEMPOTENCY_CONFLICT.
  const badReplay = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noAckPrev.plan_id,
    idempotency_key: 'idem-renamed-1',
  });
  assert.equal(badReplay.status, 409);
  assert.equal((await json(badReplay)).code, 'IDEMPOTENCY_CONFLICT');

  // 6. Read-back verification: P1 strictly allows ONLY dev-new, sources kept IDs & default index 0.
  assert.equal(f.ledger.getMachine('dev-old'), undefined, '旧机器登记已退役');
  const p1Machines = f.ledger.projectMachines(f.projectId);
  assert.deepEqual(p1Machines.machines, [{ uid: newUid, name: 'dev-new' }]);
  assert.equal(p1Machines.gone, 0);

  const p1SourcesAfter = f.ledger.projectSources(f.projectId);
  assert.equal(p1SourcesAfter.length, 2);
  assert.equal(p1SourcesAfter[0]!.id, p1SourcesBefore[0]!.id, '默认来源 ID 与顺序保持不变');
  assert.equal(p1SourcesAfter[1]!.id, p1SourcesBefore[1]!.id);
  assert.deepEqual(p1SourcesAfter[0], { id: p1SourcesBefore[0]!.id, kind: 'folder', machine_uid: newUid, path: '/work/app' });
  assert.deepEqual(p1SourcesAfter[1], { id: p1SourcesBefore[1]!.id, kind: 'folder', machine_uid: newUid, path: '/work/docs' });

  // Security: local logins and isolation trust were NOT copied to dev-new!
  assert.equal(f.ledger.getMachineLogin('dev-new', 'claude'), undefined, '不复制旧机本机登录');
  assert.equal(f.ledger.getMachineLogin('dev-new', 'codex'), undefined, '不复制旧机本机登录');
  assert.equal(f.ledger.getMachine('dev-new')!.externalIsolationTrust ?? null, null, '不复制外部隔离信任');

  // Historical task & run remain queryable under dev-old!
  const histRuns = f.ledger.listRuns(histTask.id);
  assert.equal(histRuns.length, 1);
  assert.equal(histRuns[0]!.machine_id, 'dev-old');
  assert.equal(f.ledger.getTask(histTask.id).state, 'done');

  // 7. Actual dispatch verification: queued task dispatches ONLY to dev-new; dev-other is DENIED!
  const qAfter = f.ledger.getTask(queuedTask.id);
  assert.equal(qAfter.login_id, null);
  assert.equal(f.ledger.machineAllowedFor(f.projectId, f.ledger.getMachine('dev-other')!), false, '未授权第三台机器被拒绝');
  assert.equal(f.ledger.machineAllowedFor(f.projectId, f.ledger.getMachine('dev-new')!), true);

  const launchedOn: string[] = [];
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    ledger: f.ledger,
    machines,
    executors: ADAPTERS,
    logins: createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS }),
    runTimeoutMs: tuned('run.timeoutMs'),
    connected: (id) => state.connected.has(id),
    outputReady: () => true,
    runner: {
      findMachine: async (_login, offered) => offered[0],
      launch: async (run) => { launchedOn.push(run.machine_id!); },
      watch: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
    },
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  await dispatcher.tick();
  const afterQ = f.ledger.getTask(queuedTask.id);
  assert.deepEqual(launchedOn, ['dev-new'], `排队任务实际派发到接替设备 dev-new (state=${afterQ.state}, reason=${afterQ.reason}, runs=${JSON.stringify(f.ledger.listRuns(queuedTask.id).map((r) => ({ id: r.id, m: r.machine_id, s: r.state })))})`);

  // 8. Old revoked token cannot resurrect on poll!
  const pollOld = await fetch(`${app.url}/api/node/poll`, {
    method: 'POST',
    headers: { authorization: 'Bearer old-revoked-token', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(pollOld.status, 401, '已退役旧机令牌无法复活');
  assert.equal(f.ledger.machineByNodeId('node-old-1'), undefined, '旧节点身份已彻底注销');
});

test('same-name reinstall with already-deleted stale registration: surfaces in /api/machines, cleans up without widening sole-machine scope', async (t) => {
  const state: FakeNodeState = {
    connected: new Set(['dev-box', 'dev-third']),
    dirsByMachine: new Map([
      ['dev-box', new Set(['/srv/repo', '/srv/extra'])],
      ['dev-third', new Set(['/srv/repo'])],
    ]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { f } = await consoleApp(t);
  const customNodes = makeFakeNodes(f.ledger, state);
  const { app } = await makeAppWithL2(t, f, customNodes);

  const old = seedMachineWithLogins(f, 'dev-box', 'node-box-v1');
  holdMachine(f.ledger, testMachine('dev-third', 'dev-third', 'node-third-1'));

  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    logins: ['t1'],
    sources: [
      { kind: 'folder', machine_uid: old.uid, path: '/srv/repo' },
      { kind: 'folder', machine_uid: old.uid, path: '/srv/extra' },
    ],
  })).status, 200);

  // Delete old machine first (so same-name reinstall can join), then join fresh dev-box with new uid.
  f.ledger.deleteMachine('dev-box', USER);
  holdMachine(f.ledger, testMachine('dev-box', 'dev-box', 'node-box-v2'));
  const freshUid = f.ledger.getMachine('dev-box')!.uid;
  assert.notEqual(freshUid, old.uid);

  // GET /api/machines surfaces the deleted stale registration with recovered name.
  const machinesRes = await json(await app.get('/api/machines'));
  const stale = machinesRes.stale_registrations.find((s: any) => s.uid === old.uid);
  assert.ok(stale, '已删除旧登记在机器管理接口可见');
  assert.equal(stale.last_known_name, 'dev-box');
  assert.equal(stale.sole_machine_project_count, 1);
  assert.equal(stale.folder_source_count, 2);
  assert.equal(stale.default_source_count, 1);

  // Preview and apply succession from stale uid -> fresh same-name uid (via real L2 project.machines.update).
  const sameNameReq = { old_uid: old.uid, mode: 'replace', target_uid: freshUid };
  const afterL2 = await approveScopeHandoffs(app, sameNameReq);
  assert.equal(afterL2.old_registration.kind, 'stale');
  assert.equal(afterL2.retire_old, false);
  assert.equal(afterL2.can_apply, true);
  const prev = await attestPreview(app, sameNameReq, afterL2, { confirm_l2_changes: true });

  const apply = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prev.plan_id,
    idempotency_key: 'idem-same-name-1',
  });
  assert.equal(apply.status, 200);

  // Verify stale registration is completely gone and scope is strictly [freshUid].
  const afterMachines = await json(await app.get('/api/machines'));
  assert.equal(afterMachines.stale_registrations.length, 0);
  assert.deepEqual(f.ledger.projectMachines(f.projectId), { machines: [{ uid: freshUid, name: 'dev-box' }], gone: 0 });
  assert.equal(f.ledger.machineAllowedFor(f.projectId, f.ledger.getMachine('dev-third')!), false);
});

test('standalone retire keeps sole-machine project fail-closed unless explicitly widened, and guards default source removal', async (t) => {
  const state: FakeNodeState = {
    connected: new Set(['dev-keep', 'dev-other']),
    dirsByMachine: new Map(),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { f, accounts, machines } = await consoleApp(t);
  const customNodes = makeFakeNodes(f.ledger, state);
  const { app } = await makeAppWithL2(t, f, customNodes);

  holdMachine(f.ledger, testMachine('dev-retire', 'dev-retire', 'node-retire-1'));
  const oldUid = f.ledger.getMachine('dev-retire')!.uid;
  f.ledger.putMachineLogin({ machine: 'dev-retire', executor: 'codex', tiers: {} }, USER);
  const retiredLogin = f.ledger.getMachineLogin('dev-retire', 'codex')!.id;
  holdMachine(f.ledger, testMachine('dev-keep', 'dev-keep', 'node-keep-1'));
  const keepUid = f.ledger.getMachine('dev-keep')!.uid;
  holdMachine(f.ledger, testMachine('dev-other', 'dev-other', 'node-other-1'));

  // P1: sole allowed machine = dev-retire, 2 sources (folder default + repo secondary).
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [oldUid],
    logins: ['t1'],
    sources: [
      { kind: 'folder', machine_uid: oldUid, path: '/old/default' },
      { kind: 'repo', url: 'https://github.com/example/repo.git' },
    ],
  })).status, 200);

  // P2: allows [oldUid, keepUid] -> retiring oldUid can safely drop oldUid leaving [keepUid].
  const p2Id = f.ledger.createProject({ name: 'Multi Machine Project' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [oldUid, keepUid],
  })).status, 200);

  // Preview standalone retire: P2 needs L2 project.machines.update to remove oldUid while P1 stays keep_restricted!
  const retireReq = { old_uid: oldUid, mode: 'retire', retire_old: true };
  const initialRetire = await json(await app.send('POST', '/api/machines/replacement/preview', retireReq));
  assert.equal(initialRetire.preview.default_source_changes.length, 1, '移除默认来源必须显式提示默认切换');
  const p1Impact = initialRetire.preview.projects.find((p: any) => p.project_id === f.projectId);
  assert.equal(p1Impact.machines_action, 'keep_restricted', '唯一允许设备默认保持受限，不自动全开放');
  assert.equal(initialRetire.preview.machine_scope_handoffs.length, 1, '仅多机项目 P2 需要经 L2 移除旧机');

  // Complete real L2 project.machines.update for P2, then re-preview.
  const prev = await approveScopeHandoffs(app, retireReq, initialRetire.preview);
  assert.equal(prev.can_apply, true);

  // Attempt removing default source without confirm_default_changes -> refused.
  const prevNoDef = await attestPreview(app, retireReq, prev, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  const noDefaultConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevNoDef.plan_id,
    idempotency_key: 'idem-no-default-confirm',
  });
  assert.equal(noDefaultConfirm.status, 400);
  assert.match((await json(noDefaultConfirm)).error, /默认代码来源/);

  // Attempt widening P1 without L2 project.machines.update -> blocked with 409 MACHINE_SCOPE_REQUIRES_L2!
  const widenReq = {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    sole_machine_decisions: [{ project_id: f.projectId, action: 'widen_all' }],
  };
  const prevWidenBase = (await json(await app.send('POST', '/api/machines/replacement/preview', widenReq))).preview;
  assert.equal(prevWidenBase.can_apply, false);
  assert.ok(prevWidenBase.machine_scope_handoffs.some((h: any) => h.project_id === f.projectId && h.widens_all === true));
  const noWidenConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevWidenBase.plan_id,
    idempotency_key: 'idem-no-widen-confirm',
  });
  assert.equal(noWidenConfirm.status, 409);
  assert.equal((await json(noWidenConfirm)).code, 'MACHINE_SCOPE_REQUIRES_L2');

  const expired = await attestPreview(app, retireReq, prev, {
    confirm_l2_changes: true, confirm_default_changes: [f.projectId], acknowledge_offline_output_risk: true,
  });
  f.force("UPDATE machine_replacement_plan SET expires_at = '2000-01-01T00:00:00Z' WHERE plan_id = ?", expired.plan_id);
  const expiredResponse = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: expired.plan_id, idempotency_key: 'expired-retire-preview',
  });
  assert.equal(expiredResponse.status, 409);
  assert.equal((await json(expiredResponse)).code, 'PLAN_EXPIRED');
  assert.equal(f.ledger.getMachineLogin('dev-retire', 'codex')?.id, retiredLogin);

  // Apply with keep_restricted (default) + explicit default source confirmation.
  const okRetirePrev = await attestPreview(app, retireReq, prev, {
    confirm_l2_changes: true,
    confirm_default_changes: [f.projectId],
    acknowledge_offline_output_risk: true,
  });
  const okRetire = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: okRetirePrev.plan_id,
    idempotency_key: 'idem-retire-restricted-1',
  });
  assert.equal(okRetire.status, 200);
  const after = await json(await app.get('/api/accounts'));
  assert.ok(after.logical_accounts.every((a: { member_login_ids: string[] }) => !a.member_login_ids.includes(retiredLogin)));
  const reopened = openLedger(join(f.dir, 'ledger.db'));
  try {
    assert.equal(reopened.getMachineLogin('dev-retire', 'codex'), undefined);
    assert.equal(reopened.loginPool({ project_id: f.projectId }, true).ids.includes(retiredLogin), false);
    assert.equal(reopened.projectMachines(f.projectId).gone, 1);
  } finally { reopened.close(); }

  // P1 MUST remain restricted (machines: [], gone: 1), NEVER wide open!
  assert.deepEqual(f.ledger.projectMachines(f.projectId), { machines: [], gone: 1 });
  // P2 cleaned oldUid cleanly while keeping keepUid!
  assert.deepEqual(f.ledger.projectMachines(p2Id), { machines: [{ uid: keepUid, name: 'dev-keep' }], gone: 0 });

  // Independent deny: dispatcher refuses to dispatch P1 task to dev-keep or dev-other!
  const task = f.ledger.createTask({ projectId: f.projectId, title: 'Should stay blocked on restricted project', goal: 'deny', acceptance: 'ok' }, USER);
  f.ledger.queueTask(task.id, USER);
  let launches = 0;
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    ledger: f.ledger,
    machines,
    executors: ADAPTERS,
    logins: createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS }),
    runTimeoutMs: tuned('run.timeoutMs'),
    outputReady: () => true,
    runner: {
      findMachine: async (_login, offered) => offered[0],
      launch: async () => { launches += 1; },
      watch: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
    },
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  await dispatcher.tick();
  assert.equal(launches, 0, '只授权旧机的项目不会在清理后变成全开放');
  assert.equal(f.ledger.getTask(task.id).state, 'held');
});

test('missing target directory blocks apply until user picks an existing path', async (t) => {
  const state: FakeNodeState = {
    connected: new Set(['dev-new']),
    dirsByMachine: new Map([['dev-new', new Set(['/new/valid-dir'])]]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { f } = await consoleApp(t);
  const { app } = await makeAppWithL2(t, f, makeFakeNodes(f.ledger, state));

  holdMachine(f.ledger, testMachine('dev-old', 'dev-old', 'node-old-dir'));
  const oldUid = f.ledger.getMachine('dev-old')!.uid;
  holdMachine(f.ledger, testMachine('dev-new', 'dev-new', 'node-new-dir'));
  const newUid = f.ledger.getMachine('dev-new')!.uid;

  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    sources: [{ kind: 'folder', machine_uid: oldUid, path: '/old/missing-dir' }],
  })).status, 200);
  const [src] = f.ledger.projectSources(f.projectId);

  const missingPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
  }));
  assert.equal(missingPrev.preview.can_apply, false);
  assert.equal(missingPrev.preview.projects[0].folder_sources[0].path_status, 'missing');
  assert.ok(missingPrev.preview.blockers.some((b: any) => b.code === 'path_missing'));

  const refused = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: missingPrev.preview.plan_id,
    idempotency_key: 'idem-missing-dir',
  });
  assert.equal(refused.status, 400);

  // User re-selects valid path on dev-new.
  const fixedReq = {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    source_decisions: [{ project_id: f.projectId, source_id: src!.id, action: 'remap', path: '/new/valid-dir' }],
  };
  const fixedBase = (await json(await app.send('POST', '/api/machines/replacement/preview', fixedReq))).preview;
  assert.equal(fixedBase.can_apply, true);
  assert.equal(fixedBase.projects[0].folder_sources[0].path_status, 'verified');
  const fixedPrev = await attestPreview(app, fixedReq, fixedBase, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });

  const ok = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: fixedPrev.plan_id,
    idempotency_key: 'idem-fixed-dir',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(f.ledger.projectSources(f.projectId), [
    { id: src!.id, kind: 'folder', machine_uid: newUid, path: '/new/valid-dir' },
  ]);
});

test('hard safety blockers: active run, pending outputs, unknown output sources, reconnect 409, concurrent revocation 409, and partial recovery', async (t) => {
  const state: FakeNodeState = {
    connected: new Set(['dev-new']),
    dirsByMachine: new Map([['dev-new', new Set(['/work/a', '/work/b'])]]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { f } = await consoleApp(t);
  const { app } = await makeAppWithL2(t, f, makeFakeNodes(f.ledger, state));

  holdMachine(f.ledger, testMachine('dev-old', 'dev-old', 'node-old-blk'));
  const oldUid = f.ledger.getMachine('dev-old')!.uid;
  holdMachine(f.ledger, testMachine('dev-new', 'dev-new', 'node-new-blk'));
  const newUid = f.ledger.getMachine('dev-new')!.uid;

  const p2Id = f.ledger.createProject({ name: 'Recovery Project 2' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [oldUid],
    sources: [{ kind: 'folder', machine_uid: oldUid, path: '/work/a' }],
  })).status, 200);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [oldUid],
    sources: [{ kind: 'folder', machine_uid: oldUid, path: '/work/b' }],
  })).status, 200);

  // 1. Active run blocks retiring old machine.
  const activeTask = f.ledger.createTask({ projectId: f.projectId, title: 'Running task on old', goal: 'active', acceptance: 'ok' }, USER);
  f.ledger.queueTask(activeTask.id, USER);
  const activeRun = startRunOn(f, activeTask.id, 'dev-old');
  const activePrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  }));
  assert.equal(activePrev.preview.can_apply, false);
  assert.ok(activePrev.preview.blockers.some((b: any) => b.code === 'active_runs'));
  f.ledger.settleRun(activeRun.id, 0, { status: 'done', summary: 'finished' });
  f.ledger.acceptTask(activeTask.id, 'finished', USER);

  // 2. Pending output reserved bytes block retiring old machine.
  state.outputByMachine.set('dev-old', { reserved_bytes: 4096, unknown_sources: 0 });
  const pendingPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
  }));
  assert.equal(pendingPrev.preview.can_apply, false);
  assert.ok(pendingPrev.preview.blockers.some((b: any) => b.code === 'pending_output'));

  // 3. Unknown output sources block retiring old machine.
  state.outputByMachine.set('dev-old', { reserved_bytes: 0, unknown_sources: 2 });
  const unkPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
  }));
  assert.equal(unkPrev.preview.can_apply, false);
  assert.ok(unkPrev.preview.blockers.some((b: any) => b.code === 'unknown_output_sources'));
  state.outputByMachine.delete('dev-old');

  // Complete L2 project.machines.update for P1 & P2 first so subsequent safety-blocker / reconnect / concurrency tests run on real L2-cleared state.
  const fullReplaceReq = { old_uid: oldUid, mode: 'replace', target_uid: newUid, retire_old: true };
  const cleanBase = await approveScopeHandoffs(app, fullReplaceReq);
  assert.equal(cleanBase.can_apply, true);

  // 4. Old machine reconnect between preview & apply -> 409 PLAN_STALE!
  const cleanPrev = await attestPreview(app, fullReplaceReq, cleanBase, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  state.connected.add('dev-old');
  const staleReconnect = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: cleanPrev.plan_id,
    idempotency_key: 'idem-stale-reconnect',
  });
  assert.equal(staleReconnect.status, 409);
  assert.equal((await json(staleReconnect)).code, 'PLAN_STALE');
  state.connected.delete('dev-old');

  // 5. Concurrent project mutation between preview & apply -> 409 PLAN_STALE!
  const prevBeforeMutBase = (await json(await app.send('POST', '/api/machines/replacement/preview', fullReplaceReq))).preview;
  const prevBeforeMut = await attestPreview(app, fullReplaceReq, prevBeforeMutBase, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [oldUid, newUid],
  })).status, 200);
  const staleMut = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevBeforeMut.plan_id,
    idempotency_key: 'idem-stale-mut',
  });
  assert.equal(staleMut.status, 409);

  // 6. Partial / staged recovery: migrate P1 first without retiring old, then migrate P2 + retire old.
  const stage1Req = {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    project_ids: [f.projectId],
    retire_old: false,
  };
  const stage1Base = await approveScopeHandoffs(app, stage1Req);
  assert.equal(stage1Base.can_apply, true);
  const stage1Prev = await attestPreview(app, stage1Req, stage1Base, { confirm_l2_changes: true });
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: stage1Prev.plan_id,
    idempotency_key: 'idem-stage-1',
  })).status, 200);
  assert.ok(f.ledger.getMachine('dev-old'), '第一阶段仅迁移 P1，保留旧设备');

  const stage2Req = {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  };
  const stage2Base = await approveScopeHandoffs(app, stage2Req);
  assert.equal(stage2Base.projects.length, 1, '第二阶段仅剩未迁移的 P2');
  assert.equal(stage2Base.projects[0].project_id, p2Id);
  const stage2Prev = await attestPreview(app, stage2Req, stage2Base, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: stage2Prev.plan_id,
    idempotency_key: 'idem-stage-2',
  })).status, 200);
  assert.equal(f.ledger.getMachine('dev-old'), undefined, '第二阶段完成并退役旧设备');

  // 7. Concurrent target revocation before apply is refused cleanly.
  holdMachine(f.ledger, testMachine('dev-a', 'dev-a', 'node-a'));
  const aUid = f.ledger.getMachine('dev-a')!.uid;
  holdMachine(f.ledger, testMachine('dev-b', 'dev-b', 'node-b'));
  const bUid = f.ledger.getMachine('dev-b')!.uid;
  state.connected.add('dev-b');
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, { machines: [aUid] })).status, 200);
  const revReq = { old_uid: aUid, mode: 'replace', target_uid: bUid, retire_old: true };
  const revBase = await approveScopeHandoffs(app, revReq);
  const revPrev = await attestPreview(app, revReq, revBase, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  f.ledger.deleteMachine('dev-b', USER);
  const revApply = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: revPrev.plan_id,
    idempotency_key: 'idem-rev-target',
  });
  assert.equal(revApply.status, 400);
  assert.ok(f.ledger.getMachine('dev-a'), '目标机并发撤权后旧机与项目均未受损');
});

test('refuses pool/ephemeral machines and same-registration self-replacement', async (t) => {
  const { f } = await consoleApp(t);
  const state: FakeNodeState = {
    connected: new Set(['h1']),
    dirsByMachine: new Map(),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });

  const h1Uid = f.ledger.getMachine('h1')!.uid;
  const selfRes = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: h1Uid,
    mode: 'replace',
    target_uid: h1Uid,
  });
  assert.equal(selfRes.status, 400);
  assert.match((await json(selfRes)).error, /同一条/);

  // Ephemeral machine is rejected as both old and target.
  const eph = f.ledger.joinMachine({
    id: 'eph-1',
    host: 'eph-1',
    nodeId: 'node-eph-1',
    tokenHash: 'hash-eph-1',
    platform: 'linux',
    source: null,
    ephemeral: true,
  }, USER);
  const ephOld = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: eph.uid,
    mode: 'retire',
  });
  assert.equal(ephOld.status, 400);
  assert.match((await json(ephOld)).error, /普通常驻机器/);

  const ephTarget = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: h1Uid,
    mode: 'replace',
    target_uid: eph.uid,
  });
  assert.equal(ephTarget.status, 400);
  assert.match((await json(ephTarget)).error, /普通常驻机器/);
});

test('R-02: never mutates placement or transfers controller access, blocks retire until agent.placement.set L2, and never silently clears explicit old-machine task login', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-ctrl-new']),
    dirsByMachine: new Map([['dev-ctrl-new', new Set(['/work/ctrl'])]]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { app } = await makeAppWithL2(t, f, makeFakeNodes(f.ledger, state));
  const { accounts, machines } = app;
  accounts.setCredential('t1', 'test-fixture-token', USER);
  const old = seedMachineWithLogins(f, 'dev-ctrl-old', 'node-ctrl-old');
  holdMachine(f.ledger, testMachine('dev-ctrl-new', 'dev-ctrl-new.local', 'node-ctrl-new'));
  const newM = f.ledger.getMachine('dev-ctrl-new')!;

  // Configure project with controller placement on dev-ctrl-old and a controller lead.
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    logins: ['t1', old.claudeLoginId],
    login_mode: 'selected',
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/ctrl' }],
  })).status, 200);
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine',
    placement_machines: [old.uid],
    offline_policy: 'queue',
    local_access: 'controller',
  }, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: 'Ops Controller Lead',
    charter: 'Operate machine',
    placement_mode: 'machine',
    placement_machines: [old.uid],
    local_access: 'controller',
    default_machine_id: 'dev-ctrl-old',
  }, USER);

  // Two queued tasks:
  // 1) Task explicitly pinned to old machine-local login -> must NEVER silently switch to t9!
  const explicitLoginTask = f.ledger.createTask({
    projectId: f.projectId,
    title: 'Explicit old local login task',
    goal: 'keep login pin',
    acceptance: 'ok',
    loginId: old.claudeLoginId,
  }, USER);
  f.ledger.queueTask(explicitLoginTask.id, USER);

  // 2) Task using managed login pinned to dev-ctrl-old -> after replace must dispatch to dev-ctrl-new!
  const managedPinnedTask = f.ledger.createTask({
    projectId: f.projectId,
    title: 'Managed login pinned machine task',
    goal: 'repin and dispatch',
    acceptance: 'ok',
    machineId: 'dev-ctrl-old',
  }, USER);
  f.ledger.queueTask(managedPinnedTask.id, USER);

  // 1. Preview with retire_old: true MUST block due to placement_requires_l2 and surface controller handoffs.
  const prevRetire = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: true,
  }));
  assert.equal(prevRetire.preview.can_apply, false, '有 placement/controller 引用时不得允许直接退役旧机');
  assert.ok(
    prevRetire.preview.blockers.some((b: any) => b.code === 'placement_requires_l2'),
    `expected placement_requires_l2 blocker, got ${JSON.stringify(prevRetire.preview.blockers)}`,
  );
  assert.equal(prevRetire.preview.placement_handoffs.length, 2, '应列出项目总控与分管两处独立放置交接');
  assert.ok(prevRetire.preview.placement_handoffs.every((h: any) => h.local_access === 'controller' && h.required_action === 'agent.placement.set' && h.required_risk_level === 'L2'));

  // 2. Replace with retire_old: false migrates machines/sources/tasks (via real L2 project.machines.update) WITHOUT touching placement or controller!
  const keepOldReq = { old_uid: old.uid, mode: 'replace', target_uid: newM.uid, retire_old: false };
  const keepOldBase = await approveScopeHandoffs(app, keepOldReq);
  assert.equal(keepOldBase.can_apply, true);
  const prevKeepOld = await attestPreview(app, keepOldReq, keepOldBase, { confirm_l2_changes: true });
  const applyKeepOld = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevKeepOld.plan_id,
    idempotency_key: 'idem-r02-keep-old',
  });
  assert.equal(applyKeepOld.status, 200);

  // Placement & controller MUST be completely untouched (never transferred to newM!).
  const projPlacementAfter = f.ledger.agentPlacement(f.projectId, null);
  assert.deepEqual(projPlacementAfter.placement_machines, [old.uid], '接替绝不得改写 project.placement_machines_json');
  assert.equal(projPlacementAfter.local_access, 'controller');
  const leadPlacementAfter = f.ledger.agentPlacement(f.projectId, lead.id);
  assert.deepEqual(leadPlacementAfter.placement_machines, [old.uid], '接替绝不得改写 lead.placement_machines_json');
  assert.equal(f.ledger.findLead(lead.id)!.default_machine_id, 'dev-ctrl-old', '接替绝不得改写 lead.default_machine_id');

  // Verify actual router machine resolution does NOT pick dev-ctrl-new with controller access!
  const { chooseRouterMachine } = await import('../service/router-placement.ts');
  const resolved = chooseRouterMachine(projPlacementAfter, []);
  assert.equal(resolved.mode, 'queue', '未走 agent.placement.set 前，总控不得在新机以 controller 运行');

  // Explicit old-machine login task MUST keep its login_id (NOT cleared to null)!
  const explicitAfter = f.ledger.getTask(explicitLoginTask.id)!;
  assert.equal(explicitAfter.login_id, old.claudeLoginId, '显式选旧机本地登录的任务绝不可清空 login_id 静默切换身份');

  // Managed pinned task repinned to dev-ctrl-new cleanly (both machine_id and machine_uid).
  const managedAfter = f.ledger.getTask(managedPinnedTask.id)!;
  assert.equal(managedAfter.machine_id, 'dev-ctrl-new');
  assert.equal(managedAfter.machine_uid, newM.uid);

  // 3. After owner independently updates placement via setProjectPlacement/updateLead to readonly on newM, retire succeeds!
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine',
    placement_machines: [newM.uid],
    local_access: 'readonly',
  }, USER);
  f.ledger.updateLead(lead.id, {
    placement_mode: 'machine',
    placement_machines: [newM.uid],
    local_access: 'readonly',
    default_machine_id: null,
  }, USER);

  const finalRetireReq = { old_uid: old.uid, mode: 'retire', retire_old: true };
  const finalRetireBase = (await json(await app.send('POST', '/api/machines/replacement/preview', finalRetireReq))).preview;
  assert.equal(finalRetireBase.can_apply, true);
  const prevFinalRetire = await attestPreview(app, finalRetireReq, finalRetireBase, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  const applyFinalRetire = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevFinalRetire.plan_id,
    idempotency_key: 'idem-r02-retire',
  });
  assert.equal(applyFinalRetire.status, 200);
  assert.equal(f.ledger.getMachine('dev-ctrl-old'), undefined);

  // Verify real dispatcher:
  // - explicitLoginTask stays blocked (refuses to silently switch to t9!)
  // - managedPinnedTask dispatches cleanly to dev-ctrl-new!
  const launchedTasks: { taskId: string; machine: string; login: string }[] = [];
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    ledger: f.ledger,
    machines,
    executors: ADAPTERS,
    logins: createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS }),
    runTimeoutMs: tuned('run.timeoutMs'),
    outputReady: () => true,
    runner: {
      findMachine: async (_login, offered) => offered.find((m) => m.id === 'dev-ctrl-new'),
      launch: async (run) => {
        launchedTasks.push({ taskId: run.task_id, machine: run.machine_id!, login: run.login_id! });
      },
      watch: async () => {},
      sweep: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
    },
    log: () => {},
  });
  await dispatcher.tick();
  assert.ok(
    launchedTasks.some((l) => l.taskId === managedPinnedTask.id && l.machine === 'dev-ctrl-new'),
    `合法接替后的固定机任务应可派发到 dev-ctrl-new，实际: ${JSON.stringify(launchedTasks)}`,
  );
  assert.ok(
    !launchedTasks.some((l) => l.taskId === explicitLoginTask.id),
    `显式绑定旧机登录的排队任务绝不可静默切换到其他账号派发，实际: ${JSON.stringify(launchedTasks)}`,
  );
});

test('R-01 & R-03: decision mutations rejected with 409 PLAN_DECISION_MISMATCH, last default source requires confirmation, idempotency conflict 409, and login-only projects surfaced', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-dec-new']),
    dirsByMachine: new Map([['dev-dec-new', new Set(['/work/dir-a', '/work/dir-b'])]]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { app } = await makeAppWithL2(t, f, makeFakeNodes(f.ledger, state));
  const old = seedMachineWithLogins(f, 'dev-dec-old', 'node-dec-old');
  holdMachine(f.ledger, testMachine('dev-dec-new', 'dev-dec-new.local', 'node-dec-new'));
  const newUid = f.ledger.getMachine('dev-dec-new')!.uid;

  // P1: single (last/only) default folder source on dev-dec-old
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/dir-a' }],
  })).status, 200);
  const srcId = f.ledger.projectSources(f.projectId)[0]!.id;

  // P2: ONLY references old machine's local login in logins_json (not in machines_json or sources_json!)
  const pLoginOnly = f.ledger.createProject({ name: 'Login Only Project', logins: [old.claudeLoginId], loginMode: 'selected' }, USER);

  // 1. Preview MUST include login-only project P2! Complete real L2 project.machines.update for P1 first.
  const reqA = {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: false,
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remap', path: '/work/dir-a' }],
  };
  const baseA = await approveScopeHandoffs(app, reqA);
  assert.equal(baseA.can_apply, true);
  assert.ok(
    baseA.projects.some((p: any) => p.project_id === pLoginOnly),
    '仅引用旧机本地登录的项目必须出现在预览影响列表中',
  );
  const prevA = await attestPreview(app, reqA, baseA, { confirm_l2_changes: true });

  // 2. R-01: Mutating target path to ANOTHER valid dir (/work/dir-b) on apply or preview CAS -> 409 PLAN_DECISION_MISMATCH, zero writes!
  const dumpBeforeMut = businessDump(f);
  const mutPathRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevA.plan_id,
    idempotency_key: 'idem-mut-path',
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remap', path: '/work/dir-b' }],
  });
  assert.equal(mutPathRes.status, 409);
  assert.equal((await json(mutPathRes)).code, 'PLAN_DECISION_MISMATCH');
  assert.deepEqual(businessDump(f), dumpBeforeMut);

  // 3. R-01: Mutating retire_old from false -> true with prevA expected_decision_hash -> 409 PLAN_DECISION_MISMATCH, zero writes!
  const mutRetireRes = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remap', path: '/work/dir-a' }],
    expected_plan_id: baseA.plan_id,
    expected_decision_hash: baseA.decision_hash,
    expected_state_fingerprint: baseA.state_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(mutRetireRes.status, 409);
  assert.equal((await json(mutRetireRes)).code, 'PLAN_DECISION_MISMATCH');
  assert.deepEqual(businessDump(f), dumpBeforeMut);

  // 4. Removing the LAST / ONLY default source MUST require confirm_default_changes!
  const reqRemoveLast = {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: false,
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remove' }],
  };
  const baseRemoveLast = (await json(await app.send('POST', '/api/machines/replacement/preview', reqRemoveLast))).preview;
  const prevRemoveLast = await attestPreview(app, reqRemoveLast, baseRemoveLast, { confirm_l2_changes: true });
  assert.equal(prevRemoveLast.default_source_changes.length, 1, '删除唯一/最后一个默认来源也必须纳入 default_source_changes');
  const noDefConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevRemoveLast.plan_id,
    idempotency_key: 'idem-no-last-default',
  });
  assert.equal(noDefConfirm.status, 400);
  assert.deepEqual(businessDump(f), dumpBeforeMut);

  // 5. R-03: Commit prevA with idempotency_key='idem-r03-1', verify exact replay succeeds AND mutated replay fails with 409 IDEMPOTENCY_CONFLICT!
  const commitRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevA.plan_id,
    idempotency_key: 'idem-r03-1',
  });
  assert.equal(commitRes.status, 200);
  const commitBody = await json(commitRes);
  assert.equal(commitBody.idempotent_replay, false);

  // Verify audit action is strictly `machine.replace`
  const auditRow = f.peek<{ action: string }>("SELECT action FROM change WHERE action IN ('machine.replace', 'machine.retire_cleanup') ORDER BY seq DESC LIMIT 1")[0];
  assert.equal(auditRow?.action, 'machine.replace');

  // Exact replay after commit (even though DB state has changed!) MUST return 200 idempotent_replay: true!
  const replaySame = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevA.plan_id,
    idempotency_key: 'idem-r03-1',
  });
  assert.equal(replaySame.status, 200);
  assert.equal((await json(replaySame)).idempotent_replay, true);

  // Reusing SAME idempotency_key with a DIFFERENT plan_id MUST return 409 IDEMPOTENCY_CONFLICT!
  const replayConflict = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevRemoveLast.plan_id,
    idempotency_key: 'idem-r03-1',
  });
  assert.equal(replayConflict.status, 409);
  assert.equal((await json(replayConflict)).code, 'IDEMPOTENCY_CONFLICT');

  // Concurrent placement change (enabling controller on old machine between preview and apply) -> 409 PLAN_STALE!
  const reqBeforePlacement = { old_uid: old.uid, mode: 'retire', retire_old: true };
  const baseBeforePlacement = (await json(await app.send('POST', '/api/machines/replacement/preview', reqBeforePlacement))).preview;
  assert.equal(baseBeforePlacement.can_apply, true);
  const prevBeforePlacement = await attestPreview(app, reqBeforePlacement, baseBeforePlacement, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine',
    placement_machines: [old.uid],
    local_access: 'controller',
  }, USER);
  const stalePlacementRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevBeforePlacement.plan_id,
    idempotency_key: 'idem-stale-placement',
  });
  assert.equal(stalePlacementRes.status, 409);
  assert.equal((await json(stalePlacementRes)).code, 'PLAN_STALE');
  assert.ok(f.ledger.getMachine('dev-dec-old'), '并发开启 controller 放置后拒绝退役，零写入');
});

test('WP0 v72 integration: replacementStore SQLite persistence across reopen, strict isReplacementApply, task.machine_uid sync, and no name-only authorization without UID', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-v72-new']),
    dirsByMachine: new Map([['dev-v72-new', new Set(['/work/v72'])]]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const { app } = await makeAppWithL2(t, f, makeFakeNodes(f.ledger, state), {
    revokeDesktopBindings: (machineUid: string, _ctx, db) => {
      const ids = db!.all<{ install_id: string }>('SELECT install_id FROM desktop_client WHERE machine_uid = ? AND revoked_at IS NULL', machineUid).map((r) => r.install_id);
      if (ids.length > 0) {
        db!.run(`UPDATE desktop_client SET revoked_at = '2026-12-14T11:30:00.000Z' WHERE machine_uid = ? AND revoked_at IS NULL`, machineUid);
      }
      return { revoked_install_ids: ids };
    },
  });
  const { accounts, machines } = app;
  accounts.setCredential('t1', 'test-fixture-token', USER);
  const old = seedMachineWithLogins(f, 'dev-v72-old', 'node-v72-old');
  holdMachine(f.ledger, testMachine('dev-v72-new', 'dev-v72-new.local', 'node-v72-new'));
  const newM = f.ledger.getMachine('dev-v72-new')!;

  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    logins: ['t1'],
    login_mode: 'selected',
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/v72' }],
  })).status, 200);

  // Task A: verified v72 pin (machine_uid === old.uid) -> MUST repin both machine_uid and machine_id!
  const verifiedTask = f.ledger.createTask({
    projectId: f.projectId,
    title: 'Verified UID pinned task',
    goal: 'repin uid + id',
    acceptance: 'ok',
    machineId: 'dev-v72-old',
  }, USER);
  f.ledger.queueTask(verifiedTask.id, USER);
  assert.equal(f.ledger.getTask(verifiedTask.id).machine_uid, old.uid);

  // Task B: legacy unverified pin (machine_id === 'dev-v72-old', machine_uid === NULL) -> MUST NEVER be auto-repinned or authorized by name!
  const legacyNoUidTask = f.ledger.createTask({
    projectId: f.projectId,
    title: 'Legacy name-only task without UID',
    goal: 'stay unverified',
    acceptance: 'ok',
    machineId: 'dev-v72-old',
  }, USER);
  f.ledger.queueTask(legacyNoUidTask.id, USER);
  f.force('UPDATE task SET machine_uid = NULL WHERE id = ?', legacyNoUidTask.id);
  assert.equal(f.ledger.getTask(legacyNoUidTask.id).machine_uid, null);

  // Desktop client bound to old.uid -> surfaced as not-copied warning and NEVER mutated/copied!
  f.force(
    `INSERT INTO desktop_client(install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id)
     VALUES ('desk-v72-1', 'host-1', 'pk-v72-1', 'Old Desktop', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-v72-old')`,
    old.uid,
  );

  // 1. Preview WITHOUT confirmations persists plan in SQLite `machine_replacement_plan`,
  //    flags legacy task as unverified (NOT repin), and completes L2 project.machines.update before confirm!
  const v72Req = { old_uid: old.uid, mode: 'replace', target_uid: newM.uid, retire_old: true };
  const unconfirmedPrev = await approveScopeHandoffs(app, v72Req);
  assert.equal(unconfirmedPrev.can_apply, true);
  assert.equal(unconfirmedPrev.confirmed, false);
  assert.equal(unconfirmedPrev.old_registration.desktop_client_count, 1);
  assert.ok(unconfirmedPrev.warnings.some((w: any) => w.code === 'desktop_clients_not_copied'));
  assert.ok(unconfirmedPrev.warnings.some((w: any) => w.code === 'unverified_task_machine_pin'));

  const projImpact = unconfirmedPrev.projects.find((p: any) => p.project_id === f.projectId);
  const verifiedImpact = projImpact.unfinished_tasks.find((tItem: any) => tItem.task_id === verifiedTask.id);
  const legacyImpact = projImpact.unfinished_tasks.find((tItem: any) => tItem.task_id === legacyNoUidTask.id);
  assert.equal(verifiedImpact.action, 'repin');
  assert.equal(legacyImpact.action, 'keep_history', '无 UID 旧任务绝不可自动改派');
  assert.equal(legacyImpact.has_unverified_machine_pin, true);

  // Verify SQLite persistence in `machine_replacement_plan` via `ledger.replacementStore.get(...)` across reopen!
  const storedRow = f.peek<{ plan_id: string; actor_id: string; scope_hash: string; decision_hash: string }>(
    'SELECT plan_id, actor_id, scope_hash, decision_hash FROM machine_replacement_plan WHERE plan_id = ?',
    unconfirmedPrev.plan_id,
  )[0];
  assert.ok(storedRow, '预览计划必须持久化写入 v72 machine_replacement_plan 表');
  assert.equal(storedRow.decision_hash, unconfirmedPrev.decision_hash);
  const reopened = openLedger(join(f.dir, 'ledger.db'));
  try {
    const plan = reopened.replacementStore.get(storedRow.actor_id, storedRow.scope_hash, storedRow.plan_id);
    assert.ok(plan, '重启重开账本后仍可通过 ledger.replacementStore.get 读取已持久化的计划');
    assert.equal(plan.decision.old_uid, old.uid);
    assert.equal(plan.decision.target_uid, newM.uid);
    assert.equal(reopened.replacementStore.get('other-actor', storedRow.scope_hash, storedRow.plan_id), undefined);
    assert.equal(reopened.replacementStore.get(storedRow.actor_id, 'other-scope', storedRow.plan_id), undefined);
  } finally {
    reopened.close();
  }

  // Applying unconfirmed plan with strict { plan_id, idempotency_key } MUST be rejected (400)!
  const unconfirmedApply = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: unconfirmedPrev.plan_id,
    idempotency_key: 'idem-v72-unconfirmed',
  });
  assert.equal(unconfirmedApply.status, 400);

  // 2. Confirmed preview mints confirmed plan_id bound to expected_plan_id, expected_decision_hash & expected_state_fingerprint.
  const confirmedPrev = await attestPreview(app, v72Req, unconfirmedPrev, {
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(confirmedPrev.confirmed, true);

  // Extra/override field in /apply MUST fail isReplacementApply and return 409 PLAN_DECISION_MISMATCH!
  const overridePayload = {
    plan_id: confirmedPrev.plan_id,
    idempotency_key: 'idem-v72-override',
    override_decision: { retire_old: false },
  };
  assert.equal(isReplacementApply(overridePayload), false);
  const overrideRes = await app.send('POST', '/api/machines/replacement/apply', overridePayload);
  assert.equal(overrideRes.status, 409);
  assert.equal((await json(overrideRes)).code, 'PLAN_DECISION_MISMATCH');

  // Cross-session isolation: another signed-in browser session CANNOT apply Session A's plan_id!
  const otherCookie = await app.signIn();
  const hijackRes = await fetch(`${app.url}/api/machines/replacement/apply`, {
    method: 'POST',
    headers: { Cookie: otherCookie, ...app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ plan_id: confirmedPrev.plan_id, idempotency_key: 'idem-v72-hijack' }),
  });
  assert.equal(hijackRes.status, 409);
  assert.equal((await json(hijackRes)).code, 'PLAN_DECISION_MISMATCH');

  // Strict { plan_id, idempotency_key } succeeds!
  const applyPayload = {
    plan_id: confirmedPrev.plan_id,
    idempotency_key: 'idem-v72-commit-1',
  };
  assert.equal(isReplacementApply(applyPayload), true);
  const applyRes = await app.send('POST', '/api/machines/replacement/apply', applyPayload);
  assert.equal(applyRes.status, 200);
  const applyBody = await json(applyRes);
  assert.equal(applyBody.ok, true);
  assert.equal(applyBody.idempotent_replay, false);
  assert.equal(applyBody.retired_old, true);

  // Verify idempotent replay survives ledger reopen/restart from SQLite `machine_replacement_plan`!
  const reopenedAfterApply = openLedger(join(f.dir, 'ledger.db'));
  try {
    const restartedReplay = reopenedAfterApply.replacementStore.findReplay(
      'idem-v72-commit-1',
      confirmedPrev.plan_id,
      storedRow.actor_id,
      storedRow.scope_hash,
    );
    assert.ok(restartedReplay, '重启重开账本后仍可按 idempotency_key 幂等重放');
    assert.equal(restartedReplay.idempotent_replay, true);
    assert.equal(restartedReplay.audit_seq, applyBody.audit_seq);
  } finally {
    reopenedAfterApply.close();
  }

  // Task A has BOTH machine_uid AND machine_id updated to newM!
  const verifiedAfter = f.ledger.getTask(verifiedTask.id);
  assert.equal(verifiedAfter.machine_uid, newM.uid, '合法改派必须同步更新 task.machine_uid');
  assert.equal(verifiedAfter.machine_id, newM.id, '合法改派必须同步更新 task.machine_id');

  // Task B (legacy no-UID pin) MUST remain untouched (machine_uid === null, machine_id === 'dev-v72-old')!
  const legacyAfter = f.ledger.getTask(legacyNoUidTask.id);
  assert.equal(legacyAfter.machine_uid, null, '无 UID 旧任务绝不可被回填或改绑 machine_uid');
  assert.equal(legacyAfter.machine_id, 'dev-v72-old', '无 UID 旧任务绝不可按名称自动改派');

  // desktop_client row MUST NOT be copied or rewritten to newM, and on retire is permanently revoked via #225 seam!
  const deskRow = f.peek<{ machine_uid: string | null; revoked_at: string | null }>('SELECT machine_uid, revoked_at FROM desktop_client WHERE install_id = ?', 'desk-v72-1')[0];
  assert.equal(deskRow?.machine_uid, old.uid, '接替绝不复制或改写 desktop_client 绑定');
  assert.ok(deskRow?.revoked_at !== null, '退役旧机时必须经 #225 契约同步撤销旧机桌面端绑定');

  // Real dispatcher: Task A dispatches to newM; Task B stays blocked (unverified pin)!
  const launched: { taskId: string; machine: string }[] = [];
  const dispatcher = createDispatcher({
    ...DISPATCH_TUNED,
    ledger: f.ledger,
    machines,
    executors: ADAPTERS,
    logins: createLogins({ ledger: f.ledger, accounts, executors: ADAPTERS }),
    runTimeoutMs: tuned('run.timeoutMs'),
    outputReady: () => true,
    runner: {
      findMachine: async (_login, offered) => offered.find((m) => m.id === newM.id),
      launch: async (run) => { launched.push({ taskId: run.task_id, machine: run.machine_id! }); },
      watch: async () => {},
      sweep: async () => {},
      lostCandidates: () => [],
      presume: async () => 'unknown',
    },
    log: () => {},
  });
  await dispatcher.tick();
  assert.ok(launched.some((l) => l.taskId === verifiedTask.id && l.machine === newM.id));
  assert.ok(!launched.some((l) => l.taskId === legacyNoUidTask.id), '无 UID 旧任务在真实派发中绝不可放行');

  // Same { plan_id, idempotency_key } replay returns 200 idempotent_replay: true!
  const replayRes = await app.send('POST', '/api/machines/replacement/apply', applyPayload);
  assert.equal(replayRes.status, 200);
  assert.equal((await json(replayRes)).idempotent_replay, true);

  // Same idempotency_key with a DIFFERENT plan_id returns 409 IDEMPOTENCY_CONFLICT!
  const conflictRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: unconfirmedPrev.plan_id,
    idempotency_key: 'idem-v72-commit-1',
  });
  assert.equal(conflictRes.status, 409);
  assert.equal((await json(conflictRes)).code, 'IDEMPOTENCY_CONFLICT');

  // Name-only stale lookup (passing machine name instead of UID when no registration has that UID) MUST NOT match or restore authorization!
  const nameOnlyPrev = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: 'dev-v72-old',
    mode: 'replace',
    target_uid: newM.uid,
  });
  assert.equal(nameOnlyPrev.status, 400, '旧登记无 UID 时不可按名称恢复授权或匹配项目');
});

test('L2 hardening (Gaps 1-3): agent.placement.set readonly/controller L2, project.machines.update real L2 gate + negative controls, desktop_client seam, and dangling router_account cleanup', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-l2-new', 'dev-l2-keep']),
    dirsByMachine: new Map([
      ['dev-l2-new', new Set(['/work/l2-a', '/work/l2-b'])],
    ]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const customNodes = makeFakeNodes(f.ledger, state);
  const settings = createSettings({ ledger: f.ledger });
  const loginsView = {
    get: (id: string) => f.ledger.getAccount(id) ?? f.ledger.getMachineLoginById(id),
    list: () => [...f.ledger.listAccounts(), ...f.ledger.listMachineLogins()],
  };
  const configProposals = createConfigProposals({
    ledger: f.ledger,
    settings,
    logins: loginsView,
    connected: customNodes.connected,
  });
  const app = await consoleApp(t, { f, nodes: customNodes, configProposals });

  const old = seedMachineWithLogins(f, 'dev-l2-old', 'node-l2-old');
  holdMachine(f.ledger, testMachine('dev-l2-new', 'dev-l2-new.local', 'node-l2-new'));
  const newM = f.ledger.getMachine('dev-l2-new')!;
  holdMachine(f.ledger, testMachine('dev-l2-keep', 'dev-l2-keep.local', 'node-l2-keep'));
  const keepM = f.ledger.getMachine('dev-l2-keep')!;

  // P1: sole machine = old.uid, readonly placement on old.uid (project router) + readonly lead on old.uid,
  //     AND router_account bound to old machine login!
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
    logins: ['t1', old.claudeLoginId],
    login_mode: 'selected',
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/l2-a' }],
  })).status, 200);
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine',
    placement_machines: [old.uid],
    offline_policy: 'queue',
    local_access: 'readonly',
  }, USER);
  f.ledger.setProjectRouter(f.projectId, old.claudeLoginId, null, USER);
  const lead = f.ledger.createLead(f.projectId, {
    name: 'Readonly Lead',
    charter: 'inspect',
    placement_mode: 'machine',
    placement_machines: [old.uid],
    local_access: 'readonly',
  }, USER);
  // Second lead whose placement is already on host (or legacy dangling binding) with old machine login,
  // to verify retiring old.uid clears dangling project_lead.router_account too!
  const leadDangling = f.ledger.createLead(f.projectId, {
    name: 'Dangling Login Lead',
    charter: 'inspect',
  }, USER);
  f.force('UPDATE project_lead SET router_account = ? WHERE id = ?', old.claudeLoginId, leadDangling.id);

  // P2: multi-machine [old.uid, keepM.uid], managed router_account = t1 (must NOT be cleared on retire!).
  const p2Id = f.ledger.createProject({ name: 'Multi Machine L2' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [old.uid, keepM.uid],
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/l2-b' }],
  })).status, 200);
  f.ledger.setProjectRouter(p2Id, 't1', null, USER);

  // Desktop clients: one on old.uid (to test fail-closed without seam & targeted revoke), one on keepM.uid (must NEVER be revoked!).
  f.force(
    `INSERT INTO desktop_client(install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id)
     VALUES ('desk-old-1', 'host-l2', 'pk-old-1', 'Old Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-l2-old'),
            ('desk-keep-1', 'host-l2', 'pk-keep-1', 'Keep Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-l2-keep')`,
    old.uid, keepM.uid,
  );

  // Gap 1: Even READONLY placements (both project router & domain lead) MUST require L2 agent.placement.set!
  const p1 = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: true,
  }));
  assert.equal(p1.preview.placement_handoffs.length, 2);
  assert.ok(
    p1.preview.placement_handoffs.every((h: any) => h.required_action === 'agent.placement.set' && h.required_risk_level === 'L2'),
    `readonly 总控与分管放置交接也必须标为 L2: ${JSON.stringify(p1.preview.placement_handoffs)}`,
  );

  // Gap 2: Preview MUST surface machine_scope_handoffs & block /apply with machine_scope_requires_l2!
  assert.equal(p1.preview.can_apply, false);
  assert.ok(Array.isArray(p1.preview.machine_scope_handoffs) && p1.preview.machine_scope_handoffs.length === 2);
  assert.ok(p1.preview.blockers.some((b: any) => b.code === 'machine_scope_requires_l2'));

  // Gap 3: Without #225 desktop revoke seam, retire_old=true with active desktop_client MUST fail closed!
  assert.ok(p1.preview.blockers.some((b: any) => b.code === 'desktop_client_revoke_unavailable'));

  // Gap 2 negative control: omitting expected_plan_id / expected_decision_hash / expected_state_fingerprint on confirmation MUST fail 400!
  const missingAttest = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    confirm_l2_changes: true,
  });
  assert.equal(missingAttest.status, 400, '确认提交禁止省略 expected_plan_id / expected_decision_hash / expected_state_fingerprint');

  // Gap 2 negative control: calling /apply without completing project.machines.update L2 approval -> 409 MACHINE_SCOPE_REQUIRES_L2, ZERO business writes!
  const dumpBefore = businessDump(f);
  const directApplyNoL2 = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: p1.preview.plan_id,
    idempotency_key: 'idem-no-l2-scope',
  });
  assert.equal(directApplyNoL2.status, 409);
  assert.equal((await json(directApplyNoL2)).code, 'MACHINE_SCOPE_REQUIRES_L2');
  assert.deepEqual(businessDump(f), dumpBefore);

  // Stage L2 project.machines.update proposals bound to the preview plan (retire_old: false so desktop_client on kept machine is NOT blocked).
  const baseKeepOld = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
  }));
  assert.ok(!baseKeepOld.preview.blockers.some((b: any) => b.code === 'desktop_client_revoke_unavailable'), '不退役旧机时不阻断旧机桌面端绑定');
  const staged = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    stage_machine_scope_proposals: true,
    expected_plan_id: baseKeepOld.preview.plan_id,
    expected_decision_hash: baseKeepOld.preview.decision_hash,
    expected_state_fingerprint: baseKeepOld.preview.state_fingerprint,
  }));
  assert.equal(staged.preview.machine_scope_handoffs.length, 2);
  const propP1 = staged.preview.machine_scope_handoffs.find((h: any) => h.project_id === f.projectId);
  const propP2 = staged.preview.machine_scope_handoffs.find((h: any) => h.project_id === p2Id);
  assert.ok(propP1?.proposal_id && propP1.proposal_status === 'pending');
  assert.ok(propP2?.proposal_id && propP2.proposal_status === 'pending');

  // Wrong actor (Session B) CANNOT approve Session A's staged project.machines.update L2 proposal!
  const otherCookie = await app.signIn();
  const wrongActorApprove = await fetch(`${app.url}/api/config-proposals/${encodeURIComponent(propP1.proposal_id)}/approve`, {
    method: 'POST',
    headers: { Cookie: otherCookie, ...app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'hijack' }),
  });
  assert.ok(wrongActorApprove.status === 403 || wrongActorApprove.status === 409, `错会话批准必须拒绝，实际 ${wrongActorApprove.status}`);

  // Owner approves P1 ONLY via real POST /api/config-proposals/:id/approve -> P1 machines_json updated via project.machines.update!
  const approveP1 = await app.send('POST', `/api/config-proposals/${encodeURIComponent(propP1.proposal_id)}/approve`, { note: 'L2 ok P1' });
  assert.equal(approveP1.status, 200);
  assert.deepEqual(f.ledger.projectMachines(f.projectId), { machines: [{ uid: newM.uid, name: 'dev-l2-new' }], gone: 0 });

  // Old plan_id is now STALE (409 PLAN_STALE)!
  const staleOldPlan = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: baseKeepOld.preview.plan_id,
    idempotency_key: 'idem-stale-after-p1',
  });
  assert.equal(staleOldPlan.status, 409);
  assert.equal((await json(staleOldPlan)).code, 'PLAN_STALE');

  // Approving P2 via real POST /api/config-proposals/:id/approve clears all machine_scope_handoffs!
  const approveP2 = await app.send('POST', `/api/config-proposals/${encodeURIComponent(propP2.proposal_id)}/approve`, { note: 'L2 ok P2' });
  assert.equal(approveP2.status, 200);
  assert.deepEqual(
    f.ledger.projectMachines(p2Id).machines.map((m) => m.uid).sort(),
    [newM.uid, keepM.uid].sort(),
  );

  // Fresh re-preview has ZERO machine_scope_handoffs, attests with mandatory expected_* fields, and strict /apply migrates sources WITHOUT revoking old desktop_client or clearing router_account (since retire_old=false)!
  const afterScopePrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
  }));
  assert.equal(afterScopePrev.preview.machine_scope_handoffs.length, 0);
  assert.equal(afterScopePrev.preview.can_apply, true);
  const attestedKeepOld = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    confirm_l2_changes: true,
    expected_plan_id: afterScopePrev.preview.plan_id,
    expected_decision_hash: afterScopePrev.preview.decision_hash,
    expected_state_fingerprint: afterScopePrev.preview.state_fingerprint,
  }));
  const applyKeepOldRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: attestedKeepOld.preview.plan_id,
    idempotency_key: 'idem-l2-keep-old-done',
  });
  assert.equal(applyKeepOldRes.status, 200);
  // Keep-old MUST NOT revoke old desktop_client or clear old router_account!
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-1')[0]?.revoked_at, null);
  assert.equal(f.ledger.getProject(f.projectId).router_account, old.claudeLoginId);
  assert.equal(f.ledger.findLead(leadDangling.id)!.router_account, old.claudeLoginId);

  // Now test final RETIRE with #225 desktop revoke seam wired + placements moved via real L2 agent.placement.set!
  // 1) Move placements via agent.placement.set (verifying L2 approval required even for readonly!).
  settings.set('config.agentAutoApply', true, USER);
  const pPlacementProp = configProposals.proposeAction({
    actionId: 'agent.placement.set',
    params: { project_id: f.projectId, placement_mode: 'host', placement_machines: [], local_access: 'readonly' },
    projectId: f.projectId,
    actor: 'router',
    origin: 'internal',
    reason: '接替前迁移总控放置',
  });
  assert.equal(pPlacementProp.auto_applied, false, 'readonly 总控放置变更也绝不得自动生效');
  assert.equal(pPlacementProp.proposal.risk_level, 'L2');
  configProposals.approve(pPlacementProp.proposal.id, USER, 'ok');

  const leadPlacementProp = configProposals.proposeAction({
    actionId: 'agent.placement.set',
    params: { project_id: f.projectId, lead_id: lead.id, placement_mode: 'host', placement_machines: [], local_access: 'readonly' },
    projectId: f.projectId,
    actor: 'router',
    origin: 'internal',
    reason: '接替前迁移分管放置',
  });
  assert.equal(leadPlacementProp.auto_applied, false, 'readonly 分管放置变更也绝不得自动生效');
  assert.equal(leadPlacementProp.proposal.risk_level, 'L2');
  configProposals.approve(leadPlacementProp.proposal.id, USER, 'ok');

  // 2) Test targeted desktop_client revocation via #225 minimal seam + dangling router_account cleanup on retire!
  const revokedCalls: string[] = [];
  const appWithDesktopSeam = await consoleApp(t, {
    f,
    nodes: customNodes,
    configProposals,
    revokeDesktopBindings: (machineUid: string, _ctx, db) => {
      revokedCalls.push(machineUid);
      const ids = db!.all<{ install_id: string }>('SELECT install_id FROM desktop_client WHERE machine_uid = ? AND revoked_at IS NULL', machineUid).map((r) => r.install_id);
      if (ids.length > 0) {
        db!.run(`UPDATE desktop_client SET revoked_at = '2026-12-14T11:00:00.000Z' WHERE machine_uid = ? AND revoked_at IS NULL`, machineUid);
      }
      return { revoked_install_ids: ids };
    },
  });
  const retirePrev = await json(await appWithDesktopSeam.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'retire',
    retire_old: true,
  }));
  assert.equal(retirePrev.preview.can_apply, true, `got blockers: ${JSON.stringify(retirePrev.preview.blockers)}`);
  const retireAttested = await json(await appWithDesktopSeam.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'retire',
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
    expected_plan_id: retirePrev.preview.plan_id,
    expected_decision_hash: retirePrev.preview.decision_hash,
    expected_state_fingerprint: retirePrev.preview.state_fingerprint,
  }));
  const retireRes = await appWithDesktopSeam.send('POST', '/api/machines/replacement/apply', {
    plan_id: retireAttested.preview.plan_id,
    idempotency_key: 'idem-l2-final-retire',
  });
  assert.equal(retireRes.status, 200);
  assert.deepEqual(revokedCalls, [old.uid]);
  // Old desktop_client is permanently revoked (and SQLite trigger forbids resurrection!), while keepM's desktop_client is untouched!
  assert.ok(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-1')[0]?.revoked_at !== null);
  assert.throws(() => f.force("UPDATE desktop_client SET revoked_at = NULL WHERE install_id = 'desk-old-1'"), /DEVICE_REVOKED/);
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-keep-1')[0]?.revoked_at, null, '不得误撤销其他保留设备的桌面端绑定');

  // Dangling router_account on P1 & Lead cleared with audit, while P2's managed t1 router_account is untouched!
  assert.equal(f.ledger.getProject(f.projectId).router_account, null, '退役后必须清空项目悬空的旧机 router_account');
  assert.equal(f.ledger.findLead(leadDangling.id)!.router_account, null, '退役后必须清空分管悬空的旧机 router_account');
  assert.equal(f.ledger.getProject(p2Id).router_account, 't1', '其他项目的托管 router_account 不得被误清');
});

test('L2 negative controls & stale cleanup: widen_all via project.machines.update, concurrent edit/revocation rejects L2 approve, and stale !oldMachine cleans dangling router_account & desktop_client', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-neg-new', 'dev-neg-other']),
    dirsByMachine: new Map(),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const customNodes = makeFakeNodes(f.ledger, state);
  const { app } = await makeAppWithL2(t, f, customNodes);

  const old = seedMachineWithLogins(f, 'dev-neg-old', 'node-neg-old');
  holdMachine(f.ledger, testMachine('dev-neg-new', 'dev-neg-new.local', 'node-neg-new'));
  const newM = f.ledger.getMachine('dev-neg-new')!;
  holdMachine(f.ledger, testMachine('dev-neg-other', 'dev-neg-other.local', 'node-neg-other'));
  const otherM = f.ledger.getMachine('dev-neg-other')!;

  // 1. Concurrent machines_json mutation rejects staged L2 project.machines.update approval!
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
  })).status, 200);
  const repBase = (await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
  }))).preview;
  const repStaged = (await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    stage_machine_scope_proposals: true,
    expected_plan_id: repBase.plan_id,
    expected_decision_hash: repBase.decision_hash,
    expected_state_fingerprint: repBase.state_fingerprint,
  }))).preview;
  const propId1 = repStaged.machine_scope_handoffs[0].proposal_id;
  assert.ok(propId1);
  // Concurrent edit to machines_json invalidates the staged L2 proposal -> 409, zero writes!
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid, otherM.uid],
  })).status, 200);
  const staleApprove = await app.send('POST', `/api/config-proposals/${encodeURIComponent(propId1)}/approve`, { note: 'stale' });
  assert.equal(staleApprove.status, 409, '并发修改 project.machines_json 后必须拒绝旧 L2 提案批准');
  assert.deepEqual(
    f.ledger.projectMachines(f.projectId).machines.map((m) => m.uid).sort(),
    [old.uid, otherM.uid].sort(),
  );

  // 2. Concurrent target revocation rejects staged L2 project.machines.update approval!
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [old.uid],
  })).status, 200);
  const revBase = (await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
  }))).preview;
  const revStaged = (await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    stage_machine_scope_proposals: true,
    expected_plan_id: revBase.plan_id,
    expected_decision_hash: revBase.decision_hash,
    expected_state_fingerprint: revBase.state_fingerprint,
  }))).preview;
  const propId2 = revStaged.machine_scope_handoffs[0].proposal_id;
  f.ledger.deleteMachine('dev-neg-new', USER);
  const revokedApprove = await app.send('POST', `/api/config-proposals/${encodeURIComponent(propId2)}/approve`, { note: 'revoked target' });
  assert.ok(revokedApprove.status === 400 || revokedApprove.status === 409, `并发撤销目标机后必须拒绝旧 L2 提案批准，实际 ${revokedApprove.status}`);
  assert.deepEqual(f.ledger.projectMachines(f.projectId), { machines: [{ uid: old.uid, name: 'dev-neg-old' }], gone: 0 });

  // 3. Explicit widen_all goes through real L2 project.machines.update -> machines_json becomes []!
  const widenReq = {
    old_uid: old.uid,
    mode: 'retire',
    retire_old: false,
    sole_machine_decisions: [{ project_id: f.projectId, action: 'widen_all' }],
  };
  const widenBase = (await json(await app.send('POST', '/api/machines/replacement/preview', widenReq))).preview;
  assert.equal(widenBase.machine_scope_handoffs.length, 1);
  assert.equal(widenBase.machine_scope_handoffs[0].widens_all, true);
  assert.deepEqual(widenBase.machine_scope_handoffs[0].after_machines, []);
  await approveScopeHandoffs(app, widenReq, widenBase);
  assert.deepEqual(f.ledger.projectMachines(f.projectId), { machines: [], gone: 0 });
  assert.equal(f.ledger.machineAllowedFor(f.projectId, f.ledger.getMachine('dev-neg-other')!), true);

  // 4. Stale cleanup (!oldMachine): dangling router_account on project + lead AND stale desktop_client fail-closed without seam, succeed with seam!
  const staleProjId = f.ledger.createProject({ name: 'Stale Dangling Project' }, USER);
  f.ledger.setProjectRouter(staleProjId, old.claudeLoginId, null, USER);
  const staleLead = f.ledger.createLead(staleProjId, { name: 'Stale Lead', charter: 'clean' }, USER);
  f.force('UPDATE project_lead SET router_account = ? WHERE id = ?', old.claudeLoginId, staleLead.id);
  f.force(
    `INSERT INTO desktop_client(install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id)
     VALUES ('desk-stale-1', 'host-neg', 'pk-stale-1', 'Stale Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-neg-old')`,
    old.uid,
  );
  // Delete old machine directly so it becomes a stale registration (!oldMachine).
  f.ledger.deleteMachine('dev-neg-old', USER);

  // Without #225 seam -> stale cleanup MUST fail closed with desktop_client_revoke_unavailable!
  const staleNoSeam = (await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'retire',
  }))).preview;
  assert.equal(staleNoSeam.old_registration.kind, 'stale');
  assert.equal(staleNoSeam.can_apply, false);
  assert.ok(staleNoSeam.blockers.some((b: any) => b.code === 'desktop_client_revoke_unavailable'));

  // With #225 seam -> stale cleanup revokes desk-stale-1 AND clears dangling project/lead router_account!
  const { app: appSeam } = await makeAppWithL2(t, f, customNodes, {
    revokeDesktopBindings: (machineUid: string, _ctx, db) => {
      const ids = db!.all<{ install_id: string }>('SELECT install_id FROM desktop_client WHERE machine_uid = ? AND revoked_at IS NULL', machineUid).map((r) => r.install_id);
      if (ids.length > 0) {
        db!.run(`UPDATE desktop_client SET revoked_at = '2026-12-14T12:00:00.000Z' WHERE machine_uid = ? AND revoked_at IS NULL`, machineUid);
      }
      return { revoked_install_ids: ids };
    },
  });
  const staleReq = { old_uid: old.uid, mode: 'retire' };
  const stalePrev = (await json(await appSeam.send('POST', '/api/machines/replacement/preview', staleReq))).preview;
  assert.equal(stalePrev.can_apply, true, `stale cleanup expected clean, got ${JSON.stringify(stalePrev.blockers)}`);
  const staleAttested = await attestPreview(appSeam, staleReq, stalePrev, { confirm_l2_changes: true });
  const staleApply = await appSeam.send('POST', '/api/machines/replacement/apply', {
    plan_id: staleAttested.plan_id,
    idempotency_key: 'idem-stale-dangling-1',
  });
  assert.equal(staleApply.status, 200);
  assert.ok(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-stale-1')[0]?.revoked_at !== null);
  assert.equal(f.ledger.getProject(staleProjId).router_account, null, '失效清理必须清空项目悬空的旧机 router_account');
  assert.equal(f.ledger.findLead(staleLead.id)!.router_account, null, '失效清理必须清空分管悬空的旧机 router_account');
});

test('stale deleted UID desktop_client isolation: replace blocks until visible cleanup, zero-project stale UID stays discoverable/cleanable, rollback on port failure, idempotent replay, never touches same-name new UID or kept live machine', async (t) => {
  const f = fixture(t);
  const state: FakeNodeState = {
    connected: new Set(['dev-same', 'dev-kept', 'dev-other']),
    dirsByMachine: new Map([
      ['dev-same', new Set(['/srv/same-app'])],
      ['dev-other', new Set(['/srv/kept-app'])],
    ]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };
  const customNodes = makeFakeNodes(f.ledger, state);

  // 1) Seed old dev-same (will be deleted -> stale UID), live dev-kept (will stay alive with retire_old=false), and dev-other.
  const oldSame = seedMachineWithLogins(f, 'dev-same', 'node-same-v1');
  holdMachine(f.ledger, testMachine('dev-kept', 'dev-kept.local', 'node-kept-1'));
  const keptUid = f.ledger.getMachine('dev-kept')!.uid;
  holdMachine(f.ledger, testMachine('dev-other', 'dev-other.local', 'node-other-1'));
  const otherUid = f.ledger.getMachine('dev-other')!.uid;

  // Project A references oldSame (sole machine + folder source).
  assert.equal((await (await makeAppWithL2(t, f, customNodes)).app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    machines: [oldSame.uid],
    sources: [{ kind: 'folder', machine_uid: oldSame.uid, path: '/srv/same-app' }],
  })).status, 200);
  const srcSameId = f.ledger.projectSources(f.projectId)[0]!.id;

  // Project B references live dev-kept (to prove kept live old device with retire_old=false is separated from deleted old UID).
  const keptProjId = f.ledger.createProject({ name: 'Kept Live Project', machines: [keptUid] }, USER);
  f.force(
    'UPDATE project SET sources_json = ? WHERE id = ?',
    JSON.stringify([{ id: 'src-kept-1', kind: 'folder', machine_uid: keptUid, path: '/srv/kept-app' }]),
    keptProjId,
  );

  // Delete old dev-same, then reinstall SAME-NAME dev-same with a brand-new UID!
  f.ledger.deleteMachine('dev-same', USER);
  holdMachine(f.ledger, testMachine('dev-same', 'dev-same.local', 'node-same-v2'));
  const freshSameUid = f.ledger.getMachine('dev-same')!.uid;
  assert.notEqual(freshSameUid, oldSame.uid);

  // Seed desktop_client rows on: (a) deleted oldSame.uid, (b) same-name freshSameUid, (c) kept live keptUid!
  f.force(
    `INSERT INTO desktop_client(install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id)
     VALUES ('desk-old-same', 'host-s', 'pk-old-same', 'Old Same Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-same-v1'),
            ('desk-new-same', 'host-s', 'pk-new-same', 'Fresh Same Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-same-v2'),
            ('desk-kept-live', 'host-s', 'pk-kept-live', 'Kept Live Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-kept-1')`,
    oldSame.uid, freshSameUid, keptUid,
  );

  const revokeCalls: string[] = [];
  let failMode: 'none' | 'throw' | 'noop' = 'none';
  const desktopPort: NonNullable<NonNullable<Parameters<typeof consoleApp>[1]>['revokeDesktopBindings']> = (machineUid, _ctx, db) => {
    revokeCalls.push(machineUid);
    if (failMode === 'throw') throw new Error('simulated desktop revoke failure');
    if (failMode === 'noop') return { revoked_install_ids: [] };
    const ids = db!.all<{ install_id: string }>(
      'SELECT install_id FROM desktop_client WHERE machine_uid = ? AND revoked_at IS NULL',
      machineUid,
    ).map((r) => r.install_id);
    if (ids.length > 0) {
      db!.run(`UPDATE desktop_client SET revoked_at = '2026-12-14T12:30:00.000Z' WHERE machine_uid = ? AND revoked_at IS NULL`, machineUid);
    }
    return { revoked_install_ids: ids };
  };
  const { app: appNoPort } = await makeAppWithL2(t, f, customNodes);
  const { app: appWithPort } = await makeAppWithL2(t, f, customNodes, { revokeDesktopBindings: desktopPort });

  // A. Separation check: live dev-kept with retire_old=false MUST NOT block or revoke its desktop_client!
  const keptReq = { old_uid: keptUid, mode: 'replace', target_uid: otherUid, retire_old: false };
  const keptBase = await approveScopeHandoffs(appWithPort, keptReq);
  assert.equal(keptBase.can_apply, true, '仍存在且明确保留的旧机(retire_old=false)不应被桌面绑定阻断');
  const keptAttested = await attestPreview(appWithPort, keptReq, keptBase, { confirm_l2_changes: true });
  assert.equal((await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: keptAttested.plan_id,
    idempotency_key: 'idem-kept-live-1',
  })).status, 200);
  assert.equal(revokeCalls.length, 0, '保留仍存在的旧机时绝不调用 desktop_client 撤销端口');
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-kept-live')[0]?.revoked_at, null);

  // B. Counter-example 1: deleted oldSame.uid + active desktop_client + mode='replace' (same-name new UID)
  //    MUST NOT silently omit or silently widen revocation — MUST explicitly block even when port IS injected!
  const replaceBase = await approveScopeHandoffs(appWithPort, {
    old_uid: oldSame.uid,
    mode: 'replace',
    target_uid: freshSameUid,
  });
  assert.equal(replaceBase.can_apply, false, '已删除旧 UID 仍有活跃 desktop_client 时，replace 必须明确阻止而非悄悄遗漏或静默撤销');
  assert.ok(
    replaceBase.blockers.some((b: any) => b.code === 'stale_desktop_client_requires_cleanup'),
    `expected stale_desktop_client_requires_cleanup blocker, got ${JSON.stringify(replaceBase.blockers)}`,
  );
  const blockedReplaceApply = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: replaceBase.plan_id,
    idempotency_key: 'idem-stale-replace-blocked',
  });
  assert.equal(blockedReplaceApply.status, 409);
  assert.equal((await json(blockedReplaceApply)).code, 'STALE_DESKTOP_CLEANUP_REQUIRED');
  assert.equal(revokeCalls.length, 0, 'replace 被阻止时绝不静默调用撤销端口');

  // C. Counter-example 2: remove the LAST remaining project/folder reference so oldSame.uid has ZERO project refs,
  //    leaving ONLY its unrevoked desktop_client!
  assert.equal((await appWithPort.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, {
    sources: [{ kind: 'folder', machine_uid: freshSameUid, path: '/srv/same-app' }],
  })).status, 200);
  const p1SrcAfter = f.ledger.projectSources(f.projectId)[0]!;
  assert.equal(p1SrcAfter.kind === 'folder' ? p1SrcAfter.machine_uid : null, freshSameUid);

  // GET /api/machines MUST still discover oldSame.uid in stale_registrations with desktop_client_count=1!
  const machinesRes = await json(await appWithPort.get('/api/machines'));
  const staleEntry = machinesRes.stale_registrations.find((s: any) => s.uid === oldSame.uid);
  assert.ok(staleEntry, '最后一处项目引用消失后，仍有未撤销桌面绑定的已删除旧 UID 必须继续出现在 stale_registrations');
  assert.equal(staleEntry.project_count, 0);
  assert.equal(staleEntry.desktop_client_count, 1);

  // Without port: zero-project stale cleanup MUST be previewable (NOT 400!) and fail closed with desktop_client_revoke_unavailable!
  const zeroProjNoPort = await appNoPort.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldSame.uid,
    mode: 'retire',
  });
  assert.equal(zeroProjNoPort.status, 200, '零项目引用但仍有未撤销桌面绑定的失效旧 UID 必须允许预览清理');
  const zeroProjNoPortBody = await json(zeroProjNoPort);
  assert.equal(zeroProjNoPortBody.preview.can_apply, false);
  assert.ok(zeroProjNoPortBody.preview.blockers.some((b: any) => b.code === 'desktop_client_revoke_unavailable'));
  const zeroProjNoPortApply = await appNoPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjNoPortBody.preview.plan_id,
    idempotency_key: 'idem-zero-proj-no-port',
  });
  assert.equal(zeroProjNoPortApply.status, 409);
  assert.equal((await json(zeroProjNoPortApply)).code, 'DESKTOP_REVOKE_UNAVAILABLE');

  // With port: visible & confirmed cleanup requires explicit confirmation (requires_l2_confirm=true)!
  const zeroProjReq = { old_uid: oldSame.uid, mode: 'retire' };
  const zeroProjPrev = (await json(await appWithPort.send('POST', '/api/machines/replacement/preview', zeroProjReq))).preview;
  assert.equal(zeroProjPrev.can_apply, true);
  assert.equal(zeroProjPrev.requires_l2_confirm, true, '撤销桌面端绑定必须显式确认');
  const unconfirmedCleanup = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjPrev.plan_id,
    idempotency_key: 'idem-zero-proj-unconfirmed',
  });
  assert.equal(unconfirmedCleanup.status, 400);

  // Failure rollback test 1: port throws inside write transaction -> plan stays uncommitted, zero audit/DB writes!
  const zeroProjAttested = await attestPreview(appWithPort, zeroProjReq, zeroProjPrev, { confirm_l2_changes: true });
  failMode = 'throw';
  const throwRes = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjAttested.plan_id,
    idempotency_key: 'idem-zero-proj-throw',
  });
  assert.ok(throwRes.status >= 400, `port 抛错必须失败并回滚，实际 ${throwRes.status}`);
  assert.equal(
    f.peek<{ committed_at: string | null }>('SELECT committed_at FROM machine_replacement_plan WHERE plan_id = ?', zeroProjAttested.plan_id)[0]?.committed_at,
    null,
    '撤销端口抛错后计划必须回滚为未提交',
  );
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-same')[0]?.revoked_at, null);

  // Failure rollback test 2: port returns empty / leaves active desktop_client behind -> blocks false completion & rolls back!
  failMode = 'noop';
  const noopRes = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjAttested.plan_id,
    idempotency_key: 'idem-zero-proj-noop',
  });
  assert.equal(noopRes.status, 409, '撤销端口未实际撤销旧绑定时必须阻止错误结案并回滚');
  assert.equal(
    f.peek<{ committed_at: string | null }>('SELECT committed_at FROM machine_replacement_plan WHERE plan_id = ?', zeroProjAttested.plan_id)[0]?.committed_at,
    null,
  );

  // Success test: working port revokes ONLY oldSame.uid, NEVER touches same-name freshSameUid or keptUid!
  failMode = 'none';
  revokeCalls.length = 0;
  const okRes = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjAttested.plan_id,
    idempotency_key: 'idem-zero-proj-ok',
  });
  assert.equal(okRes.status, 200);
  const okBody = await json(okRes);
  assert.equal(okBody.revoked_desktop_clients, 1);
  assert.deepEqual(revokeCalls, [oldSame.uid]);
  assert.ok(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-same')[0]?.revoked_at !== null);
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-new-same')[0]?.revoked_at, null, '绝不误伤同名新 UID 的桌面绑定');
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-kept-live')[0]?.revoked_at, null, '绝不误伤仍存在且保留的旧机桌面绑定');

  // Duplicate submit replay -> returns 200 idempotent_replay=true WITHOUT invoking revokeMachineBindings a second time!
  const replayRes = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: zeroProjAttested.plan_id,
    idempotency_key: 'idem-zero-proj-ok',
  });
  assert.equal(replayRes.status, 200);
  assert.equal((await json(replayRes)).idempotent_replay, true);
  assert.deepEqual(revokeCalls, [oldSame.uid], '重复提交幂等重放绝不重复调用撤销端口');

  // Stale registration disappears cleanly once desktop bindings are revoked!
  const afterMachines = await json(await appWithPort.get('/api/machines'));
  assert.equal(afterMachines.stale_registrations.some((s: any) => s.uid === oldSame.uid), false);
  assert.ok(srcSameId);

  // D. 2-step flow & multi-table rollback: stale UID with BOTH folder source AND active desktop_client!
  //    1) Throwing port during mode='retire' rolls back BOTH folder source removal AND committed_at!
  //    2) Keeping folder source in mode='retire' revokes ONLY old UID desktop_client, then mode='replace' unblocks & remaps folder!
  const oldBoth = seedMachineWithLogins(f, 'dev-both', 'node-both-v1');
  const bothProjId = f.ledger.createProject({ name: 'Both Refs Project', machines: [oldBoth.uid] }, USER);
  assert.equal((await appWithPort.send('PUT', `/api/projects/${encodeURIComponent(bothProjId)}`, {
    sources: [{ kind: 'folder', machine_uid: oldBoth.uid, path: '/srv/same-app' }],
  })).status, 200);
  const bothSrcId = f.ledger.projectSources(bothProjId)[0]!.id;
  f.ledger.deleteMachine('dev-both', USER);
  holdMachine(f.ledger, testMachine('dev-both', 'dev-both.local', 'node-both-v2'));
  const freshBothUid = f.ledger.getMachine('dev-both')!.uid;
  state.connected.add('dev-both');
  state.dirsByMachine.set('dev-both', new Set(['/srv/same-app']));
  f.force(
    `INSERT INTO desktop_client(install_id, host_id, public_key, name, platform, created_at, execution_opt_in, machine_uid, node_id)
     VALUES ('desk-old-both', 'host-b', 'pk-old-both', 'Old Both Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-both-v1'),
            ('desk-new-both', 'host-b', 'pk-new-both', 'New Both Desk', 'linux', '2026-12-14T00:00:00.000Z', 1, ?, 'node-both-v2')`,
    oldBoth.uid, freshBothUid,
  );

  // Approve L2 project.machines.update for bothProjId -> [freshBothUid], leaving folder source + active desktop_client on oldBoth.uid.
  const bothReplaceBlocked = await approveScopeHandoffs(appWithPort, {
    old_uid: oldBoth.uid,
    mode: 'replace',
    target_uid: freshBothUid,
  });
  assert.ok(bothReplaceBlocked.blockers.some((b: any) => b.code === 'stale_desktop_client_requires_cleanup'));

  // Multi-table rollback: try mode='retire' removing folder source with throwing port -> folder source MUST survive rollback!
  const retireRemoveReq = { old_uid: oldBoth.uid, mode: 'retire' };
  const retireRemoveBase = (await json(await appWithPort.send('POST', '/api/machines/replacement/preview', retireRemoveReq))).preview;
  const retireRemoveAttested = await attestPreview(appWithPort, retireRemoveReq, retireRemoveBase, {
    confirm_l2_changes: true,
    confirm_default_changes: [bothProjId],
  });
  failMode = 'throw';
  const rollbackRes = await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: retireRemoveAttested.plan_id,
    idempotency_key: 'idem-both-rollback',
  });
  assert.ok(rollbackRes.status >= 400);
  assert.equal(f.ledger.projectSources(bothProjId).length, 1, '端口抛错时同一事务内的目录移除必须一并回滚');
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-both')[0]?.revoked_at, null);

  // 2-step operator path: mode='retire' with source_decisions=[keep] revokes ONLY oldBoth.uid desktop_client, keeping folder source intact!
  failMode = 'none';
  const retireKeepReq = {
    old_uid: oldBoth.uid,
    mode: 'retire',
    source_decisions: [{ project_id: bothProjId, source_id: bothSrcId, action: 'keep' }],
  };
  const retireKeepBase = (await json(await appWithPort.send('POST', '/api/machines/replacement/preview', retireKeepReq))).preview;
  assert.equal(retireKeepBase.can_apply, true);
  const retireKeepAttested = await attestPreview(appWithPort, retireKeepReq, retireKeepBase, { confirm_l2_changes: true });
  assert.equal((await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: retireKeepAttested.plan_id,
    idempotency_key: 'idem-both-clean-desk',
  })).status, 200);
  assert.ok(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-old-both')[0]?.revoked_at !== null);
  assert.equal(f.peek<{ revoked_at: string | null }>('SELECT revoked_at FROM desktop_client WHERE install_id = ?', 'desk-new-both')[0]?.revoked_at, null);
  const bothSrcKept = f.ledger.projectSources(bothProjId)[0]!;
  assert.equal(bothSrcKept.kind === 'folder' ? bothSrcKept.machine_uid : null, oldBoth.uid, '保留的目录来源完好，等待随后接替');

  // Now mode='replace' immediately unblocks and remaps the kept folder source to freshBothUid!
  const bothReplaceReq = { old_uid: oldBoth.uid, mode: 'replace', target_uid: freshBothUid };
  const bothReplaceReady = (await json(await appWithPort.send('POST', '/api/machines/replacement/preview', bothReplaceReq))).preview;
  assert.equal(bothReplaceReady.can_apply, true, `清理旧桌面绑定后接替应立即解除阻断，实际: ${JSON.stringify(bothReplaceReady.blockers)}`);
  const bothReplaceAttested = await attestPreview(appWithPort, bothReplaceReq, bothReplaceReady, { confirm_l2_changes: true });
  assert.equal((await appWithPort.send('POST', '/api/machines/replacement/apply', {
    plan_id: bothReplaceAttested.plan_id,
    idempotency_key: 'idem-both-replace-done',
  })).status, 200);
  const bothSrcFinal = f.ledger.projectSources(bothProjId)[0]!;
  assert.equal(bothSrcFinal.kind === 'folder' ? bothSrcFinal.machine_uid : null, freshBothUid);
});
