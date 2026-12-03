// Guards the login boundary, parameter errors, project isolation and the sanitized failure path.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PerfV1 } from '../shared/performance.ts';
import { signIn, stage } from './stage.ts';

test('performance is an owner-only GET and its empty window keeps null ratios', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'error', (...values: unknown[]) => logs.push(values.map(String).join(' ')));
  const s = stage(t, {}, []);
  const svc = await s.start();
  const browser = await signIn(svc);
  const to = new Date().toISOString();
  const from = new Date(Date.parse(to) - 3600000).toISOString();
  const url = '/api/usage/performance?' + new URLSearchParams({ from, to });
  const project = svc.ledger.createProject({ name: 'sensitive project label' }, { actor: 'test' });
  svc.ledger.createTask({ projectId: project, title: 'sensitive title', goal: 'sensitive goal body' }, { actor: 'test' });
  const other = svc.ledger.createProject({ name: 'empty scope' }, { actor: 'test' });
  const end = new Date(Date.now() + 10000).toISOString();
  const liveUrl = '/api/usage/performance?' + new URLSearchParams({ from, to: end });
  const registration = svc.nodes.register({ node_id: 'a1b2c3d4e5f60708', name: 'Test node', hostname: 'fake', platform: 'test' });
  svc.nodes.approve(registration.code, { actor: 'test' });
  const claim = svc.nodes.claim(registration.secret);
  assert.equal(claim.state, 'approved');
  // A node credential is a real one outside the console session, and the page still refuses it:
  // the boundary is the owner's login, not what kind of token it is (the MCP clients are
  // per-Run now, so none is handed out here to be refused).
  for (const headers of [{}, { Authorization: 'Bearer wrong-token' }, { Cookie: 'tycho=wrong-token' },
    { Authorization: 'Bearer ' + claim.token }]) {
    assert.equal((await fetch(browser.base + url, { headers })).status, 401);
  }
  assert.equal((await browser.get(url + '&from=' + from)).status, 400);
  assert.equal((await browser.get(url + '&project_id=')).status, 400);
  assert.equal((await browser.get(url + '&project_id=absent')).status, 400);
  assert.equal((await browser.post(url)).status, 404);

  const response = await browser.get(liveUrl + '&project_id=' + other);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json() as PerfV1;
  assert.equal(body.fragmentation.roots, 0);
  assert.equal(body.reviews.pass_rate, null);
  assert.equal(body.reuse.confirmation_rate, null);
  assert.equal(body.coverage.lead_poll_since, null);
  assert.deepEqual(body.latencies, []);
  const global = await browser.get(liveUrl);
  const payload = await global.text();
  assert.equal(JSON.parse(payload).fragmentation.roots, 1);
  assert.doesNotMatch(payload, /sensitive|empty scope/);
  assert.equal(payload.includes(project), false);

  const db = new DatabaseSync(join(s.dataDir, 'ledger.db'));
  try {
    db.exec('ALTER TABLE perf_task_state RENAME TO "sensitive renamed table"');
    const failed = await browser.get(url);
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /sensitive|perf_task_state|SELECT|ledger.db/);
    assert.doesNotMatch(logs.join('\n'), /sensitive|perf_task_state|SELECT|wrong-token/);
  } finally {
    db.exec('ALTER TABLE "sensitive renamed table" RENAME TO perf_task_state');
    db.close();
  }
});
