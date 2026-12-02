// Guards where a round fetches a github.com repository from, and what the host's managed GitHub
// token is allowed to reach (docs/design/code-sources.md §2):
//   - a `git@github.com:` (or `ssh://git@github.com/`) source is fetched over the repository's
//     keyless HTTPS address when the host has a token for it, and over the address the owner
//     gave it when there is no token — a token has nothing to say to an SSH address, and its
//     host key is a check tycho never relaxes;
//   - the token itself never reaches the address, the `origin` a round leaves behind, a command
//     line or git's own words: it travels in the environment the fetch runs in, by way of a
//     helper whose file holds no secret and is gone with the round;
//   - a read-only round is given it for its code and nothing else: the Worker is started with no
//     environment naming it and with the helper already destroyed, while a writable round keeps
//     what it always had (a Worker's own git and `gh`);
//   - an address that is not github.com's keeps the transport it had, token or no token.
//
// The rewrite a real machine performs over the network is exercised offline: git's own
// `url.<bundle>.insteadOf` sends the HTTPS address this program fetches to a repository bundle
// made in the test, so a round that asks for the HTTPS address clones a real repository:
//   - an SSH address would match no rewrite and would fail here;
//   - and the address git records as `origin` is the one the program passed, which is what the
//     `origin` assertion reads.
import './guard.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { scratchOf } from '../node/code-check.ts';
import { readExit } from '../node/runbox.ts';
import { fetchTransportOf } from '../node/source.ts';
import { githubHttpsUrl, parseGitHubRepo } from '../shared/github-remote.ts';
import { git, hasGit, repoAsBundle, scratchRepo } from './git-repo.ts';
import { everyFile, machine, noGit, run, sourceUrl, withSource } from './node-watch-fixture.ts';

// A token-shaped secret: it is what every assertion below looks for where it must not be.
const TOKEN = 'ghp_managed_token_never_on_disk_4f21';
const OWNER = 'tycho-test';
const NAME = 'private-repo';

// What git's own rewriting is configured through, for the two addresses this program may fetch:
// the repository's HTTPS address (which the fix uses) is redirected to a bundle of the same
// repository made here, so the round clones for real without a network.
function rewriteEnv(bundle: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${bundle}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${OWNER}/${NAME}.git`,
  };
}

// A repository bundle of this test's own, and the address the source names: `git@github.com:...`,
// the form that made a private clone fail on an SSH host key before the token was ever used.
function githubSource(t: TestContext, repoDir: string): { url: string; bundle: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gh-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = repoAsBundle(repoDir, join(dir, 'source.bundle'));
  return { url: `git@github.com:${OWNER}/${NAME}.git`, bundle };
}

// Where the Worker writes what reached it: outside the round's directory, which is checked whole
// for the token (node-watch-credentials.test.ts does the same).
function outsideDir(t: TestContext, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tycho-gh-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('githubHttpsUrl：github.com 上的仓库读出它的无密钥 HTTPS 地址，别的一律不认', () => {
  assert.equal(githubHttpsUrl('git@github.com:o/r.git'), 'https://github.com/o/r.git');
  assert.equal(githubHttpsUrl('git@github.com:o/r'), 'https://github.com/o/r.git');
  assert.equal(githubHttpsUrl('ssh://git@github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.equal(githubHttpsUrl('https://github.com/o/r'), 'https://github.com/o/r.git');
  assert.equal(githubHttpsUrl('https://github.com/o/r.git'), 'https://github.com/o/r.git');
  assert.deepEqual(parseGitHubRepo('https://github.com/o/r.git'), { owner: 'o', repo: 'r' });
  // Not github.com's repository: the address the owner gave it is what stays in use.
  assert.equal(githubHttpsUrl('git@gitlab.com:o/r.git'), null);
  assert.equal(githubHttpsUrl('https://github.com/o/r/pull/1'), null);
  assert.equal(githubHttpsUrl('https://github.com/o'), null);
  assert.equal(githubHttpsUrl('git@github.com.evil.test:o/r.git'), null);
  assert.equal(githubHttpsUrl('https://github.com.evil.test/o/r.git'), null);
  assert.equal(githubHttpsUrl('/tmp/some/source.bundle'), null);
});

test('fetchTransportOf：只有 github.com 的地址会换成 HTTPS，且只在有令牌环境时', () => {
  const githubEnv = { GIT_ASKPASS: '/tmp/tycho/git-askpass.sh', TYCHO_GITHUB_TOKEN: TOKEN };
  // The SSH form is what the fix rewrites: it authenticates with a key nothing here has.
  assert.deepEqual(fetchTransportOf('git@github.com:o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('ssh://git@github.com/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('https://github.com/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  // No token: the address the owner gave is the one used, even for github.com.
  assert.deepEqual(fetchTransportOf('git@github.com:o/r.git'), { url: 'git@github.com:o/r.git' });
  // Not github.com's: kept whole, and the helper is not attached to it either (it answers for
  // github.com alone, and one handed to another host's address would change nothing).
  assert.deepEqual(fetchTransportOf('git@gitlab.com:o/r.git', githubEnv), { url: 'git@gitlab.com:o/r.git' });
  assert.deepEqual(fetchTransportOf('/tmp/some/source.bundle', githubEnv), { url: '/tmp/some/source.bundle' });
});

test('可写轮：github.com 的 SSH 地址经无密钥 HTTPS 取代码，origin 里没有令牌，Worker 照旧拿到凭据', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '第二个提交');
  const { url, bundle } = githubSource(t, repo.dir);
  const outside = outsideDir(t, 'write');
  const envFile = join(outside, 'env.json');
  const probeFile = join(outside, 'probe.json');
  const box = withSource(t, m, 't1', run.r1, { kind: 'repo', url, binding_key: 's-gh' });

  const code = await m.start('t1', run.r1, 1, {
    env: { ...rewriteEnv(bundle), TYCHO_FAKE_ENV_FILE: envFile, TYCHO_FAKE_PROBE_DIR: scratchOf(box), TYCHO_FAKE_PROBE_FILE: probeFile },
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);

  // The clone happened: it could only have happened over the HTTPS address the rewrite answers
  // for (the SSH address the source names matches nothing here).
  const tree = join(box.taskDir, 's-gh');
  assert.equal(git(['-C', tree, 'rev-parse', 'HEAD']).out.trim(), head, '副本是那个仓库克隆来的');
  // The origin is the keyless HTTPS address: the same repository, no secret in it, and no token.
  const origin = git(['-C', tree, 'config', '--get', 'remote.origin.url']).out.trim();
  assert.equal(origin, `https://github.com/${OWNER}/${NAME}.git`);
  assert.equal(origin.includes(TOKEN), false);

  // A writable round keeps what it always had: the Worker's own git and `gh` find the token.
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(seen.GH_TOKEN, TOKEN, 'GH_TOKEN 照旧给 Worker');
  assert.equal(seen.GITHUB_TOKEN, TOKEN, 'GITHUB_TOKEN 照旧给 Worker');
  assert.equal(seen.TYCHO_GITHUB_TOKEN, TOKEN);
  assert.match(seen.GIT_ASKPASS ?? '', /git-askpass\.(sh|cmd)$/);
  // The helper is a file of this machine's own and it stands while such a round runs; it holds
  // no secret of its own, and what it would answer with is in the environment the Worker was
  // given (tests/github-integration.test.ts checks that file's own text).
  const probe = JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null };
  const helper = join(scratchOf(box), process.platform === 'win32' ? 'git-askpass.cmd' : 'git-askpass.sh');
  assert.equal(seen.GIT_ASKPASS, helper);
  assert.ok(probe.names?.some((name) => name.startsWith('git-askpass')), `Worker 跑的时候 askpass 还在：${JSON.stringify(probe.names)}`);

  // The token is nowhere the round left behind, and git's own words never carry it.
  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
});

