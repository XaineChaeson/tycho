import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { git, scratchRepo } from './git-repo.ts';
import { machine, noGit, run, sourceUrl, withSource } from './node-watch-fixture.ts';

test('an ordinary round keeps the task checkout and emits no code-change verdict', { skip: noGit }, async t => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('src.txt', 'source');
  const box = withSource(t, m, 't4', run.r4, { kind: 'repo', url: sourceUrl(t, repo.dir), binding_key: 's-one' });
  assert.equal(await m.start('t4', run.r4, 1), 0);
  assert.equal(git(['-C', join(box.taskDir, 's-one'), 'rev-parse', 'HEAD']).out.trim(), head);
  assert.equal(existsSync(join(box.procDir, 'code-check')), false);
  assert.equal(existsSync(join(box.runDir, 'repo')), false);
});
