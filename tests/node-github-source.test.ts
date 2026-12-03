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
//     environment naming it — neither the machine's own nor the host's panel can pass one on —
//     and with the helper already destroyed, while a writable round keeps what it always had;
//   - the credential goes to the commands that reach the network and to no others: a local
//     `checkout`, `config` or `remote remove` is this machine's own business, and a hook git
//     starts for one of those inherits the environment it was run with;
//   - the handover this process was started with — which carries the token — is out of its own
//     environment before anything is started from here;
//   - an address that is not github.com's keeps the transport it had, token or no token.
//
// The rewrite a real machine performs over the network is exercised offline: git's own
// `url.<bundle>.insteadOf` sends the HTTPS address this program fetches to a repository bundle
// made in the test, so a round that asks for the HTTPS address clones a real repository:
//   - an SSH address would match no rewrite and would fail here;
//   - and the address git records as `origin` is the one the program passed, which is what the
//     `origin` assertion reads.
// (tests/node-github-http-auth.test.ts takes the same transport to a server that really asks for
// the credential, which is where "the machine's own helper is never called" is checked.)
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { HANDOVER_FILE_ENV } from '../node/client.ts';
import { scratchOf } from '../node/run-workspace.ts';
import { readExit, readNotStarted, type RunBox } from '../node/runbox.ts';
import { readSourceHead } from '../node/source-head.ts';
import { fetchTransportOf, githubCredentialArgs, redactedGitSaid, tightenedGitEnv } from '../node/source.ts';
import { GITHUB_CREDENTIAL_ENV } from '../node/watch.ts';
import { githubHttpsUrl, parseGitHubRepo, strictGitHubRepo } from '../shared/github-remote.ts';
import { git, hasGit, repoAsBundle, scratchRepo } from './git-repo.ts';
import { everyFile, machine, noGit, run, sourceUrl, withSource } from './node-watch-fixture.ts';
import { posixShell } from './posix-shell.ts';

// A token-shaped secret: it is what every assertion below looks for where it must not be.
const TOKEN = 'ghp_managed_token_never_on_disk_4f21';
const OWNER = 'tycho-test';
const NAME = 'private-repo';

