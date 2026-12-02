// Guards what the host's managed GitHub token may touch while a round fetches over it
// (docs/design/code-sources.md §2), against a real HTTP git server that requires Basic auth.
//
// What this file is here to catch:
//   - the token being handed to a credential helper of the machine's: git consults
//     `credential.helper` — a system or global one, or GitHub's own credential manager — and a
//     helper like that *stores* what it is given, so the owner's token would be written into a
//     credential store by a round that only had to read a repository;
//   - authentication that does not go through the round's own one-time askpass: this server
//     answers 401 to everything else, so a round that got its code here proves the askpass
//     answered, and that it answered with the token the host handed over;
//   - a token travelling in the address, into the round's records, or into git's own words when
//     the authentication fails.
//
// Everything is local. The address the fix produces (`https://github.com/<owner>/<repo>.git`) is
// not changed for the test: git's own `url.<base>.insteadOf` sends that address to this server,
// and `http.curloptResolve` makes the name in it resolve to 127.0.0.1 (the prompt git asks about
// keeps the host `github.com`, which is what the round's own askpass answers for — so the thing
// that answers is the helper tycho made, not one of this test's). The machine's own credential
// helper is put in place as a *system* one (GIT_CONFIG_SYSTEM), which is also what keeps this
// machine's real helper — a manager that would write to the owner's credential store — out of
// the test.
import './guard.ts';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readExit } from '../node/runbox.ts';
import { readSourceHead } from '../node/source-head.ts';
import { git, hasGit, scratchRepo } from './git-repo.ts';
import { everyFile, machine, noGit, run, withSource } from './node-watch-fixture.ts';

// A token-shaped secret with a distinctive name: every assertion below looks for it where it must
// not be, and for it alone where it must be.
const TOKEN = 'ghp_http_managed_token_9c31';
const WRONG = 'ghp_http_managed_token_wrong_7d52';
const OWNER = 'acme';
const NAME = 'private-repo';

// The proxy this machine may have in its own environment: git honours `http_proxy`, and it has no
// notion of a `no_proxy` list, so a test that speaks to a server of its own has to take it out of
// the child's environment rather than tell git to skip it.
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];

interface Served {
  // The address the source names: the SSH form the managed token has nothing to say to.
  url: string;
  // The commit the served branch stands on: what a round that really fetched it reports.
  head: string;
  // What sends the address the fix produces to this server.
  config: Record<string, string>;
  // Where the machine's own credential helper would write the token it was given.
  stored: string;
  // How many requests the server answered with credentials.
  authed: () => number;
}

// A git repository served over HTTP with Basic auth, and a credential helper of the machine's
// that would keep whatever it is handed. One of this test's own, on a port the system picks, so
// nothing here reaches the network.
async function serveGit(t: TestContext): Promise<Served> {
  const root = mkdtempSync(join(tmpdir(), 'tycho-gh-http-'));
  const repoDir = join(root, 'serve', 'github.com', OWNER, `${NAME}.git`);
  mkdirSync(repoDir, { recursive: true });
  const upstream = scratchRepo(t);
  const head = upstream.commit('second.txt', '第二个提交');
  assert.equal(git(['clone', '--bare', '--quiet', upstream.dir, repoDir]).code, 0);
  assert.equal(git(['-C', repoDir, 'update-server-info']).code, 0);

  const stored = join(root, 'helper-would-store-this');
  const systemConfig = join(root, 'system.gitconfig');
  // A helper at the system level, the way a machine has one whether the round knows it or not:
  // `store` keeps what it is given, which is exactly what must not happen to the host's token.
  writeFileSync(systemConfig, `[credential]\n\thelper = store --file=${stored.replace(/\\/g, '/')}\n`);

  const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
  let authed = 0;
  const server: Server = createServer((request, response) => {
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="tycho-test"' });
      response.end('no');
      return;
    }
    authed += 1;
    const url = new URL(request.url ?? '/', 'http://x');
    const file = join(root, 'serve', ...url.pathname.split('/').filter(Boolean));
    if (!file.startsWith(join(root, 'serve')) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size) });
    response.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const here = `http://github.com:${port}/github.com/${OWNER}/${NAME}.git`;
  return {
    url: `git@github.com:${OWNER}/${NAME}.git`,
    head,
    stored,
    authed: () => authed,
    config: {
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${here}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${OWNER}/${NAME}.git`,
      GIT_CONFIG_KEY_1: 'http.curloptResolve',
      GIT_CONFIG_VALUE_1: `github.com:${port}:127.0.0.1`,
    },
  };
}

function outsideFile(t: TestContext, what: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tycho-gh-${what}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'env.json');
}

test('可写轮：凭一次性 askpass 取到私有仓库，机器的凭据助手一个都没被叫到', { skip: noGit }, async (t) => {
  const served = await serveGit(t);
  const m = machine(t);
  const envFile = outsideFile(t, 'clone');
  const box = withSource(t, m, 't1', run.r1, { kind: 'repo', url: served.url, binding_key: 's-http' });

  const code = await m.start('t1', run.r1, 1, {
    env: { ...served.config, TYCHO_FAKE_ENV_FILE: envFile },
    unset: PROXY_ENV,
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);

  // The clone is real and complete: the server answers 401 to anything without the credential,
  // and only the round's askpass has it.
  const tree = join(box.taskDir, 's-http');
  assert.equal(git(['-C', tree, 'rev-parse', 'HEAD']).out.trim(), served.head, '克隆取到的就是那个仓库');
  assert.equal(git(['-C', tree, 'config', '--get', 'remote.origin.url']).out.trim(), `https://github.com/${OWNER}/${NAME}.git`);
  assert.ok(served.authed() > 0, '这次取代码确实过了一次需要认证的服务');

  // The machine's own helper — a system-level one here — was never asked, so it never kept the
  // token. Without the clearing git hands the credential to it after a successful fetch and the
  // file below appears with the token in it.
  assert.equal(
    existsSync(served.stored),
    false,
    `机器的凭据助手被叫到了，它把令牌写了下来：${existsSync(served.stored) ? readFileSync(served.stored, 'utf8').trim() : ''}`,
  );

  // And the token is nowhere the round left behind.
  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
  assert.equal(readFileSync(envFile, 'utf8').includes(TOKEN), true, '可写轮的 Worker 照旧拿到它');
});

