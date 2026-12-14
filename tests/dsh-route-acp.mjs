// Exercise the real bridge over stdio without installing an executor or contacting a provider.
import './guard.ts';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = readFileSync('scenario', 'utf8');
const secret = process.env.TYCHO_DSH_API_KEY;
assert.equal(secret, 'fixture-secret-never-log');
assert(!process.argv.join(' ').includes(secret));
const patch = readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
assert(!patch.includes(secret));
if (mode === 'no-image') {
  assert(patch.includes('api: openai-completions') && !patch.includes('fixture-y') && !patch.includes('input: [text, image]'));
} else {
  assert(patch.includes('api: anthropic-messages') && patch.includes('fixture-y'));
}
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  assert(!line.includes(secret));
  appendFileSync('calls', method + '\n');
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { promptCapabilities: { image: true } },
      _meta: { tychoLead: { version: 1, receipts: mode !== 'no-receipt' } } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    const side = mode.startsWith('side');
    assert.equal(params.mcpServers.length, side ? 0 : 1);
    const tools = side ? [] : ['mcp__tycho__get_project'];
    assert.deepEqual(params._meta.tychoLead.tools, tools);
    if (mode.endsWith('extra')) tools.push('mcp__tycho__unexpected');
    if (mode === 'missing') tools.pop();
    send({ id, result: { sessionId: 'session', _meta: { tychoLead: { tools } } } });
  } else if (method === 'session/set_config_option') {
    const { configId, value } = params;
    assert.equal(value, configId === 'model' ? '["tycho","fixture-x"]' : 'high');
    send({ id, result: { configOptions: [{ id: configId, currentValue: mode === 'wrong-' + configId ? 'wrong' : value }] } });
  } else if (method === 'session/prompt') {
    if (mode === 'lead') assert.equal(params.prompt[0].type, 'image');
    for (const text of ['answer ', secret.slice(0, 11), secret.slice(11)]) {
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    }
    send({ id, result: { stopReason: 'end_turn' } });
  } else assert.fail(method);
}
