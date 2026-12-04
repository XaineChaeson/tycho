// A stalled remote must respect the caller's process deadline and release the awaiting host.
import './guard.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { runGitProcess } from '../service/git-process.ts';

test('an unresponsive remote is bounded by the git process timeout', async (t) => {
  const server = createServer(() => { /* Leave the request pending until git times out. */ });
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await assert.rejects(
    runGitProcess(['-c', 'http.proxy=', 'ls-remote', `http://127.0.0.1:${address.port}/repo.git`], { timeout: 150 }),
    { name: 'TimeoutError' },
  );
});

test('stopping Git on Windows closes the transport launched by the git.exe wrapper',
  { skip: process.platform !== 'win32', timeout: 60_000 }, async (t) => {
    const ready = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = createServer((req) => {
      req.socket.once('close', disconnected.resolve);
      ready.resolve();
    });
    server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const stop = new AbortController();
    const operation = runGitProcess(['-c', 'http.proxy=', 'ls-remote', `http://127.0.0.1:${address.port}/repo.git`], { signal: stop.signal });
    await Promise.race([ready.promise, operation]);
    stop.abort();
    await assert.rejects(operation, { name: 'AbortError' });
    await disconnected.promise;
  });
