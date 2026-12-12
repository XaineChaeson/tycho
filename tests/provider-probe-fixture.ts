// Guard the synthetic gateway boundary. Never use a real service directory or an external route.
import './guard.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { serviceState } from '../cli/service-client.ts';
import { stage } from './stage.ts';

const actor = { actor: 'test' };
export async function probeFixture(t: TestContext) {
  const key = randomBytes(32).toString('hex');
  const requests: { model: string; reasoning_effort: string; tools?: unknown; messages: unknown[] }[] = [];
  const sent = Promise.withResolvers<void>();
  const flags = { hold: false, redirect: false };
  const gateway = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.ok(req.headers.authorization === 'Bearer ' + key);
    let text = '';
    for await (const chunk of req) text += chunk;
    const data = JSON.parse(text);
    requests.push(data);
    sent.resolve();
    if (flags.hold) return;
    if (flags.redirect) return res.writeHead(307, { location: '/other' }).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model: data.model, choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: data.messages[0].content.split(' ').at(-1) } }] }));
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const address = gateway.address();
  assert.ok(address && typeof address !== 'string');
  const fixture = stage(t, {});
  const s = await fixture.start({ reportedExecutors: undefined });
  const project = s.ledger.createProject({ name: '合成', loginMode: 'all' }, actor);
  const tier = (effort: string) => ({ kind: 'content', text: '- id: agent-default-model\n  config:\n    provider: tycho\n    model: fixture\n    reasoningEffort: ' + effort + '\n' });
  const provider = { line: 'custom', baseURL: 'http://127.0.0.1:' + address.port + '/v1',
    api: 'openai-completions', models: [{ id: 'fixture', efforts: ['high', 'max'] }] };
  const login = s.accounts.put({ name: '合成', executor: 'dsh', credential: key, provider,
    tiers: { standard: tier('max'), light: tier('high') } }, actor).account.id;
  const state = await serviceState(fixture.dataDir);
  assert.equal(state.state, 'running');
  const post = async (path: string, token: string, body: unknown) => {
    const response = await fetch('http://127.0.0.1:' + state.port + '/api/' + path + 'provider-probe', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(!text.includes(key));
    if (!response.ok) throw Error('refused ' + response.status);
    return JSON.parse(text);
  };
  const owner = (body: unknown) => post('', state.token, body);
  function connect(name: string, id = randomBytes(16).toString('hex')) {
    const facts = { name, platform: 'test', hostname: name, node_id: id };
    const request = s.nodes.register(facts);
    const machine = s.nodes.approve(request.code, actor)!;
    const claim = s.nodes.claim(request.secret);
    assert.equal(claim.state, 'approved');
    const stop = new AbortController();
    t.after(() => stop.abort());
    void s.nodes.poll(machine.id, { facts, runs: [] }, stop.signal).catch(() => {});
    return { machine, token: claim.token, call: (body: unknown) => post('node/', claim.token, body) };
  }
  const node = connect('fixture');
  const scope = { purpose: 'lead-echo-v1', project, login, machine: node.machine.uid };
  const grant = async () => {
    const { version } = await owner({ action: 'inspect', ...scope });
    const { id } = await owner({ action: 'approve', ...scope, version });
    const { proof, words } = await node.call({ action: 'claim', id, project });
    return { id, proof, project, words, step: (step: number) => ({ action: 'step', id, project, proof, step }) };
  };
  return { fixture, s, owner, post, scope, grant, connect, node, flags, sent, requests, key, provider, port: state.port };
}