test('一轮结束时问远端分支头：同一条 HTTPS + askpass 的路，凭据助手同样没被叫到', { skip: noGit }, async (t) => {
  const served = await serveGit(t);
  const m = machine(t);
  const box = withSource(t, m, 't2', run.r2, { kind: 'repo', url: served.url, binding_key: 's-head' });
  // The checkout this binding's round works in, made here: this round clones nothing, so the
  // only thing of it that talks to the server is the remote branch head it reads when it ends.
  const tree = join(box.taskDir, 's-head');
  mkdirSync(tree, { recursive: true });
  const at = (args: string[]) => git(args, tree);
  assert.equal(at(['init', '-q', '.']).code, 0);
  assert.equal(at(['symbolic-ref', 'HEAD', 'refs/heads/main']).code, 0);
  assert.equal(at(['-c', 'user.email=w@example.test', '-c', 'user.name=w', 'commit', '-q', '--allow-empty', '-m', 'one']).code, 0);

  const code = await m.start('t2', run.r2, 1, { env: served.config, unset: PROXY_ENV, handover: { githubToken: TOKEN } });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));

  const record = readSourceHead(box);
  assert.equal(record?.remote_head, served.head, '凭这次认证读到了远端分支头');
  assert.ok(served.authed() > 0, '问远端确实过了一次需要认证的服务');
  assert.equal(
    existsSync(served.stored),
    false,
    `机器的凭据助手被叫到了，它把令牌写了下来：${existsSync(served.stored) ? readFileSync(served.stored, 'utf8').trim() : ''}`,
  );
  assert.equal(everyFile(m.dataDir).includes(TOKEN), false, '这一轮在盘上留下的任何文件里都没有令牌');
});

test('进程环境带着 git 的调试开关：取代码照旧成功，repo.log 里没有令牌也没有未脱敏的认证头', { skip: noGit }, async (t) => {
  const served = await serveGit(t);
  const m = machine(t);
  const box = withSource(t, m, 't4', run.r4, { kind: 'repo', url: served.url, binding_key: 's-http-trace' });

  // A machine (or whoever started the client) with git's own debugging on, and its redaction off:
  // without the tightening, a verbose request writes the `Authorization` header it spent the token
  // in into stderr — which is the round's repo.log — and the round keeps that file.
  const code = await m.start('t4', run.r4, 1, {
    env: {
      ...served.config,
      GIT_CURL_VERBOSE: '1', GIT_TRACE: '1', GIT_TRACE_PACKET: '1', GIT_TRACE2_EVENT: '1', GIT_TRACE_REDACT: '0',
    },
    unset: PROXY_ENV,
    handover: { githubToken: TOKEN },
  });
  assert.equal(code, 0, readFileSync(join(box.runDir, 'watch.log'), 'utf8'));
  assert.equal(readExit(box), 0);
  assert.equal(git(['-C', join(box.taskDir, 's-http-trace'), 'rev-parse', 'HEAD']).out.trim(), served.head, '取代码照旧成功');
  assert.ok(served.authed() > 0, '认证照旧走这一轮的 askpass');

  const log = readFileSync(join(box.runDir, 'repo.log'), 'utf8');
  const basic = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
  assert.equal(log.includes(TOKEN), false, 'repo.log 里没有令牌');
  assert.equal(log.includes(basic), false, 'repo.log 里没有 Basic 凭据片段');
  assert.equal(/authorization:\s*(?!\[已隐去的凭据\])[^\r\n]/i.test(log), false, 'repo.log 里没有未脱敏的认证头');
  // And nothing of git's debugging got there at all: the switches were taken out of the command's
  // environment, so there is no trace to filter in the first place.
  assert.equal(/http\.c:\d+/.test(log), false, 'repo.log 里没有 git 的调试输出');
  assert.equal(/Send header|Recv header|Trying 127\.0\.0\.1/.test(log), false, 'repo.log 里没有请求头');
});

test('认证失败：这一轮没有开工，错误输出里没有令牌', { skip: noGit }, async (t) => {
  const served = await serveGit(t);
  const m = machine(t);
  const box = withSource(t, m, 't3', run.r3, { kind: 'repo', url: served.url, binding_key: 's-http-bad' });

  const code = await m.start('t3', run.r3, 1, {
    env: served.config,
    unset: PROXY_ENV,
    handover: { githubToken: WRONG },
  });
  assert.equal(code, 2, '没能开工的一轮给的是“什么都没起”的码');
  assert.equal(readExit(box), 2);
  // git said what it said, and what it said carries the address — never the token it was given.
  const said = readFileSync(join(box.runDir, 'stderr.log'), 'utf8');
  assert.match(said, /没能把仓库/, said);
  assert.equal(said.includes(WRONG), false, '理由里没有令牌');
  assert.equal(everyFile(m.dataDir).includes(WRONG), false, '这一轮在盘上留下的任何文件里都没有令牌');
  assert.equal(existsSync(join(box.runDir, 'stdout.ndjson')), false, 'Worker 没有被起来');
});
