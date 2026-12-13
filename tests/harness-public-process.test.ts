// Guards unified Harness public process ordering across Worker (claudeAdapter.parse),
// Local Lead (session-host.ts), and Remote Lead (node/lead-turn.ts + remote-lead-turns.ts).
// What it stops: dropped tool_progress, Local/Remote Leads collapsing A/B/C into one draft
// while losing native Read / tool_progress / api_retry order, leaking thinking or tool result
// bodies over SSE/status polls, duplicate/out-of-order events across polls or reconnects,
// unauthorized or cross-project process/result reads, and fabricating missing legacy history.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { bounded } from '../runner/display.ts';
import { createLeadProcessStore } from '../service/lead-process-store.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import type { LeadProcessResultRead, LeadProcessSnapshot } from '../shared/lead-process.ts';
import { createClient } from '../node/client.ts';
import type { HostProcesses } from '../node/hostprocess.ts';
import { consoleApp, TOOL_TOKEN } from './console-helpers.ts';
import { claudeTier, fixture, NODES_TUNED, ROUTER_TUNED, USER } from './helpers.ts';

// Synthetic stream-json sequence matching brief §范围:
// A -> native Read start -> tool_progress -> api_retry 2/3 -> B -> Read ok -> C -> final F
// Also includes a thinking_delta that must never enter Lead public process events.
const SYNTHETIC_READ_PATH = 'synthetic/demo-fixture.txt';
const SYNTHETIC_READ_OUTPUT = 'SYNTHETIC_READ_OUTPUT_LINE_1\nSYNTHETIC_READ_OUTPUT_LINE_2';
const HIDDEN_THOUGHT = 'PRIVATE_HIDDEN_REASONING_MUST_NOT_LEAK';

function canonicalLines(sessionId = 'sess-canonical-1'): string[] {
  const wrap = (obj: Record<string, unknown>) => JSON.stringify({ ...obj, session_id: sessionId });
  return [
    wrap({ type: 'system', subtype: 'init', model: 'claude-sonnet-test', tools: ['Read', 'mcp__tycho__list_tasks'] }),
    wrap({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: HIDDEN_THOUGHT } } }),
    wrap({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '公开片段 A' } } }),
    wrap({ type: 'assistant', message: { content: [{ type: 'text', text: '公开片段 A' }, { type: 'tool_use', id: 'tu_read_1', name: 'Read', input: { file_path: SYNTHETIC_READ_PATH } }] } }),
    wrap({ type: 'tool_progress', tool_use_id: 'tu_read_1', tool_name: 'Read', elapsed_time_seconds: 1.5, status: '读取合成样本' }),
    wrap({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 3, retry_delay_ms: 500, error_status: 529, error: 'overloaded' }),
    wrap({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '公开片段 B' } } }),
    wrap({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_read_1', content: SYNTHETIC_READ_OUTPUT, is_error: false }] } }),
    wrap({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '公开片段 C' } } }),
    wrap({ type: 'result', subtype: 'success', is_error: false, result: '单独终稿 F', usage: { input_tokens: 10, output_tokens: 5 } }),
  ];
}

