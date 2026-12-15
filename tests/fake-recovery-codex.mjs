#!/usr/bin/env node
// A fresh app-server must consume the recovery prompt before it can answer from booked facts.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

let session = randomUUID();
let history = '';
let configuredModel;
const counts = { inputTokens: 12, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 5 };
const send = row => process.stdout.write(JSON.stringify(row) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const reply = (result) => send({ id, result });
  if (method === 'thread/start' || method === 'thread/resume') {
    session = params.threadId ?? session;
    configuredModel = params.model;
    appendFileSync(process.env.TYCHO_FIXTURE_CHAT_LOG, JSON.stringify({ method, model: configuredModel, session }) + '\n');
    return reply({ thread: { id: session }, model: configuredModel ?? 'fixture-model', approvalPolicy: 'never', sandbox: params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' } });
  }
  if (method !== 'turn/start') return reply({});
  const input = params.input.map(block => block.text ?? '').join('');
  appendFileSync(process.env.TYCHO_FIXTURE_CHAT_LOG, JSON.stringify({ method, session, input }) + '\n');
  const turnId = randomUUID();
  reply({ turn: { id: turnId } });
  const wantsContinuity = input.includes('哪些还要做');
  const remembers = ['确认三项：蓝桥、琥珀、纸鸢，验收仍未完成', '最近一次用了什么代号', '苍鹭-47']
    .every(piece => history.includes(piece));
  const answer = wantsContinuity ? (remembers ? '苍鹭-47。蓝桥、琥珀、纸鸢仍待验收。' : '缺少以前的聊天或要求。') : '已读。';
  history += input;
  send({ method: 'thread/tokenUsage/updated', params: { threadId: session, turnId, tokenUsage: { last: counts, total: counts } } });
  send({ method: 'item/completed', params: { threadId: session, turnId, item: { id: 'answer', phase: 'final_answer', type: 'agentMessage', text: answer } } });
  send({ method: 'turn/completed', params: { threadId: session, turn: { id: turnId, status: 'completed' } } });
});
