// Guards what a transfer may collide with on the target: a project of the same id or name is
// refused while the source still owns its writes, and readiness rechecks the conflict at import,
// without rewriting either service's own project. The knowledge request identity this file used
// to pin is gone with the SQLite knowledge ledger — the target's own rows are what an incoming
// handoff can collide with now.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { openLedger } from '../service/ledger.ts';
import { createProjectHome } from '../service/project-home.ts';
import { exportProjectHandoff, stageProjectHandoff, freezeProjectHandoff, importProjectHandoff } from '../service/project-home-transfer.ts';
import { USER } from './helpers.ts';

const NAME = 'Source P';

function sites(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tycho-handoff-request-')), a = join(root, 'source'), b = join(root, 'target');
  const ah = createProjectHome(a), bh = createProjectHome(b);
  const source = openLedger(join(a, 'ledger.db'), { projectHome: ah }), target = openLedger(join(b, 'ledger.db'), { projectHome: bh });
  const p = source.createProject({ name: NAME, loginMode: 'all' }, USER);
  source.setProjectPaused(p, true, USER);
  source.close(); target.close();
  t.after(() => { ah.close(); bh.close(); rmSync(root, { recursive: true, force: true }); });
  const readTarget = () => openLedger(join(b, 'ledger.db'), { projectHome: bh });
  return { a, b, ah, bh, p, readTarget };
}

function conflict(error: unknown): boolean {
  return error instanceof Error && /同名项目|同编号/.test(error.message);
}

test('stage refuses a target project of the same name before the source freezes and preserves both services', t => {
  const f = sites(t);
  const holder = f.readTarget();
  let q: string;
  try { q = holder.createProject({ name: NAME, loginMode: 'all' }, USER); } finally { holder.close(); }
  const bytes = exportProjectHandoff(f.a, f.p);
  let failure: unknown;
  try { stageProjectHandoff(f.b, bytes, f.ah.identity); } catch (error) { failure = error; }
  console.log(JSON.stringify({ event: 'target-conflict-stage', targetProject: q!, sourcePhase: f.ah.describe(f.p, { service_id: f.ah.identity.id, generation: 1 }).phase, targetPPhase: f.bh.describe(f.p).phase, error: failure instanceof Error ? failure.message : null }));
  assert.ok(conflict(failure), 'stage must refuse a target that already holds the project name');
  assert.equal(f.ah.describe(f.p, { service_id: f.ah.identity.id, generation: 1 }).phase, 'owned');
  assert.equal(f.bh.describe(f.p).phase, 'unknown');
  const target = f.readTarget();
  try {
    assert.equal(target.listProjects().some(project => project.id === f.p), false);
    assert.equal(target.getProject(q!).name, NAME, '目标原有的同名项目原样保留');
  } finally { target.close(); }
});

test('a target project of another name does not block an unchanged, idempotent transfer', t => {
  const f = sites(t);
  const holder = f.readTarget();
  let q: string;
  try { q = holder.createProject({ name: 'Target Q', loginMode: 'all' }, USER); } finally { holder.close(); }
  const bytes = exportProjectHandoff(f.a, f.p);
  const staged = stageProjectHandoff(f.b, bytes, f.ah.identity), receipt = freezeProjectHandoff(f.a, bytes, staged.id);
  importProjectHandoff(f.b, bytes, receipt); importProjectHandoff(f.b, bytes, receipt);
  const target = f.readTarget();
  try {
    assert.equal(target.listProjects().some(project => project.id === f.p), true);
    assert.equal(target.getProject(q!).name, 'Target Q');
  } finally { target.close(); }
});

test('import readiness rechecks a conflict introduced after staging without rewriting either project', t => {
  const f = sites(t), bytes = exportProjectHandoff(f.a, f.p);
  const staged = stageProjectHandoff(f.b, bytes, f.ah.identity);
  const holder = f.readTarget();
  let late: string;
  try { late = holder.createProject({ name: NAME, loginMode: 'all' }, USER); } finally { holder.close(); }
  const receipt = freezeProjectHandoff(f.a, bytes, staged.id);
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => importProjectHandoff(f.b, bytes, receipt), conflict);
  assert.equal(f.bh.describe(f.p).phase, 'incoming');
  const checked = f.readTarget();
  try {
    assert.equal(checked.listProjects().some(project => project.id === f.p), false);
    assert.equal(checked.getProject(late!).name, NAME);
  } finally { checked.close(); }
});
