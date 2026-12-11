// Guards the live Router step stream (`router_step`) and the per-turn step summaries. What it
// stops: a step frame whose id is not the `router_call.id`, a frame carrying the call's result
// body (only the redacted request may travel), a missing `turn_count`, an end that does not say
// `isError` for a refused/failed call, steps missing from `changes` for a turn that committed no
// change, and a remote Domain Lead's calls not being streamed at all.
import './guard.ts';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { NODE_LEAD_TOOLS_PREFIX } from '../shared/node-protocol.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { fixture, USER } from './helpers.ts';

interface StepPayload {
  message_id: string;
  project_id: string;
  lead_id: string | null;
  turn_count?: number;
  event: { kind: string; id?: string; isError?: boolean; title?: string; input?: string };
}

interface StepStream {
  close: () => void;
  readonly text: string;
  mark: () => number;
  until: (pattern: RegExp) => Promise<string>;
  untilAfter: (mark: number, pattern: RegExp) => Promise<string>;
}

async function openStream(url: string, cookie: string): Promise<StepStream> {
  const abort = new AbortController();
  const response = await fetch(`${url}/api/stream`, { signal: abort.signal, headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  // Reads until the pattern shows up in the part after `mark`. A pattern already matched by an
  // earlier frame must not answer for a later one, so callers name where they are looking from.
  const untilAfter = async (mark: number, pattern: RegExp): Promise<string> => {
    while (!pattern.test(text.slice(mark))) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`流已结束：${text}`);
      text += decoder.decode(value, { stream: true });
    }
    return text;
  };
  return {
    mark: () => text.length,
    close: () => abort.abort(),
    get text() {
      return text;
    },
    until: (pattern: RegExp) => untilAfter(0, pattern),
    untilAfter,
  };
}

function stepFrames(text: string): StepPayload[] {
  return text.split('\n\n')
    .filter((frame) => frame.startsWith('event: router_step'))
    .map((frame) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as StepPayload);
}

async function readyStream(t: TestContext, url: string, cookie: string, stream: { size: number }) {
  const client = await openStream(url, cookie);
  t.after(client.close);
  while (stream.size === 0) await sleep(5);
  return client;
}

test('Host tool calls stream router_step start/end with the call id, a turn count, and never the result body', async (t) => {
  const app = await consoleApp(t);
  const { f, state } = app;
  const bearer = { Authorization: `Bearer ${TOOL_TOKEN}` };
  // A Task whose title only appears in `list_tasks`' result: it must not reach a step frame.
  const canary = f.ledger.createTask({ projectId: f.projectId, title: 'RESULT-ONLY-CANARY', goal: '只在结果里出现', acceptance: '无' }, USER);
  f.ledger.queueTask(canary.id, USER);
  const message = f.ledger.receiveMessage({ channel: 'console', externalId: 'step-host', actor: 'console', text: '建任务', projectId: f.projectId });
  state.current = message.id;
  const client = await readyStream(t, app.url, app.cookie, app.stream);

  const created = await app.post('/tools/call', { name: 'create_task', arguments: { title: '步流验证', goal: '验证步骤流' } }, bearer);
  assert.equal(created.status, 200);
  await client.until(/"kind":"tool\.end"/);
  const frames = stepFrames(client.text);
  assert.equal(frames.length, 2, client.text);
  const [start, end] = frames as [StepPayload, StepPayload];
  const calls = f.ledger.routerCallSummaries([message.id]).get(message.id);
  assert.equal(calls?.count, 1);
  assert.equal(start.event.kind, 'tool.start');
  assert.equal(start.event.id, f.ledger.listChanges({ messageId: message.id }).find(({ tool_call_id }) => tool_call_id)?.tool_call_id);
  assert.equal(start.turn_count, 1);
  assert.equal(start.message_id, message.id);
  assert.equal(start.project_id, f.projectId);
  assert.equal(start.lead_id, null);
  assert.match(start.event.title ?? '', /派发任务 · 步流验证/);
  assert.equal(end.event.kind, 'tool.end');
  assert.equal(end.event.id, start.event.id, 'start and end are the same router_call');
  assert.equal(end.event.isError, false);
  assert.equal(Object.hasOwn(end.event, 'isError'), true);
  const payload = JSON.stringify(frames);
  assert.doesNotMatch(payload, /RESULT-ONLY-CANARY/, 'a step never carries the result body');
  assert.doesNotMatch(payload, /"result"/);

  // One call now; the conversation's changes carry the same summary.
  const turn = await (await app.get(`/api/messages/${message.id}/changes`)).json() as { changes: unknown[]; steps: { count: number } };
  assert.equal(turn.steps.count, 1);
  assert.equal(turn.changes.length, 2);
});

