// Exercise the real bridge over stdio without installing an executor or contacting a provider.
import './guard.ts';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const secret = process.env.TYCHO_DSH_API_KEY;
const integrated = secret === 'fixture-only-secret';
const mode = integrated ? 'integrated' : readFileSync('scenario', 'utf8');
assert(integrated || secret === 'fixture-secret-never-log');
const replay = ['recorded-error', 'conflict', 'receipts', 'cancelled', 'foreign', 'permission', 'ambiguous'].includes(mode);
const recording = replay && JSON.parse(readFileSync(new URL('./fixtures/dsh/0.3.0-rc.2-macos/stdio.json', import.meta.url)));
let label;
let prompts = 0;
assert(!process.argv.join(' ').includes(secret));
const patch = readFileSync(process.argv[process.argv.indexOf('--patch') + 1], 'utf8');
assert(!patch.includes(secret));
if (integrated) {
  label = patch.includes('api: openai-completions') ? 'A' : 'B';
  assert.equal(patch.includes('fixture-y'), label === 'B');
  assert(patch.includes('maxRetries: 0'));
} else if (mode === 'no-image') {
  assert(patch.includes('api: openai-completions') && !patch.includes('fixture-y') && !patch.includes('input: [text, image]'));
} else {
  assert(patch.includes('api: anthropic-messages') && patch.includes('fixture-y'));
}
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  assert(!line.includes(secret));
  if (id === 'permission') continue;
  if (!integrated) appendFileSync('calls', method + '\n');
  if (method === 'initialize') {
    send({ id, result: { agentCapabilities: { promptCapabilities: { image: true } },
      _meta: { tychoLead: { version: 1, receipts: mode !== 'no-receipt' } } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    const side = integrated ? !!params._meta.tychoLead.sideAsk : mode.startsWith('side');
    if (integrated) {
      if (side) {
        assert.equal(process.cwd(), process.env.HOME);
        assert.equal(method, 'session/new');
        assert.equal(process.env.TYCHO_TOOLS_TOKEN, undefined);
      }
      label += '-' + (side ? 'side' : method.split('/')[1]);
    }
    assert.equal(params.mcpServers.length, side ? 0 : 1);
    const tools = side ? [] : integrated ? params._meta.tychoLead.tools : replay ? ['mcp__tycho__echo'] : ['mcp__tycho__get_project'];
    if (!side) assert(tools.length > 0);
    assert.deepEqual(params._meta.tychoLead.tools, tools);
    if (mode.endsWith('extra')) tools.push('mcp__tycho__unexpected');
    if (mode === 'missing') tools.pop();
    if (mode === 'side-duplicate') {
      process.stdout.write('{"jsonrpc":"2.0","id":' + id + ',"result":{"sessionId":"session","_meta":{"tychoLead":{"tools":["unexpected"],"tools":[]}}}}\n');
    } else send({ id, result: { sessionId: mode === 'wrong-session' ? 'other' : 'session', _meta: { tychoLead: { tools } } } });
  } else if (method === 'session/set_config_option') {
    const { configId, value } = params;
    assert.equal(value, configId === 'model' ? '["tycho","fixture-x"]' : 'high');
    send({ id, result: { configOptions: [...(mode === 'mixed-config' ? [{ id: configId, currentValue: 'other' }] : []), { id: configId, currentValue: mode === 'wrong-' + configId ? 'wrong' : value }] } });
  } else if (method === 'session/prompt') {
    if (mode === 'side-permission') send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'session' } });
    if (mode === 'side-call') {
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'tool_call', toolCallId: 'unexpected', title: 'echo' } } });
    }
    if (replay) {
      const update = value => send({ method: 'session/update', params: { sessionId: 'session', update: value } });
      const [start, end] = recording.toolFrames;
      const meta = { 'tycho.dev/call-id': '00000000000000000000000001' };
      if (prompts++ === 0) {
        if (mode === 'ambiguous') {
          send({ id, result: { stopReason: 'end_turn' }, error: { data: { tychoLeadCode: 'QUOTA', status: 402, toolActivity: false } } });
          continue;
        }
        if (mode === 'foreign' || mode === 'permission') {
          if (mode === 'foreign') update({ ...start, title: 'unmounted_private_name' });
          else send({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'session' } });
          send({ id, result: { stopReason: 'end_turn' } });
          continue;
        }
        update(start);
        if (mode === 'receipts') {
          update({ ...end, toolCallId: 'orphan', _meta: meta });
          update({ ...end, _meta: { 'tycho.dev/call-id': 'invalid' } });
          update({ ...end, _meta: meta });
          update({ ...start, toolCallId: 'failure' });
          update({ ...end, toolCallId: 'failure', status: 'failed', _meta: meta });
          update({ ...start, toolCallId: 'valid' });
          update({ ...end, toolCallId: 'valid', _meta: meta });
        } else update(end);
        if (mode === 'cancelled') send({ id, result: { stopReason: 'cancelled' } });
        else if (mode === 'conflict') send({ id, error: { data: { tychoLeadCode: 'SERVER', status: 503, toolActivity: false } } });
        else send({ id, error: recording.failures.after[0] });
      } else send({ id, error: recording.failures.before[0] });
      continue;
    }
    if (mode === 'lead') assert.equal(params.prompt[0].type, 'image');
    for (const text of [integrated ? label + '-' + (++prompts) + ' ' : 'answer ', secret.slice(0, 11), secret.slice(11)]) {
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    }
    send({ id, result: { stopReason: 'end_turn' } });
  } else assert.fail(method);
}
