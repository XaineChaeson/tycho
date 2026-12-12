// A settled shared start with only a local stop marker must not hold another node's upgrade.
// Partial, conflicting and active local evidence must survive both the survey and Host admission.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostProcesses } from '../node/hostprocess.ts';
import { boxOf, markerOf, requestStop, runState, takeGate, writeExit, writeWatchEvidence, writeWorkerEvidence } from '../node/runbox.ts';
import { surveyLocalRuns } from '../node/run-survey.ts';
import { createExecutorUpdates } from '../service/executor-updates.ts';
import { createMachines } from '../service/machines.ts';
import { createNodes } from '../service/nodes.ts';
import { NODE_PROTOCOL, type NodeRunSummary } from '../shared/node-protocol.ts';
import type { ExecutorFleetStatus, ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

const quiet: HostProcesses = {
  alive: () => false, startOf: async () => undefined, descendants: async () => [], tagged: async () => [],
  endTree: async () => assert.fail('survey cannot stop a tree'),
  endGroup: async () => assert.fail('survey cannot stop a group'),
};

function sharedHistory(dataDir: string, run: { id: string; task_id: string }, exit = 0) {
  const box = boxOf(dataDir, `tasks/${run.task_id}/runs/${run.id}`);
  assert.ok(takeGate(box));
  writeExit(box, exit);
  requestStop(box);
  return box;
}

test('poll proof is read-only, requires a fresh quiet scan, and keeps mixed launch evidence', async t => {
  const f = fixture(t);
  const dataDir = join(f.dir, 'node');
  const run = { task_id: 'task', id: 'run' };
  const box = sharedHistory(dataDir, run, 137);
  const probe = (tagged: number[] | undefined): HostProcesses => ({
    ...quiet,
    beforeBoot: at => at === 'previous-boot',
    alive: pid => pid === 42,
    startOf: async () => 'this-boot',
    tagged: async marker => { assert.equal(marker, markerOf(run.id)); return tagged; },
  });

  const report = async (p: HostProcesses) => (await surveyLocalRuns(dataDir, p)).runs;
  const unknown = { task_id: run.task_id, run_id: run.id, alive: null };
  assert.deepEqual(await report(probe([])), [{ ...unknown, shared_exit_only: true }]);
  assert.deepEqual(await report(probe(undefined)), [unknown]);
  assert.deepEqual(await report(probe([42])), [{ ...unknown, alive: true }]);
  assert.deepEqual(await report(probe([])), [{ ...unknown, shared_exit_only: true }], 'a fresh probe reconstructs proof from disk');

  assert.deepEqual(await report({
    ...probe([]),
    tagged: async () => {
      writeFileSync(join(box.procDir, 'watch-at'), 'this-boot');
      return [];
    },
  }), [unknown], 'partial launch appearing during the scan invalidates the claim');
  assert.deepEqual(await report(probe([])), [unknown], 'partial start record conflicts with a shared-only claim');
  writeWatchEvidence(box, 41, 'previous-boot');
  writeWorkerEvidence(box, 42, 'this-boot');
  assert.deepEqual(await report(probe([])), [{ ...unknown, alive: true }], 'this-boot Worker survives a prior-boot watch');
  writeWorkerEvidence(box, 42, undefined);
  assert.deepEqual(await report(probe([])), [unknown], 'unverified current PID holds admission');

  assert.equal(readFileSync(join(box.runDir, 'exit'), 'utf8'), '137\n');
  assert.equal((await runState(box, probe([]))).exit, 137);
});

test('authenticated poll clears only confirmed foreign settlements from machine projection and upgrade admission', async t => {
  let recovering = false;
  const f = fixture(t, { recovery: { recovering: () => recovering } });
  const machine = { id: 'kr', node_id: 'node-kr', name: 'kr', hostname: 'kr', platform: 'test' };
  const token = 'b'.repeat(64);
  f.ledger.joinMachine({ id: machine.id, host: machine.hostname, nodeId: machine.node_id,
    tokenHash: createHash('sha256').update(token).digest('hex'), platform: machine.platform, source: null, ephemeral: false }, USER);
  const boxes = [137, 0, 0, 0].map(code => {
    const { run } = f.runningRun();
    const box = sharedHistory(join(f.dir, 'node'), run, code);
    f.ledger.settleRun(run.id, code, null);
    return box;
  });
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 1 });
  const sent: string[] = [];
  const manager = createExecutorUpdates({
    ledger: f.ledger,
    machines: createMachines({ ledger: f.ledger }),
    nodes: { ...nodes, send: async id => { sent.push(id); } },
    fetch: async () => Response.json({ version: '2.0.0' }),
  });
  t.after(() => manager.stop());
  await manager.refreshUpstream();
  const app = await consoleApp(t, { f, nodes, executorUpdates: manager });
  const report = () => surveyLocalRuns(join(f.dir, 'node'), { ...quiet });
  const poll = async (runs: NodeRunSummary[], nodeId = machine.node_id) => {
    const result = await app.post('/api/node/poll', {
      protocol: NODE_PROTOCOL, runs, facts: { ...machine, node_id: nodeId },
      executors: { at: new Date().toISOString(), executors: [
        { executor: 'codex', installed: true, version: '1.0.0', logged_in: null, update_supported: true },
      ] },
    }, { Authorization: `Bearer ${token}` });
    assert.equal(result.status, 200);
    await result.json();
  };
  const fleet = async () => (await (await app.get('/api/executors/updates')).json() as ExecutorFleetStatus).admission;
  const projected = async () => {
    const { machines } = await (await app.get('/api/machines')).json() as {
      machines: { id: string; node: { reported_unknown: number } }[];
    };
    return machines.find(row => row.id === machine.id)?.node.reported_unknown;
  };
  const trigger = async () =>
    (await (await app.post('/api/executors/updates/run', { executor: 'codex', machine_ids: [machine.id] })).json() as
      { queued: ExecutorUpdateJobView[] }).queued;

  const fresh = (await report()).runs;
  assert.equal(fresh.length, 4);
  assert.ok(fresh.every(run => run.alive === null));
  await poll(fresh.map(({ task_id, run_id, alive }) => ({ task_id, run_id, alive })));
  assert.equal(await projected(), 4);
  assert.deepEqual((await fleet()).unverified_by_machine, { kr: 4 });
  assert.deepEqual(await trigger(), []);

  await poll(fresh, 'wrong-reporting-node');
  assert.equal(await projected(), 4);
  await poll((await report()).runs);
  assert.equal(await projected(), 0);
  assert.deepEqual((await fleet()).unverified_by_machine, {});

  recovering = true;
  assert.equal((await fleet()).host_block, 'recovering');
  assert.equal((await app.post('/api/executors/updates/run', { executor: 'codex', machine_ids: [machine.id] })).status, 503);
  recovering = false;

  const first = fresh[0]!;
  const source = f.run(first.run_id);
  const check = async (report: NodeRunSummary[], want: number) => {
    await poll(report);
    assert.equal(await projected(), want);
    assert.deepEqual((await fleet()).unverified_by_machine, want ? { kr: want } : {});
  };
  await check([{ ...first, task_id: 'missing' }], 1);
  await check([{ ...first, run_id: 'no-ledger-row' }], 1);
  await check([first, { ...first, alive: false }], 1);
  await check((await surveyLocalRuns(join(f.dir, 'node'), { ...quiet, tagged: async () => undefined })).runs, 4);
  f.force('UPDATE run SET node_id = NULL WHERE id = ?', source.id);
  await check([first], 1);
  f.force('UPDATE run SET node_id = ? WHERE id = ?', machine.node_id, source.id);
  await check([first], 1);
  f.force('UPDATE run SET node_id = ?, machine_id = ? WHERE id = ?', machine.node_id, machine.id, source.id);
  await check([first], 1);
  f.force('UPDATE run SET node_id = ?, machine_id = ? WHERE id = ?', source.node_id!, source.machine_id!, source.id);

  // A real unsettled source round is still held even with the same shared disk shape.
  const active = f.runningRun().run;
  sharedHistory(join(f.dir, 'node'), active);
  const withUnsettled = (await report()).runs;
  await check(withUnsettled, 1);
  assert.deepEqual(await trigger(), []);
  f.ledger.settleRun(active.id, 0, null);
  await check((await report()).runs, 0);

  const aliveProbe = { ...quiet, tagged: async (marker: string) => marker === markerOf(first.run_id) ? [42] : [] };
  await poll((await surveyLocalRuns(join(f.dir, 'node'), aliveProbe)).runs);
  assert.deepEqual((await trigger()).map(job => job.state), ['waiting_idle']);
  assert.deepEqual(sent, []);
  await check((await report()).runs, 0);
  await manager.pumpWaitingJobs();
  assert.deepEqual(sent, [machine.id]);
  for (const box of boxes) {
    assert.equal((await runState(box, quiet)).unknown !== null, true, 'projection does not settle locally');
    assert.equal(readFileSync(join(box.procDir, 'stop'), 'utf8'), '');
  }
});
