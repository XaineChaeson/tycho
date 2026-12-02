// Guards what the host's managed GitHub token may touch while a round fetches over it
// (docs/design/code-sources.md §2), against a real HTTPS git server that requires Basic auth and
// answers at the address's own port.
//
// What this file is here to catch:
//   - the token being handed to a credential helper of the machine's: git consults
//     `credential.helper` — a system or global one, or GitHub's own credential manager — and a
//     helper like that *stores* what it is given, so the owner's token would be written into a
//     credential store by a round that only had to read a repository;
//   - authentication that does not go through the round's own one-time askpass: this server
//     answers 401 to everything else, so a round that got its code here proves the askpass
//     answered, and that it answered with the token the host handed over;
//   - a helper that answers for an endpoint that is not the one the token is for: an address this
//     machine serves over plain http is refused, and no credential is offered to it;
//   - a token travelling in the address, into the round's records, or into git's own words.
//
// The address the fix produces (`https://github.com/<owner>/<repo>.git`) is used unchanged: git's
// own `http.curloptResolve` sends `github.com:443` to this test's server, whose certificate is
// self-signed for that name (the test turns verification off, for itself only). The prompt git then
// asks about is exactly `https://github.com`, which is what the round's own helper answers for — so
// the thing that answers is the helper tycho made, not one of this test's. The machine's own
// credential helper is put in place as a *system* one (GIT_CONFIG_SYSTEM), which is also what keeps
// this machine's real helper — a manager that would write to the owner's credential store — out of
// the test.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readExit } from '../node/runbox.ts';
import { readSourceHead } from '../node/source-head.ts';
import { git, hasGit, scratchRepo } from './git-repo.ts';
import { everyFile, machine, noGit, run, withSource } from './node-watch-fixture.ts';
import { gitTool } from './posix-shell.ts';

// A token-shaped secret with a distinctive name: every assertion below looks for it where it must
// not be, and for it alone where it must be.
const TOKEN = 'ghp_http_managed_token_9c31';
const WRONG = 'ghp_http_managed_token_wrong_7d52';
const OWNER = 'acme';
const NAME = 'private-repo';

// The proxy this machine may have in its own environment: git honours `http_proxy`, and it has no
// notion of a `no_proxy` list, so a test that speaks to a server of its own takes it out of the
// child's environment rather than telling git to skip it.
const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];

interface Served {
  // The address the source names: the SSH form the managed token has nothing to say to.
  url: string;
  // The commit the served branch stands on: what a round that really fetched it reports.
  head: string;
  // What sends the address the fix produces to this server, and what lets this test's own
  // certificate through.
  config: Record<string, string>;
  env: Record<string, string>;
  // Where the machine's own credential helper would write the token it was given.
  stored: string;
  // How many requests the server answered with credentials.
  authed: () => number;
}