// git's own configuration for one round of this test, in the environment the machine's git reads.
function gitConfigEnv(pairs: readonly (readonly [string, string])[]): Record<string, string> {
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  pairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

// What sends the address this program fetches to a repository bundle made here: the repository's
// HTTPS address, which the fix uses, is redirected to the bundle, so the round clones for real
// without a network.
const rewriteOf = (bundle: string): [string, string][] =>
  [[`url.${bundle}.insteadOf`, `https://github.com/${OWNER}/${NAME}.git`]];

// A `post-checkout` hook the machine has configured (`core.hooksPath`), which writes down what
// every checkout it runs for was given. A hook inherits the environment of the git command that
// started it, so this is what sees a credential handed to a local command — and what sees the
// handover this watch process was started with, if it is still in its environment when git runs.
function checkoutHook(t: TestContext): { config: [string, string][]; seen: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-hooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const record = join(dir, 'seen.txt');
  writeFileSync(
    join(dir, 'post-checkout'),
    `#!/bin/sh\nprintf 'askpass=[%s] tycho=[%s] handover=[%s]\\n' "$GIT_ASKPASS" "$TYCHO_GITHUB_TOKEN" "$TYCHO_NODE_HANDOVER" >> "${record.replace(/\\/g, '/')}"\n`,
  );
  chmodSync(join(dir, 'post-checkout'), 0o755);
  return {
    config: [['core.hooksPath', dir]],
    seen: () => (existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter((line) => line.trim() !== '') : []),
  };
}

// The four names a GitHub credential of the host's travels in: a read-only round's Worker is given
// none of them, whichever entry — the machine's own environment or the host's panel — carried one.
const GITHUB_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN', 'TYCHO_GITHUB_TOKEN', 'GIT_ASKPASS'] as const;

// Every name in an environment that is one of those four, in any spelling: on a Windows machine
// `Gh_Token` is the same variable as `GH_TOKEN`, so a read-only round's environment must hold no
// spelling of any of them.
const githubKeysIn = (env: Record<string, string>): string[] => {
  const names = new Set(GITHUB_CREDENTIAL_ENV.map((name) => name.toLowerCase()));
  return Object.keys(env).filter((name) => names.has(name.toLowerCase())).sort();
};

// Whether one line a checkout hook wrote down says this name was set: an empty value is written
// `[]`, so what is being asked is whether anything stood between the brackets.
const wasSet = (line: string, name: 'askpass' | 'tycho' | 'handover'): boolean =>
  new RegExp(`${name}=\\[(?!\\])`).test(line);

// The helper this round's token would answer with, as the watch made it (node/watch.ts
// prepareGitHubEnv): a path of the round's own, which is how a hook line is read for "this is the
// credential the host delivered" rather than one the machine's own environment carried — the
// latter is the machine's, and tycho neither controls nor promises anything about it.
const helperOf = (box: RunBox): string => join(scratchOf(box), 'git-askpass.sh');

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

// A shell this machine ships can be slow to fork the first time it is used, and git forks one of
// its own to run the `post-checkout` hook these tests read: one round of nothing, paid here, so
// that a cold machine does not read as "the hook never ran".
{
  const shell = posixShell();
  if (shell !== null) spawnSync(shell, ['-c', 'true'], { stdio: 'ignore', windowsHide: true, timeout: 120_000 });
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

test('fetchTransportOf：只有严格是 github.com 的地址会换成 HTTPS，且只在有令牌环境时', () => {
  const githubEnv = { GIT_ASKPASS: '/tmp/tycho/git-askpass.sh', TYCHO_GITHUB_TOKEN: TOKEN };
  // The SSH form is what the fix rewrites: it authenticates with a key nothing here has.
  assert.deepEqual(fetchTransportOf('git@github.com:o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('ssh://git@github.com/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('ssh://git@github.com:22/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('https://github.com:443/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  assert.deepEqual(fetchTransportOf('https://github.com/o/r.git', githubEnv), { url: 'https://github.com/o/r.git', env: githubEnv });
  // No token: the address the owner gave is the one used, even for github.com.
  assert.deepEqual(fetchTransportOf('git@github.com:o/r.git'), { url: 'git@github.com:o/r.git' });
  // Not github.com's, or not github.com itself: kept whole, and the helper is not attached to it
  // either (it answers for github.com alone, and one handed to another host's address would change
  // nothing).
  for (const url of [
    'git@gitlab.com:o/r.git',
    'https://www.github.com/o/r.git',
    'https://github.com:8443/o/r.git',
    'ssh://git@github.com:2222/o/r.git',
    '/tmp/some/source.bundle',
  ]) {
    assert.deepEqual(fetchTransportOf(url, githubEnv), { url }, url);
  }
});

test('strictGitHubRepo：只有 github.com 本身、默认端口上的仓库才算，别的一律不发券也不改写', () => {
  // What the transport may rewrite: the three forms, and the same endpoint with the scheme's own
  // default port written out.
  for (const url of [
    'git@github.com:o/r.git',
    'git@github.com:o/r',
    'ssh://git@github.com/o/r.git',
    'ssh://git@github.com:22/o/r.git',
    'https://github.com/o/r',
    'https://github.com/o/r.git',
    'https://github.com:443/o/r.git',
  ]) {
    assert.deepEqual(strictGitHubRepo(url), { owner: 'o', repo: 'r' }, url);
    assert.equal(githubHttpsUrl(url), 'https://github.com/o/r.git', url);
  }
  // Refused: another host (a look-alike), another endpoint (another port), another scheme, and the
  // tools' shorthand — none of which may be rewritten to github.com's default HTTPS address or be
  // given the owner's token.
  for (const url of [
    'https://www.github.com/o/r',
    'https://www.github.com/o/r.git',
    'git@www.github.com:o/r.git',
    'https://github.com:8443/o/r.git',
    'ssh://git@github.com:2222/o/r.git',
    'git://github.com/o/r.git',
    'o/r',
  ]) {
    assert.equal(strictGitHubRepo(url), null, url);
    assert.equal(githubHttpsUrl(url), null, url);
  }
  // The Router's tools still read the shorthand and the look-alike host: they decide no credential
  // and no transport.
  assert.deepEqual(parseGitHubRepo('https://www.github.com/o/r'), { owner: 'o', repo: 'r' });
  assert.deepEqual(parseGitHubRepo('o/r'), { owner: 'o', repo: 'r' });
});

test('githubCredentialArgs：托管的那条命令清空机器的凭据助手，并把交互提问放回默认', () => {
  // Both, and in this order: the helper is emptied so nothing of the machine's is asked or kept,
  // and the interactive question is put back to its default — a machine configured
  // `credential.interactive = never` otherwise makes git refuse to ask at all, and the one-time
  // askpass is never reached (tests/node-github-http-auth.test.ts runs that machine for real).
  assert.deepEqual(githubCredentialArgs({ env: { GIT_ASKPASS: '/tmp/askpass' } }), [
    '-c',
    'credential.helper=',
    '-c',
    'credential.interactive=auto',
    '-c',
    'protocol.ssh.allow=never',
  ]);
  // A command that was not given the credential is not given either of these: the machine's own
  // configuration is the machine's.
  assert.deepEqual(githubCredentialArgs({}), []);
});

test('git 的原话落盘前脱敏，托管取源的环境里也不留调试开关', () => {
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  const trace = [
    `=> Send header: Authorization: Basic ${basic}`,
    `fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/o/r.git/': denied`,
    `token=${TOKEN}`,
  ].join('\n');
  const clean = redactedGitSaid(trace, [TOKEN]);
  assert.equal(clean.includes(TOKEN), false, '令牌本身要隐去');
  assert.equal(clean.includes(basic), false, 'Basic 凭据片段要隐去');
  assert.match(clean, /Authorization: \[已隐去的凭据\]/);
  assert.equal(clean.includes('https://github.com/o/r.git'), true, '地址留下，用户部分去掉');
  assert.equal(clean.includes('token=[已隐去的凭据]'), true);

  // The debug switches are taken out of the environment the managed fetch runs in, whatever their
  // case, and git is told to redact what it is left to say.
  const tightened = tightenedGitEnv({
    PATH: 'x', GIT_TERMINAL_PROMPT: '0',
    GIT_TRACE: '1', Git_Curl_Verbose: '1', git_trace2_event: '/tmp/trace', GIT_TRACE_PACKET: '1',
  });
  for (const name of ['GIT_TRACE', 'Git_Curl_Verbose', 'git_trace2_event', 'GIT_TRACE_PACKET']) {
    assert.equal(tightened[name], undefined, name);
  }
  assert.equal(tightened.GIT_TRACE_REDACT, '1');
  assert.equal(tightened.PATH, 'x', '别的照旧');
  assert.equal(tightened.GIT_TERMINAL_PROMPT, '0');
});

test('托管克隆被 insteadOf 改为 SSH 时带传输方式拒绝，不向 SSH 交凭据', { skip: noGit }, async (t) => {
  const m = machine(t);
  const box = withSource(t, m, 'rewrite', run.r24, { kind: 'repo', url: 'git@github.com:o/r.git', binding_key: 'bound' });
  const code = await m.start('rewrite', run.r24, 1, {
    env: { ...gitConfigEnv([['url.ssh://git@localhost/.insteadOf', 'https://github.com/']]), LC_ALL: 'C' },
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 2);
  const evidence = readNotStarted(box);
  assert.equal(evidence?.not_started_phase, 'source');
  assert.match(evidence?.not_started ?? '', /https\+askpass.*transport 'ssh' not allowed/);
  const log = readFileSync(join(box.runDir, 'repo.log'), 'utf8');
  assert.match(log, /https\+askpass/);
  assert.ok(!log.includes(TOKEN));
});

test('可写轮：github.com 的 SSH 地址经无密钥 HTTPS 取代码，origin 里没有令牌，Worker 照旧拿到凭据', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '第二个提交');
  const { url, bundle } = githubSource(t, repo.dir);
  const outside = outsideDir(t, 'write');
  const envFile = join(outside, 'env.json');
  const probeFile = join(outside, 'probe.json');
  const hook = checkoutHook(t);
  const box = withSource(t, m, 't1', run.r1, { kind: 'repo', url, binding_key: 's-gh' });

  const code = await m.start('t1', run.r1, 1, {
    env: { ...gitConfigEnv([...rewriteOf(bundle), ...hook.config]), TYCHO_FAKE_ENV_FILE: envFile, TYCHO_FAKE_PROBE_DIR: scratchOf(box), TYCHO_FAKE_PROBE_FILE: probeFile },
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
  const helper = helperOf(box);
  assert.equal(seen.GIT_ASKPASS, helper);
  assert.ok(probe.names?.some((name) => name.startsWith('git-askpass')), `Worker 跑的时候 askpass 还在：${JSON.stringify(probe.names)}`);

  // The hook is the control for the read-only round below: the command that really does fetch
  // over the host's token hands its environment on to what it starts — the token and the path of
  // the helper that answers with it are both there — while the round's own handover, which
  // carries the token, is not part of it.
  const lines = hook.seen();
  assert.ok(lines.some((line) => line.includes(TOKEN) && line.includes(helper)), `克隆那次 checkout 的环境里应当有这次交付的凭据：${JSON.stringify(lines)}`);
  assert.equal(lines.some((line) => wasSet(line, 'handover')), false, `git 不该看到交接载荷：${JSON.stringify(lines)}`);

  // The token is nowhere the round left behind, and git's own words never carry it.
  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
});

test('可写轮没有托管 Token 时：环境里那四个键照旧是主机给的值，一个都不剥', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const url = sourceUrl(t, repo.dir);
  const outside = outsideDir(t, 'write-panel');
  const envFile = join(outside, 'env.json');
  const box = withSource(t, m, 't4', run.r4, { kind: 'repo', url, binding_key: 's-panel' });

  const code = await m.start('t4', run.r4, 1, {
    // The machine's own environment, and the panel the host sent: a writable round is given both.
    env: { GH_TOKEN: 'inherited-gh', GITHUB_TOKEN: 'inherited-github', TYCHO_GITHUB_TOKEN: 'inherited-tycho', GIT_ASKPASS: 'inherited-askpass', TYCHO_FAKE_ENV_FILE: envFile },
    handover: { env: { GH_TOKEN: 'panel-gh', GITHUB_TOKEN: 'panel-github', TYCHO_GITHUB_TOKEN: 'panel-tycho', GIT_ASKPASS: 'panel-askpass' } },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.deepEqual(
    Object.fromEntries(GITHUB_KEYS.map((name) => [name, seen[name]])),
    { GH_TOKEN: 'panel-gh', GITHUB_TOKEN: 'panel-github', TYCHO_GITHUB_TOKEN: 'panel-tycho', GIT_ASKPASS: 'panel-askpass' },
    '可写轮一个都不剥：面板盖住继承来的那一份',
  );
});

test('只读轮：四个键换个大小写写进来（两条入口各两个）也照样剥掉', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const url = sourceUrl(t, repo.dir);
  const outside = outsideDir(t, 'read-case');
  const envFile = join(outside, 'env.json');
  const box = withSource(t, m, 't6', run.r6, { kind: 'repo', url, binding_key: 's-case' }, true);

  // One spelling per name, and only two of them per entry: a Windows environment cannot hold two
  // spellings of one variable at once, so what is being proven here is that a spelling of its own
  // is read as the variable it is — not that both spellings can stand side by side.
  const code = await m.start('t6', run.r6, 1, {
    env: { Gh_Token: 'inherited-mixed-gh', Git_AskPass: 'inherited-mixed-askpass', TYCHO_FAKE_ENV_FILE: envFile },
    // The exact spellings this machine's own environment may carry are taken out first, so that the
    // only spellings in play are the ones this test wrote (a Windows environment cannot hold two
    // spellings of one variable at once).
    unset: [...GITHUB_KEYS],
    handover: { env: { GitHub_Token: 'panel-mixed-github', Tycho_GitHub_Token: 'panel-mixed-tycho' } },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.deepEqual(githubKeysIn(seen), [], `只读 Worker 的环境里不该有任何一种写法：${JSON.stringify(githubKeysIn(seen))}`);
});

test('只读轮：令牌只用于取代码，Worker 起来之前 askpass 已销毁，环境里四个键一条入口都进不来', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '被审的提交');
  const { url, bundle } = githubSource(t, repo.dir);
  const outside = outsideDir(t, 'read');
  const envFile = join(outside, 'env.json');
  const probeFile = join(outside, 'probe.json');
  const hook = checkoutHook(t);
  const box = withSource(t, m, 't2', run.r2, { kind: 'repo', url, commit: head, binding_key: 's-gh' }, true);

  const code = await m.start('t2', run.r2, 1, {
    env: {
      ...gitConfigEnv([...rewriteOf(bundle), ...hook.config]),
      // Both entries a GitHub credential could come from, with values of their own: a read-only
      // round is given neither, on top of the host's token having been destroyed before the
      // Worker was started.
      GH_TOKEN: 'inherited-gh', GITHUB_TOKEN: 'inherited-github', TYCHO_GITHUB_TOKEN: 'inherited-tycho', GIT_ASKPASS: 'inherited-askpass',
      TYCHO_FAKE_ENV_FILE: envFile, TYCHO_FAKE_PROBE_DIR: scratchOf(box), TYCHO_FAKE_PROBE_FILE: probeFile,
    },
    handover: {
      githubToken: TOKEN,
      env: { GH_TOKEN: 'panel-gh', GITHUB_TOKEN: 'panel-github', TYCHO_GITHUB_TOKEN: 'panel-tycho', GIT_ASKPASS: 'panel-askpass' },
    },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);

  // The code was fetched: the round read its own checkout at the reviewed commit, and the
  // read-only check found it unchanged. That clone could only have gone over the HTTPS address.
  assert.equal(existsSync(join(box.procDir, 'code-check')), false);
  const made = git(['-C', join(box.runDir, 'repo'), 'rev-parse', 'HEAD']);
  assert.notEqual(made.code, 0, '只读轮的检出核对完就删');

  // Nothing of the host's credential, and nothing either entry carried, in any spelling: all four
  // names are gone from the Worker's environment.
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
  assert.deepEqual(githubKeysIn(seen), [], `只读 Worker 的环境里四个名字一个都不在：${JSON.stringify(githubKeysIn(seen))}`);
  assert.deepEqual(
    Object.fromEntries(GITHUB_KEYS.map((name) => [name, seen[name]])),
    { GH_TOKEN: undefined, GITHUB_TOKEN: undefined, TYCHO_GITHUB_TOKEN: undefined, GIT_ASKPASS: undefined },
    '只读 Worker 的环境里四个键都不在',
  );
  assert.equal(seen[HANDOVER_FILE_ENV], undefined, '交接变量不进 Worker 的环境');

  // And the helper file is already gone when the Worker starts.
  const probe = JSON.parse(readFileSync(probeFile, 'utf8')) as { names: string[] | null };
  assert.equal(probe.names?.some((name) => name.startsWith('git-askpass')) ?? false, false, `Worker 起来时 askpass 应当已经销毁：${JSON.stringify(probe.names)}`);

  // The local detach of this round's own checkout — the one command of it that is not the fetch —
  // is run with none of the credential the host delivered, so the hook it starts is given none of
  // it either. (The `inherited-*` values above are this machine's own environment: they are the
  // machine's, and what must never be handed on here is what the host gave the round.)
  const lines = hook.seen();
  assert.ok(lines.length > 0, `这一轮应当跑过一次 checkout，hook 才有得记：${JSON.stringify(lines)}`);
  const helper = helperOf(box);
  assert.equal(lines.some((line) => line.includes(TOKEN) || line.includes(helper)), false, `本地 checkout 不该拿到这次交付的凭据：${JSON.stringify(lines)}`);
  assert.equal(lines.some((line) => wasSet(line, 'handover')), false, `git 不该看到交接载荷：${JSON.stringify(lines)}`);

  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
});

test('只读轮没指定提交（默认分支）：网络只取代码，签出在干净的本地环境里', { skip: noGit }, async (t) => {
  const m = machine(t);
  const repo = scratchRepo(t);
  const head = repo.commit('second.txt', '默认分支的头');
  const { url, bundle } = githubSource(t, repo.dir);
  const outside = outsideDir(t, 'read-head');
  const envFile = join(outside, 'env.json');
  const hook = checkoutHook(t);
  // No `commit`: this round reviews the repository's default branch, which used to be checked out
  // *by the clone* — inside the command that carries the host's credential.
  const box = withSource(t, m, 't5', run.r5, { kind: 'repo', url, binding_key: 's-gh-head' }, true);

  const code = await m.start('t5', run.r5, 1, {
    env: { ...gitConfigEnv([...rewriteOf(bundle), ...hook.config]), TYCHO_FAKE_ENV_FILE: envFile },
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);

  // The code is there: the round's own checkout stood at the cloned HEAD — the commit the bundle
  // carries — and the read-only check found it unchanged.
  assert.equal(existsSync(join(box.procDir, 'code-check')), false);
  assert.equal(readSourceHead(box)?.head, head, '这一轮的检出停在克隆下来的那个提交上');

  // And the one checkout it ran was the local detach, with none of the credential: the hook it
  // started saw neither the token nor the helper (had the clone checked out, its own hook would
  // have seen both — that is what this test is for).
  const lines = hook.seen();
  assert.ok(lines.length > 0, `这一轮应当跑过一次 checkout，hook 才有得记：${JSON.stringify(lines)}`);
  const helper = helperOf(box);
  assert.equal(lines.some((line) => line.includes(TOKEN) || line.includes(helper)), false, `签出不该拿到这次交付的凭据：${JSON.stringify(lines)}`);
  assert.equal(lines.some((line) => wasSet(line, 'handover')), false, `git 不该看到交接载荷：${JSON.stringify(lines)}`);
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
