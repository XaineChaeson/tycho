// Guards against losing the query or leaving the console origin at the v1 entry,
// redirecting old bookmarks or assets, and dropping a request to retain a retired instance.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_PROTOCOL } from '../shared/node-protocol.ts';
import { consoleApp } from './console-helpers.ts';
import { USER } from './helpers.ts';

test('both console listeners redirect v1 paths to the same-origin hash route', async (t) => {
  const app = await consoleApp(t);
  const outside = `http://127.0.0.1:${await app.http.outside.listen(0)}`;
  const outsideCookie = app.auth.login(app.auth.createLink().credential, true)!.split(';')[0]!;
  for (const [origin, cookie] of [[app.url, app.cookie], [outside, outsideCookie]] as const) {
    const get = (path: string) => fetch(origin + path, { headers: { Cookie: cookie }, redirect: 'manual' });
    for (const [path, expected] of [
      ['/v1', '/#/v1'],
      ['/v1/files?project=x', '/#/v1/files?project=x'],
      ['/v1/files?name=a%2Fb&tag=1&tag=2', '/#/v1/files?name=a%2Fb&tag=1&tag=2'],
      ['/v1//evil.com', '/#/v1/evil.com'],
    ] as const) {
      const response = await get(path);
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get('location'), expected, path);
    }
    for (const path of ['/', '/#/tasks']) {
      const page = await get(path);
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), /stand-in console/);
    }
    assert.equal((await get('/assets/index-0a1b2c3d.js')).status, 200);
    assert.equal((await get('/v10')).status, 404);
  }
});

test('a console retirement requesting keep_external records retention when the node leaves', async (t) => {
  const app = await consoleApp(t);
  const { ledger } = app.f;
  const { token } = ledger.nodePools.createPool({ id: 'shared', name: '共享池' }, USER);
  const joined = await app.post('/api/node/join', {
    protocol: NODE_PROTOCOL,
    facts: { node_id: '7'.repeat(32), name: 'worker', hostname: 'worker', platform: 'linux' },
    pool_join: { pool_id: 'shared', token, secret: '6'.repeat(64), ephemeral: false, external_id: 'shared-instance' },
  });
  assert.equal(joined.status, 200);
  const { token: nodeToken } = await joined.json() as { token: string };
  const machine = ledger.getMachine('worker')!;
  const retired = await app.post('/api/machines/worker/retire', { keep_external: true });
  assert.equal(retired.status, 200);
  assert.equal(ledger.machineRetained(machine.uid), null);
  const left = await app.post('/api/node/leave', { protocol: NODE_PROTOCOL }, { Authorization: `Bearer ${nodeToken}` });
  assert.equal(left.status, 200);
  assert.equal(ledger.machineRetained(machine.uid)?.by, 'console');
});
