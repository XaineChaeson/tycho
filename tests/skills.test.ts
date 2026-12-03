// What this file guards: the directory-skill model (docs/design/knowledge-and-skills.md §3, §4.1).
// A Task naming a skill that is not a skill of its project — an old ledger entry id, a name no
// directory holds, a disabled one, or one bound to another project; a Task placed on a machine
// whose binding for one of its named skills excludes it (including the fail-closed empty machine
// list), or held nowhere at all; and a named skill the dispatched round does not carry being said
// to be skipped in the brief instead of dropped silently. What one round is handed of the skills
// it may use — including the machine's own copy — is guarded by tests/wiki-dispatch.test.ts and
// tests/skill-catalog.test.ts; what each machine is handed as a node-side mirror by
// tests/skill-sync.test.ts.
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
  const queue = (fields: { projectId?: string; skillIds?: string[] }) => {
    const task = f.ledger.createTask({ projectId: fields.projectId ?? f.projectId, title: '任务', goal: '目标', acceptance: '测试通过', loginId: 't1', ...(fields.skillIds ? { skillIds: fields.skillIds } : {}) }, USER);
    f.ledger.queueTask(task.id, USER);
    return f.task(task.id);
  };
  return { f, dispatcher, launched, queue };
}

test('a Task names directory skills of its project; an unknown, out-of-scope or disabled one is refused', (t) => {
  const f = fixture(t);
  const other = f.ledger.createProject({ name: '别的项目' }, USER);
  const global = writeSkill(f, 'global-skill', { name: '全局技能' });
  const mine = writeSkill(f, 'mine-skill', { name: '项目技能' });
  f.ledger.putSkillBinding('mine-skill', { enabled: true, loading: 'on_demand', project_ids: [f.projectId], roles: [], machine_ids: null }, USER);
  const elsewhere = writeSkill(f, 'elsewhere-skill', { name: '别处的技能' });
  f.ledger.putSkillBinding('elsewhere-skill', { enabled: true, loading: 'on_demand', project_ids: [other], roles: [], machine_ids: null }, USER);
  const off = writeSkill(f, 'off-skill', { name: '关掉的技能' });
  f.ledger.putSkillBinding('off-skill', { enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null }, USER);

  const make = (skillIds: string[]) => f.ledger.createTask({ projectId: f.projectId, title: 't', goal: 'g', acceptance: 'a', skillIds }, USER);
  assert.throws(() => make(['dir-nope']), /没有这个技能/);
  // A ledger entry id names nothing any more: skills are files of the directory.
  assert.throws(() => make(['k_01JXYZ000001']), /没有这个技能/);
  assert.throws(() => make([elsewhere]), /不属于这个项目/);
  assert.throws(() => make([off]), /没有这个技能/);

  const task = make([global, mine, global]);
  assert.deepEqual(JSON.parse(task.skills_json!), [global, mine], '同一个只点一次');
  const renamed = f.ledger.updateTask(task.id, { skillIds: [mine] }, USER);
  assert.deepEqual([renamed.revision, JSON.parse(renamed.skills_json!)], [task.revision + 1, [mine]]);
  assert.equal(f.ledger.updateTask(task.id, { skillIds: [] }, USER).skills_json, null);

  // A binding is validated against what the ledger really holds, and keeps its old roles.
  assert.throws(() => f.ledger.putSkillBinding('mine-skill', { enabled: true, loading: 'on_demand', project_ids: ['missing'], roles: [] }, USER), /项目不存在/);
  assert.throws(() => f.ledger.putSkillBinding('mine-skill', { enabled: true, loading: 'on_demand', project_ids: null, roles: ['review'] }, USER), /仅按项目与机器/);
  assert.throws(() => f.ledger.putSkillBinding('../escape', { enabled: true, loading: 'on_demand', project_ids: null, roles: [] }, USER), /技能目录名不合法/);
});

test('a Task naming a skill one machine may not run is placed on a machine that may', async (t) => {
  const { f, dispatcher, launched, queue } = setup(t);
  const deploy = writeSkill(f, 'deploy', { name: '部署' });
  holdMachine(f.ledger, testMachine('h2', 'h2.local'), USER);
  // The skill is bound to the second machine alone: h1 must not be offered the Task.
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: ['h2'] }, USER);
  queue({ skillIds: [deploy] });
  await dispatcher.tick();
  assert.equal(launched.length, 1, '必须派到能跑这个技能的那台机器');
  assert.equal(launched[0]!.machine_id, 'h2');
});

test('a Task whose named skill no machine may run is not left stalled in the queue', async (t) => {
  const { f, dispatcher, queue } = setup(t);
  const deploy = writeSkill(f, 'deploy', { name: '部署' });
  holdMachine(f.ledger, testMachine('h2', 'h2.local'), USER);
  f.ledger.putSkillBinding('deploy', { enabled: true, loading: 'on_demand', project_ids: null, roles: [], machine_ids: ['h2'] }, USER);
  const task = queue({ skillIds: [deploy] });
  // The one machine that may run it is gone and the binding failed closed: the Task still moves,
  // with a reason of its own, rather than waiting forever for a machine that cannot come back.
  f.ledger.deleteMachine('h2', USER);
  assert.deepEqual(f.ledger.skillRegistry()['deploy'], { enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null }, '机器没了就停用，不扩成所有机器');
  await dispatcher.tick();
  assert.notEqual(f.task(task.id).state, 'queued', '不许永远排队');
});

test('a Task naming a skill the round no longer carries is told it was skipped, not silently dropped', async (t) => {
  const { f, dispatcher, launched, queue } = setup(t);
  const deploy = writeSkill(f, 'deploy', { name: '部署', body: '# 部署\n\n先核对发布记录' });
  const task = queue({ skillIds: [deploy] });
  // The skill is switched off after the Task named it: no machine can run it now, and the Task
  // still moves — the round carries no such skill and says so, rather than going out as if it had.
  f.ledger.putSkillBinding('deploy', { enabled: false, loading: 'on_demand', project_ids: null, roles: [], machine_ids: null }, USER);
  await dispatcher.tick();
  assert.equal(launched.length, 1, '技能没了也要派出去，不能悄悄少给');
  assert.deepEqual(launched[0]!.task_id, task.id);
  const snapshot = JSON.parse(f.run(launched[0]!.id).snapshot_json) as { brief: string; round_skills?: { missing: string[] } };
  assert.match(snapshot.brief, /任务原指定的技能 `dir-deploy` 已退役或当前不适用，已跳过/);
  assert.deepEqual(snapshot.round_skills?.missing, [deploy]);
});
