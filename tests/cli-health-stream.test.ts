// Binary assets, malformed JSON and oversized release metadata must not look like a healthy release.
import './guard.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { consoleAsset, coreReads } from '../cli/service-client.ts';
import { fetchGitHubRelease } from '../cli/github-release.ts';
import { tempDir } from './cli-helpers.ts';
import { join } from 'node:path';

test('健康检查按二进制字节计数并拒绝错误形状', async t => {
  const server = createServer((req, res) => res.end(req.url === '/asset' ? Buffer.from([255, 254]) : '{}'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  assert.deepEqual(await consoleAsset(address.port, '/asset', 'cookie'), { status: 200, bytes: 2 });
  assert.equal((await coreReads(address.port, 'cookie')).length, 3);
});

test('超长 GitHub 元数据在读取中途取消', async t => {
  let cancelled = false;
  let chunks = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (++chunks > 12) controller.close();
      else controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() { cancelled = true; },
  }));
  const system = { exec() { throw new Error('unexpected gh'); }, env: {} };
  await assert.rejects(fetchGitHubRelease(system, join(tempDir(t), 'pkg'), { fetch: async () => response }), /上限/);
  assert.ok(cancelled);
});