// A self-signed certificate for `github.com`, made here: nothing is committed with this repository
// and nothing trusts it anywhere but in this test.
function certificateFor(t: TestContext): { key: string; cert: string } | null {
  const binary = gitTool('openssl') ?? (spawnSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true }).status === 0 ? 'openssl' : null);
  if (binary === null) return null;
  const dir = mkdtempSync(join(tmpdir(), 'tycho-gh-cert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  const out = join(dir, 'out.txt');
  const err = join(dir, 'err.txt');
  const said = spawnSync(
    binary,
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=github.com', '-addext', 'subjectAltName=DNS:github.com'],
    { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 120_000 },
  );
  if (said.status !== 0 || !existsSync(key) || !existsSync(cert)) {
    void out;
    void err;
    return null;
  }
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

// A git repository served at `https://github.com/<owner>/<repo>.git` — the address the round
// fetches — with Basic auth. Null when this machine cannot serve there (no certificate to make, or
// port 443 is taken): the tests that need it skip and say why.
async function serveGit(t: TestContext): Promise<Served | null> {
  const material = certificateFor(t);
  if (material === null) return null;
  const root = mkdtempSync(join(tmpdir(), 'tycho-gh-tls-'));
  const repoDir = join(root, 'serve', OWNER, `${NAME}.git`);
  mkdirSync(repoDir, { recursive: true });
  const upstream = scratchRepo(t);
  const head = upstream.commit('second.txt', '第二个提交');
  assert.equal(git(['clone', '--bare', '--quiet', upstream.dir, repoDir]).code, 0);
  assert.equal(git(['-C', repoDir, 'update-server-info']).code, 0);

  const stored = join(root, 'helper-would-store-this');
  const systemConfig = join(root, 'system.gitconfig');
  // The machine's own configuration, and a machine like this is what the transport has to work on:
  //   - a helper at the system level, the way a machine has one whether the round knows it or not:
  //     `store` keeps what it is given, which is exactly what must not happen to the host's token;
  //   - `credential.interactive = never`, which makes git refuse to ask at all — it never reaches
  //     `GIT_ASKPASS`, and the fetch fails as if no credential had been handed over. Every command
  //     that spends the token therefore puts the interactive question back to its default first
  //     (`-c credential.interactive=auto`), and this is the file that catches it if that is ever
  //     dropped.
  writeFileSync(
    systemConfig,
    `[credential]\n\thelper = store --file=${stored.replace(/\\/g, '/')}\n\tinteractive = never\n`,
  );

  const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
  let authed = 0;
  const handler = (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse): void => {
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
  };
  const server: Server = createHttpsServer({ key: material.key, cert: material.cert }, handler);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(443, '127.0.0.1', () => resolve(true));
  });
  if (!listening) return null;

  return {
    url: `git@github.com:${OWNER}/${NAME}.git`,
    head,
    stored,
    authed: () => authed,
    config: {
      GIT_CONFIG_SYSTEM: systemConfig,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.curloptResolve',
      GIT_CONFIG_VALUE_0: 'github.com:443:127.0.0.1',
    },
    env: { GIT_SSL_NO_VERIFY: '1' },
  };
}

// A server the round's helper is right to refuse: plain http, on a port of this test's own. What
// the round does with it is what a fetch of an address that is not the token's endpoint does.
async function servePlainHttp(t: TestContext): Promise<{ config: Record<string, string>; authed: () => number }> {
  const root = mkdtempSync(join(tmpdir(), 'tycho-gh-plain-'));
  const repoDir = join(root, 'serve', OWNER, `${NAME}.git`);
  mkdirSync(repoDir, { recursive: true });
  const upstream = scratchRepo(t);
  upstream.commit('second.txt', '第二个提交');
  assert.equal(git(['clone', '--bare', '--quiet', upstream.dir, repoDir]).code, 0);
  assert.equal(git(['-C', repoDir, 'update-server-info']).code, 0);
  let authed = 0;
  const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;
  const server = createHttpServer((request, response) => {
    // It asks for the credential, as a private repository would: what this test is about is that
    // the round's helper does not answer a request that is not the endpoint the token is for.
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="tycho-test"' });
      response.end('no');
      return;
    }
    authed += 1;
    const url = new URL(request.url ?? '/', 'http://x');
    const file = join(root, 'serve', ...url.pathname.split('/').filter(Boolean));
    if (!existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404);
      response.end('missing');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size) });
    response.end(readFileSync(file));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    authed: () => authed,
    config: {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.http://127.0.0.1:${port}/${OWNER}/${NAME}.git.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${OWNER}/${NAME}.git`,
    },
  };
}

