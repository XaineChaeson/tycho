// Prevent a sweep from losing the only retry record or collecting a file that active work still uses.
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { createAcceptor } from '../service/accept.ts';
import { projectFilePath, writeProjectFileBytes } from '../service/project-files.ts';
import { createProjectHome } from '../service/project-home.ts';
import { tempDir } from './cli-helpers.ts';
import { fixture, tune, USER, type Fixture } from './helpers.ts';

function file(f: Fixture, id: string, ageDays: number) {
  const path = projectFilePath(f.dir, f.projectId, id);
  const stored = writeProjectFileBytes(f.dir, f.projectId, id, Buffer.from(id));
  f.ledger.createProjectFile({ id, projectId: f.projectId, name: id + '.png', mime: 'image/png',
    origin: 'worker', kind: 'upload', ...stored });
  const old = new Date(Date.now() - ageDays * 86_400_000).toISOString();
  f.force('UPDATE project_file SET created_at = ?, updated_at = ? WHERE id = ?', old, old, id);
  return path;
}

test('an unlink error retries the individual expired blob after restart, even without newly expiring rows', (t) => {
  const f = fixture(t);
  const failing = file(f, 'blocked', 8);
  const cleared = file(f, 'unblocked', 8);
  const fresh = file(f, 'fresh', 6);
  rmSync(failing);
  mkdirSync(failing); // A directory cannot be unlinked as a blob on either Windows or POSIX.
  createAcceptor({ ledger: f.ledger, dataDir: f.dir }).sweep();
  assert.equal(f.ledger.getProjectFile(f.projectId, 'blocked'), null);
  assert.equal(existsSync(failing), true);
  assert.equal(existsSync(cleared), false);
  assert.equal(existsSync(fresh), true);

  rmSync(failing, { recursive: true });
  writeFileSync(failing, 'now removable');
  createAcceptor({ ledger: f.open(), dataDir: f.dir }).sweep();
  assert.equal(existsSync(failing), false);
  assert.equal(existsSync(fresh), true);
});

test('live task definitions, inputs, owner attachments and frozen round file IDs survive until the task closes', (t) => {
  const f = fixture(t);
  const { task, run } = f.runningRun();
  const ids = ['scope', 'goal', 'acceptance', 'input', 'attached', 'frozen', 'from-task', 'from-run'];
  for (const id of [...ids, 'scope-other']) file(f, id, 8);
  const link = (id: string) => 'tycho-file://' + id;
  f.force('UPDATE task SET goal = ?, scope = ?, acceptance = ? WHERE id = ?', link('goal'), link('scope'), link('acceptance'), task.id);
  f.force('UPDATE project_file SET summary = ? WHERE id = ?', `来自任务「验证」[task:${task.id}]`, 'from-task');
  f.force('UPDATE project_file SET summary = ? WHERE id = ?', `[run:${run.id}]`, 'from-run');
  f.force("UPDATE run SET snapshot_json = json_set(snapshot_json, '$.project_files', json(?)) WHERE id = ?", JSON.stringify([{ id: 'frozen' }]), run.id);
  const message = f.ledger.receiveMessage({ channel: 'console', externalId: 'source', actor: 'user', text: '材料', projectId: f.projectId, attachmentIds: ['attached'] });
  f.force('UPDATE message SET created_at = ? WHERE id = ?', '2020-01-01T00:00:00.000Z', message.id);
  f.ledger.addInput(task.id, link('input'), { ...USER, messageId: message.id });

  const accept = createAcceptor({ ledger: f.ledger, dataDir: f.dir });
  for (const state of ['queued', 'running', 'stopping', 'ready', 'held', 'waiting_person', 'waiting_timer']) {
    f.force('UPDATE task SET state = ? WHERE id = ?', state, task.id);
    accept.sweep();
    for (const id of ids) assert.ok(f.ledger.getProjectFile(f.projectId, id), state + ' ' + id);
  }
  assert.equal(f.ledger.getProjectFile(f.projectId, 'scope-other'), null);
  f.force("UPDATE task SET state = 'done' WHERE id = ?", task.id);
  accept.sweep();
  for (const id of ids) assert.equal(f.ledger.getProjectFile(f.projectId, id), null, id);
});

test('a frozen project keeps both registered bytes and pending unlinks while other owned projects still expire', (t) => {
  const home = createProjectHome(tempDir(t));
  try {
    const f = fixture(t, { projectHome: home });
    const blocked = file(f, 'pending', 8);
    rmSync(blocked);
    mkdirSync(blocked);
    const accept = createAcceptor({ ledger: f.ledger, dataDir: f.dir });
    accept.sweep();
    assert.equal(f.ledger.getProjectFile(f.projectId, 'pending'), null);
    rmSync(blocked, { recursive: true });
    writeFileSync(blocked, 'now removable');
    const registered = file(f, 'registered', 8);
    const other = f.ledger.createProject({ name: '另一项目' }, USER);
    const otherBlob = file({ ...f, projectId: other }, 'other', 8);
    const hash = 'a'.repeat(64);
    home.freezeForTransfer({ project_id: f.projectId, target: 'tycho:' + 'b'.repeat(64), bundle_sha256: hash },
      home.readOwnership(f.projectId), () => hash);
    accept.sweep();
    assert.ok(f.ledger.getProjectFile(f.projectId, 'registered'));
    assert.ok(existsSync(blocked) && existsSync(registered));
    assert.equal(existsSync(otherBlob), false);
  } finally {
    home.close();
  }
});

test('deleting the project transfers ownership of pending single blobs to whole-directory cleanup', (t) => {
  const f = fixture(t);
  const blocked = file(f, 'blocked', 8);
  rmSync(blocked);
  mkdirSync(blocked);
  const accept = createAcceptor({ ledger: f.ledger, dataDir: f.dir });
  accept.sweep();
  f.ledger.setProjectArchived(f.projectId, true, USER);
  f.ledger.deleteProject(f.projectId, f.ledger.getProject(f.projectId).name, USER);
  assert.equal(f.count('project_file_cleanup'), 0);
  assert.deepEqual(f.ledger.deletedProjectFilesDue().map(row => row.project_id), [f.projectId]);
  accept.sweep();
  assert.equal(existsSync(blocked), false);
});

test('the configured lifetime applies from the latest binding even on previously attached files', (t) => {
  const f = fixture(t);
  tune(f.ledger, 'retention.ephemeralFileDays', 3);
  const once = file(f, 'reused', 8);
  const old = file(f, 'untouched', 4);
  for (const externalId of ['original', 'recent']) {
    const m = f.ledger.receiveMessage({ projectId: f.projectId, channel: 'console', actor: 'user', externalId, text: '材料', attachmentIds: ['reused'] });
    f.ledger.linkProjectFilesToMessage(f.projectId, ['reused'], m.id);
    if (externalId === 'original') f.force('UPDATE project_file SET updated_at = created_at WHERE id = ?', 'reused');
  }
  createAcceptor({ ledger: f.ledger, dataDir: f.dir }).sweep();
  assert.equal(existsSync(once), true);
  assert.equal(existsSync(old), false);
});
