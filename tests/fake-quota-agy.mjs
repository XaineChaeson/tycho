#!/usr/bin/env node
// Local ACP peer for the Host chat regression. Only fixture credentials are accepted.
import { existsSync, watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const login = process.env.GEMINI_API_KEY;
if (!['fixture-gemini-a', 'fixture-gemini-b'].includes(login)) process.exit(2);
const sessionId = 'gemini-fixture-' + randomUUID();
const emit = event => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...event }) + '\n');
const exhaustion = 'You have exhausted your capacity on this model. Your quota will reset after 4h35m8s.';
createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') return emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    return emit({ id: msg.id, result: { sessionId: msg.params.sessionId ?? sessionId, mcpServers: [{ name: 'tycho', status: 'connected' }] } });
  }
  if (msg.method !== 'session/prompt') {
    if (msg.id !== undefined) emit({ id: msg.id, result: {} });
    return;
  }
  const input = msg.params.prompt.map(block => block.text ?? '').join('');
  let reply = 'ok';
  if (input.startsWith('列出五项建议')) reply = '一、月桂 二、冬青 三、海棠 四、松柏 五、紫藤';
  if (input === '同意这五项') {
    return emit({ id: msg.id, error: { code: -32000, message: 'RESOURCE_EXHAUSTED (code 429): ' + exhaustion } });
  }
  if (input === '最近一次用了什么代号') {
    const gate = process.env.TYCHO_FIXTURE_CHAT_LOG;
    writeFileSync(gate + '.gemini-started', '');
    await new Promise(resolve => {
      const release = gate + '.gemini-release';
      const end = () => {
        if (!existsSync(release)) return;
        unwatchFile(release, end);
        resolve();
      };
      watchFile(release, { interval: 20 }, end);
      end();
    });
    reply = '苍鹭-47';
  }
  if (input === '确认三项：蓝桥、琥珀、纸鸢，验收仍未完成') reply = '已确认，三项仍待验收。';
  if (login === 'fixture-gemini-a' && !input.includes('从账本重建')) {
    if (input.includes('RPC hard quota')) return emit({ id: msg.id, error: { code: -32000, message: 'RESOURCE_EXHAUSTED (code 429): ' + exhaustion } });
    if (input.includes('banner hard quota')) reply = '⚠ RESOURCE_EXHAUSTED (code 429): ' + exhaustion;
    if (input.includes('model reset notice')) reply = '⚠ ' + exhaustion;
    if (input.includes('temporary throttle')) reply = '⚠ RESOURCE_EXHAUSTED (code 429): Too many requests per minute.';
  }
  emit({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
  emit({ id: msg.id, result: { stopReason: 'end_turn' } });
});
