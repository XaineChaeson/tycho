// A waiting remote must leave the host free to serve requests, and its diagnostic must redact managed credentials.
import './guard.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { fixture, USER } from './helpers.ts';

async function remoteWiki(t: TestContext, respond: Parameters<typeof createServer>[1], token?: string) {
  const f = fixture(t, { githubToken: () => token ?? null });
  const wiki = f.ledger.wiki;
  const vault = await wiki.ensureDefaultVault();
  const remote = 'https://github.com/example/wiki-test.git';
  const server = createServer(respond);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const git = (...args: string[]) => execFileSync('git', ['-C', vault.repo_path, ...args], { stdio: 'pipe' });
  git('remote', 'add', 'origin', remote);
  git('config', 'url.http://127.0.0.1:' + address.port + '/.insteadOf', 'https://github.com/');
  // Bound a failed synchronous implementation independently of timers in this process.
  git('config', 'http.lowSpeedLimit', '1');
  git('config', 'http.lowSpeedTime', '10');
  f.force('UPDATE wiki_vault SET remote_url = ? WHERE id = ?', remote, vault.id);
  return { wiki, vault };
}

test('Wiki巡检期间事件循环继续处理请求，远端诊断隐去托管令牌', async t => {
  const token = 'wiki-test-redaction-sentinel';
  const { wiki, vault } = await remoteWiki(t, (_req, res) => {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('simulated remote error: ' + token);
  }, token);

  let servedDuringPatrol = false;
  const turn = setImmediate().then(() => { servedDuringPatrol = true; });
  const report = await wiki.patrolAll(USER);
  assert.ok(servedDuringPatrol);
  await turn;
  assert.match(report.vaults[0]!.sync_error!, /simulated remote error: \[REDACTED\]/);
  assert.ok(!JSON.stringify(report).includes(token));
  assert.equal(wiki.getVault(vault.id).sync_error, report.vaults[0]!.sync_error);
});


test('停机中止正在等待远端的 Wiki 巡检，保留原巡检记录', async t => {
  const request = Promise.withResolvers<void>();
  const { wiki, vault } = await remoteWiki(t, () => request.resolve());
  const previous = wiki.getVault(vault.id);
  const patrol = wiki.patrolAll(USER);
  const rejected = assert.rejects(patrol, { name: 'AbortError' });
  await request.promise;
  await wiki.stopBackground();
  await rejected;
  const current = wiki.getVault(vault.id);
  assert.equal(current.last_patrol_at, previous.last_patrol_at);
  assert.equal(current.sync_error, previous.sync_error);
});

test('同一工作副本的两个 Wiki 注册不能同时采用同一页的旧基准', async t => {
  const f = fixture(t);
  const wiki = f.ledger.wiki;
  const first = await wiki.ensureDefaultVault();
  const { vault: second } = await wiki.createVault({ name: '另一份登记', repo_path: first.repo_path }, USER);
  const submit = (vault_id: string, text: string) => wiki.submitUpdate({
    vault_id, path: 'shared.md', new_content: '# ' + text, proposed_by: 'owner', source: 'console',
    base_commit: first.published_commit!, base_mutation_version: 0,
  }, USER);
  await wiki.updateVault(first.id, { defaultWritePolicy: 'auto_commit' }, USER);
  await wiki.updateVault(second.id, { defaultWritePolicy: 'auto_commit' }, USER);
  const [one, two] = await Promise.allSettled([submit(first.id, 'first'), submit(second.id, 'second')]);
  assert.equal(one.status, 'fulfilled');
  assert.equal(two.status, 'rejected');
  if (two.status === 'rejected') assert.match(String(two.reason), /stale_snapshot/);
  assert.equal((await wiki.readPage(first.id, 'shared')).title, 'first');
});
