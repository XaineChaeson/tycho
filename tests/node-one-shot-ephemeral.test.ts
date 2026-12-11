// Guards the one-shot node's enrollment flag (v1.4.1): `tycho node join --one-shot` must enroll
// the machine as ephemeral by default. The failures this file stands in the way of:
//   - a one-shot container enrolling as a permanent machine, so the host keeps a registration it
//     may never clean up and the retry of the same command reuses a permanent identity;
//   - the flag being dropped for `--pool` (where ephemeral is what the cleanup matches on) while
//     the plain join path carries it;
//   - `--one-shot` overriding an explicit `--ephemeral`/no-flag choice in a way nobody can tell.
// The host is a synthetic listener: what it receives is the whole point, not what it answers.
import './guard.ts';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { nodeCommand } from '../node/cli.ts';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';

const POOL_TOKEN = 'p'.repeat(32);
const options = { timeout: 60_000 };

// A host that answers the pool join with an approved machine and records every body it is sent.
async function listener(t: TestContext): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      bodies.push(body);
      if (request.url?.endsWith('/api/node/join')) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ protocol: NODE_PROTOCOL, state: 'approved', token: 'a'.repeat(64), machine_id: 'this-pod' }));
        return;
      }
      response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '机器令牌无效' }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

// The enrollment flags the host received, plus a data directory and token file of the node's own.
function machine(t: TestContext): { dir: string; fd: number } {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-one-shot-'));
  const tokenFile = join(dir, 'pool-token');
  writeFileSync(tokenFile, POOL_TOKEN);
  const fd = openSync(tokenFile, 'r');
  t.after(() => {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, fd };
}

async function joinListing(host: { url: string; bodies: string[] }, dataDir: string, fd: number, extra: string[]): Promise<void> {
  const stop = new AbortController();
  const note = (line: string) => {
    if (line.startsWith('已加入算力池')) stop.abort();
  };
  await nodeCommand({ out: note, err: note, dataDir, signal: stop.signal },
    ['join', '--to', host.url, '--pool', 'workers', '--token-fd', String(fd), ...extra]).catch(() => {});
  stop.abort();
}

test('--one-shot enrolls a pool machine as ephemeral, and no flag stays permanent', async (t) => {
  const withOneShot = await listener(t);
  const a = machine(t);
  await joinListing(withOneShot, a.dir, a.fd, ['--one-shot']);
  const oneShot = withOneShot.bodies.map((body) => JSON.parse(body) as { pool_join?: { ephemeral?: boolean } })
    .find((body) => body.pool_join !== undefined);
  assert.ok(oneShot, 'the join reached the host as a pool enrollment');
  assert.equal(oneShot.pool_join!.ephemeral, true, 'one-shot is ephemeral unless told otherwise');

  const without = await listener(t);
  const b = machine(t);
  await joinListing(without, b.dir, b.fd, []);
  const plain = without.bodies.map((body) => JSON.parse(body) as { pool_join?: { ephemeral?: boolean } })
    .find((body) => body.pool_join !== undefined);
  assert.equal(plain!.pool_join!.ephemeral, false, 'a plain pool join keeps the permanent default');

  const explicit = await listener(t);
  const c = machine(t);
  await joinListing(explicit, c.dir, c.fd, ['--ephemeral']);
  const flagged = explicit.bodies.map((body) => JSON.parse(body) as { pool_join?: { ephemeral?: boolean } })
    .find((body) => body.pool_join !== undefined);
  assert.equal(flagged!.pool_join!.ephemeral, true, '--ephemeral still says so on its own');
});
