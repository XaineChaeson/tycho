// Prevent counting aliases twice, exposing another project's task or authorizing cleanup from a sample.
import './guard.ts';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectStorage, plannedStorage } from '../node/storage-survey.ts';
import { createClientTransport } from '../node/client-transport.ts';
import { captureController } from '../node/capture.ts';
import { selectProcesses } from '../node/hostprocess.ts';
import { projectStorage } from '../service/fleet-storage.ts';
import { outputReport } from '../service/node-output.ts';
import { createNodes } from '../service/nodes.ts';
import { backupSpace } from '../service/backup-space.ts';
import { createTools } from '../service/tools.ts';
import { createMachines } from '../service/machines.ts';
import { threadWorkspaceKey } from '../node/workspace-continuation.ts';
import { tempDir } from './cli-helpers.ts';
import { accepting, DONE, fixture, holdMachine, memoryLogins, NODES_TUNED, testMachine, uidsOf, USER } from './helpers.ts';

const cap = { limit_bytes: 5000, used_bytes: 0, reserved_bytes: 0, external_bytes: 0, free_bytes: 5000, available_runs: 1 };
function report(storage: unknown) {
  return outputReport({ capacity: cap, storage, references: { items: [] }, legacy: { items: [] } })!;
}

test('limited metadata scan counts links once and separates old checkouts, caches and pending delivery', async t => {
  const data = tempDir(t);
  const task = join(data, 'tasks', 'T');
  const file = (path: string) => {
    const root = join(task, path);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'secret'), '12345');
    return join(root, 'secret');
  };
  const cache = file('codex-home/cache');
  file('repo');
  file('runs/R/artifacts');
  file('runs/R/snapshot');
  linkSync(cache, join(task, 'repo', 'alias'));
  writeFileSync(join(task, 'repo', '.DS_Store'), 'ignore');
  const runs = [{ task_id: 'T', run_id: 'R', alive: false }];
  const sample = await collectStorage(data, runs);
  assert.equal(sample.partial, false);
  assert.equal(sample.rows.reduce((n, r) => n + r.bytes, 0), 20);
  assert.deepEqual(sample.rows.map(r => r.kind).sort(), ['artifact','checkout','shared','snapshot']);
  assert.doesNotMatch(JSON.stringify(sample), /secret|alias|Users/);
  for (let i = 0; i < 1050; i++) writeFileSync(join(task, 'repo', String(i)), '');
  const limited = await collectStorage(data, runs);
  assert.equal(limited.partial, true);
  assert.ok(limited.visited <= 1024);
  assert.ok(limited.rows.length <= 96);
});

test('poll returns during a planned scan, coalesces readers and retains the original observation time', async () => {
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof collectStorage>>>();
  let calls = 0;
  const sample = plannedStorage(async () => { calls++; return gate.promise; });
  assert.equal(sample([], 1000), undefined);
  assert.equal(sample([], 2000), undefined);
  assert.equal(calls, 1);
  const result = { at: 1000, rows: [], partial: false, visited: 0 };
  gate.resolve(result);
  await gate.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(sample([], 3000), result);
  assert.equal(calls, 1);
  sample([], 70000);
  assert.equal(calls, 2);
});

test('project machines use current registrations and scope, preserve offline and partial results and withhold stale estimates', async t => {
  const f = fixture(t);
  const { ledger } = f;
  const { task, run } = f.runningRun();
  for (const id of ['h2','h3','h4','h5']) holdMachine(ledger, testMachine(id));
  ledger.setProjectMachines(f.projectId, uidsOf(ledger, ['h1','h2','h3','h4']), USER);
  const pool = captureController(tempDir(t), run.node_id!, selectProcesses());
  await pool.refresh();
  const at = Date.now();
  const row = { task: task.id, run: run.id, volume: 1, kind: 'cache', bytes: 10, allocated: 16, idle: true };
  const storage = { at, partial: false, visited: 10, rows: [row, { ...row, volume: 2, bytes: 12, allocated: 32 },
    { ...row, kind: 'artifact', bytes: 20, allocated: 32, path: '/secret' }] };
  let pending = false;
  const ports = {
    connected: (id: string) => id !== 'h2',
    reportedOutput: (id: string) => {
      assert.ok(!['h2','h5'].includes(id));
      const value = report({ ...storage, partial: id === 'h4', at: id === 'h3' ? at - 120001 : at });
      value.capacity = pool.report().capacity;
      if (pending) value.references.items.push({ source: 'd'.repeat(64), run_dir: 'tasks/t/runs/r', phase: 'sealed' });
      return value;
    },
  };
  const list = (leadId?: string) => projectStorage(ledger, ledger.listMachines(), ports, { projectId: f.projectId, leadId }, at);
  const before = f.dump();
  const active = list();
  assert.deepEqual(active.map(m => m.status).sort(), ['current','offline','partial','stale']);
  const h1 = active.find(m => m.id === 'h1')!;
  assert.equal(h1.allocated, 80);
  assert.equal(h1.rows.length, 3);
  assert.ok(h1.rows.every(r => r.disposition === 'retain'));
  assert.ok(active.filter(m => m.id !== 'h1').every(m => m.allocated === null));
  assert.doesNotMatch(JSON.stringify(active), /secret|h5|other-project/);
  assert.ok(list('different-lead').every(m => !m.rows.length));
  assert.deepEqual(f.dump(), before);
  ledger.settleRun(run.id, 0, DONE);
  ledger.acceptTask(task.id, '通过', USER, { withoutReview: true });
  f.force("UPDATE task SET closed_at='2000-01-01T00:00:00.000Z' WHERE id=?", task.id);
  const done = list().find(m => m.id === 'h1')!;
  assert.equal(done.candidate_allocated, 48);
  assert.equal(done.rows.find(r => r.kind === 'artifact')?.disposition, 'retain');
  row.idle = false;
  assert.equal(list().find(m => m.id === 'h1')!.candidate_allocated, null);
  row.idle = true;
  f.force('UPDATE task SET thread_pinned=1 WHERE id=?', task.id);
  assert.equal(list().find(m => m.id === 'h1')!.candidate_allocated, null);
  f.force('UPDATE task SET thread_pinned=0 WHERE id=?', task.id);
  pending = true;
  assert.equal(list().find(m => m.id === 'h1')!.candidate_allocated, null);
  ledger.setProjectMachines(f.projectId, uidsOf(ledger, ['h2']), USER);
  assert.deepEqual(list().map(m => m.id), ['h2']);
});

