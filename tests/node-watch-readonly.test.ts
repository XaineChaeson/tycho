import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scratchOf } from '../node/run-workspace.ts';
import { managedRepoRootOf, WORKSPACE_SPEC_FILE } from '../node/source.ts';
import { readExit } from '../node/runbox.ts';
import { threadWorkspaceKey } from '../runner/snapshot.ts';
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

test('independent review ignores workspace.json, uses isolated ownCheckout, destroys managed GitHub credential, and never creates a worktree lease', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('review-target.txt', 'reviewed');
  const url = sourceUrl(t, repo.dir);
  const outside = mkdtempSync(join(tmpdir(), 'tycho-ro-wt-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const envFile = join(outside, 'env.json');
  const probeFile = join(outside, 'probe.json');
  const token = 'ghp_readonly_must_destroy_12345';

  const box = withSource(t, m, 't-ro-wt', run.r5, { kind: 'repo', url, commit: head, binding_key: 's-ro' }, true);
  // Even if a workspace.json were present beside a review snapshot, review must never acquire a worktree.
  writeFileSync(join(box.runDir, 'snapshot', WORKSPACE_SPEC_FILE), JSON.stringify({
    mode: 'thread_worktree',
    thread_id: 't-ro-wt',
    binding_key: 's-ro',
    key: threadWorkspaceKey('t-ro-wt', 's-ro', 0),
    auth_domain: 'project:p1:owner',
    generation: 0,
  }));

  const code = await m.start('t-ro-wt', run.r5, 1, {
    env: {
      TYCHO_FAKE_ENV_FILE: envFile,
      TYCHO_FAKE_PROBE_DIR: scratchOf(box),
      TYCHO_FAKE_PROBE_FILE: probeFile,
    },
    handover: { githubToken: token },
  });
  assert.equal(code, 0);
  assert.equal(readExit(box), 0);
  assert.equal(existsSync(join(box.runDir, 'repo')), false, 'isolated review checkout removed after round');
  assert.equal(existsSync(managedRepoRootOf(box, 'project:p1:owner', { url })), false, 'review never creates or uses managed worktree clone');
  assert.equal(existsSync(join(box.taskDir, '.workspaces')), false, 'review registers no task worktree');
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(seen.GH_TOKEN, undefined);
  assert.equal(seen.GITHUB_TOKEN, undefined);
  assert.equal(seen.TYCHO_GITHUB_TOKEN, undefined);
  assert.equal(seen.GIT_ASKPASS, undefined);
  const probe = JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null };
  assert.equal(probe.names?.some((name) => name.startsWith('git-askpass')) ?? false, false, 'askpass destroyed before review Worker starts');
});