test('只读轮：令牌只用于取代码，Worker 起来之前 askpass 已销毁，环境里绝不出现它', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '被审的提交');
  const { url, bundle } = githubSource(t, repo.dir);
  const outside = outsideDir(t, 'read');
  const envFile = join(outside, 'env.json');
  const probeFile = join(outside, 'probe.json');
  const box = withSource(t, m, 't2', run.r2, { kind: 'repo', url, commit: head, binding_key: 's-gh' }, 'read');

  const code = await m.start('t2', run.r2, 1, {
    env: { ...rewriteEnv(bundle), TYCHO_FAKE_ENV_FILE: envFile, TYCHO_FAKE_PROBE_DIR: scratchOf(box), TYCHO_FAKE_PROBE_FILE: probeFile },
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);

  // The code was fetched: the round read its own checkout at the reviewed commit, and the
  // read-only check found it unchanged. That clone could only have gone over the HTTPS address.
  const check = JSON.parse(readFileSync(join(box.procDir, 'code-check'), 'utf8')) as { result: string };
  assert.equal(check.result, 'same');
  const made = git(['-C', join(box.runDir, 'repo'), 'rev-parse', 'HEAD']);
  assert.notEqual(made.code, 0, '只读轮的检出核对完就删');

  // Nothing of the host's credential reaches the Worker: neither the token nor the path of the
  // helper that would have answered for it. (Read against what the host delivered rather than
  // "absent": a machine's own environment is the machine's and this program does not police it —
  // what it must never do is hand on what the host gave it.)
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'TYCHO_GITHUB_TOKEN']) {
    assert.notEqual(seen[name], TOKEN, `${name} 绝不进只读 Worker 的环境`);
  }
  const helper = join(scratchOf(box), process.platform === 'win32' ? 'git-askpass.cmd' : 'git-askpass.sh');
  assert.notEqual(seen.GIT_ASKPASS, helper, 'GIT_ASKPASS 不指向这一轮的 askpass');
  // And the helper file is already gone when the Worker starts.
  const probe = JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null };
  assert.equal(probe.names?.some((name) => name.startsWith('git-askpass')) ?? false, false, `Worker 起来时 askpass 应当已经销毁：${JSON.stringify(probe.names)}`);

  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
});

test('非 GitHub 的地址：有令牌也照原来的路子取，Worker 的可写凭据行为不变', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '第二个提交');
  const url = sourceUrl(t, repo.dir);
  const outside = outsideDir(t, 'other');
  const envFile = join(outside, 'env.json');
  const box = withSource(t, m, 't3', run.r3, { kind: 'repo', url, binding_key: 's-other' });

  const code = await m.start('t3', run.r3, 1, {
    env: { TYCHO_FAKE_ENV_FILE: envFile },
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  const tree = join(box.taskDir, 's-other');
  assert.equal(git(['-C', tree, 'rev-parse', 'HEAD']).out.trim(), head, '不是 GitHub 的地址照原样克隆');
  assert.equal(git(['-C', tree, 'config', '--get', 'remote.origin.url']).out.trim(), url, 'origin 还是来源自己的地址');
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.equal(seen.GH_TOKEN, TOKEN, '可写轮的 Worker 凭据行为不变');
});
