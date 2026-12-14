// Guards permanent-machine succession and stale-registration cleanup across renamed and
// same-name reinstalls: sole-machine fail-closed scope (zero visibility expansion), default
// folder source preservation, live directory verification, queued vs. running tasks, pending
// output preservation, old-machine reconnect / token revocation, concurrent mutation 409,
// idempotent replay, zero-side-effect cancel, partial recovery, and historical attribution.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createDispatcher } from '../service/dispatcher.ts';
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
      ['dev-new', new Set(['/work/app', '/work/docs', '/work/p2'])],
      ['dev-other', new Set(['/work/app'])],
    ]),
    outputByMachine: new Map(),
    reportedRunsByMachine: new Map(),
  };

  const f = fixture(t);
  const customNodes = makeFakeNodes(f.ledger, state);
  const app = await consoleApp(t, { f, nodes: customNodes });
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

  // Project 2: also references dev-old in machines, folder source, placement_machines, and a domain lead.
  const p2Id = f.ledger.createProject({ name: 'Second Project' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [old.uid, otherUid],
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/p2' }],
    placement_mode: 'machine',
    placement_machines: [old.uid],
  })).status, 200);
  const lead = f.ledger.createLead(p2Id, {
    name: 'Infra Lead',
    charter: 'Own infra',
    placement_mode: 'machine',
    placement_machines: [old.uid],
    default_machine_id: 'dev-old',
  }, USER);

  // Historical completed task + ended run on dev-old (must stay intact & attributed to dev-old).
  const histTask = f.ledger.createTask({ projectId: f.projectId, title: 'Historical task on old machine', goal: 'hist', acceptance: 'ok' }, USER);
  f.ledger.queueTask(histTask.id, USER);
  const histRun = startRunOn(f, histTask.id, 'dev-old');
  f.ledger.settleRun(histRun.id, 0, { status: 'done', summary: 'done on old' });
  f.ledger.acceptTask(histTask.id, 'done on old', USER);

  // Queued task pinned to P1's default folder source + old machine-local login.
  const queuedTask = f.ledger.createTask({ projectId: f.projectId, title: 'Queued task after reinstall', goal: 'queue', acceptance: 'ok', loginId: old.claudeLoginId }, USER);
  f.ledger.queueTask(queuedTask.id, USER);

  // 1. Preview replacement (read-only).
  const dumpBeforeCancel = f.dump();
  const prevResp = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  });
  assert.equal(prevResp.status, 200);
  const { preview } = await json(prevResp);
  assert.equal(preview.can_apply, true);
  assert.equal(preview.requires_l2_confirm, true);
  assert.equal(preview.requires_offline_output_ack, true);
  assert.equal(preview.old_registration.output_state, 'offline_unknown');
  assert.equal(preview.old_registration.machine_logins.length, 2);
  assert.equal(preview.old_registration.has_isolation_trust, true);
  assert.equal(preview.projects.length, 2);
  assert.equal(preview.historical_summary.completed_tasks_on_old, 1);
  // Cancel has zero side effects.
  assert.deepEqual(f.dump(), dumpBeforeCancel, '仅预览不确认对账本零副作用');

  // 2. Missing L2 confirmation -> refused.
  const noL2 = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: preview.plan_fingerprint,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(noL2.status, 400);
  assert.match((await json(noL2)).error, /L2/);

  // 3. Missing offline output risk ack -> refused.
  const noAck = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: preview.plan_fingerprint,
    confirm_l2_changes: true,
  });
  assert.equal(noAck.status, 400);
  assert.match((await json(noAck)).error, /离线输出风险/);

  // 4. Confirmed apply -> succeeds atomically.
  const applyResp = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: preview.plan_fingerprint,
    idempotency_key: 'idem-renamed-1',
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(applyResp.status, 200);
  const applied = await json(applyResp);
  assert.equal(applied.ok, true);
  assert.equal(applied.idempotent_replay, false);
  assert.equal(applied.retired_old, true);
  assert.equal(applied.updated_projects.length, 2);

  // 5. Repeated submission with same idempotency_key -> idempotent replay even if target goes offline!
  state.connected.delete('dev-new');
  const replayResp = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: preview.plan_fingerprint,
    idempotency_key: 'idem-renamed-1',
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(replayResp.status, 200);
  const replayed = await json(replayResp);
  assert.equal(replayed.idempotent_replay, true);
  assert.equal(replayed.audit_seq, applied.audit_seq);
  state.connected.add('dev-new');

  // Reusing same idempotency_key for a different target -> refused.
  const badReplay = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: otherUid,
    retire_old: true,
    plan_fingerprint: preview.plan_fingerprint,
    idempotency_key: 'idem-renamed-1',
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(badReplay.status, 400);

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

  // P2 placement and lead default machine updated, local_access unchanged.
  const p2LeadAfter = f.ledger.listLeads(p2Id).find((l) => l.id === lead.id)!;
  assert.deepEqual(p2LeadAfter.placement_machines, [newUid]);
  assert.equal(p2LeadAfter.default_machine_id, 'dev-new');
  assert.equal(p2LeadAfter.local_access, 'readonly');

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
  assert.equal(qAfter.login_id, null, '旧机本机登录绑定已清理，由项目已授权账号接管');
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
  const app = await consoleApp(t, { f, nodes: customNodes });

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

  // Preview and apply succession from stale uid -> fresh same-name uid.
  const prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: freshUid,
  }));
  assert.equal(prev.preview.old_registration.kind, 'stale');
  assert.equal(prev.preview.retire_old, false);
  assert.equal(prev.preview.can_apply, true);

  const apply = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: freshUid,
    plan_fingerprint: prev.preview.plan_fingerprint,
    confirm_l2_changes: true,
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
  const app = await consoleApp(t, { f, nodes: customNodes });

  holdMachine(f.ledger, testMachine('dev-retire', 'dev-retire', 'node-retire-1'));
  const oldUid = f.ledger.getMachine('dev-retire')!.uid;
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

  // Preview standalone retire.
  const prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
  }));
  assert.equal(prev.preview.can_apply, true);
  assert.equal(prev.preview.default_source_changes.length, 1, '移除默认来源必须显式提示默认切换');
  const p1Impact = prev.preview.projects.find((p: any) => p.project_id === f.projectId);
  assert.equal(p1Impact.machines_action, 'keep_restricted', '唯一允许设备默认保持受限，不自动全开放');

  // Attempt removing default source without confirm_default_changes -> refused.
  const noDefaultConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    plan_fingerprint: prev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(noDefaultConfirm.status, 400);
  assert.match((await json(noDefaultConfirm)).error, /默认代码来源/);

  // Attempt widening P1 without confirm_widen_projects -> refused.
  const prevWiden = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    sole_machine_decisions: [{ project_id: f.projectId, action: 'widen_all' }],
  }));
  const noWidenConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    sole_machine_decisions: [{ project_id: f.projectId, action: 'widen_all' }],
    plan_fingerprint: prevWiden.preview.plan_fingerprint,
    confirm_l2_changes: true,
    confirm_default_changes: [f.projectId],
    acknowledge_offline_output_risk: true,
  });
  assert.equal(noWidenConfirm.status, 400);
  assert.match((await json(noWidenConfirm)).error, /不限常驻机器/);

  // Apply with keep_restricted (default) + explicit default source confirmation.
  const okRetire = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    plan_fingerprint: prev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    confirm_default_changes: [f.projectId],
    acknowledge_offline_output_risk: true,
  });
  assert.equal(okRetire.status, 200);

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
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });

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
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    plan_fingerprint: missingPrev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(refused.status, 400);

  // User re-selects valid path on dev-new.
  const fixedPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    source_decisions: [{ project_id: f.projectId, source_id: src!.id, action: 'remap', path: '/new/valid-dir' }],
  }));
  assert.equal(fixedPrev.preview.can_apply, true);
  assert.equal(fixedPrev.preview.projects[0].folder_sources[0].path_status, 'verified');

  const ok = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    source_decisions: [{ project_id: f.projectId, source_id: src!.id, action: 'remap', path: '/new/valid-dir' }],
    plan_fingerprint: fixedPrev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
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
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });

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

  // 4. Old machine reconnect between preview & apply -> 409 plan_stale!
  const cleanPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  }));
  assert.equal(cleanPrev.preview.can_apply, true);
  state.connected.add('dev-old');
  const staleReconnect = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: cleanPrev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(staleReconnect.status, 409);
  assert.equal((await json(staleReconnect)).code, 'plan_stale');
  state.connected.delete('dev-old');

  // 5. Concurrent project mutation between preview & apply -> 409 plan_stale!
  const prevBeforeMut = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  }));
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [oldUid, newUid],
  })).status, 200);
  const staleMut = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: prevBeforeMut.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(staleMut.status, 409);

  // 6. Partial / staged recovery: migrate P1 first without retiring old, then migrate P2 + retire old.
  const stage1Prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    project_ids: [f.projectId],
    retire_old: false,
  }));
  assert.equal(stage1Prev.preview.can_apply, true);
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    project_ids: [f.projectId],
    retire_old: false,
    plan_fingerprint: stage1Prev.preview.plan_fingerprint,
    confirm_l2_changes: true,
  })).status, 200);
  assert.ok(f.ledger.getMachine('dev-old'), '第一阶段仅迁移 P1，保留旧设备');

  const stage2Prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  }));
  assert.equal(stage2Prev.preview.projects.length, 1, '第二阶段仅剩未迁移的 P2');
  assert.equal(stage2Prev.preview.projects[0].project_id, p2Id);
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    plan_fingerprint: stage2Prev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  })).status, 200);
  assert.equal(f.ledger.getMachine('dev-old'), undefined, '第二阶段完成并退役旧设备');

  // 7. Concurrent target revocation before apply is refused cleanly.
  holdMachine(f.ledger, testMachine('dev-a', 'dev-a', 'node-a'));
  const aUid = f.ledger.getMachine('dev-a')!.uid;
  holdMachine(f.ledger, testMachine('dev-b', 'dev-b', 'node-b'));
  const bUid = f.ledger.getMachine('dev-b')!.uid;
  state.connected.add('dev-b');
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(f.projectId)}`, { machines: [aUid] })).status, 200);
  const revPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: aUid,
    mode: 'replace',
    target_uid: bUid,
    retire_old: true,
  }));
  f.ledger.deleteMachine('dev-b', USER);
  const revApply = await app.send('POST', '/api/machines/replacement/apply', {
    old_uid: aUid,
    mode: 'replace',
    target_uid: bUid,
    retire_old: true,
    plan_fingerprint: revPrev.preview.plan_fingerprint,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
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