function writeSyntheticClaudeScript(dir: string, lines: readonly string[]): string {
  const script = join(dir, 'synthetic-claude.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const sessionId = flag('--resume') ?? flag('--session-id') ?? 'sess-canonical-1';
const builtins = (flag('--tools') ?? '').split(',').filter(Boolean);
const lines = ${JSON.stringify(lines)}.map((raw) => {
  const obj = JSON.parse(raw);
  obj.session_id = sessionId;
  if (obj.type === 'system' && obj.subtype === 'init') {
    obj.tools = [...new Set([...builtins, ...(obj.tools ?? [])])];
  }
  return JSON.stringify(obj);
});
createInterface({ input: process.stdin }).on('line', (raw) => {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (msg.type !== 'user') return;
  for (const line of lines) process.stdout.write(line + '\\n');
});
`, 'utf8');
  return script;
}

test('Worker / claudeAdapter.parse recognizes canonical sequence including synthetic tool_progress and standalone progress', () => {
  const events = canonicalLines().flatMap((line) => claudeAdapter.parse(line));
  assert.deepEqual(
    events.map((e) => e.kind),
    ['thinking', 'text', 'tool.start', 'tool.progress', 'diagnostic', 'text', 'tool.end', 'text', 'usage', 'turn.end'],
  );
  const progress = events[3] as { kind: string; id?: string; name?: string; elapsedSeconds?: number; text?: string };
  assert.equal(progress.kind, 'tool.progress');
  assert.equal(progress.id, 'tu_read_1');
  assert.equal(progress.name, 'Read');
  assert.equal(progress.elapsedSeconds, 1.5);
  assert.equal(progress.text, '读取合成样本');

  // Progress without tool_use_id must stay standalone without inventing a tool id or tool.start.
  const orphan = claudeAdapter.parse(JSON.stringify({
    type: 'tool_progress',
    elapsed_time_seconds: 2,
    status: '等待上游槽位',
  }));
  assert.equal(orphan.length, 1);
  assert.deepEqual(orphan[0], { kind: 'tool.progress', elapsedSeconds: 2, text: '等待上游槽位' });
});

test('Local Lead real ingestion emits ordered public router_step events without thinking or output bodies and settles final F once', async (t) => {
  let stopHost = async () => {};
  t.after(() => stopHost());
  const f = fixture(t);
  const script = writeSyntheticClaudeScript(f.dir, canonicalLines());
  const published: { event: string; data: Record<string, unknown> }[] = [];
  const logs: string[] = [];
  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    toolNames: ['list_tasks'],
    log: (line) => { logs.push(line); },
    pollMs: 20,
    turnTimeoutMs: () => 10_000,
    launchWith: async () => ({ claude: [process.execPath, script], tier: claudeTier('tier.json') }),
    publish: (event, data) => { published.push({ event, data: data as Record<string, unknown> }); },
  });
  stopHost = () => host.stop();
  await host.start(1);

  const msg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'local-lead-canonical',
    actor: 'user',
    text: '执行标准序列',
    projectId: f.projectId,
  });
  host.kick();
  const deadline = Date.now() + 5000;
  while (f.ledger.getMessage(msg.id).state !== 'processed' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(f.ledger.getMessage(msg.id).state, 'processed', logs.join('\n'));

  const steps = published.filter((p) => p.event === 'router_step' && p.data.message_id === msg.id);
  const kinds = steps.map((s) => (s.data.event as { kind: string }).kind);
  assert.deepEqual(kinds, ['text', 'tool.start', 'tool.progress', 'diagnostic', 'text', 'tool.end', 'text']);
  assert.deepEqual(steps.map((s) => s.data.seq), [0, 1, 2, 3, 4, 5, 6]);
  const wire = JSON.stringify(steps);
  assert.doesNotMatch(wire, new RegExp(HIDDEN_THOUGHT), 'hidden reasoning must never enter Lead public process');
  assert.doesNotMatch(wire, new RegExp(SYNTHETIC_READ_OUTPUT.split('\n')[0]!), 'native tool output body must not be broadcast over SSE');
  assert.equal(steps[5]!.data.has_output, true);

  const replies = f.ledger.listMessages({ projectId: f.projectId, limit: 20 }).filter((m) => m.direction === 'out');
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, '单独终稿 F');
});

test('Remote Lead node/lead-turn.ts captures incremental public events with source seq and on-demand native output', async (t) => {
  const f = fixture(t);
  const binDir = join(f.dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const script = writeSyntheticClaudeScript(binDir, canonicalLines('sess-remote-1'));
  const claudeBin = join(binDir, 'claude');
  writeFileSync(claudeBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
  chmodSync(claudeBin, 0o755);

  const manager = createLeadTurnManager({
    dataDir: f.dir,
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => ({ ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }),
    log: () => {},
  });
  t.after(() => manager.stopAll());

  const started = await manager.start({
    id: 'cmd-1',
    kind: 'lead_turn_start',
    turn_id: 'turn-remote-canonical',
    project_id: f.projectId,
    lead_id: null,
    executor: 'claude',
    tier_text: claudeTier('tier.json').text,
    input_text: '远端标准序列',
    system_prompt: 'system',
    marker: 'marker-remote-1',
    tools_names: ['list_tasks'],
    timeout_ms: 30_000,
  }, { tools_token: 'tt' });
  assert.equal(started.started, true);

  const deadline = Date.now() + 5000;
  let snap = manager.status('turn-remote-canonical');
  while (snap.state === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
    snap = manager.status('turn-remote-canonical');
  }
  assert.equal(snap.state, 'completed');
  assert.equal(snap.final_text, '单独终稿 F');
  const events = (snap as unknown as { events?: { seq: number; event: { kind: string }; has_output?: boolean }[] }).events;
  assert.ok(Array.isArray(events), 'node status must include incremental public events');
  assert.deepEqual(events.map((e) => e.event.kind), ['text', 'tool.start', 'tool.progress', 'diagnostic', 'text', 'tool.end', 'text']);
  assert.deepEqual(events.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6]);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(HIDDEN_THOUGHT));
  assert.doesNotMatch(JSON.stringify(events), new RegExp(SYNTHETIC_READ_OUTPUT.split('\n')[0]!));
  assert.equal(events[5]!.has_output, true);

  // On-demand native output reader on node manager
  const outputRes = (manager as unknown as {
    readOutput?: (turnId: string, callId: string) => { found: boolean; output?: { text: string } };
  }).readOutput?.('turn-remote-canonical', 'tu_read_1');
  assert.ok(outputRes?.found, 'node must serve native tool output on demand by call id');
  assert.equal(outputRes?.output?.text, SYNTHETIC_READ_OUTPUT);
});

const IDLE_PROCS: HostProcesses = {
  alive: () => false,
  startOf: async () => undefined,
  descendants: async () => [],
  tagged: async () => [],
  endTree: async () => {},
  endGroup: async () => {},
};

test('Worker display bounded() clips tool.progress text and preserves standalone progress without fabricating tools', () => {
  const longText = '进'.repeat(120);
  const clipped = bounded({ kind: 'tool.progress', name: 'Read', text: longText, elapsedSeconds: 3 }, 64);
  assert.equal(clipped.kind, 'tool.progress');
  assert.match(clipped.text ?? '', /tycho 省略了中间/);
  assert.equal(clipped.id, undefined);
});

test('Local Lead HTTP /process enforces auth, cross-project/lead isolation, reconnect ?after, concurrent Read, Tycho MCP separation, truncation, and legacy missing history', async (t) => {
  const f = fixture(t);
  const otherProject = f.ledger.createProject({ name: '隔离项目乙', loginMode: 'all' }, USER);
  const lead = f.ledger.createLead(f.projectId, { name: '分管甲', charter: '隔离测试' }, USER);

  const published: { event: string; data: Record<string, unknown> }[] = [];
  const leadProcess = createLeadProcessStore({
    publish: (event, data) => published.push({ event, data: data as unknown as Record<string, unknown> }),
    limits: { maxEventsPerTurn: 12, maxTurnBytes: 8 * 1024, maxOutputBytes: 48 },
  });
  const app = await consoleApp(t, { f, leadProcess });

  // 1. Legacy/historical turn with no ephemeral process record -> explicit history_missing, never fabricated.
  const legacyMsg = f.ledger.receiveMessage({ channel: 'console', externalId: 'legacy-1', actor: 'console', text: '旧回合', projectId: f.projectId });
  f.ledger.takeNextTurn(f.projectId);
  f.ledger.finishMessage(legacyMsg.id, 'processed');
  const legacyRes = await app.get(`/api/messages/${legacyMsg.id}/process`);
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.headers.get('cache-control'), 'no-store');
  const legacySnap = await legacyRes.json() as LeadProcessSnapshot;
  assert.equal(legacySnap.available, false);
  assert.equal(legacySnap.persisted, false);
  assert.equal(legacySnap.reason, 'history_missing');
  assert.deepEqual(legacySnap.events, []);

  // 2. Concurrent same-name Read tools + Tycho MCP tool + secret redaction + standalone progress.
  const activeMsg = f.ledger.receiveMessage({ channel: 'console', externalId: 'concurrent-1', actor: 'console', text: '并发读文件', projectId: f.projectId });
  app.state.current = activeMsg.id;
  const scope = { messageId: activeMsg.id, projectId: f.projectId, leadId: null };
  leadProcess.beginTurn(scope, { sourceKey: 'ctx-1', hide: (s) => s.replaceAll('SUPER_SECRET_XYZ', '[HIDDEN]') });

  const lines = [
    JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '准备并发读取' } } }),
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tu_r1', name: 'Read', input: { file_path: 'synthetic/one.txt' } },
          { type: 'tool_use', id: 'tu_r2', name: 'Read', input: { file_path: 'synthetic/two.txt' } },
          { type: 'tool_use', id: 'tu_mcp_1', name: 'mcp__tycho__list_tasks', input: {} },
        ],
      },
    }),
    JSON.stringify({ type: 'tool_progress', elapsed_time_seconds: 0.8, status: '无工具进度的排队状态' }),
    JSON.stringify({ type: 'tool_progress', tool_use_id: 'tu_r2', tool_name: 'Read', elapsed_time_seconds: 1.2, status: '读取第二份' }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_r2', content: 'SECOND_OUTPUT_Bearer secretToken1234567890_SUPER_SECRET_XYZ_AND_LONG_TAIL_' + 'X'.repeat(80), is_error: false }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_r1', content: 'FIRST_OUTPUT_CLEAN', is_error: false }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_mcp_1', content: { _meta: { 'tycho.dev/call-id': '01ZZZZZZZZZZZZZZZZZZZZZZZZ' } }, is_error: false }] } }),
  ];
  for (const line of lines) leadProcess.ingestLocalLine(scope, 'ctx-1', line, (s) => s.replaceAll('SUPER_SECRET_XYZ', '[HIDDEN]'));

  // Tycho MCP call arrives through Host HTTP admission (independent of stdout mcp__tycho__ block).
  const bearer = { Authorization: `Bearer ${TOOL_TOKEN}` };
  const mcpCall = await app.post('/tools/call', { name: 'list_tasks', arguments: {} }, bearer);
  assert.equal(mcpCall.status, 200);

  // Full snapshot & incremental ?after=<seq> catch-up
  const fullRes = await app.get(`/api/messages/${activeMsg.id}/process`);
  const fullSnap = await fullRes.json() as LeadProcessSnapshot;
  assert.equal(fullRes.status, 200, JSON.stringify(fullSnap));
  assert.equal(fullSnap.available, true, JSON.stringify(fullSnap));
  assert.equal(fullSnap.persisted, false);
  // Zero duplicate Tycho MCP native entries: native Read r1 & r2 + standalone progress + r2 progress + r2/r1 ends + Tycho list_tasks start/end
  const toolStarts = fullSnap.events.filter((e) => e.event.kind === 'tool.start');
  assert.deepEqual(
    toolStarts.map((e) => [e.source, (e.event as { id: string }).id, (e.event as { name: string }).name]),
    [
      ['native', 'tu_r1', 'Read'],
      ['native', 'tu_r2', 'Read'],
      ['tycho', (toolStarts[2]!.event as { id: string }).id, 'list_tasks'],
    ],
  );
  // Incremental catch-up returns strictly seq > 3
  const incSnap = await (await app.get(`/api/messages/${activeMsg.id}/process?after=3`)).json() as LeadProcessSnapshot;
  assert.ok(incSnap.events.length > 0);
  assert.ok(incSnap.events.every((e) => e.seq > 3));
  assert.equal((await app.get(`/api/messages/${activeMsg.id}/process?after=1&call=tu_r1`)).status, 400);

  // On-demand native output reads: distinct outputs for same-name concurrent Reads, redacted & clipped!
  const out1 = await (await app.get(`/api/messages/${activeMsg.id}/process?call=tu_r1`)).json() as LeadProcessResultRead;
  assert.equal(out1.available, true);
  assert.equal(out1.output?.text, 'FIRST_OUTPUT_CLEAN');
  const out2 = await (await app.get(`/api/messages/${activeMsg.id}/process?call=tu_r2`)).json() as LeadProcessResultRead;
  assert.equal(out2.available, true);
  assert.doesNotMatch(out2.output?.text ?? '', /SUPER_SECRET_XYZ|secretToken1234567890/);
  assert.ok((out2.output?.omittedBytes ?? 0) > 0, 'long output must be clipped with omittedBytes');

  // Auth refusal (anonymous & tool bearer)
  assert.equal((await fetch(`${app.url}/api/messages/${activeMsg.id}/process`)).status, 401);
  assert.equal((await app.get(`/api/messages/${activeMsg.id}/process`, bearer)).status, 401);

  // Cross-project & cross-lead isolation: different project/lead cannot read activeMsg's events!
  const crossProjSnap = leadProcess.snapshot({ messageId: activeMsg.id, projectId: otherProject, leadId: null });
  assert.equal(crossProjSnap.available, false);
  const crossLeadSnap = leadProcess.snapshot({ messageId: activeMsg.id, projectId: f.projectId, leadId: lead.id });
  assert.equal(crossLeadSnap.available, false);
  const crossResult = await leadProcess.readResult({ messageId: activeMsg.id, projectId: otherProject, leadId: null }, 'tu_r1');
  assert.equal(crossResult.available, false);

  // Truncation: pushing > maxEventsPerTurn drops oldest and advances first_seq cleanly.
  for (let i = 0; i < 15; i += 1) {
    leadProcess.ingestLocalLine(scope, 'ctx-1', JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `chunk-${i}` } },
    }));
  }
  const truncSnap = await (await app.get(`/api/messages/${activeMsg.id}/process`)).json() as LeadProcessSnapshot;
  assert.ok(truncSnap.dropped > 0);
  assert.equal(truncSnap.first_seq, truncSnap.events[0]!.seq);
  assert.ok(truncSnap.events.length <= 12);

  // Interrupt / cancel records interrupted event cleanly without duplicating
  leadProcess.markEnded(activeMsg.id, { finalReplyPresent: false, interrupted: true });
  const endedSnap = await (await app.get(`/api/messages/${activeMsg.id}/process`)).json() as LeadProcessSnapshot;
  assert.equal(endedSnap.ended, true);
  assert.equal(endedSnap.events.at(-1)?.event.kind, 'interrupted');
});

test('Remote Lead end-to-end over real Node reverse channel: node-first settlement, source_seq dedupe, and on-demand lead_turn_output', async (t) => {
  const f = fixture(t);
  const binDir = join(f.dir, 'bin-e2e');
  mkdirSync(binDir, { recursive: true });
  const script = writeSyntheticClaudeScript(binDir, canonicalLines('sess-remote-e2e'));
  const claudeBin = join(binDir, 'claude');
  writeFileSync(claudeBin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
  chmodSync(claudeBin, 0o755);

  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 5_000, commandTimeoutMs: () => 10_000, joinTtlMs: () => 60_000, gapSlackMs: () => 5_000, log: () => {} });
  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remoteLeadTurns = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    pollIntervalMs: 80,
    commandTimeoutMs: 10_000,
    log: () => {},
  });
  const published: { event: string; data: Record<string, unknown> }[] = [];
  const leadProcess = createLeadProcessStore({
    publish: (event, data) => published.push({ event, data: data as unknown as Record<string, unknown> }),
    remoteOutputReader: remoteLeadTurns.readTurnOutput,
  });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth, remoteLeadTurns, leadProcess });

  // Join a node on loopback using real `createClient` + `createNodes`
  const nodeToken = 'c'.repeat(64);
  f.ledger.joinMachine({
    id: 'node-e2e',
    host: 'node-e2e.local',
    nodeId: 'node-id-e2e',
    tokenHash: createHash('sha256').update(nodeToken, 'utf8').digest('hex'),
    platform: process.platform,
    source: null,
    ephemeral: false,
  }, USER);
  const client = createClient({
    origin: app.url,
    dataDir: join(f.dir, 'node-data'),
    token: nodeToken,
    facts: { node_id: 'node-id-e2e', name: 'node-e2e', platform: process.platform, hostname: 'node-e2e.local' },
    procs: IDLE_PROCS,
    lookupEnv: async () => ({ env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` }, exclude: [] }),
    log: () => {},
  });
  const abort = new AbortController();
  const loop = client.run(abort.signal);
  t.after(async () => {
    abort.abort();
    await loop.catch(() => {});
  });
  const readyDeadline = Date.now() + 5000;
  while (!nodes.connected('node-e2e') && Date.now() < readyDeadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(nodes.connected('node-e2e'), true);

  const machine = f.ledger.getMachine('node-e2e')!;
  const msg = f.ledger.receiveMessage({ channel: 'console', externalId: 'remote-e2e-msg', actor: 'console', text: '远端端到端', projectId: f.projectId });
  const seg = f.ledger.ensureSegment(f.projectId);
  const ctx = f.ledger.openContext({ projectId: f.projectId, segmentId: seg.id, marker: 'm-remote-e2e', launch: {}, knowledge: [] });
  const scope = { messageId: msg.id, projectId: f.projectId, leadId: null, segmentId: seg.id };
  leadProcess.beginTurn(scope, { machineId: machine.id });

  const outcome = await remoteLeadTurns.runner.runTurn({
    projectId: f.projectId,
    leadId: null,
    machineId: machine.id,
    machineUid: machine.uid,
    localAccess: 'readonly',
    context: ctx,
    message: f.ledger.getMessage(msg.id),
    attached: [],
    prompt: 'system',
    material: null,
    knowledgeCatalog: '',
    inputText: '远端端到端',
    spec: { claude: ['claude'], executor: 'claude', tier: claudeTier('tier.json') },
    turnTimeoutMs: 15_000,
    onDraft: () => {},
    onProcessEvents: (batch) => {
      leadProcess.recordRemoteBatch(scope, batch.turnId, batch.machineId, batch.events, { ...(batch.dropped ? { dropped: batch.dropped } : {}) });
    },
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.finalText, '单独终稿 F');
  leadProcess.markEnded(msg.id, { finalReplyPresent: true });

  // Verify duplicate redelivery of the exact same batch is strictly deduplicated by source_seq!
  const snapBefore = await (await app.get(`/api/messages/${msg.id}/process`)).json() as LeadProcessSnapshot;
  assert.deepEqual(
    snapBefore.events.map((e) => e.event.kind),
    ['text', 'tool.start', 'tool.progress', 'diagnostic', 'text', 'tool.end', 'text'],
  );
  assert.deepEqual(snapBefore.events.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6]);
  leadProcess.recordRemoteBatch(scope, outcome.turnId!, machine.id, snapBefore.events.map((e) => ({ seq: e.seq, event: e.event })));
  const snapAfterDup = await (await app.get(`/api/messages/${msg.id}/process`)).json() as LeadProcessSnapshot;
  assert.equal(snapAfterDup.events.length, snapBefore.events.length, 'duplicate remote batch must be ignored by source_seq');

  // Verify on-demand native output read reaches the Node via `lead_turn_output` and returns synthetic output!
  const outRes = await (await app.get(`/api/messages/${msg.id}/process?call=tu_read_1`)).json() as LeadProcessResultRead;
  assert.equal(outRes.available, true);
  assert.equal(outRes.output?.text, SYNTHETIC_READ_OUTPUT);

  // Verify SSE frames never leaked hidden reasoning or native output body!
  const sseWire = JSON.stringify(published.filter((p) => p.event === 'router_step'));
  assert.doesNotMatch(sseWire, new RegExp(HIDDEN_THOUGHT));
  assert.doesNotMatch(sseWire, new RegExp(SYNTHETIC_READ_OUTPUT.split('\n')[0]!));
});
