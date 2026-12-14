// A test login must never escape via catalogue refresh, an HTTP redirect or a helper.
import './guard.ts';
import { createModels } from '../service/models.ts';
import { fixture, USER } from './helpers.ts';
import { ADAPTERS } from '../adapters/all.ts';
import { stageModelFetch } from './stage.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { spawnSync } from 'node:child_process';

test('a local redirect cannot reach a non-loopback socket, including native fetch redirects', async t => {
  // A policy regression still directs this negative case only to loopback.
  const server = createServer((_request, reply) => {
    reply.writeHead(302, { Location: 'http://127.0.0.2:8080/fixture' }).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = 'http://127.0.0.1:' + addr.port;
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 302);
  await assert.rejects(fetch(url), (err: Error) => (err.cause as NodeJS.ErrnoException)?.code === 'ERR_TEST_EGRESS');
});

test('raw requests are rejected before lookup and cannot smuggle a custom resolver', async () => {
  let attempted = false;
  const error = await new Promise<Error>(resolve => connect({
    host: 'fixture.invalid', port: 9,
    lookup() { attempted = true; throw new Error('resolver called'); },
  }).on('error', resolve));
  assert.equal(attempted, false);
  assert.equal((error as NodeJS.ErrnoException).code, 'ERR_TEST_EGRESS');
});

test('bracketed IPv6 cannot invoke a custom resolver', async () => {
  let lookedUp = false;
  const error = await new Promise<Error>(resolve => connect({
    host: '[::1]', port: 0,
    lookup(_host, _opts, done) { lookedUp = true; done(new Error('unexpected resolver'), '', 6); },
  }).once('error', resolve));
  assert.equal(lookedUp, false);
  assert.equal((error as NodeJS.ErrnoException).code, 'ERR_TEST_EGRESS');
});

test('helpers and their own empty-environment children keep the socket policy', () => {
  const inner = `require('node:net').connect(9,'127.0.0.2').once('error', e=>console.log(e.code))`;
  const outer = `const c=require('node:child_process').spawnSync(process.execPath,['-e',${JSON.stringify(inner)}],{env:{},encoding:'utf8'});process.stdout.write(c.stdout||c.stderr)`;
  const result = spawnSync(process.execPath, ['-e', outer], { env: {}, encoding: 'utf8' });
  assert.equal(result.stdout.trim(), 'ERR_TEST_EGRESS');
});

test('a due catalogue and an explicit refresh use only the stage transport', async t => {
  const { ledger } = fixture(t, {}, false);
  const account = { id: 'fixture', name: 'fixture', executor: 'claude', tiers: {} };
  ledger.putAccount(account, USER, 'fixture-ref');
  const calls: string[] = [];
  const models = createModels({
    ledger, logins: () => [account], token: () => 'stage-fixture',
    executors: { claude: { ...ADAPTERS.claude, listModels: ({ token }) => ({
      kind: 'http', url: 'https://fixture.invalid/catalog', headers: { authorization: token! }, parse: () => [],
    }) } },
    fetch: async (input, options) => {
      calls.push(new Headers(options?.headers).get('authorization') ?? '');
      return stageModelFetch(input, options);
    },
    refreshMs: () => 60000, timeoutMs: 1000, log: () => {},
  });
  await models.refreshDue();
  const result = await models.refresh(account);
  assert.deepEqual(calls, ['stage-fixture', 'stage-fixture']);
  assert.ok(!result.ok && result.status === 503 && !result.reason.includes('stage-fixture'));
});
