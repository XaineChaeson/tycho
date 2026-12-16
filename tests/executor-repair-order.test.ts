// A real service must join a verified repair receipt and the latest independent probe
// in either order. A healthy poll alone can never consume the original hold.
import './guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { taskRepairScope } from '../service/executor-repair-scope.ts';
import type { NodeExecutorReport } from '../shared/node-protocol.ts';
import { USER } from './helpers.ts';
import { signIn, stage, until } from './stage.ts';

const key = 'a'.repeat(64);
const method = 'codex-win-repair';
function probe(at: number, healthy: boolean): NodeExecutorReport {
  return { at: new Date(at).toISOString(), executors: [{
    executor: 'codex', installed: healthy, logged_in: healthy || null,
    version: healthy ? '2.1.0' : null, update_supported: true,
    update_plan: { key, method, resources: null },
    ...(!healthy && { probe_failure: 'version' as const, worker_issue: 'exit' as const }),
  }] };
}

test('repair receipt and independent node poll meet at settlement', async t => {
  const host = await stage(t, {}).start({ reportedExecutors: undefined, reportedOutput: undefined });
  const { nodes, ledger } = host;
  const client = await signIn(host);
  for (const scenario of ['newer', 'equal', 'receipt-first', 'broken', 'expired', 'revoked', 'changed',
    'off', 'wrong-attempt', 'replaced', 'failed', 'future', 'reheld', 'login-changed']) {
    await t.test(scenario, async () => {
      const id = 'win-' + scenario;
      const facts = { name: id, hostname: id, platform: 'win32', node_id: 'node-' + id };
      const machine = ledger.joinMachine({ id, host: id, platform: 'win32', nodeId: facts.node_id,
        tokenHash: 'test-' + id, ephemeral: false, source: null }, USER);
      const projectId = ledger.createProject({ name: id, loginMode: 'all' }, USER);
      ledger.setProjectMachines(projectId, [machine.uid], USER);
      ledger.putMachineLogin({ machine: id, executor: 'codex', tiers: { standard: { kind: 'content', text: '' } } }, USER);
      const hold = (title: string) => {
        const task = ledger.createTask({ projectId, title, goal: title, machineId: id }, USER);
        ledger.queueTask(task.id, USER);
        ledger.holdTask(task.id, `机器 ${id} 上的 codex 不可用（版本核对失败）`, { actor: 'dispatcher' });
        return task.id;
      };
      const task = hold('repair');
      const other = hold('sibling');
      const resumes = (taskId: string) => ledger.listChanges({ taskId }).filter(c => c.action === 'task.resume').length;
      const scope = taskRepairScope(ledger, task, projectId, machine, 'codex')!;
      const broken = probe(Date.now() - 1000, false);
      const command = nodes.poll(id, { facts, runs: [], executors: broken });
      const result = await client.post('/api/executors/updates/run', { repair: {
        project_id: projectId, machine_id: id, machine_uid: machine.uid, executor: 'codex', mode: 'repair',
        channel: 'direct', before_version: null, plan_key: key, access: scope.access,
        request_id: randomUUID().replaceAll('-', ''), scope_digest: scope.digest, report_at: broken.at,
        blocked_epoch: scope.epoch, task_id: task, task_revision: scope.revision, auto_recover_on_recheck: scenario !== 'off',
      } });
      const body = await result.json() as { queued: { id: string }[] };
      assert.equal(result.status, 200, JSON.stringify(body));
      assert.equal(body.queued.length, 1);
      const job = () => ledger.executorUpdateJobs().find(j => j.id === body.queued[0]!.id)!;
      const cmd = await command;
      assert.ok(cmd?.kind === 'apply_executor_update' && cmd.repair);
      assert.equal(cmd.attempt_id, job().attempt_id);
      const now = Date.now();
      const at = scenario === 'expired' ? now - 7 * 86400_000 : scenario === 'future' ? now + 7 * 86400_000 : now;
      const latest = probe(at, scenario !== 'broken');
      const receipt = probe(at - (scenario === 'equal' ? 0 : 1), true);
      if (scenario === 'receipt-first') receipt.executors[0]!.logged_in = false;
      if (scenario !== 'receipt-first') {
        void nodes.poll(id, { facts, runs: [], cursor: cmd.id, executors: latest });
      }
      assert.equal(job().state, 'updating');
      assert.equal(job().attempt, 1);
      assert.equal(ledger.getTask(task).state, 'held');
      assert.equal(resumes(task), 0);
      assert.equal(!!ledger.repairStore.pending(task), scenario !== 'off');
      if (scenario === 'revoked') {
        const only = ledger.joinMachine({ id: 'other', host: 'other', platform: 'win32', nodeId: 'other',
          tokenHash: 'other', ephemeral: false, source: null }, USER);
        ledger.setProjectMachines(projectId, [only.uid], USER);
      }
      if (scenario === 'replaced') {
        ledger.deleteMachine(id, USER);
        const replacement = ledger.joinMachine({ id, host: id, platform: 'win32', nodeId: 'replacement',
          tokenHash: 'replacement', ephemeral: false, source: null }, USER);
        assert.notEqual(machine.uid, replacement.uid);
      }
      if (scenario === 'changed') ledger.abandonTask(task, 'cancelled', USER);
      if (scenario === 'login-changed') {
        ledger.putMachineLogin({ machine: id, executor: 'codex', tiers: { standard: { kind: 'content', text: 'changed' } } }, USER);
      }
      if (scenario === 'reheld') {
        ledger.resumeTask(task, USER);
        ledger.holdTask(task, `机器 ${id} 上的 codex 不可用（版本核对失败）`, { actor: 'dispatcher' });
        assert.notEqual(taskRepairScope(ledger, task, projectId, machine, 'codex')?.epoch, scope.epoch);
      }
      const previous = resumes(task);
      assert.ok(nodes.report(id, cmd.id, true, {
        ok: scenario !== 'failed', updated: scenario !== 'failed', executor: 'codex',
        attempt_id: scenario === 'wrong-attempt' ? 'wrong' : cmd.attempt_id,
        plan_key: key, method, before_version: null, after_version: '2.1.0', report: receipt,
      }));
      await until(() => job().state !== 'updating', '修复回执结算');
      assert.equal(job().state, scenario === 'wrong-attempt' ? 'reconciling'
        : scenario === 'failed' || scenario === 'replaced' ? 'failed' : 'succeeded');
      const expected = ['equal', 'newer', 'receipt-first'].includes(scenario);
      if (scenario === 'receipt-first') {
        assert.equal(resumes(task), 0);
        nodes.noteExecutors(id, latest);
      }
      assert.equal(resumes(task) - previous, Number(expected), 'settlement must not require a further poll');
      if (expected) assert.equal(ledger.repairStore.pending(task), undefined);
      if (scenario === 'broken') assert.equal(nodes.reportedExecutors(id)?.executors[0]?.installed, false);
      nodes.noteExecutors(id, latest);
      nodes.noteExecutors(id, receipt);
      assert.equal(resumes(task) - previous, Number(expected));
      assert.equal(ledger.getTask(task).state, expected ? 'queued' : scenario === 'changed' ? 'abandoned' : 'held');
      assert.equal(resumes(other), 0);
      assert.equal(ledger.getTask(other).state, 'held');
      if (scenario === 'replaced') assert.equal(job().termination_reason, 'registration_changed');
      else assert.equal(job().attempt, 1);
    });
  }
});
