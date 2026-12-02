// A git repository served over HTTP(S) for the tests that need a fetch to *authenticate*: every
// request is answered 401 without the expected Basic credential, and the files of a bare repository
// are served under `<owner>/<repo>.git/…` the way git's dumb HTTP transport asks for them. The
// certificate, when TLS is used, is made here and trusted nowhere.
//
// The address a caller fetches is its own business: this helper serves whatever host/port it was
// given, and says so in `url`. Two callers use it — a round that fetches here, whose machine is
// configured to reach `github.com` at this server, and a bridged round, whose remote machine does
// the same from inside the repository's own configuration.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import { git, scratchRepo } from './git-repo.ts';
import { gitTool } from './posix-shell.ts';

export interface ServedGit {
  // The address this repository is reachable at, in the form a source names it.
  url: string;
  // The commit on the branch it serves.
  head: string;
  // How many requests passed authentication.
  authed: () => number;
}

// Keep workstation proxy settings from changing where Git connects during these tests.
export const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

interface ServeOptions {
  // Who it asks to be, and with what.
  user: string;
  token: string;
}

// A self-signed certificate for a name of this test's own: nothing is committed with it and nothing
// trusts it anywhere but in the test that made it.
function certificateFor(t: TestContext): { key: string; cert: string } | null {
  const binary = gitTool('openssl') ?? (spawnSync('openssl', ['version'], { stdio: 'ignore', windowsHide: true }).status === 0 ? 'openssl' : null);
  if (binary === null) return null;
  const dir = mkdtempSync(join(tmpdir(), 'tycho-git-cert-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  const said = spawnSync(
    binary,
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=github.com', '-addext', 'subjectAltName=DNS:github.com'],
    { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', windowsHide: true, timeout: 120_000 },
  );
  if (said.status !== 0 || !existsSync(key) || !existsSync(cert)) return null;
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

// The repository on disk, and the answer its server gives. `close` is registered with the test.
const REPO_PATH = '/acme/private-repo.git';

function repository(t: TestContext, options: ServeOptions) {
  const root = mkdtempSync(join(tmpdir(), 'tycho-git-serve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoDir = join(root, 'serve', REPO_PATH);
  mkdirSync(repoDir, { recursive: true });
  const upstream = scratchRepo(t);
  const head = upstream.commit('second.txt', '第二个提交');
  assert.equal(git(['clone', '--bare', '--quiet', upstream.dir, repoDir]).code, 0);
  assert.equal(git(['-C', repoDir, 'update-server-info']).code, 0);
  const expected = `Basic ${Buffer.from(`${options.user}:${options.token}`).toString('base64')}`;
  const serve = join(root, 'serve');
  let authenticated = 0;
  return {
    head,
    authed: () => authenticated,
    answer(request: IncomingMessage, response: ServerResponse) {
      if (request.headers.authorization !== expected) {
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="tycho-test"' });
        response.end('no');
        return;
      }
      authenticated += 1;
      const url = new URL(request.url ?? '/', 'http://x');
      const file = join(serve, ...url.pathname.split('/').filter(Boolean));
      if (!file.startsWith(serve) || !existsSync(file) || !statSync(file).isFile()) {
        response.writeHead(404);
        response.end('missing');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(statSync(file).size) });
      response.end(readFileSync(file));
    },
  };
}

async function listen(t: TestContext, server: Server, sockets = new Set<Duplex>()): Promise<number> {
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
    for (const socket of sockets) socket.destroy();
  }));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

// A loopback CONNECT proxy maps github.com:443 to the test TLS listener. Both listeners use
// ephemeral ports so the node and bridge authentication tests can run in parallel.
export async function serveGitTls(t: TestContext, options: ServeOptions): Promise<(ServedGit & { proxy: string }) | null> {
  const material = certificateFor(t);
  if (material === null) return null;
  const { answer, head, authed } = repository(t, options);
  const tls = createHttpsServer(material, answer);
  const target = await listen(t, tls);
  const sockets = new Set<Duplex>();
  const proxy = createHttpServer((_request, response) => response.writeHead(405).end());
  proxy.on('connect', (request, client, pending) => {
    if (request.url !== 'github.com:443') {
      client.destroy();
      return;
    }
    const upstream = createConnection(target, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(pending);
      client.pipe(upstream).pipe(client);
    });
    sockets.add(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    upstream.once('close', () => client.destroy());
    client.once('close', () => {
      sockets.delete(client);
      upstream.destroy();
    });
  });
  const port = await listen(t, proxy, sockets);
  return { url: `https://github.com${REPO_PATH}`, proxy: `http://127.0.0.1:${port}`, head, authed };
}

// The same, over plain HTTP, on a port the system picks: a server a managed fetch is right to
// refuse, and a machine's own authentication is free to use.
export async function serveGitHttp(t: TestContext, options: ServeOptions): Promise<ServedGit> {
  const { answer, head, authed } = repository(t, options);
  const port = await listen(t, createHttpServer(answer));
  return { url: `http://127.0.0.1:${port}${REPO_PATH}`, head, authed };
}
