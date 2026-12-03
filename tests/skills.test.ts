// What this file guards: the directory-skill model (docs/design/knowledge-and-skills.md §3, §4.1).
// A Task naming a skill that is not a skill of its project — an old ledger entry id, a name no
// directory holds, a disabled one, or one bound to another project; a named skill left off its
// brief silently instead of being said to be skipped; and a Task placed on a machine whose binding
// for one of its named skills excludes it (including the fail-closed empty machine list), or held
// nowhere at all. What each machine is handed instead is the node-side mirror, guarded by
// tests/skill-sync.test.ts; what one file or binding means is guarded by tests/skill-catalog.test.ts.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import type { Account } from '../runner/snapshot.ts';
import { prepareSnapshot } from '../runner/snapshot.ts';
import { createDispatcher } from '../service/dispatcher.ts';
import type { RunRow } from '../service/ledger.ts';
import {
  claudeTier, DISPATCH_TUNED, fixture, holdMachine, memoryLogins, readOnlyEverywhere, testMachine, tuned, USER,
  type Fixture,
} from './helpers.ts';

const ACCOUNT: Account = { id: 't1', name: 't1', executor: 'claude', tiers: { standard: claudeTier('/tiers/execute.json') } };

// One skill of the data directory's skills folder: a real <slug>/SKILL.md the ledger's own scan
// reads. Returns the id a Task names.
function writeSkill(f: Fixture, slug: string, fields: { name?: string; description?: string; body?: string } = {}): string {
  const dir = join(f.dir, 'skills', slug);
  mkdirSync(dir, { recursive: true });
  const name = fields.name ?? slug;
  const frontmatter = [
    '---',
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(fields.description ?? '要用它时')}`,
    '---',
  ].join('\n');
  writeFileSync(join(dir, 'SKILL.md'), `${frontmatter}\n\n${fields.body ?? `# ${name}\n\n1. 先核对，再动手\n`}`);
  return `dir-${slug}`;
}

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

test('a Task naming a skill the round no longer carries is told it was skipped, not silently dropped', (t) => {
  const f = fixture(t);
  const login = f.login;
  const task = f.queuedTask();
  const prepared = (wiki?: { sections: string }) => prepareSnapshot(task, login.login, { claude: claudeAdapter }, {
    timeoutMs: 60_000,
    ...(wiki === undefined ? {} : { wiki: { pins: [], sections: wiki.sections, files: [] } }),
    namedSkills: ['dir-gone'],
  });

  // The round carries some skill, but not the one the Task named: said in the brief.
  assert.match(
    prepared({ sections: '## 技能\n\n- 别的技能（dir-other@7）：要用它时。正文：本文件同目录的 `skills/other/SKILL.md`' }).brief,
    /任务原指定的技能 `dir-gone` 已退役或当前不适用，已跳过/,
  );

  // The round carries the named one: nothing is skipped.
  assert.doesNotMatch(
    prepared({ sections: '## 指定技能\n\n### 部署（dir-gone@7）\n\n要做的事' }).brief,
    /已退役或当前不适用/,
  );

  // The round carries no skill at all: nothing is claimed about the named one.
  assert.doesNotMatch(prepared().brief, /已退役或当前不适用/);
});
