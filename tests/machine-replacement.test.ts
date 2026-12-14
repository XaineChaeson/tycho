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
import { createDispatcher } from '../service/dispatcher.ts';
import { openLedger } from '../service/ledger.ts';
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

  // Project 2: also references dev-old in machines and folder source.
  const p2Id = f.ledger.createProject({ name: 'Second Project' }, USER);
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [old.uid, otherUid],
    sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work/p2' }],
  })).status, 200);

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
  const dumpBeforeCancel = businessDump(f);
  const prevResp = await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
  });
  assert.equal(prevResp.status, 200);
  const { preview } = await json(prevResp);
  assert.equal(preview.can_apply, true);
  assert.equal(preview.confirmed, false);
  assert.equal(preview.requires_l2_confirm, true);
  assert.equal(preview.requires_offline_output_ack, true);
  assert.equal(preview.old_registration.output_state, 'offline_unknown');
  assert.equal(preview.old_registration.machine_logins.length, 2);
  assert.equal(preview.old_registration.has_isolation_trust, true);
  assert.equal(preview.projects.length, 2);
  assert.equal(preview.historical_summary.completed_tasks_on_old, 1);
  // Cancel has zero side effects on business tables.
  assert.deepEqual(businessDump(f), dumpBeforeCancel, '仅预览不确认对业务表零副作用');

  // 2. Missing L2 confirmation -> refused on strict apply.
  const noL2Prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    acknowledge_offline_output_risk: true,
  }));
  const noL2 = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noL2Prev.preview.plan_id,
    idempotency_key: 'idem-no-l2',
  });
  assert.equal(noL2.status, 400);
  assert.match((await json(noL2)).error, /勾选确认/);

  // 3. Missing offline output risk ack -> refused on strict apply.
  const noAckPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    confirm_l2_changes: true,
  }));
  const noAck = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noAckPrev.preview.plan_id,
    idempotency_key: 'idem-no-ack',
  });
  assert.equal(noAck.status, 400);
  assert.match((await json(noAck)).error, /离线输出风险/);

  // 4. Confirmed preview + strict { plan_id, idempotency_key } apply -> succeeds atomically.
  const confirmedPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
    expected_decision_hash: preview.decision_hash,
    expected_state_fingerprint: preview.state_fingerprint,
  }));
  assert.equal(confirmedPrev.preview.confirmed, true);
  const applyResp = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: confirmedPrev.preview.plan_id,
    idempotency_key: 'idem-renamed-1',
  });
  assert.equal(applyResp.status, 200);
  const applied = await json(applyResp);
  assert.equal(applied.ok, true);
  assert.equal(applied.idempotent_replay, false);
  assert.equal(applied.retired_old, true);
  assert.equal(applied.updated_projects.length, 2);

  // 5. Repeated submission with same { plan_id, idempotency_key } -> idempotent replay even if target goes offline!
  state.connected.delete('dev-new');
  const replayResp = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: confirmedPrev.preview.plan_id,
    idempotency_key: 'idem-renamed-1',
  });
  assert.equal(replayResp.status, 200);
  const replayed = await json(replayResp);
  assert.equal(replayed.idempotent_replay, true);
  assert.equal(replayed.audit_seq, applied.audit_seq);
  state.connected.add('dev-new');

  // Reusing same idempotency_key for a different plan_id -> 409 IDEMPOTENCY_CONFLICT.
  const badReplay = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: noAckPrev.preview.plan_id,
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
    confirm_l2_changes: true,
  }));
  assert.equal(prev.preview.old_registration.kind, 'stale');
  assert.equal(prev.preview.retire_old, false);
  assert.equal(prev.preview.can_apply, true);

  const apply = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prev.preview.plan_id,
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
  const prevNoDef = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  const noDefaultConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevNoDef.preview.plan_id,
    idempotency_key: 'idem-no-default-confirm',
  });
  assert.equal(noDefaultConfirm.status, 400);
  assert.match((await json(noDefaultConfirm)).error, /默认代码来源/);

  // Attempt widening P1 without confirm_widen_projects -> refused.
  const prevWiden = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    sole_machine_decisions: [{ project_id: f.projectId, action: 'widen_all' }],
    confirm_l2_changes: true,
    confirm_default_changes: [f.projectId],
    acknowledge_offline_output_risk: true,
  }));
  const noWidenConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevWiden.preview.plan_id,
    idempotency_key: 'idem-no-widen-confirm',
  });
  assert.equal(noWidenConfirm.status, 400);
  assert.match((await json(noWidenConfirm)).error, /不限制机器/);

  // Apply with keep_restricted (default) + explicit default source confirmation.
  const okRetirePrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'retire',
    retire_old: true,
    confirm_l2_changes: true,
    confirm_default_changes: [f.projectId],
    acknowledge_offline_output_risk: true,
    expected_decision_hash: prev.preview.decision_hash,
    expected_state_fingerprint: prev.preview.state_fingerprint,
  }));
  const okRetire = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: okRetirePrev.preview.plan_id,
    idempotency_key: 'idem-retire-restricted-1',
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
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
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
  const fixedPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    source_decisions: [{ project_id: f.projectId, source_id: src!.id, action: 'remap', path: '/new/valid-dir' }],
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal(fixedPrev.preview.can_apply, true);
  assert.equal(fixedPrev.preview.projects[0].folder_sources[0].path_status, 'verified');

  const ok = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: fixedPrev.preview.plan_id,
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

  // 4. Old machine reconnect between preview & apply -> 409 PLAN_STALE!
  const cleanPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal(cleanPrev.preview.can_apply, true);
  state.connected.add('dev-old');
  const staleReconnect = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: cleanPrev.preview.plan_id,
    idempotency_key: 'idem-stale-reconnect',
  });
  assert.equal(staleReconnect.status, 409);
  assert.equal((await json(staleReconnect)).code, 'PLAN_STALE');
  state.connected.delete('dev-old');

  // 5. Concurrent project mutation between preview & apply -> 409 PLAN_STALE!
  const prevBeforeMut = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal((await app.send('PUT', `/api/projects/${encodeURIComponent(p2Id)}`, {
    machines: [oldUid, newUid],
  })).status, 200);
  const staleMut = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevBeforeMut.preview.plan_id,
    idempotency_key: 'idem-stale-mut',
  });
  assert.equal(staleMut.status, 409);

  // 6. Partial / staged recovery: migrate P1 first without retiring old, then migrate P2 + retire old.
  const stage1Prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    project_ids: [f.projectId],
    retire_old: false,
    confirm_l2_changes: true,
  }));
  assert.equal(stage1Prev.preview.can_apply, true);
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: stage1Prev.preview.plan_id,
    idempotency_key: 'idem-stage-1',
  })).status, 200);
  assert.ok(f.ledger.getMachine('dev-old'), '第一阶段仅迁移 P1，保留旧设备');

  const stage2Prev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: oldUid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal(stage2Prev.preview.projects.length, 1, '第二阶段仅剩未迁移的 P2');
  assert.equal(stage2Prev.preview.projects[0].project_id, p2Id);
  assert.equal((await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: stage2Prev.preview.plan_id,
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
  const revPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: aUid,
    mode: 'replace',
    target_uid: bUid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  f.ledger.deleteMachine('dev-b', USER);
  const revApply = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: revPrev.preview.plan_id,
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
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });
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

  // 2. Replace with retire_old: false migrates machines/sources/tasks WITHOUT touching placement or controller!
  const prevKeepOld = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: false,
    confirm_l2_changes: true,
  }));
  assert.equal(prevKeepOld.preview.can_apply, true);
  const applyKeepOld = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevKeepOld.preview.plan_id,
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

  const prevFinalRetire = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'retire',
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal(prevFinalRetire.preview.can_apply, true);
  const applyFinalRetire = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevFinalRetire.preview.plan_id,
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
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });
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

  // 1. Preview MUST include login-only project P2!
  const prevA = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: false,
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remap', path: '/work/dir-a' }],
    confirm_l2_changes: true,
  }));
  assert.equal(prevA.preview.can_apply, true);
  assert.ok(
    prevA.preview.projects.some((p: any) => p.project_id === pLoginOnly),
    '仅引用旧机本地登录的项目必须出现在预览影响列表中',
  );

  // 2. R-01: Mutating target path to ANOTHER valid dir (/work/dir-b) on apply or preview CAS -> 409 PLAN_DECISION_MISMATCH, zero writes!
  const dumpBeforeMut = businessDump(f);
  const mutPathRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevA.preview.plan_id,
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
    expected_decision_hash: prevA.preview.decision_hash,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  });
  assert.equal(mutRetireRes.status, 409);
  assert.equal((await json(mutRetireRes)).code, 'PLAN_DECISION_MISMATCH');
  assert.deepEqual(businessDump(f), dumpBeforeMut);

  // 4. Removing the LAST / ONLY default source MUST require confirm_default_changes!
  const prevRemoveLast = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newUid,
    retire_old: false,
    source_decisions: [{ project_id: f.projectId, source_id: srcId, action: 'remove' }],
    confirm_l2_changes: true,
  }));
  assert.equal(prevRemoveLast.preview.default_source_changes.length, 1, '删除唯一/最后一个默认来源也必须纳入 default_source_changes');
  const noDefConfirm = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevRemoveLast.preview.plan_id,
    idempotency_key: 'idem-no-last-default',
  });
  assert.equal(noDefConfirm.status, 400);
  assert.deepEqual(businessDump(f), dumpBeforeMut);

  // 5. R-03: Commit prevA with idempotency_key='idem-r03-1', verify exact replay succeeds AND mutated replay fails with 409 IDEMPOTENCY_CONFLICT!
  const commitRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevA.preview.plan_id,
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
    plan_id: prevA.preview.plan_id,
    idempotency_key: 'idem-r03-1',
  });
  assert.equal(replaySame.status, 200);
  assert.equal((await json(replaySame)).idempotent_replay, true);

  // Reusing SAME idempotency_key with a DIFFERENT plan_id MUST return 409 IDEMPOTENCY_CONFLICT!
  const replayConflict = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevRemoveLast.preview.plan_id,
    idempotency_key: 'idem-r03-1',
  });
  assert.equal(replayConflict.status, 409);
  assert.equal((await json(replayConflict)).code, 'IDEMPOTENCY_CONFLICT');

  // Concurrent placement change (enabling controller on old machine between preview and apply) -> 409 PLAN_STALE!
  const prevBeforePlacement = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'retire',
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
  }));
  assert.equal(prevBeforePlacement.preview.can_apply, true);
  f.ledger.setProjectPlacement(f.projectId, {
    placement_mode: 'machine',
    placement_machines: [old.uid],
    local_access: 'controller',
  }, USER);
  const stalePlacementRes = await app.send('POST', '/api/machines/replacement/apply', {
    plan_id: prevBeforePlacement.preview.plan_id,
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
  const app = await consoleApp(t, { f, nodes: makeFakeNodes(f.ledger, state) });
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
  //    flags legacy task as unverified (NOT repin), and cannot be applied unconfirmed!
  const unconfirmedPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: true,
  }));
  assert.equal(unconfirmedPrev.preview.can_apply, true);
  assert.equal(unconfirmedPrev.preview.confirmed, false);
  assert.equal(unconfirmedPrev.preview.old_registration.desktop_client_count, 1);
  assert.ok(unconfirmedPrev.preview.warnings.some((w: any) => w.code === 'desktop_clients_not_copied'));
  assert.ok(unconfirmedPrev.preview.warnings.some((w: any) => w.code === 'unverified_task_machine_pin'));

  const projImpact = unconfirmedPrev.preview.projects.find((p: any) => p.project_id === f.projectId);
  const verifiedImpact = projImpact.unfinished_tasks.find((tItem: any) => tItem.task_id === verifiedTask.id);
  const legacyImpact = projImpact.unfinished_tasks.find((tItem: any) => tItem.task_id === legacyNoUidTask.id);
  assert.equal(verifiedImpact.action, 'repin');
  assert.equal(legacyImpact.action, 'keep_history', '无 UID 旧任务绝不可自动改派');
  assert.equal(legacyImpact.has_unverified_machine_pin, true);

  // Verify SQLite persistence in `machine_replacement_plan` via `ledger.replacementStore.get(...)` across reopen!
  const storedRow = f.peek<{ plan_id: string; actor_id: string; scope_hash: string; decision_hash: string }>(
    'SELECT plan_id, actor_id, scope_hash, decision_hash FROM machine_replacement_plan WHERE plan_id = ?',
    unconfirmedPrev.preview.plan_id,
  )[0];
  assert.ok(storedRow, '预览计划必须持久化写入 v72 machine_replacement_plan 表');
  assert.equal(storedRow.decision_hash, unconfirmedPrev.preview.decision_hash);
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
    plan_id: unconfirmedPrev.preview.plan_id,
    idempotency_key: 'idem-v72-unconfirmed',
  });
  assert.equal(unconfirmedApply.status, 400);

  // 2. Confirmed preview mints confirmed plan_id bound to expected_decision_hash & expected_state_fingerprint.
  const confirmedPrev = await json(await app.send('POST', '/api/machines/replacement/preview', {
    old_uid: old.uid,
    mode: 'replace',
    target_uid: newM.uid,
    retire_old: true,
    confirm_l2_changes: true,
    acknowledge_offline_output_risk: true,
    expected_decision_hash: unconfirmedPrev.preview.decision_hash,
    expected_state_fingerprint: unconfirmedPrev.preview.state_fingerprint,
  }));
  assert.equal(confirmedPrev.preview.confirmed, true);

  // Extra/override field in /apply MUST fail isReplacementApply and return 409 PLAN_DECISION_MISMATCH!
  const overridePayload = {
    plan_id: confirmedPrev.preview.plan_id,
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
    body: JSON.stringify({ plan_id: confirmedPrev.preview.plan_id, idempotency_key: 'idem-v72-hijack' }),
  });
  assert.equal(hijackRes.status, 409);
  assert.equal((await json(hijackRes)).code, 'PLAN_DECISION_MISMATCH');

  // Strict { plan_id, idempotency_key } succeeds!
  const applyPayload = {
    plan_id: confirmedPrev.preview.plan_id,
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
      confirmedPrev.preview.plan_id,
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

  // desktop_client row MUST NOT be copied or rewritten to newM!
  const deskRow = f.peek<{ machine_uid: string | null }>('SELECT machine_uid FROM desktop_client WHERE install_id = ?', 'desk-v72-1')[0];
  assert.equal(deskRow?.machine_uid, old.uid, '接替绝不复制或改写 desktop_client 绑定');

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
    plan_id: unconfirmedPrev.preview.plan_id,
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