test('a delayed poll cannot pair an old idle cache with newer capacity or restore revoked access', async t => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const { task, run } = f.runningRun();
  ledger.settleRun(run.id, 0, DONE);
  ledger.acceptTask(task.id, '通过', USER, { withoutReview: true });
  f.force("UPDATE task SET closed_at='2000-01-01T00:00:00.000Z' WHERE id=?", task.id);
  const nodes = createNodes({ ...NODES_TUNED, ledger, pollHoldMs: () => 1, log: () => {} });
  const pool = captureController(tempDir(t), run.node_id!, selectProcesses());
  await pool.refresh();
  const native = pool.report().capacity;
  const at = Date.now();
  const session = native.sample.session;
  const cache = { task: task.id, run: run.id, volume: 1, kind: 'cache', bytes: 10, allocated: 16, idle: true };
  const survey = { at, visited: 1, partial: false, rows: [cache] };
  const view = () => projectStorage(ledger, ledger.listMachines(), nodes, { projectId }, at);
  const send = async (sequence: number, storage: unknown, free = native.free_bytes, pending = false) => {
    const capacity = { ...native, free_bytes: free, sample: { session, sequence },
      ...(!free && { reserved_bytes: native.limit_bytes, available_runs: 0, metadata_only: undefined }) };
    const items = pending ? [{ run_dir: `tasks/${task.id}/runs/${run.id}`, source: 'b'.repeat(64), phase: 'sealed' }] : [];
    const output = outputReport({ capacity, storage, references: { items }, legacy: { items: [] } });
    await nodes.poll('h1', { facts: { node_id: run.node_id!, name: 'h1', hostname: 'h1', platform: 'test' },
      runs: [], bounded_output: 1, output });
  };
  await send(2, survey, 0);
  assert.deepEqual(nodes.reportedOutput('h1')?.storage, survey);
  assert.deepEqual(nodes.admissionCapacity('h1')?.sample, { session, sequence: 2 });
  assert.equal(view()[0]!.candidate_allocated, null);
  await send(1, survey);
  assert.equal(nodes.admissionCapacity('h1')?.free_bytes, 0);
  await send(3, survey, native.free_bytes, true);
  assert.equal(view()[0]!.rows[0]!.reason, 'output_pending');
  await send(2, survey);
  assert.equal(view()[0]!.candidate_allocated, null);
  assert.equal(view()[0]!.status, 'unavailable');
  await send(4, { ...survey, at: at - 120001 });
  assert.equal(view()[0]!.status, 'stale');
  await send(4, survey, native.free_bytes, true);
  assert.equal(nodes.reportedOutput('h1')?.references.items[0]?.phase, 'sealed');
  assert.equal(view()[0]!.candidate_allocated, null);
  await send(5, { ...survey, partial: true });
  assert.equal(view()[0]!.candidate_allocated, null);
  assert.equal(nodes.admissionCapacity('h1')?.free_bytes, native.free_bytes);
  await send(6, survey);
  assert.equal(view()[0]!.candidate_allocated, 16);
  assert.equal(view()[0]!.reclaimable, null);
  holdMachine(ledger, testMachine('h2'));
  ledger.setProjectMachines(projectId, uidsOf(ledger, ['h2']), USER);
  await send(5, survey);
  assert.deepEqual(view().map(m => m.id), ['h2']);
});

