// Prevent cache hits across tasks, stale permissions, partial writes and credential reuse.
import './guard.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transferScope } from '../service/snapshot-delivery.ts';
import { snapshotCache, snapshotReply } from '../runner/snapshot-transfer.ts';

test('negotiated hits verify the current manifest, missing or corrupt evidence refetches once', async () => {
  const files = ['brief.md', 'skills/a/SKILL.md', 'project-files/a', 'output.json', 'login.json'].map(path =>
    ({ path, text: path.repeat(100) }));
  const pack = { run_dir: 'tasks/a/runs/r', files };
  const scope = 'a'.repeat(64);
  assert.deepEqual(snapshotReply(pack, undefined, scope), pack);
  const fetch = snapshotCache();
  let calls = 0, hits = 0, corrupt = false, deny = false;
  const get = async (offer?: string) => {
    calls++;
    if (deny) throw new Error('revoked');
    const reply = snapshotReply(pack, offer, scope);
    for (const item of reply.files) if ('reuse' in item) {
      hits++;
      if (corrupt) item.reuse = 'b'.repeat(64);
    }
    return JSON.parse(JSON.stringify(reply));
  };
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(hits, 0);
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(hits, 3);
  const before = calls;
  corrupt = true;
  assert.deepEqual((await fetch('a', get)).files, files);
  assert.equal(calls, before + 2);
  corrupt = false;
  hits = 0;
  await fetch('b', get);
  assert.equal(hits, 0);
  const changed = async (offer?: string) => snapshotReply(pack, offer, 'c'.repeat(64));
  assert.deepEqual((await fetch('a', changed)).files, files);
  files.splice(1, 1);
  assert.deepEqual((await fetch('a', changed)).files, files);
  deny = true;
  await assert.rejects(fetch('a', get), /revoked/);
  assert.deepEqual((await fetch('a', async () => pack)).files, files);
});

test('a changed task, authorization, login, registration or workspace invalidates every reference', () => {
  const run = { task_id:'a', node_id:'node', login_id:'login' };
  const snapshot = { brief:'body', history:[], tier:'standard', tier_value:{kind:'content' as const,text:''}, timeout_ms:1, material_grant:'grant' };
  const base = transferScope(run, 'uid', snapshot);
  for (const scope of [
    transferScope({ ...run, task_id:'b' }, 'uid', snapshot),
    transferScope({ ...run, login_id:'other' }, 'uid', snapshot),
    transferScope({ ...run, node_id:'new' }, 'uid', snapshot),
    transferScope(run, 'new', snapshot),
    transferScope(run, 'uid', { ...snapshot, material_grant:'replaced' }),
    transferScope(run, 'uid', { ...snapshot, login_version:'replaced' }),
  ]) assert.notEqual(scope, base);
});
