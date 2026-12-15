// An invisible dispatch or a dropped publication response must not build or publish twice.
import './guard.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './cli-helpers.ts';
import { githubPromotion } from '../scripts/release-github.ts';
import { promote } from '../scripts/promote-release.ts';
import { hashFile } from '../scripts/release-state.ts';

test('lost dispatch and publication acknowledgements reconcile through the original run and official assets', async t => {
  const state = tempDir(t);
  const auth = { commit: 'a'.repeat(40), version: '1.7.2', scope: 'publish-deploy', target: tempDir(t), migrate: false };
  const repo = 'XaineChaeson/tycho';
  const run = { id: 42, workflow_id: 8, head_sha: auth.commit, head_branch: 'main', head_repository: { full_name: repo },
    event: 'workflow_dispatch', display_title: 'Candidate v' + auth.version + ' ' + auth.commit, status: 'completed', conclusion: 'success' };
  const assets: { name: string; digest: string; state: string }[] = [];
  const remote = { id: 71, draft: true, body: '', target_commitish: auth.commit, assets };
  const calls: string[] = [];
  let visible = false, corrupt = true, firstRead = true;
  const published = tempDir(t);
  function gh(file: string, args: string[]) {
    assert.equal(file, 'gh');
    const dest = args.at(-1)!;
    if (args[0] === 'workflow') {
      assert.deepEqual(args, ['workflow', 'run', 'server-release.yml', '--ref', 'main', '-f', 'version=' + auth.version, '-f', 'commit=' + auth.commit]);
      calls.push('dispatch');
      throw Error('dispatch response lost');
    }
    if (args[0] === 'run') {
      assert.deepEqual(args.slice(0, 6), ['run', 'download', '42', '-n', 'unified-release', '-D']);
      calls.push('candidate');
      const dir = join(dest, 'dist-release');
      mkdirSync(dir);
      writeFileSync(join(dest, 'RELEASE_BODY.md'), 'fixture');
      const sums = ['install.sh', 'install.ps1', 'desktop-manifest.json', 'tycho.tar.gz'].map(name => {
        writeFileSync(join(dir, name), 'synthetic ' + name);
        return hashFile(join(dir, name)) + '  ' + name;
      });
      for (const name of ['SHA256SUMS', 'SHA256SUMS.txt']) writeFileSync(join(dir, name), sums.join('\n') + '\n');
      return '';
    }
    if (args[0] === 'release') {
      assert.equal(args[2], 'v' + auth.version);
      if (args[1] === 'upload') {
        const name = basename(dest);
        copyFileSync(dest, join(published, name));
        assets.push({ name, digest: 'sha256:' + hashFile(dest), state: 'uploaded' });
      } else {
        assert.equal(args[1], 'download');
        calls.push('official');
        for (const { name } of assets) copyFileSync(join(published, name), join(dest, name));
        if (corrupt) writeFileSync(join(dest, 'install.sh'), 'changed');
      }
      return '';
    }
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
    const path = args[3].slice(('repos/' + repo + '/').length);
    if (path.startsWith('git/ref/tags/') || path.startsWith('releases/tags/')) {
      if (remote.draft) throw Object.assign(Error('missing'), { stderr: '(HTTP 404)' });
      return JSON.stringify(path.startsWith('git/') ? { object: { sha: auth.commit, type: 'commit' } } : remote);
    }
    if (path.startsWith('releases?')) return '[]';
    if (path === 'releases/latest') return '{"tag_name":"v1.7.1"}';
    if (path === 'git/ref/heads/main') return JSON.stringify({ object: { sha: auth.commit } });
    if (path.startsWith('actions/workflows/')) {
      const candidate = path.includes('server-release.yml');
      if (!candidate) calls.push(path.split('/')[2]);
      return JSON.stringify({ workflow_runs: candidate ? (visible ? [run] : []) : [{ ...run, event: 'push' }] });
    }
    if (path === 'actions/runs/42') {
      if (firstRead) { firstRead = false; throw Error('poll interrupted'); }
      return JSON.stringify(run);
    }
    if (path === 'releases') {
      remote.body = args.find(s => s.startsWith('body='))!.slice(5);
      calls.push('draft');
    } else {
      assert.equal(path, 'releases/71');
      if (args.includes('PATCH')) {
        calls.push('publish');
        remote.draft = false;
        throw Error('publication response lost');
      }
    }
    return JSON.stringify(remote);
  }
  const mock = t.mock.method(childProcess, 'execFileSync', gh);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const resume = () => promote(state, auth, {
    ...githubPromotion,
    async deploy(_dir, _auth, file, digest) {
      assert.equal(readFileSync(file, 'utf8'), 'synthetic tycho.tar.gz');
      assert.equal(hashFile(file), digest);
      calls.push('deploy');
      return { healthy: true };
    },
    async observe() { calls.push('observe'); return {}; },
  });
  await assert.rejects(resume(), /dispatch response lost/);
  await assert.rejects(resume(), /dispatch/);
  assert.equal(calls.filter(c => c === 'dispatch').length, 1);
  visible = true;
  await assert.rejects(resume(), /poll interrupted/);
  visible = false;
  await assert.rejects(resume(), /publication response lost/);
  await assert.rejects(resume(), /official asset SHA-256/);
  assert(!calls.includes('deploy'));
  corrupt = false;
  const result = await resume();
  await resume();
  assert.equal(assets.length, 6);
  assert.deepEqual(calls.filter(c => !c.endsWith('.yml')), ['dispatch', 'candidate', 'draft', 'publish', 'official', 'official', 'deploy', 'observe', 'official', 'observe']);
  t.diagnostic(JSON.stringify({ calls, digest: result.sha256, stages: result.stages }));
});