test('tool rereads project scope and original registration, excluding another project even on the same node', async t => {
  const f = fixture(t);
  const { ledger } = f;
  const { task, run } = f.runningRun();
  const other = ledger.createProject({ name: '另一个项目', loginMode: 'all' }, USER);
  const row = { task: task.id, run: run.id, volume: 1, kind: 'artifact', bytes: 17, allocated: 32, idle: false };
  const tools = createTools({
    ledger, runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}, ledger), machines: createMachines({ ledger }), accept: accepting(ledger),
    nodes: { connected: () => true, reportedOutput: () => report({ at: Date.now(), partial: false, visited: 2, rows: [row] }) },
  });
  const view = async (projectId: string) => {
    const answer = await tools.call('list_machines', { storage_preview: true }, { actor: 'router' }, { projectId });
    const text = answer.content[0]!.text;
    assert.ok(!text.includes(task.id) && !text.includes(run.id));
    return JSON.parse(text)[0];
  };
  assert.equal((await view(f.projectId)).allocated, 32);
  assert.deepEqual((await view(other)).rows, []);
  f.setRunSnapshot(run.id, { ...JSON.parse(run.snapshot_json), machine_uid: 'retired' });
  assert.deepEqual((await view(f.projectId)).rows, []);
});

test('managed checkout needs an exact task key under the configured root, external references remain unread', async t => {
  const data = tempDir(t);
  const task = join(data, 'tasks', 'T', '.workspaces');
  const repo = join(data, 'repo-worktrees', '0'.repeat(24));
  const root = join(repo, '.git', 'tycho-worktrees');
  const key = threadWorkspaceKey('T', 'source', 0);
  const dir = join(root, key);
  mkdirSync(dir, { recursive: true });
  mkdirSync(task, { recursive: true });
  writeFileSync(join(dir, 'uncommitted'), 'abc');
  const save = (dir: string) => writeFileSync(join(task, key + '.json'), JSON.stringify({ task_id: 'T', binding_key: 'source',
    generation: 0, key, repo_root: repo, worktrees_root: root, dir, branch: 'tycho/thread/' + key }));
  const runs = [{ task_id: 'T', run_id: 'R', alive: null }];
  save(dir);
  const observed = await collectStorage(data, runs, data);
  assert.equal(observed.rows[0]?.kind, 'worktree');
  assert.equal(observed.rows[0]?.bytes, 3);
  assert.equal(observed.rows[0]?.idle, false);
  save(data);
  const bad = await collectStorage(data, runs, data);
  assert.equal(bad.partial, true);
  assert.deepEqual(bad.rows, []);
});

test('unknown optional fields and invalid observations cannot leak paths or poison admission', () => {
  const bad = { at: 1, partial: false, visited: 1, rows: [{ task: 'T', run: 'R', volume: 1, kind: '/secret', bytes: 1, allocated: 1 }] };
  for (const sample of [bad, { ...bad, rows: Array(97).fill(null) }, null]) {
    assert.equal(report(sample).storage, undefined);
    assert.deepEqual(report(sample).capacity, cap);
  }
});

test('a storage sample cannot push an otherwise valid poll over the HTTP body limit', async () => {
  const sent: string[] = [];
  const transport = createClientTransport({ origin: 'http://127.0.0.1', token: 'fixture',
    fetch: async (_, init) => { sent.push(String(init?.body)); return new Response('{}'); } });
  const storage = { at: 1, partial: false, visited: 0, rows: [] };
  const output = report(storage);
  await transport.post('/api/node/poll', { output });
  assert.deepEqual(JSON.parse(sent[0]!).output.storage, storage);
  const cursor = 'a'.repeat(1024 * 1024 - Buffer.byteLength(sent[0]!) - 5);
  await transport.post('/api/node/poll', { output, cursor });
  const large = JSON.parse(sent[1]!);
  assert.equal(large.output.storage, undefined);
  assert.deepEqual(large.output.capacity, cap);
  assert.equal(large.cursor.length, cursor.length);
  assert.ok(Buffer.byteLength(sent[1]!) <= 1024 * 1024);
});

test('one recovery chain and a migration alias are held even when names look old', async t => {
  const data = tempDir(t);
  const upgrades = join(data, 'host-updates', 'backups');
  mkdirSync(upgrades, { recursive: true });
  const current = join(upgrades, 'ledger-pre-upgrade-2026-01-01T00-00-00-000Z-v1.0.0.db');
  writeFileSync(current, '123456');
  linkSync(current, join(data, 'ledger.before-v45.db'));
  const view = await backupSpace(data, '', current);
  assert.equal(view.sources.length, 1);
  assert.deepEqual(view.sources[0]!.kinds.sort(), ['migration','rollback']);
  assert.equal(view.sources[0]!.bytes, 6);
  assert.equal(view.sources[0]!.disposition, 'retain');
  assert.equal(view.reclaimable, null);
});