function outsideFile(t: TestContext, what: string): string {
  const dir = mkdtempSync(join(tmpdir(), `tycho-gh-${what}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'env.json');
}

const noGitHere = noGit === false ? false : noGit;
const noTls = (served: Served | null): string | false => (served === null ? '这台机器不能在 443 上起测试用的 HTTPS 服务（端口被占，或没有可用的 openssl）' : false);

test('可写轮：凭一次性 askpass 在 github.com 的真实地址上取到私有仓库，机器的凭据助手一个都没被叫到', { skip: noGitHere }, async (t) => {
  const served = await serveGit(t);
  if (served === null) {
    t.skip('这台机器不能在 443 上起测试用的 HTTPS 服务（端口被占，或没有可用的 openssl）');
    return;
  }
  const m = machine(t);
  const envFile = outsideFile(t, 'clone');
  const box = withSource(t, m, 't1', run.r1, { kind: 'repo', url: served.url, binding_key: 's-http' });

  const code = await m.start('t1', run.r1, 1, {
    env: { ...served.config, ...served.env, TYCHO_FAKE_ENV_FILE: envFile },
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

test('一轮结束时问远端分支头：同一条 HTTPS + askpass 的路，凭据助手同样没被叫到', { skip: noGitHere }, async (t) => {
  const served = await serveGit(t);
  if (served === null) {
    t.skip('这台机器不能在 443 上起测试用的 HTTPS 服务（端口被占，或没有可用的 openssl）');
    return;
  }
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

  const code = await m.start('t2', run.r2, 1, {
    env: { ...served.config, ...served.env },
    unset: PROXY_ENV,
    handover: { githubToken: TOKEN },
  });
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

test('进程环境带着 git 的调试开关：取代码照旧成功，repo.log 里没有令牌也没有未脱敏的认证头', { skip: noGitHere }, async (t) => {
  const served = await serveGit(t);
  if (served === null) {
    t.skip('这台机器不能在 443 上起测试用的 HTTPS 服务（端口被占，或没有可用的 openssl）');
    return;
  }
  const m = machine(t);
  const box = withSource(t, m, 't4', run.r4, { kind: 'repo', url: served.url, binding_key: 's-http-trace' });

  // A machine (or whoever started the client) with git's own debugging on, and its redaction off:
  // without the tightening, a verbose request writes the `Authorization` header it spent the token
  // in into stderr — which is the round's repo.log — and the round keeps that file.
  const code = await m.start('t4', run.r4, 1, {
    env: {
      ...served.config,
      ...served.env,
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
  // Nothing of git's raw output was left on this machine either: it was held in memory and only the
  // filtered words were written.
  assert.equal(existsSync(`${join(box.runDir, 'repo.log')}.said`), false, '没有未脱敏的临时文件');
});

test('认证失败：这一轮没有开工，错误输出里没有令牌', { skip: noGitHere }, async (t) => {
  const served = await serveGit(t);
  if (served === null) {
    t.skip('这台机器不能在 443 上起测试用的 HTTPS 服务（端口被占，或没有可用的 openssl）');
    return;
  }
  const m = machine(t);
  const box = withSource(t, m, 't3', run.r3, { kind: 'repo', url: served.url, binding_key: 's-http-bad' });

  const code = await m.start('t3', run.r3, 1, {
    env: { ...served.config, ...served.env },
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

test('helper 不是给这个端点的：明文 http 的服务器上取不到代码，令牌也不会递过去', { skip: noGitHere }, async (t) => {
  const plain = await servePlainHttp(t);
  const m = machine(t);
  const box = withSource(t, m, 't5', run.r5, { kind: 'repo', url: `git@github.com:${OWNER}/${NAME}.git`, binding_key: 's-plain' });

  const code = await m.start('t5', run.r5, 1, { env: plain.config, unset: PROXY_ENV, handover: { githubToken: TOKEN } });
  // The helper answers for https on github.com alone, so an address this machine serves over plain
  // http gets no credential: the fetch fails, and the round does not start.
  assert.equal(code, 2, '没能开工的一轮给的是“什么都没起”的码');
  const said = readFileSync(join(box.runDir, 'stderr.log'), 'utf8');
  assert.match(said, /没能把仓库/, said);
  assert.equal(said.includes(TOKEN), false);
  assert.equal(readFileSync(join(box.runDir, 'repo.log'), 'utf8').includes(TOKEN), false);
  assert.equal(plain.authed(), 0, '这个服务器一个带凭据的请求都没收到');
});
