// Guard owner confirmation, delivery uncertainty and the poll boundary on older clients.
import './guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createNodes } from '../service/nodes.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

async function setup(t: TestContext) {
  const f = fixture(t, {}, false);
  let time = Date.now();
  const now = () => time;
  const nodes = createNodes({ ledger: f.ledger, ...NODES_TUNED, hostRelease: '0.0.0' });
  const app = await consoleApp(t, { f, nodes, now });
  const facts = { node_id: '0123456789abcdef0123456789abcdef', name: 'desk', hostname: 'desk', platform: 'linux',
    auto_update: true, tycho_version: '1.7.0', release_check: randomUUID() };
  const machine = nodes.approve(nodes.register(facts).code, USER)!;
  const id = machine.id;
  const post = '/api/machines/' + id + '/follow-release';
  const check = async () => {
    const data = await (await app.get('/api/machines')).json() as {machines: {id:string; node:{release_check?:string}}[]};
    return data.machines.find(m => m.id === id)!.node.release_check;
  };
  const confirmation = async () => ({ confirm: true, uid: machine.uid, target: '0.0.0', version: '1.7.0', ticket: await check() });
  const poll = (signal?: AbortSignal) => nodes.poll(id, { facts: { ...facts }, runs: [] }, signal);
  return { app, nodes, id, facts, post, poll, check, confirmation, expire: () => { time += app.settings.get('node.commandTimeoutMs') + 1; } };
}

test('只向原登记发一次，拒绝匿名、过期、缺能力、版本变化和未确认的跟版请求', async t => {
  const { app, nodes, id, facts, post, poll, check, confirmation, expire } = await setup(t);
  const first = poll();
  assert.equal((await app.post(post, {}, {})).status, 401);
  const before = await confirmation();
  assert.ok(before.ticket);
  expire();
  assert.equal((await app.post(post, before)).status, 409);
  const body = await confirmation();
  for (const change of [{uid:'other'}, { version:'1.6.0' }, {target:'1.8.0'}, {confirm:false}])
    assert.equal((await app.post(post, {...body,...change})).status, 409);
  const pending = app.post(post, body);
  const cmd = await first;
  assert.ok(cmd && cmd.kind === 'check_release');
  assert.equal(cmd.nonce, facts.release_check);
  assert.equal((await app.post(post, body)).status, 409);
  nodes.report(id, cmd.id, true, { state: 'waiting', target: '0.0.0' });
  assert.equal((await pending).status, 202);
  assert.equal((await app.post(post, body)).status, 409);
  await nodes.poll(id, { facts: { ...facts, release_check: undefined }, runs: [], output_ready:true });
  assert.equal(await check(), undefined);
  await nodes.poll(id, { facts: { ...facts, auto_update: false }, runs: [], output_ready:true });
  assert.equal(await check(), undefined);
});

test('断线后旧确认不能再次执行，重连只读新上报', async t => {
  const { app, nodes, id, facts, post, poll, confirmation } = await setup(t);
  const ac = new AbortController();
  const first = poll(ac.signal);
  const body = await confirmation();
  const pending = app.post(post, body);
  assert.equal((await first)?.kind, 'check_release');
  ac.abort();
  assert.equal((await pending).status, 409);
  assert.equal(await nodes.poll(id, { facts: { ...facts, release_check:randomUUID() }, runs: [], output_ready:true }), null);
  assert.equal((await app.post(post, body)).status, 409);
});

test('旧客户端换版时给已接读取留出回执空档，下一条读取仍可交付', async t => {
  const { nodes, id, facts } = await setup(t);
  const old = { ...facts, release_check: undefined };
  await nodes.poll(id, { facts:old, runs:[], output_ready:true });
  nodes.noteRelease(id, { version:old.tycho_version, upgrade:{ state:'waiting',target:'0.0.0',detail:'等候' } });
  const read = nodes.send(id, {kind:'list', alive_only:true});
  const first = await nodes.poll(id, {facts:old, runs:[]});
  const second = nodes.send(id, {kind:'list', alive_only:true});
  const next = nodes.poll(id, {facts:old, runs:[], cursor:first!.id});
  nodes.report(id,first!.id,true,[]);
  await read;
  const gap = await next;
  const last = gap ?? await nodes.poll(id,{facts:old,runs:[]});
  nodes.report(id,last!.id,true,[]);
  await second;
  assert.equal(gap,null);
});
