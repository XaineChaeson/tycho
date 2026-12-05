// What this file guards: the directory-skill model (docs/design/knowledge-and-skills.md §3, §4.1).
// Scope failures must not stall the task or expose a skill on the wrong machine.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import type { Account } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { RunRow } from '../service/ledger.ts';
import {
  claudeTier, DISPATCH_TUNED, fixture, holdMachine, memoryLogins, readOnlyEverywhere, testMachine, tuned, USER,
  writeSkill,
} from './helpers.ts';

const ACCOUNT: Account = { id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };

function setup(t: TestContext) {
  const f = fixture(t);
  const launched: RunRow[] = [];
  const dispatcher = createDispatcher({ ...DISPATCH_TUNED,
    runTimeoutMs: tuned('run.timeoutMs'),
    ledger: f.ledger,
    runner: {
      findMachine: async (_login, machines) => machines[0],
      lostCandidates: () => [],
      presume: async () => 'unknown',
      sweep: async () => {},
      launch: async (run) => { launched.push(run); },
      watch: async (_run, watching = {}) => {
        await new Promise<void>((resolve) => {
          if (watching.signal?.aborted) resolve();
          watching.signal?.addEventListener('abort', () => resolve());
        });
      },
    },
    logins: memoryLogins({ t1: ACCOUNT }, f.ledger),
    ...readOnlyEverywhere({ get: (id) => f.ledger.getMachine(id), list: () => f.ledger.listMachines() }),
    executors: { claude: claudeAdapter },
    intervalMs: 10,
    watchIntervalMs: 7,
    log: () => {},
  });
  t.after(() => dispatcher.stop());
  const queue = () => {
    const task = f.ledger.createTask({ projectId: f.projectId, title: '任务', goal: '目标', acceptance: '测试通过', loginId: 't1' }, USER);
    f.ledger.queueTask(task.id, USER);
    return f.task(task.id);
  };
  return { f, dispatcher, launched, queue };
}

test('a skill scoped to one machine does not restrict task placement is placed on a machine that may', async (t) => {
  const { f, dispatcher, launched, queue } = setup(t);
  writeSkill(f, 'deploy', { name: '部署' });
  holdMachine(f.ledger, testMachine('h2', 'h2.local'), USER);
  // h1 can run the task, while the skill stays restricted to h2.
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: ['h2'] }, USER);
  queue();
  await dispatcher.tick();
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.machine_id, 'h1');
  assert.deepEqual(JSON.parse(f.run(launched[0]!.id).snapshot_json).round_skills.files, []);
});

test('a Task after the only machine bound to a skill leaves is not left stalled in the queue', async (t) => {
  const { f, dispatcher, queue } = setup(t);
  writeSkill(f, 'deploy', { name: '部署' });
  holdMachine(f.ledger, testMachine('h2', 'h2.local'), USER);
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, machine_ids: ['h2'] }, USER);
  const task = queue();
  // The one machine that may run it is gone and the binding failed closed: the Task still moves,
  // with a reason of its own, rather than waiting forever for a machine that cannot come back.
  f.ledger.deleteMachine('h2', USER);
  assert.deepEqual(f.ledger.skillRegistry()['deploy'], { enabled: false, loading: 'on_demand', project_ids: null, machine_ids: null }, '机器没了就停用，不扩成所有机器');
  await dispatcher.tick();
  assert.notEqual(f.task(task.id).state, 'queued', '不许永远排队');
});

test('a disabled skill is left out of a new round', async (t) => {
  const { f, dispatcher, launched, queue } = setup(t);
  writeSkill(f, 'deploy', { name: '部署', body: 'PRIVATE_DEPLOY_BODY' });
  queue();
  f.ledger.putSkillBinding('deploy', { enabled: false, loading: 'on_demand', project_ids: null, machine_ids: null }, USER);
  await dispatcher.tick();
  const snapshot = JSON.parse(f.run(launched[0]!.id).snapshot_json);
  assert.doesNotMatch(snapshot.brief, /PRIVATE_DEPLOY_BODY/);
  assert.deepEqual(snapshot.round_skills.files, []);
});
