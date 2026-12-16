// Guards unified Harness public process ordering across Worker (claudeAdapter.parse),
// Local Lead (session-host.ts), and Remote Lead (node/lead-turn.ts + remote-lead-turns.ts).
// What it stops: dropped tool_progress, Local/Remote Leads collapsing A/B/C into one draft
// while losing native Read / tool_progress / api_retry order, leaking thinking or tool result
// bodies over SSE/status polls, duplicate/out-of-order events across polls or reconnects,
// unauthorized or cross-project process/result reads, and fabricating missing legacy history.
import './loopback-net-guard.ts';
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { leadTestEnv, writeShim } from './wp2-lead-shim.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAdapter } from '../adapters/claude.ts';
import { codexAdapter } from '../adapters/codex.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { bounded } from '../runner/display.ts';
import { createLeadProcessStore } from '../service/lead-process-store.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import { createNodes, NodeCommandTimeout } from '../service/nodes.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { createNodeTurnProcessBuffer, type LeadProcessResultRead, type LeadProcessSnapshot } from '../shared/lead-process.ts';
import type { NodeLeadTurnStatusResult } from '../shared/node-protocol.ts';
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
  writeShim(binDir, 'claude', script);

  const manager = createLeadTurnManager({
    dataDir: f.dir,
    origin: 'http://127.0.0.1:1',
    lookupEnv: async () => leadTestEnv(binDir),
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

  // 600 consecutive text_delta chunks coalesce into 1 slot and NEVER evict prior tool events.
  for (let i = 0; i < 600; i += 1) {
    leadProcess.ingestLocalLine(scope, 'ctx-1', JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `d${i} ` } },
    }));
  }
  const coalescedSnap = await (await app.get(`/api/messages/${activeMsg.id}/process`)).json() as LeadProcessSnapshot;
  assert.equal(coalescedSnap.dropped, 0, 'consecutive text_delta chunks must not evict prior tools');
  assert.ok(coalescedSnap.events.some((e) => e.event.kind === 'tool.start' && e.event.id === 'tu_r1'));

  // Truncation: pushing > maxEventsPerTurn distinct process events drops oldest and advances first_seq cleanly.
  for (let i = 0; i < 15; i += 1) {
    leadProcess.recordNativeEvent(scope, {
      event: { kind: 'tool.progress', id: `prog_${i}`, name: 'Bash', text: `step-${i}` },
      source: 'native',
    });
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
  writeShim(binDir, 'claude', script);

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
    lookupEnv: async () => ({ env: leadTestEnv(binDir), exclude: [] }),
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
  f.ledger.setProjectPlacement(f.projectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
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

const CODEX_READ_CMD = '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "Get-Content -Raw -LiteralPath \'synthetic/codex-brief.md\'"';
const CODEX_READ_OUTPUT = 'CODEX_SYNTHETIC_BRIEF_OUTPUT_OK';
const CODEX_FAIL_SECRET = 'sk-codex-fail-secret-9988776655';

function writeSyntheticCodexAppServer(dir: string, rpcLogPath?: string): string {
  const script = join(dir, 'synthetic-codex-app-server.cjs');
  writeFileSync(script, `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const rpcLogPath = ${JSON.stringify(rpcLogPath ?? '')};
const logRpc = (entry) => { if (rpcLogPath) fs.appendFileSync(rpcLogPath, JSON.stringify(entry) + '\\n'); };
let threadId = 'codex-thread-1';
let turnSeq = 0;
let activeTurn = null;
let lastPrompt = '';
let resumedFrom = null;
const readCmd = ${JSON.stringify(CODEX_READ_CMD)};
const readOutput = ${JSON.stringify(CODEX_READ_OUTPUT)};
const secretOut = 'fatal: auth error Bearer ' + ${JSON.stringify(CODEX_FAIL_SECRET)};
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') { send({ id: msg.id, result: {} }); return; }
  if (msg.method === 'thread/start') {
    logRpc({ method: 'thread/start', threadId });
    send({ id: msg.id, result: { thread: { id: threadId }, model: 'codex-test', approvalPolicy: 'never', sandbox: msg.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    threadId = msg.params.threadId || threadId;
    resumedFrom = threadId;
    logRpc({ method: 'thread/resume', threadId });
    send({ id: msg.id, result: { thread: { id: threadId }, model: 'codex-test', approvalPolicy: 'never', sandbox: msg.params.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } : { type: 'dangerFullAccess' } } });
    return;
  }
  if (msg.method === 'turn/interrupt') {
    logRpc({ method: 'turn/interrupt', threadId, turnId: activeTurn });
    send({ id: msg.id, result: {} });
    if (activeTurn) {
      const tid = activeTurn;
      activeTurn = null;
      send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'cmd_cancel', type: 'commandExecution', command: 'sleep 30', aggregatedOutput: '', exitCode: null, status: 'failed' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'interrupted' } } });
    }
    return;
  }
  if (msg.method === 'turn/start') {
    const tid = 'codex-turn-' + (++turnSeq);
    const prompt = (msg.params.input || []).map((p) => p.text || '').join('');
    logRpc({ method: 'turn/start', threadId, turnId: tid, resumedFrom, prompt: prompt.slice(0, 80) });
    send({ id: msg.id, result: { turn: { id: tid } } });
    if (prompt.includes('CANCEL_ME')) {
      activeTurn = tid;
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: tid, itemId: 'cancel', delta: '准备执行可取消操作' } });
      send({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'cmd_cancel', type: 'commandExecution', command: 'sleep 30', aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
      return;
    }
    if (prompt.includes('POST_CANCEL_RESUME')) {
      const ok = resumedFrom === 'codex-thread-1';
      const reply = ok ? '取消后同话题续接成功' : '取消后未续接原话题';
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: tid, itemId: 'msg_post_cancel', delta: reply } });
      send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'msg_post_cancel', phase: 'final_answer', type: 'agentMessage', text: reply } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }
    if (prompt.includes('RESUME_CHECK')) {
      const remembered = lastPrompt.includes('CODEX_NATIVE_PARITY');
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: tid, itemId: 'msg_resume', delta: remembered ? '已续接原话题' : '未续接' } });
      send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'msg_resume', phase: 'final_answer', type: 'agentMessage', text: remembered ? '已续接原话题' : '未续接' } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
      return;
    }
    lastPrompt = prompt;
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'r_hidden', type: 'reasoning', text: 'CODEX_HIDDEN_REASONING_NEVER_LEAK' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: tid, itemId: 'progress', delta: '公开进度' } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'progress', type: 'agentMessage', phase: 'commentary', text: '公开进度' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'first', type: 'agentMessage', phase: 'partial_answer', text: 'Codex ' } } });
    send({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'cmd_read', type: 'commandExecution', command: readCmd, aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'cmd_read', type: 'commandExecution', command: readCmd, aggregatedOutput: readOutput, exitCode: 0, status: 'completed' } } });
    send({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'cmd_fail', type: 'commandExecution', command: 'git status --short', aggregatedOutput: '', exitCode: null, status: 'inProgress' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'cmd_fail', type: 'commandExecution', command: 'git status --short', aggregatedOutput: secretOut, exitCode: 1, status: 'failed' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'fc_1', type: 'fileChange', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }] } } });
    send({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'ws_1', type: 'webSearch', query: 'codex parity' } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'ws_1', type: 'webSearch', query: 'codex parity' } } });
    send({ method: 'item/started', params: { threadId, turnId: tid, item: { id: 'mcp_tycho_1', type: 'mcpToolCall', server: 'tycho', tool: 'list_tasks', arguments: {} } } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'mcp_tycho_1', type: 'mcpToolCall', server: 'tycho', tool: 'list_tasks', result: { content: [{ type: 'text', text: '[]' }], _meta: { tycho_receipt: '01M9QWTD8P91DRQMB8EPJBSN5P' } }, error: null, status: 'completed' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: tid, itemId: 'msg_final', delta: '单一' } });
    send({ method: 'item/completed', params: { threadId, turnId: tid, item: { id: 'msg_final', phase: 'final_answer', type: 'agentMessage', text: '单一终稿 F' } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: tid, status: 'completed' } } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`, 'utf8');
  return script;
}

test('Codex Local Lead, Remote Lead, and Worker parity through real router-codex.ts bridge: native ops, redaction, no MCP duplicates, cancel, resume', async (t) => {
  // Register async teardowns BEFORE fixture(t) so FIFO cleanup always stops background servers/clients before DB close.
  let stopLocal = async () => {};
  let stopClient = async () => {};
  t.after(async () => {
    await stopClient();
    await stopLocal();
  });
  const f = fixture(t);
  const rpcLogPath = join(f.dir, 'codex-rpc.jsonl');
  const codexServer = writeSyntheticCodexAppServer(f.dir, rpcLogPath);
  const binDir = join(f.dir, 'codex-bin');
  mkdirSync(binDir, { recursive: true });
  writeShim(binDir, 'codex', codexServer);

  // 1) Worker baseline via codexAdapter.parse on matching codex exec --json lines
  const workerEvents = [
    JSON.stringify({ type: 'item.started', item: { id: 'cmd_read', type: 'command_execution', command: CODEX_READ_CMD, aggregated_output: '', exit_code: null, status: 'in_progress' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'cmd_read', type: 'command_execution', command: CODEX_READ_CMD, aggregated_output: CODEX_READ_OUTPUT, exit_code: 0, status: 'completed' } }),
    JSON.stringify({ type: 'item.started', item: { id: 'cmd_fail', type: 'command_execution', command: 'git status --short', aggregated_output: '', exit_code: null, status: 'in_progress' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'cmd_fail', type: 'command_execution', command: 'git status --short', aggregated_output: `fatal: auth error Bearer ${CODEX_FAIL_SECRET}`, exit_code: 1, status: 'failed' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'fc_1', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts', kind: 'update' }, { path: 'src/b.ts', kind: 'add' }] } }),
    JSON.stringify({ type: 'item.started', item: { id: 'ws_1', type: 'web_search', query: 'codex parity' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'ws_1', type: 'web_search', query: 'codex parity' } }),
  ].flatMap((line) => codexAdapter.parse(line));

  // 2) Local Lead via real createSessionHost -> service/router-codex.ts -> synthetic app-server
  const localPublished: { event: string; data: Record<string, unknown> }[] = [];
  const localProcess = createLeadProcessStore({
    publish: (event, data) => localPublished.push({ event, data: data as unknown as Record<string, unknown> }),
  });
  const localDir = join(f.dir, 'local-codex');
  mkdirSync(localDir, { recursive: true });
  const localLogs: string[] = [];
  const delivered: string[] = [];
  const localHost = createSessionHost({
    notify: {
      finalReply: (_in, reply) => { if (reply) delivered.push(reply.text); },
      unverified: () => {},
    },
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: localDir,
    leadProcess: localProcess,
    toolNames: ['list_tasks'],
    pollMs: 20,
    turnTimeoutMs: () => 10_000,
    launchWith: async () => ({ claude: [process.execPath, codexServer], executor: 'codex', tier: { kind: 'content', text: '' } }),
    publish: (event, data) => localPublished.push({ event, data: data as Record<string, unknown> }),
    log: (line) => { localLogs.push(line); },
  });
  let localStopped = false;
  stopLocal = async () => {
    if (localStopped) return;
    localStopped = true;
    await localHost.stop();
  };
  await localHost.start(1);

  const localMsg1 = f.ledger.receiveMessage({ channel: 'console', externalId: 'codex-local-1', actor: 'user', text: 'CODEX_NATIVE_PARITY', projectId: f.projectId });
  localHost.kick();
  const waitProcessed = async (id: string) => {
    const end = Date.now() + 8_000;
    while (Date.now() < end) {
      const m = f.ledger.getMessage(id);
      if (m.state === 'processed' || m.state === 'unverified') return m;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout waiting for message ${id}; msg=${JSON.stringify(f.ledger.getMessage(id))} status=${JSON.stringify(localHost.status())} logs=${localLogs.join(' | ')}`);
  };
  assert.equal((await waitProcessed(localMsg1.id)).state, 'processed');

  // Verify single final reply F on local Codex Lead
  const localFinals1 = f.ledger.listMessages({ projectId: f.projectId, limit: 20 }).filter((m) => m.direction === 'out' && Boolean(m.final));
  assert.equal(localFinals1.length, 1);
  assert.equal(localFinals1[0]?.text, 'Codex 单一终稿 F');
  assert.deepEqual(delivered, ['Codex 单一终稿 F']);

  // Verify native operation parity against Worker, zero hidden reasoning, zero Tycho MCP duplicate, redacted on-demand output!
  const localSnap = localProcess.snapshot({ messageId: localMsg1.id, projectId: f.projectId, leadId: null });
  assert.equal(localSnap.available, true);
  assert.equal(localSnap.ended, true);
  assert.equal(localSnap.final_reply_present, true);
  assert.doesNotMatch(JSON.stringify(localSnap.events), /单一终稿|Codex |CODEX_HIDDEN/);
  assert.match(JSON.stringify(localSnap.events), /公开进度/);
  const drafts = localPublished.filter(p => p.event === 'delta').map(p => p.data.text);
  assert.ok(drafts.length > 0);
  assert.ok(drafts.every(text => 'Codex 单一终稿 F'.startsWith(String(text))));
  assert.doesNotMatch(JSON.stringify(localFinals1), /公开进度|CODEX_HIDDEN/);
  const localToolStarts = localSnap.events.filter((e) => e.event.kind === 'tool.start');
  assert.deepEqual(
    localToolStarts.map((e) => {
      const ev = e.event as Extract<typeof e.event, { kind: 'tool.start' }>;
      return [ev.id, ev.category, ev.name, ev.title];
    }),
    workerEvents
      .filter((e): e is Extract<typeof e, { kind: 'tool.start' }> => e.kind === 'tool.start')
      .map((ev) => [ev.id, ev.category, ev.name, ev.title]),
  );
  // Completion-only file_change must be present with changes & call
  const localFc = localSnap.events.find((e) => e.event.kind === 'tool.end' && e.event.id === 'fc_1');
  assert.ok(localFc && localFc.event.kind === 'tool.end');
  assert.deepEqual(localFc.event.changes, [{ path: 'src/a.ts', op: 'update' }, { path: 'src/b.ts', op: 'add' }]);
  // Tycho MCP call must NOT enter native stream (suppresses duplicate; Host router_call owns it)
  assert.ok(!localSnap.events.some((e) => (e.event.kind === 'tool.start' || e.event.kind === 'tool.end') && e.event.id === 'mcp_tycho_1'));
  // Failed command must keep exitCode=1 and redacted on-demand output (never leaked in SSE!)
  const localFail = localSnap.events.find((e) => e.event.kind === 'tool.end' && e.event.id === 'cmd_fail');
  assert.ok(localFail && localFail.event.kind === 'tool.end');
  assert.equal(localFail.event.isError, true);
  assert.equal(localFail.event.exitCode, 1);
  assert.equal(localFail.has_output, true);
  const localReadRes = await localProcess.readResult({ messageId: localMsg1.id, projectId: f.projectId, leadId: null }, 'cmd_read');
  assert.equal(localReadRes.available, true);
  assert.equal(localReadRes.output?.text, CODEX_READ_OUTPUT);
  const localFailRes = await localProcess.readResult({ messageId: localMsg1.id, projectId: f.projectId, leadId: null }, 'cmd_fail');
  assert.equal(localFailRes.available, true);
  assert.doesNotMatch(localFailRes.output?.text ?? '', new RegExp(CODEX_FAIL_SECRET));
  assert.match(localFailRes.output?.text ?? '', /\[REDACTED\]/);
  const localSse = JSON.stringify(localPublished.filter((p) => p.event === 'router_step'));
  assert.doesNotMatch(localSse, /CODEX_HIDDEN_REASONING_NEVER_LEAK/);
  assert.doesNotMatch(localSse, new RegExp(CODEX_READ_OUTPUT));
  assert.doesNotMatch(localSse, new RegExp(CODEX_FAIL_SECRET));

  // Verify Turn 2 original topic resume on the same Codex session
  const localMsg2 = f.ledger.receiveMessage({ channel: 'console', externalId: 'codex-local-2', actor: 'user', text: 'RESUME_CHECK', projectId: f.projectId });
  localHost.kick();
  assert.equal((await waitProcessed(localMsg2.id)).state, 'processed');
  const localFinals2 = f.ledger.listMessages({ projectId: f.projectId, limit: 30 }).filter((m) => m.direction === 'out' && Boolean(m.final));
  assert.equal(localFinals2.length, 2);
  assert.equal(localFinals2.at(-1)?.text, '已续接原话题');

  // Verify Turn 3 interrupt / cancel honors the exact settlement contract (`unverified`, never `processed`,
  // never replayed, zero final reply written, child reaped cleanly after `turn/interrupt`, process ends with `interrupted`).
  const localMsg3 = f.ledger.receiveMessage({ channel: 'console', externalId: 'codex-local-3', actor: 'user', text: 'CANCEL_ME', projectId: f.projectId });
  localHost.kick();
  const waitToolStart = Date.now() + 5_000;
  while (Date.now() < waitToolStart) {
    const snap = localProcess.snapshot({ messageId: localMsg3.id, projectId: f.projectId, leadId: null });
    if (snap.events.some((e) => e.event.kind === 'tool.start' && e.event.id === 'cmd_cancel')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(localHost.interrupt(f.projectId, null), true);
  const cancelledRow = await waitProcessed(localMsg3.id);
  assert.equal(cancelledRow.state, 'unverified', 'interrupted local turn must settle strictly as unverified');
  const finalsAfterCancel = f.ledger.listMessages({ projectId: f.projectId, limit: 30 }).filter((m) => m.direction === 'out' && Boolean(m.final));
  assert.equal(delivered.length, 2);
  assert.equal(finalsAfterCancel.length, 2, 'interrupted turn must not emit a duplicate or stray final reply');
  const cancelledSnap = localProcess.snapshot({ messageId: localMsg3.id, projectId: f.projectId, leadId: null });
  assert.equal(cancelledSnap.ended, true);
  assert.equal(cancelledSnap.final_reply_present, false);
  assert.equal(cancelledSnap.events.at(-1)?.event.kind, 'interrupted');

  // Verify Turn 4 after interrupt resumes the same topic cleanly via `thread/resume` without replaying `CANCEL_ME`
  // or misattributing events across messages.
  const localMsg4 = f.ledger.receiveMessage({ channel: 'console', externalId: 'codex-local-4', actor: 'user', text: 'POST_CANCEL_RESUME', projectId: f.projectId });
  localHost.kick();
  assert.equal((await waitProcessed(localMsg4.id)).state, 'processed');
  assert.equal(f.ledger.getMessage(localMsg3.id).state, 'unverified', 'cancelled message must stay unverified and never replay');
  const finalsAfterResume = f.ledger.listMessages({ projectId: f.projectId, limit: 40 }).filter((m) => m.direction === 'out' && Boolean(m.final));
  assert.equal(finalsAfterResume.length, 3);
  assert.equal(finalsAfterResume.at(-1)?.text, '取消后同话题续接成功');
  const resumeSnap = localProcess.snapshot({ messageId: localMsg4.id, projectId: f.projectId, leadId: null });
  assert.equal(resumeSnap.ended, true);
  assert.equal(resumeSnap.final_reply_present, true);
  assert.ok(!resumeSnap.events.some((e) => (e.event.kind === 'tool.start' || e.event.kind === 'tool.end') && e.event.id === 'cmd_cancel'), 'cancelled turn events must not leak into next turn');
  const rpcLog = readFileSync(rpcLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(rpcLog.some((e) => e.method === 'turn/interrupt' && e.threadId === 'codex-thread-1'), 'bridge must forward turn/interrupt');
  assert.ok(rpcLog.some((e) => e.method === 'thread/resume' && e.threadId === 'codex-thread-1'), 'post-cancel turn must resume original thread');
  assert.equal(rpcLog.filter((e) => e.method === 'turn/start' && String(e.prompt ?? '').includes('CANCEL_ME')).length, 1, 'cancelled input must never be replayed');

  // Stop local session host cleanly before starting the isolated Remote Lead phase.
  await stopLocal();

  // 3) Remote Lead via real node/lead-turn.ts -> service/router-codex.ts -> synthetic app-server over loopback
  // Uses a dedicated project so it has its own clean context and proves cross-project isolation.
  const remoteProjectId = f.ledger.createProject({ name: 'codex-remote-proj', loginMode: 'all' }, USER);
  const nodes = createNodes({ ...NODES_TUNED, ledger: f.ledger, pollHoldMs: () => 5_000, commandTimeoutMs: () => 10_000, joinTtlMs: () => 60_000, gapSlackMs: () => 5_000, log: () => {} });
  const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: (id) => nodes.connected(id) });
  const remoteLeadTurns = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    pollIntervalMs: 60,
    commandTimeoutMs: 10_000,
    log: () => {},
  });
  const remotePublished: { event: string; data: Record<string, unknown> }[] = [];
  const remoteProcess = createLeadProcessStore({
    publish: (event, data) => remotePublished.push({ event, data: data as unknown as Record<string, unknown> }),
    remoteOutputReader: remoteLeadTurns.readTurnOutput,
  });
  const app = await consoleApp(t, { f, nodes, leadTurnAuth, remoteLeadTurns, leadProcess: remoteProcess });
  const nodeToken = 'd'.repeat(64);
  f.ledger.joinMachine({
    id: 'node-codex',
    host: 'node-codex.local',
    nodeId: 'node-id-codex',
    tokenHash: createHash('sha256').update(nodeToken, 'utf8').digest('hex'),
    platform: process.platform,
    source: null,
    ephemeral: false,
  }, USER);
  const client = createClient({
    origin: app.url,
    dataDir: join(f.dir, 'node-codex-data'),
    token: nodeToken,
    facts: { node_id: 'node-id-codex', name: 'node-codex', platform: process.platform, hostname: 'node-codex.local' },
    procs: IDLE_PROCS,
    lookupEnv: async () => ({ env: leadTestEnv(binDir), exclude: [] }),
    log: () => {},
  });
  const abort = new AbortController();
  const loop = client.run(abort.signal);
  let clientStopped = false;
  stopClient = async () => {
    if (clientStopped) return;
    clientStopped = true;
    abort.abort();
    await loop.catch(() => {});
  };
  const readyDeadline = Date.now() + 5_000;
  while (!nodes.connected('node-codex') && Date.now() < readyDeadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(nodes.connected('node-codex'), true);

  const machine = f.ledger.getMachine('node-codex')!;
  f.ledger.setProjectPlacement(remoteProjectId, { placement_mode: 'machine', placement_machines: [machine.uid] }, USER);
  const remoteMsg = f.ledger.receiveMessage({ channel: 'console', externalId: 'codex-remote-1', actor: 'console', text: 'CODEX_NATIVE_PARITY', projectId: remoteProjectId });
  const seg = f.ledger.ensureSegment(remoteProjectId);
  const ctx = f.ledger.openContext({ projectId: remoteProjectId, segmentId: seg.id, marker: 'm-codex-remote', launch: {}, knowledge: [] });
  const remoteScope = { messageId: remoteMsg.id, projectId: remoteProjectId, leadId: null, segmentId: seg.id };
  remoteProcess.beginTurn(remoteScope, { machineId: machine.id });
  const remoteOutcome = await remoteLeadTurns.runner.runTurn({
    projectId: remoteProjectId,
    leadId: null,
    machineId: machine.id,
    machineUid: machine.uid,
    localAccess: 'readonly',
    context: ctx,
    message: f.ledger.getMessage(remoteMsg.id),
    attached: [],
    prompt: 'system',
    material: null,
    knowledgeCatalog: '',
    inputText: 'CODEX_NATIVE_PARITY',
    spec: { claude: ['codex'], executor: 'codex', tier: { kind: 'content', text: '' } },
    turnTimeoutMs: 15_000,
    onDraft: () => {},
    onProcessEvents: (batch) => {
      remoteProcess.recordRemoteBatch(remoteScope, batch.turnId, batch.machineId, batch.events, {
        ...(batch.firstSeq !== undefined ? { firstSeq: batch.firstSeq } : {}),
        ...(batch.dropped ? { dropped: batch.dropped } : {}),
        ...(batch.flush ? { flush: true } : {}),
      });
    },
  });
  assert.equal(remoteOutcome.ok, true);
  assert.equal(remoteOutcome.finalText, 'Codex 单一终稿 F');
  remoteProcess.markEnded(remoteMsg.id, { finalReplyPresent: true });

  const remoteRes = await app.get(`/api/messages/${remoteMsg.id}/process`);
  const remoteSnap = await remoteRes.json() as LeadProcessSnapshot;
  assert.equal(remoteRes.status, 200, JSON.stringify(remoteSnap));
  assert.match(JSON.stringify(remoteSnap.events), /公开进度/);
  assert.doesNotMatch(JSON.stringify(remoteSnap.events), /单一终稿|Codex |CODEX_HIDDEN/);
  assert.deepEqual(
    remoteSnap.events.filter((e) => e.event.kind === 'tool.start').map((e) => {
      const ev = e.event as Extract<typeof e.event, { kind: 'tool.start' }>;
      return [ev.id, ev.category, ev.name, ev.title];
    }),
    localToolStarts.map((e) => {
      const ev = e.event as Extract<typeof e.event, { kind: 'tool.start' }>;
      return [ev.id, ev.category, ev.name, ev.title];
    }),
  );
  const remoteRead = await (await app.get(`/api/messages/${remoteMsg.id}/process?call=cmd_read`)).json() as LeadProcessResultRead;
  assert.equal(remoteRead.available, true);
  assert.equal(remoteRead.output?.text, CODEX_READ_OUTPUT);
  const remoteFail = await (await app.get(`/api/messages/${remoteMsg.id}/process?call=cmd_fail`)).json() as LeadProcessResultRead;
  assert.equal(remoteFail.available, true);
  assert.doesNotMatch(remoteFail.output?.text ?? '', new RegExp(CODEX_FAIL_SECRET));
  assert.match(remoteFail.output?.text ?? '', /\[REDACTED\]/);
  const remoteSse = JSON.stringify(remotePublished.filter((p) => p.event === 'router_step'));
  assert.doesNotMatch(remoteSse, /CODEX_HIDDEN_REASONING_NEVER_LEAK/);
  assert.doesNotMatch(remoteSse, new RegExp(CODEX_READ_OUTPUT));
  assert.doesNotMatch(remoteSse, new RegExp(CODEX_FAIL_SECRET));
  // Cross-project isolation: remoteProjectId turn cannot be read under f.projectId!
  assert.equal(remoteProcess.snapshot({ messageId: remoteMsg.id, projectId: f.projectId, leadId: null }).available, false);
  await stopClient();
});

test('Remote Lead contiguous cursor: fills [1,3]+[2,3] in order, marks mid-stream eviction, adapts to non-zero first_seq, settles node-first, and validates public event fields', async (t) => {
  const f = fixture(t);
  const published: { event: string; data: Record<string, unknown> }[] = [];
  const store = createLeadProcessStore({
    publish: (event, data) => published.push({ event, data: data as unknown as Record<string, unknown> }),
  });

  // (a) Direct store test: Batch 1 delivers [1, 3], Batch 2 fills [2, 3] -> exact order [1, 2, 3] with zero duplicates!
  const scopeA = { messageId: 'm-gap-fill', projectId: f.projectId, leadId: null };
  store.beginTurn(scopeA, { remoteTurnId: 'rt-a', machineId: 'm-1' });
  const a1 = store.recordRemoteBatch(scopeA, 'rt-a', 'm-1', [
    { seq: 1, event: { kind: 'text', text: 'step-1' } },
    { seq: 3, event: { kind: 'text', text: 'step-3' } },
  ], { firstSeq: 1 });
  assert.deepEqual(a1.map((e) => (e.event as { text: string }).text), ['step-1'], 'must hold seq 3 until gap 2 arrives');
  const a2 = store.recordRemoteBatch(scopeA, 'rt-a', 'm-1', [
    { seq: 2, event: { kind: 'text', text: 'step-2' } },
    { seq: 3, event: { kind: 'text', text: 'step-3' } },
  ], { firstSeq: 1 });
  assert.deepEqual(a2.map((e) => (e.event as { text: string }).text), ['step-2', 'step-3'], 'must emit 2 then held 3 and ignore duplicate 3');
  const snapA = store.snapshot(scopeA);
  assert.deepEqual(snapA.events.map((e) => (e.event as { text: string }).text), ['step-1', 'step-2', 'step-3']);
  assert.equal(snapA.dropped, 0);

  // (b) Cross-batch mid-stream truncation/eviction: [0, 1, 3] then firstSeq=4 with [4] -> marks 2 dropped once, preserves 3 before 4!
  const scopeB = { messageId: 'm-evict-mid', projectId: f.projectId, leadId: null };
  store.beginTurn(scopeB, { remoteTurnId: 'rt-b', machineId: 'm-1' });
  store.recordRemoteBatch(scopeB, 'rt-b', 'm-1', [
    { seq: 0, event: { kind: 'text', text: 'e0' } },
    { seq: 1, event: { kind: 'text', text: 'e1' } },
    { seq: 3, event: { kind: 'text', text: 'e3' } },
  ], { firstSeq: 0 });
  store.recordRemoteBatch(scopeB, 'rt-b', 'm-1', [
    { seq: 4, event: { kind: 'text', text: 'e4' } },
  ], { firstSeq: 4, dropped: 4 });
  const snapB = store.snapshot(scopeB);
  assert.deepEqual(snapB.events.map((e) => (e.event as { text: string }).text), ['e0', 'e1', 'e3', 'e4']);
  assert.equal(snapB.dropped, 1, 'only missing seq 2 must be counted as dropped, never double-counted as 4');

  // (c) Strict remote public event field validation & redaction on store + broadcast
  const scopeSec = { messageId: 'm-sec-valid', projectId: f.projectId, leadId: null };
  store.beginTurn(scopeSec, { remoteTurnId: 'rt-sec', machineId: 'm-1' });
  store.recordRemoteBatch(scopeSec, 'rt-sec', 'm-1', [
    { seq: 0, event: { kind: 'thinking', text: 'HIDDEN_REMOTE_THOUGHT' } as any },
    { seq: 1, event: { kind: 'tool.end', id: 'call_sec', isError: false, output: { text: 'LEAKED_BODY' }, extraSecret: 'BAD_EXTRA', reason: 'Bearer sk-remote-secret-1234567890' } as any, has_output: true, output_bytes: 11 },
    { seq: 2, event: { kind: 'unknown_kind', payload: 'evil' } as any },
    { seq: 3, event: { kind: 'text', text: 'ok Bearer sk-remote-secret-1234567890', leakedField: 'STRIP_ME' } as any },
  ], { firstSeq: 0 });
  const snapSec = store.snapshot(scopeSec);
  assert.deepEqual(snapSec.events.map((e) => e.event.kind), ['tool.end', 'text']);
  const secWire = JSON.stringify({ snap: snapSec, sse: published.filter((p) => p.data.message_id === 'm-sec-valid') });
  assert.doesNotMatch(secWire, /HIDDEN_REMOTE_THOUGHT|LEAKED_BODY|BAD_EXTRA|STRIP_ME|sk-remote-secret-1234567890/);
  assert.match(secWire, /\[REDACTED\]/);

  // (d) End-to-end createRemoteLeadTurns poll cursor tests:
  //   (d1) [1,3] -> asks event_after=1 -> [2,3] -> asks event_after=3 -> mid-stream eviction -> completes cleanly
  //   (d2) Non-zero first_seq=5 & node-first completed with gap [5,7] -> 1 bounded catch-up poll at event_after=5 -> fills 6 or flushes without loop
  const machineToken = 'e'.repeat(64);
  f.ledger.joinMachine({
    id: 'mock-cursor-node',
    host: 'mock.local',
    nodeId: 'mock-node-uid',
    tokenHash: createHash('sha256').update(machineToken, 'utf8').digest('hex'),
    platform: process.platform,
    source: null,
    ephemeral: false,
  }, USER);
  const machine = f.ledger.getMachine('mock-cursor-node')!;

  async function runScriptedPolls(
    externalId: string,
    responses: (req: { turn_id: string; event_after?: number }, pollIndex: number) => NodeLeadTurnStatusResult,
  ) {
    const requestedAfter: (number | undefined)[] = [];
    let pollIdx = 0;
    const fakeNodes = {
      connected: () => true,
      supportsLeadTurns: () => true,
      reportedCapabilities: () => ({ controller_turns: true }),
      reportedExecutors: () => ({ executors: [{ executor: 'claude', version: '2.1.332' }] }),
      reportedIsolation: () => null,
      send: async (_machineId: string, cmd: Record<string, any>) => {
        if (cmd.kind === 'lead_turn_start') return { started: true, turn_id: cmd.turn_id, pid: 1234 };
        if (cmd.kind === 'lead_turn_status') {
          requestedAfter.push(cmd.event_after);
          return responses({ turn_id: cmd.turn_id, event_after: cmd.event_after }, pollIdx++);
        }
        return { stopped: true, state: 'interrupted' };
      },
    } as any;
    const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: () => true });
    const remote = createRemoteLeadTurns({
      ledger: f.ledger,
      nodes: fakeNodes,
      leadTurnAuth,
      toolNamesFor: () => [],
      pollIntervalMs: 50,
      commandTimeoutMs: 5_000,
      log: () => {},
    });
    const msg = f.ledger.receiveMessage({ channel: 'console', externalId, actor: 'console', text: externalId, projectId: f.projectId });
    const seg = f.ledger.ensureSegment(f.projectId);
    const ctx = f.ledger.currentContext(f.projectId) ?? f.ledger.openContext({ projectId: f.projectId, segmentId: seg.id, marker: `m-${externalId}`, launch: {}, knowledge: [] });
    const scope = { messageId: msg.id, projectId: f.projectId, leadId: null, segmentId: seg.id };
    const localStore = createLeadProcessStore();
    localStore.beginTurn(scope, { machineId: machine.id });
    const outcome = await remote.runner.runTurn({
      projectId: f.projectId,
      leadId: null,
      machineId: machine.id,
      machineUid: machine.uid,
      localAccess: 'readonly',
      context: ctx,
      message: f.ledger.getMessage(msg.id),
      attached: [],
      prompt: 'sys',
      material: null,
      knowledgeCatalog: '',
      inputText: externalId,
      spec: { claude: ['claude'], executor: 'claude', tier: claudeTier('tier.json') },
      turnTimeoutMs: 10_000,
      onDraft: () => {},
      onProcessEvents: (batch) => {
        localStore.recordRemoteBatch(scope, batch.turnId, batch.machineId, batch.events, {
          ...(batch.firstSeq !== undefined ? { firstSeq: batch.firstSeq } : {}),
          ...(batch.dropped ? { dropped: batch.dropped } : {}),
          ...(batch.flush ? { flush: true } : {}),
        });
      },
    });
    localStore.markEnded(msg.id, { finalReplyPresent: Boolean(outcome.replied) });
    return { requestedAfter, outcome, snap: localStore.snapshot(scope) };
  }

  // (d1) [1,3] -> asks event_after=1 -> [2,3] -> asks event_after=3 -> mid-stream eviction first_seq=6, events=[6] -> completes
  const d1 = await runScriptedPolls('cursor-d1', (req, idx) => {
    if (idx === 0) return { turn_id: req.turn_id, state: 'running', events_first_seq: 1, events: [{ seq: 1, event: { kind: 'text', text: 's1' } }, { seq: 3, event: { kind: 'text', text: 's3' } }] };
    if (idx === 1) return { turn_id: req.turn_id, state: 'running', events_first_seq: 1, events: [{ seq: 2, event: { kind: 'text', text: 's2' } }, { seq: 3, event: { kind: 'text', text: 's3' } }] };
    if (idx === 2) return { turn_id: req.turn_id, state: 'running', events_first_seq: 6, events_dropped: 5, events: [{ seq: 6, event: { kind: 'text', text: 's6' } }] };
    return { turn_id: req.turn_id, state: 'completed', final_text: 'done-d1', events_first_seq: 6, events_dropped: 5, events: [{ seq: 7, event: { kind: 'text', text: 's7' } }] };
  });
  assert.equal(d1.outcome.ok, true);
  assert.deepEqual(d1.requestedAfter, [undefined, 1, 3, 6], 'poll cursor must stay contiguous at 1 until 2 arrives, then 3, then 6');
  assert.deepEqual(d1.snap.events.map((e) => (e.event as { text: string }).text), ['s1', 's2', 's3', 's6', 's7']);
  assert.equal(d1.snap.dropped, 2, 'seqs 4 and 5 evicted mid-stream must be recorded as dropped=2');

  // (d2) Node-first settled on Poll 1 with non-zero first_seq=5, dropped=5, gap [5,7] -> 1 catch-up poll at event_after=5 fills 6!
  const d2 = await runScriptedPolls('cursor-d2-recover', (req, idx) => {
    if (idx === 0) return { turn_id: req.turn_id, state: 'completed', final_text: 'done-d2', events_first_seq: 5, events_dropped: 5, events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }] };
    return { turn_id: req.turn_id, state: 'completed', final_text: 'done-d2', events_first_seq: 5, events_dropped: 5, events: [{ seq: 6, event: { kind: 'text', text: 's6' } }, { seq: 7, event: { kind: 'text', text: 's7' } }] };
  });
  assert.equal(d2.outcome.ok, true);
  assert.deepEqual(d2.requestedAfter, [undefined, 5]);
  assert.deepEqual(d2.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's6', 's7']);
  assert.equal(d2.snap.dropped, 5);

  // (d3) Node-first settled with permanently missing seq 6 -> max 1 bounded retry (no infinite loop!), marks 6 dropped, flushes 7!
  const d3 = await runScriptedPolls('cursor-d3-unrecoverable', (req) => ({
    turn_id: req.turn_id,
    state: 'completed',
    final_text: 'done-d3',
    events_first_seq: 5,
    events_dropped: 5,
    events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }],
  }));
  assert.equal(d3.outcome.ok, true);
  assert.deepEqual(d3.requestedAfter, [undefined, 5], 'must stop after 1 bounded retry without looping');
  assert.deepEqual(d3.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(d3.snap.dropped, 6, '5 pre-attach + 1 unrecoverable missing seq 6');
});

test('Remote Lead terminal lock: first verified completed/failed/interrupted survives catch-up failures, stale replies, new gaps, budget exhaustion, and preserves cancel/auth cleanup', async (t) => {
  let stopHost = async () => {};
  t.after(() => stopHost());
  const f = fixture(t);
  const machineToken = 'c'.repeat(64);
  f.ledger.joinMachine({
    id: 'mock-terminal-node',
    host: 'mock-term.local',
    nodeId: 'mock-term-uid',
    tokenHash: createHash('sha256').update(machineToken, 'utf8').digest('hex'),
    platform: process.platform,
    source: null,
    ephemeral: false,
  }, USER);
  const machine = f.ledger.getMachine('mock-terminal-node')!;

  interface ScriptedOpts {
    connected?: () => boolean;
    turnTimeoutMs?: number;
    disconnectGraceMs?: number;
    recordRouterCallId?: string;
    onPollSend?: (pollIdx: number, ctx: {
      stopTurn: () => Promise<void>;
      authActiveCount: () => number;
    }) => void | Promise<void>;
  }

  async function runTerminalScript(
    externalId: string,
    responses: (req: { turn_id: string; event_after?: number; timeoutMs: number }, pollIndex: number) => NodeLeadTurnStatusResult | Promise<NodeLeadTurnStatusResult>,
    opts: ScriptedOpts = {},
  ) {
    const requestedAfter: (number | undefined)[] = [];
    const pollTimeouts: number[] = [];
    const sentKinds: string[] = [];
    const statusUnknownCalls: boolean[] = [];
    const draftCalls: string[] = [];
    const authActiveAtPoll: number[] = [];
    let pollIdx = 0;
    const leadTurnAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: () => opts.connected?.() ?? true });
    let remoteRef!: ReturnType<typeof createRemoteLeadTurns>;
    const fakeNodes = {
      connected: () => opts.connected?.() ?? true,
      supportsLeadTurns: () => true,
      reportedCapabilities: () => ({ controller_turns: true }),
      reportedExecutors: () => ({ executors: [{ executor: 'claude', version: '2.1.332' }] }),
      reportedIsolation: () => null,
      send: async (_machineId: string, cmd: Record<string, any>, timeoutMs: number) => {
        sentKinds.push(String(cmd.kind));
        if (cmd.kind === 'lead_turn_start') return { started: true, turn_id: cmd.turn_id, pid: 2222 };
        if (cmd.kind === 'lead_turn_status') {
          const idx = pollIdx++;
          requestedAfter.push(cmd.event_after);
          pollTimeouts.push(timeoutMs);
          authActiveAtPoll.push(leadTurnAuth.activeCount());
          await opts.onPollSend?.(idx, {
            stopTurn: () => remoteRef.stopTurn(f.projectId, null),
            authActiveCount: () => leadTurnAuth.activeCount(),
          });
          return await responses({ turn_id: cmd.turn_id, event_after: cmd.event_after, timeoutMs }, idx);
        }
        if (cmd.kind === 'lead_turn_stop') return { stopped: true, state: 'interrupted', exit_observed: true, exit_code: 143 };
        return {};
      },
    } as any;
    remoteRef = createRemoteLeadTurns({
      ledger: f.ledger,
      nodes: fakeNodes,
      leadTurnAuth,
      toolNamesFor: () => [],
      pollIntervalMs: 50,
      commandTimeoutMs: 5_000,
      disconnectGraceMs: () => opts.disconnectGraceMs ?? 250,
      log: () => {},
    });
    const msg = f.ledger.receiveMessage({ channel: 'console', externalId, actor: 'console', text: externalId, projectId: f.projectId });
    const seg = f.ledger.ensureSegment(f.projectId);
    const ctx = f.ledger.currentContext(f.projectId) ?? f.ledger.openContext({ projectId: f.projectId, segmentId: seg.id, marker: `m-${externalId}`, launch: {}, knowledge: [] });
    if (opts.recordRouterCallId) {
      f.ledger.startRouterCall({
        id: opts.recordRouterCallId,
        projectId: f.projectId,
        messageId: msg.id,
        messageIds: [msg.id],
        contextId: ctx.id,
        name: 'list_tasks',
        request: '{}',
      });
      f.ledger.finishRouterCall(opts.recordRouterCallId, 'returned', '[]');
    }
    const scope = { messageId: msg.id, projectId: f.projectId, leadId: null, segmentId: seg.id };
    const localStore = createLeadProcessStore();
    localStore.beginTurn(scope, { machineId: machine.id });
    const outcome = await remoteRef.runner.runTurn({
      projectId: f.projectId,
      leadId: null,
      machineId: machine.id,
      machineUid: machine.uid,
      localAccess: 'readonly',
      context: ctx,
      message: f.ledger.getMessage(msg.id),
      attached: [],
      prompt: 'sys',
      material: null,
      knowledgeCatalog: '',
      inputText: externalId,
      spec: { claude: ['claude'], executor: 'claude', tier: claudeTier('tier.json') },
      turnTimeoutMs: opts.turnTimeoutMs ?? 4_000,
      onDraft: (d) => draftCalls.push(d),
      onStatusUnknown: (u) => statusUnknownCalls.push(u),
      onProcessEvents: (batch) => {
        localStore.recordRemoteBatch(scope, batch.turnId, batch.machineId, batch.events, {
          ...(batch.firstSeq !== undefined ? { firstSeq: batch.firstSeq } : {}),
          ...(batch.dropped ? { dropped: batch.dropped } : {}),
          ...(batch.flush ? { flush: true } : {}),
        });
      },
    });
    localStore.markEnded(msg.id, { finalReplyPresent: Boolean(outcome.replied), interrupted: Boolean(outcome.interrupted) });
    const receiptConfirmed = opts.recordRouterCallId
      ? Boolean(f.ledger.routerCall(f.projectId, opts.recordRouterCallId)?.receipt_confirmed)
      : undefined;
    return {
      outcome,
      snap: localStore.snapshot(scope),
      requestedAfter,
      pollTimeouts,
      sentKinds,
      statusUnknownCalls,
      draftCalls,
      authActiveAtPoll,
      authActiveAfter: leadTurnAuth.activeCount(),
      receiptConfirmed,
    };
  }

  const lockedUsage = [{ inputTokens: 12, outputTokens: 8, cacheReadTokens: 2, cacheWriteTokens: 0, model: 'claude-test' }];
  const completedWithGap = (turnId: string, extras: Partial<NodeLeadTurnStatusResult> = {}): NodeLeadTurnStatusResult => ({
    turn_id: turnId,
    state: 'completed',
    final_text: 'UNIQUE_FINAL_F',
    session_ref: 'sess-locked-1',
    resumed: true,
    init_seen: true,
    exit_code: 0,
    context_tokens: 4321,
    executor_version: '2.1.332',
    usage: lockedUsage,
    events_first_seq: 5,
    events_dropped: 5,
    events: [
      { seq: 5, event: { kind: 'text', text: 's5' } },
      { seq: 7, event: { kind: 'text', text: 's7' } },
    ],
    ...extras,
  });

  // (1) Catch-up returns missing: must keep first completed F, resume metadata, receipt, usage, flush [5,7], zero stop/unknown, revoke auth BEFORE catch-up.
  const lockedReceiptId = 'R'.repeat(26);
  const t1 = await runTerminalScript('term-1-missing', (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id, { confirmed_receipts: [lockedReceiptId] });
    return { turn_id: req.turn_id, state: 'missing' };
  }, { recordRouterCallId: lockedReceiptId });
  assert.equal(t1.outcome.ok, true, 'must preserve first completed even if catch-up returns missing');
  assert.equal(t1.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.equal(t1.outcome.sessionRef, 'sess-locked-1');
  assert.equal(t1.outcome.resumed, true);
  assert.equal(t1.outcome.contextTokens, 4321);
  assert.deepEqual(t1.outcome.usage, lockedUsage);
  assert.equal(t1.receiptConfirmed, true);
  assert.deepEqual(t1.requestedAfter, [undefined, 5]);
  assert.deepEqual(t1.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t1.snap.dropped, 6, '5 pre-attach + 1 unrecoverable seq 6');
  assert.equal(t1.sentKinds.filter((k) => k === 'lead_turn_start').length, 1);
  assert.equal(t1.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);
  assert.deepEqual(t1.statusUnknownCalls, []);
  assert.equal(t1.authActiveAtPoll[1], 0, 'turn auth must be revoked immediately upon terminal lock before auxiliary catch-up');
  assert.equal(t1.authActiveAfter, 0);
  assert.ok((t1.pollTimeouts[1] ?? Infinity) <= 1_500, `catch-up poll timeout must be short-bounded, got ${t1.pollTimeouts[1]}`);

  // (2) Node goes offline right after first completed: skip catch-up immediately, flush [5,7], keep F, zero stop/unknown.
  let online = true;
  const t2 = await runTerminalScript('term-2-offline', (req) => {
    online = false;
    return completedWithGap(req.turn_id);
  }, { connected: () => online });
  assert.equal(t2.outcome.ok, true);
  assert.equal(t2.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.deepEqual(t2.requestedAfter, [undefined], 'offline node must not send a catch-up poll');
  assert.deepEqual(t2.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t2.snap.dropped, 6);
  assert.equal(t2.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);
  assert.deepEqual(t2.statusUnknownCalls, []);

  // (3) Catch-up poll times out: must keep first completed F, flush [5,7], zero stop/unknown.
  const t3 = await runTerminalScript('term-3-timeout', (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id);
    throw new NodeCommandTimeout('catch-up status timeout', 'received');
  });
  assert.equal(t3.outcome.ok, true);
  assert.equal(t3.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.deepEqual(t3.requestedAfter, [undefined, 5]);
  assert.deepEqual(t3.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t3.snap.dropped, 6);
  assert.equal(t3.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);
  assert.deepEqual(t3.statusUnknownCalls, []);

  // (4) Catch-up returns events only (no final_text, conflicting draft, session_ref & spurious receipt): fills 6 while preserving first F & session_ref with zero extra side effects.
  const spuriousReceiptId = 'S'.repeat(26);
  const t4 = await runTerminalScript('term-4-events-only', (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id, { session_ref: 'sess-locked-4' });
    return {
      turn_id: req.turn_id,
      state: 'completed',
      draft: 'STALE_DRAFT_ONLY',
      session_ref: 'sess-wrong-overwrite',
      confirmed_receipts: [spuriousReceiptId],
      events_first_seq: 5,
      events_dropped: 5,
      events: [{ seq: 6, event: { kind: 'text', text: 's6' } }],
    };
  }, { recordRouterCallId: spuriousReceiptId });
  assert.equal(t4.outcome.ok, true);
  assert.equal(t4.outcome.finalText, 'UNIQUE_FINAL_F', 'must never lose first final_text when catch-up omits it');
  assert.equal(t4.outcome.sessionRef, 'sess-locked-4');
  assert.equal(t4.receiptConfirmed, false, 'auxiliary catch-up must not trigger extra receipt-confirmation side effects');
  assert.ok(!t4.draftCalls.includes('STALE_DRAFT_ONLY'), 'catch-up must not emit post-terminal drafts');
  assert.deepEqual(t4.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's6', 's7']);
  assert.equal(t4.snap.dropped, 5);
  assert.deepEqual(t4.requestedAfter, [undefined, 5]);

  // (5) Catch-up returns stale `running` state with seq 6: must NOT re-enter execution polling; fills 6 and returns first completed F.
  const t5 = await runTerminalScript('term-5-stale-running', (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id);
    return {
      turn_id: req.turn_id,
      state: 'running',
      draft: 'STALE_RUNNING_DRAFT',
      events_first_seq: 5,
      events_dropped: 5,
      events: [{ seq: 6, event: { kind: 'text', text: 's6' } }],
    };
  });
  assert.equal(t5.outcome.ok, true);
  assert.equal(t5.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.deepEqual(t5.requestedAfter, [undefined, 5], 'stale running reply must never re-enter execution polling');
  assert.ok(!t5.draftCalls.includes('STALE_RUNNING_DRAFT'));
  assert.deepEqual(t5.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's6', 's7']);
  assert.equal(t5.snap.dropped, 5);

  // (6) Catch-up fills 6 AND introduces a new gap [8, 10] (missing 9): still capped at 1 catch-up poll; flushes 10 and counts 9 dropped once.
  const t6 = await runTerminalScript('term-6-new-gap', (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id);
    return {
      turn_id: req.turn_id,
      state: 'completed',
      events_first_seq: 5,
      events_dropped: 5,
      events: [
        { seq: 6, event: { kind: 'text', text: 's6' } },
        { seq: 8, event: { kind: 'text', text: 's8' } },
        { seq: 10, event: { kind: 'text', text: 's10' } },
      ],
    };
  });
  assert.equal(t6.outcome.ok, true);
  assert.equal(t6.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.deepEqual(t6.requestedAfter, [undefined, 5], 'new gap after cursor advance must still obey max-1 auxiliary catch-up');
  assert.deepEqual(t6.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's6', 's7', 's8', 's10']);
  assert.equal(t6.snap.dropped, 6, '5 pre-attach + 1 missing seq 9');

  // (7) Zero remaining turn budget when first completed arrives: skip catch-up poll completely, mark gap dropped, keep F, zero stop.
  const t7 = await runTerminalScript('term-7-zero-budget', async (req) => {
    await new Promise((r) => setTimeout(r, 60));
    return completedWithGap(req.turn_id);
  }, { turnTimeoutMs: 40 });
  assert.equal(t7.outcome.ok, true);
  assert.equal(t7.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.deepEqual(t7.requestedAfter, [undefined], 'zero remaining budget must flush immediately without extra poll');
  assert.deepEqual(t7.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t7.snap.dropped, 6);
  assert.equal(t7.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);

  // (8a) Locked failed terminal + catch-up returning foreign turn_id: rejects foreign events, preserves failed quota metadata, zero stop.
  const t8a = await runTerminalScript('term-8a-failed-foreign', (req, idx) => {
    if (idx === 0) {
      return {
        turn_id: req.turn_id,
        state: 'failed',
        exit_code: 1,
        quota_tool_activity: false,
        error: 'quota exhausted',
        events_first_seq: 5,
        events_dropped: 5,
        events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }],
      };
    }
    return {
      turn_id: 'foreign-turn-id-must-reject',
      state: 'completed',
      final_text: 'FORGED_FINAL',
      events_first_seq: 5,
      events_dropped: 5,
      events: [{ seq: 6, event: { kind: 'text', text: 'FORGED_EVENT' } }],
    };
  });
  assert.equal(t8a.outcome.ok, false);
  assert.equal(t8a.outcome.errorKind, 'quota');
  assert.equal(t8a.outcome.toolActivity, false);
  assert.equal(t8a.outcome.exitCode, 1);
  assert.equal(t8a.outcome.error, 'quota exhausted');
  assert.deepEqual(t8a.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t8a.snap.dropped, 6);
  assert.equal(t8a.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);

  // (8b) Locked interrupted (exit_observed=true) + catch-up missing -> preserves interrupted: true, exitCode: 143, flushes [5,7].
  const t8b = await runTerminalScript('term-8b-interrupted-verified', (req, idx) => {
    if (idx === 0) {
      return {
        turn_id: req.turn_id,
        state: 'interrupted',
        exit_observed: true,
        exit_code: 143,
        error: 'cancelled by owner',
        events_first_seq: 5,
        events_dropped: 5,
        events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }],
      };
    }
    return { turn_id: req.turn_id, state: 'missing' };
  });
  assert.equal(t8b.outcome.ok, false);
  assert.equal(t8b.outcome.interrupted, true);
  assert.equal(t8b.outcome.outcomeUnknown, undefined);
  assert.equal(t8b.outcome.exitCode, 143);
  assert.deepEqual(t8b.snap.events.map((e) => (e.event as { text: string }).text).filter(Boolean), ['s5', 's7']);
  assert.equal(t8b.snap.dropped, 6);
  assert.equal(t8b.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);

  // (8c) Locked interrupted (exit_observed omitted) + catch-up missing -> preserves outcomeUnknown: true without re-polling or stopping.
  const t8c = await runTerminalScript('term-8c-interrupted-unobserved', (req, idx) => {
    if (idx === 0) {
      return {
        turn_id: req.turn_id,
        state: 'interrupted',
        events_first_seq: 5,
        events_dropped: 5,
        events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }],
      };
    }
    return { turn_id: req.turn_id, state: 'missing' };
  });
  assert.equal(t8c.outcome.ok, false);
  assert.equal(t8c.outcome.outcomeUnknown, true);
  assert.equal(t8c.outcome.interrupted, undefined);
  assert.equal(t8c.snap.dropped, 6);
  assert.equal(t8c.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0);

  // (9a) Pre-terminal cancel semantics stay intact: stopTurn during running sends lead_turn_stop, flushes gap, returns interrupted: true, revokes auth.
  const t9a = await runTerminalScript('term-9a-cancel-running', (req, idx) => {
    if (idx === 0) {
      return {
        turn_id: req.turn_id,
        state: 'running',
        events_first_seq: 5,
        events_dropped: 5,
        events: [{ seq: 5, event: { kind: 'text', text: 's5' } }, { seq: 7, event: { kind: 'text', text: 's7' } }],
      };
    }
    return { turn_id: req.turn_id, state: 'interrupted', exit_observed: true, exit_code: 143 };
  }, {
    onPollSend: async (idx, { stopTurn }) => {
      if (idx === 1) await stopTurn();
    },
  });
  assert.equal(t9a.outcome.ok, false);
  assert.equal(t9a.outcome.interrupted, true);
  assert.equal(t9a.sentKinds.filter((k) => k === 'lead_turn_stop').length, 1);
  assert.equal(t9a.snap.dropped, 6);
  assert.equal(t9a.authActiveAfter, 0);

  // (9b) Stop requested AFTER first completed is locked (during slow catch-up): aborts wait immediately, sends ZERO lead_turn_stop, preserves F, flushes [5,7].
  const t9b = await runTerminalScript('term-9b-stop-during-catchup', async (req, idx) => {
    if (idx === 0) return completedWithGap(req.turn_id);
    await new Promise((r) => setTimeout(r, 800));
    return { turn_id: req.turn_id, state: 'missing' };
  }, {
    onPollSend: async (idx, { stopTurn }) => {
      if (idx === 1) queueMicrotask(() => { void stopTurn(); });
    },
  });
  assert.equal(t9b.outcome.ok, true);
  assert.equal(t9b.outcome.finalText, 'UNIQUE_FINAL_F');
  assert.equal(t9b.sentKinds.filter((k) => k === 'lead_turn_stop').length, 0, 'stopTurn after terminal lock must never send extra lead_turn_stop');
  assert.deepEqual(t9b.snap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(t9b.snap.dropped, 6);
  assert.equal(t9b.authActiveAfter, 0);

  // (9c) SessionHost end-to-end single-final-reply proof: Poll 0 completed (UNIQUE_FINAL_F + [5,7]), Poll 1 missing -> ledger processed with exactly 1 final F.
  const f2 = fixture(t);
  f2.ledger.joinMachine({
    id: 'mock-terminal-node-e2e',
    host: 'mock-term-e2e.local',
    nodeId: 'mock-term-e2e-uid',
    tokenHash: createHash('sha256').update('b'.repeat(64), 'utf8').digest('hex'),
    platform: process.platform,
    source: null,
    ephemeral: false,
  }, USER);
  const machine2 = f2.ledger.getMachine('mock-terminal-node-e2e')!;
  const lead = f2.ledger.createLead(f2.projectId, {
    name: '终态锁分管',
    charter: '验证远端终态锁定与单一终稿',
    placement_mode: 'machine',
    placement_machines: [machine2.id],
  }, USER);
  let e2ePoll = 0;
  const e2eCmds: string[] = [];
  const e2eNodes = {
    connected: () => true,
    supportsLeadTurns: () => true,
    reportedCapabilities: () => ({ controller_turns: true }),
    reportedExecutors: () => ({ executors: [{ executor: 'claude', version: '2.1.332' }] }),
    reportedIsolation: () => null,
    send: async (_mid: string, cmd: Record<string, any>) => {
      e2eCmds.push(String(cmd.kind));
      if (cmd.kind === 'lead_turn_start') return { started: true, turn_id: cmd.turn_id, pid: 3333 };
      if (cmd.kind === 'lead_turn_status') {
        if (e2ePoll++ === 0) return completedWithGap(cmd.turn_id, { final_text: 'HOST_SINGLE_FINAL_F' });
        return { turn_id: cmd.turn_id, state: 'missing' };
      }
      return {};
    },
  } as any;
  const e2eAuth = createLeadTurnAuth({ isWritable: () => true, isMachineConnected: () => true });
  const e2eRemote = createRemoteLeadTurns({
    ledger: f2.ledger,
    nodes: e2eNodes,
    leadTurnAuth: e2eAuth,
    toolNamesFor: () => [],
    resolveLaunch: async () => ({ claude: ['claude'], executor: 'claude', tier: claudeTier('tier.json') }),
    pollIntervalMs: 50,
    commandTimeoutMs: 5_000,
    disconnectGraceMs: () => 250,
    log: () => {},
  });
  const e2eProcess = createLeadProcessStore();
  const hostLogs: string[] = [];
  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f2.ledger,
    dataDir: join(f2.dir, 'term-host-data'),
    leadProcess: e2eProcess,
    remoteLeadTurn: {
      ...e2eRemote.runner,
      shouldHandle: () => ({ mode: 'machine', machineId: machine2.id, machineUid: machine2.uid, localAccess: 'readonly' }),
    },
    toolNames: ['list_tasks'],
    pollMs: 15,
    turnTimeoutMs: () => 5_000,
    launchWith: async () => ({ claude: ['claude'], executor: 'claude', tier: claudeTier('tier.json') }),
    log: (line) => { hostLogs.push(line); },
  });
  stopHost = () => host.stop();
  await host.start(1);
  const e2eMsg = f2.ledger.receiveMessage({ channel: 'console', externalId: 'term-e2e-1', actor: 'user', text: 'check', projectId: f2.projectId, leadId: lead.id });
  host.kick();
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const m = f2.ledger.getMessage(e2eMsg.id);
    if (m.state === 'processed' || m.state === 'unverified') break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(f2.ledger.getMessage(e2eMsg.id).state, 'processed', `logs=${hostLogs.join(' | ')}`);
  const finals = f2.ledger.listMessages({ projectId: f2.projectId, leadId: lead.id, limit: 20 }).filter((m) => m.direction === 'out' && Boolean(m.final));
  assert.equal(finals.length, 1, 'final reply F must be written exactly once');
  assert.equal(finals[0]?.text, 'HOST_SINGLE_FINAL_F');
  assert.equal(e2eCmds.filter((k) => k === 'lead_turn_start').length, 1);
  assert.equal(e2eCmds.filter((k) => k === 'lead_turn_stop').length, 0);
  assert.equal(e2eAuth.activeCount(), 0);
  const e2eSnap = e2eProcess.snapshot({ messageId: e2eMsg.id, projectId: f2.projectId, leadId: lead.id });
  assert.equal(e2eSnap.ended, true);
  assert.equal(e2eSnap.final_reply_present, true);
  assert.deepEqual(e2eSnap.events.map((e) => (e.event as { text: string }).text), ['s5', 's7']);
  assert.equal(e2eSnap.dropped, 6);
});

test('Long-turn auxiliary collection bounds: seenKeys, seenSourceSeq, nativeTools, tychoTools, evictedOutputs, and pendingRemote stay strictly bounded', () => {
  const cap = 48;
  const maxEvents = 24;
  const store = createLeadProcessStore({
    limits: {
      maxEventsPerTurn: maxEvents,
      maxTurnBytes: 16 * 1024,
      maxTurnResultsBytes: 1024,
      maxAuxEntries: cap,
    },
  });
  const scope = { messageId: 'm-long-aux', projectId: 'p-1', leadId: null };
  store.beginTurn(scope, { sourceKey: 'ctx-long' });
  for (let i = 0; i < 600; i += 1) {
    // Interleave native tool calls, Tycho MCP calls, explicit dedupe keys, distinct source keys, and remote gaps
    store.ingestLocalLine(scope, 'ctx-long', JSON.stringify({
      type: 'assistant',
      message: { content: [
        { type: 'tool_use', id: `nat_${i}`, name: 'Read', input: { file_path: `f-${i}.txt` } },
        { type: 'tool_use', id: `ty_${i}`, name: 'mcp__tycho__list_tasks', input: {} },
      ] },
    }));
    store.ingestLocalLine(scope, 'ctx-long', JSON.stringify({
      type: 'user',
      message: { content: [
        { type: 'tool_result', tool_use_id: `nat_${i}`, content: `OUTPUT_${i}_${'x'.repeat(120)}`, is_error: false },
        { type: 'tool_result', tool_use_id: `ty_${i}`, content: '[]', is_error: false },
      ] },
    }));
    store.recordNativeEvent(
      scope,
      { event: { kind: 'text', text: `k-${i}` }, source: 'native' },
      { sourceKey: `src-${i}`, sourceSeq: 1, dedupeKey: `dedupe-${i}` },
    );
  }
  // Also flood remote gap pending buffer without filling seq 0
  store.recordRemoteBatch(
    scope,
    'rt-flood',
    'm-1',
    Array.from({ length: 200 }, (_, i) => ({ seq: i + 1, event: { kind: 'text' as const, text: `gap-${i}` } })),
    { firstSeq: 0 },
  );
  const st = store.stats();
  assert.ok(st.totalEvents <= maxEvents, `events ${st.totalEvents} > ${maxEvents}`);
  assert.ok(st.totalSeenKeys <= cap, `seenKeys ${st.totalSeenKeys} > ${cap}`);
  assert.ok(st.totalSeenSources <= cap, `seenSources ${st.totalSeenSources} > ${cap}`);
  assert.ok(st.totalPendingRemote <= cap, `pendingRemote ${st.totalPendingRemote} > ${cap}`);
  assert.ok(st.totalTrackedTools <= cap * 2, `trackedTools ${st.totalTrackedTools} > ${cap * 2}`);
  assert.ok(st.totalResults <= cap, `results ${st.totalResults} > ${cap}`);
  assert.ok(st.totalResultBytes <= 1024, `resultBytes ${st.totalResultBytes} > 1024`);

  // Node turn process buffer auxiliary bounds (`evictedOutputs`, `outputs`, `nativeTools`, `tychoTools`)
  const nodeBuf = createNodeTurnProcessBuffer({
    limits: {
      maxEventsPerTurn: maxEvents,
      maxTurnBytes: 16 * 1024,
      maxTurnResultsBytes: 512,
      maxAuxEntries: cap,
    },
  });
  for (let i = 0; i < 600; i += 1) {
    nodeBuf.ingest(claudeAdapter.parse(JSON.stringify({
      type: 'assistant',
      message: { content: [
        { type: 'tool_use', id: `n_${i}`, name: 'Read', input: { file_path: `n-${i}.txt` } },
        { type: 'tool_use', id: `t_${i}`, name: 'mcp__tycho__list_tasks', input: {} },
      ] },
    })));
    nodeBuf.ingest(claudeAdapter.parse(JSON.stringify({
      type: 'user',
      message: { content: [
        { type: 'tool_result', tool_use_id: `n_${i}`, content: `NODE_OUT_${i}_${'y'.repeat(120)}`, is_error: false },
        { type: 'tool_result', tool_use_id: `t_${i}`, content: '[]', is_error: false },
      ] },
    })));
  }
  const nst = nodeBuf.stats();
  assert.ok(nst.events <= maxEvents, `node events ${nst.events} > ${maxEvents}`);
  assert.ok(nst.outputs <= cap, `node outputs ${nst.outputs} > ${cap}`);
  assert.ok(nst.outputsBytes <= 512, `node outputsBytes ${nst.outputsBytes} > 512`);
  assert.ok(nst.evictedOutputs <= cap, `node evictedOutputs ${nst.evictedOutputs} > ${cap}`);
  assert.ok(nst.trackedNativeTools <= cap, `node nativeTools ${nst.trackedNativeTools} > ${cap}`);
  assert.ok(nst.trackedTychoTools <= cap, `node tychoTools ${nst.trackedTychoTools} > ${cap}`);
});

test('Physical channel separation isolates final_draft out of process ring without string-comparison hacks while preserving process summaries', () => {
  const store = createLeadProcessStore();
  const plainScope = { messageId: 'm-plain', projectId: 'p-1', leadId: null };
  store.beginTurn(plainScope, { sourceKey: 'ctx-plain' });
  assert.equal(store.recordNativeEvent(plainScope, { event: { kind: 'text', text: '纯文本' }, source: 'native', channel: 'final_draft' }), null);
  assert.equal(store.recordNativeEvent(plainScope, { event: { kind: 'text', text: '回复' }, source: 'native', channel: 'final_draft' }), null);
  // final_draft never enters the process ring, so zero ghost process pill appears live OR settled.
  assert.equal(store.summary('m-plain', plainScope), undefined);
  store.markEnded('m-plain', { finalReplyPresent: true, finalReplyText: '纯文本回复' });
  assert.equal(store.summary('m-plain', plainScope), undefined);
  const plainSnap = store.snapshot(plainScope);
  assert.equal(plainSnap.events.length, 0);
  assert.equal(plainSnap.dropped, 0);
  assert.deepEqual(plainSnap.final_reply_ref, { authoritative: 'message', present: true });

  // Explicit process narration stays inspectable with its attempt_seq.
  const distinctScope = { messageId: 'm-distinct', projectId: 'p-1', leadId: null };
  store.beginTurn(distinctScope, { sourceKey: 'ctx-distinct' });
  store.recordNativeEvent(distinctScope, { event: { kind: 'text', text: '先核对一下。' }, source: 'native', channel: 'process' });
  store.markEnded('m-distinct', { finalReplyPresent: true, finalReplyText: '单独终稿 F' });
  assert.deepEqual(store.summary('m-distinct', distinctScope), { count: 1, tool_count: 0, available: true, attempt_seq: 1 });

  // Process diagnostic + process narration keeps its summary.
  const diagScope = { messageId: 'm-diag', projectId: 'p-1', leadId: null };
  store.beginTurn(diagScope, { sourceKey: 'ctx-diag' });
  store.recordNativeEvent(diagScope, { event: { kind: 'diagnostic', level: 'recovering', message: 'overloaded', attempt: 1, maxRetries: 2 }, source: 'native' });
  store.recordNativeEvent(diagScope, { event: { kind: 'text', text: '重试后回复' }, source: 'native' });
  store.markEnded('m-diag', { finalReplyPresent: true, finalReplyText: '重试后回复' });
  assert.deepEqual(store.summary('m-diag', diagScope), { count: 2, tool_count: 0, available: true, attempt_seq: 1 });

  // Interrupted/unreplied turn keeps its summary so partial public output remains inspectable.
  const partialScope = { messageId: 'm-partial', projectId: 'p-1', leadId: null };
  store.beginTurn(partialScope, { sourceKey: 'ctx-partial' });
  store.recordNativeEvent(partialScope, { event: { kind: 'text', text: '半截输出' }, source: 'native' });
  store.markEnded('m-partial', { finalReplyPresent: false, interrupted: true });
  assert.deepEqual(store.summary('m-partial', partialScope), { count: 2, tool_count: 0, available: true, attempt_seq: 1 });
});