test('a turn that called a tool but committed no change still carries steps in the page changes map', async (t) => {
  const app = await consoleApp(t);
  const { f, state } = app;
  const bearer = { Authorization: `Bearer ${TOOL_TOKEN}` };
  const message = f.ledger.receiveMessage({ channel: 'console', externalId: 'step-only', actor: 'console', text: '看看有什么', projectId: f.projectId });
  const quiet = f.ledger.receiveMessage({ channel: 'console', externalId: 'step-none', actor: 'console', text: '没有工具', projectId: f.projectId });
  state.current = message.id;
  const client = await readyStream(t, app.url, app.cookie, app.stream);

  const listed = await app.post('/tools/call', { name: 'list_tasks', arguments: {} }, bearer);
  assert.equal(listed.status, 200);
  await client.until(/"kind":"tool\.end"/);

  const page = await (await app.get(`/api/messages?project=${f.projectId}&limit=50`)).json() as {
    changes: Record<string, { changes: unknown[]; steps?: { count: number } }>;
  };
  assert.deepEqual(page.changes[message.id]?.changes, []);
  assert.equal(page.changes[message.id]?.steps?.count, 1);
  assert.equal(page.changes[quiet.id], undefined, 'a turn with no call and no change carries nothing');
  const single = await (await app.get(`/api/messages/${message.id}/changes`)).json() as { steps?: { count: number } };
  assert.equal(single.steps?.count, 1);
});

test('a remote Domain Lead turn streams router_step with its own scope and marks a refusal as an error', async (t) => {
  const f = fixture(t);
  const lead = f.ledger.createLead(f.projectId, { name: '集群研究', charter: '跑研究任务' }, USER);
  const message = f.ledger.receiveMessage({
    channel: 'console', externalId: 'step-lead', actor: 'console', text: '派研究任务', projectId: f.projectId, leadId: lead.id,
  });
  const segment = f.ledger.ensureSegment(f.projectId, lead.id);
  const context = f.ledger.openContext({ segmentId: segment.id, projectId: f.projectId, leadId: lead.id, marker: 'marker-step', launch: {}, knowledge: [] });
  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true });
  const app = await consoleApp(t, { f, leadTurnAuth });
  const client = await readyStream(t, app.url, app.cookie, app.stream);
  const token = leadTurnAuth.issue({
    turnId: 'turn-step-1', projectId: f.projectId, leadId: lead.id, machineId: 'win-box', machineUid: 'uid-win-box',
    messageId: message.id, messageIds: [message.id], contextId: context.id, ttlMs: 60_000,
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'create_task', arguments: { title: '远端分管任务', goal: '跑一遍' } }),
  });
  assert.equal(call.status, 200);
  await client.until(/"kind":"tool\.end"/);
  const frames = stepFrames(client.text);
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.lead_id, lead.id);
  assert.equal(frames[0]!.project_id, f.projectId);
  assert.equal(frames[0]!.message_id, message.id);
  assert.equal(frames[0]!.turn_count, 1);
  assert.equal(frames[0]!.event.id, frames[1]!.event.id);

  // A structurally refused call ends with isError and still carries no result.
  const before = client.mark();
  const refused = await fetch(`${app.url}${NODE_LEAD_TOOLS_PREFIX}/call`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'route_to_lead', arguments: { lead_id: lead.id, instruction: '禁止互调' } }),
  });
  assert.equal(refused.status, 200);
  const refusedBody = await refused.json() as { isError?: boolean };
  assert.equal(refusedBody.isError, true);
  await client.untilAfter(before, /"kind":"tool\.end"/);
  const second = stepFrames(client.text.slice(before));
  assert.equal(second.length, 2);
  assert.equal(second[1]!.event.kind, 'tool.end');
  assert.equal(second[1]!.event.isError, true);
  assert.equal(second[0]!.turn_count, 2);
  assert.equal(Object.hasOwn(second[1]!.event, 'output'), false);
});
