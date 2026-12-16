// Guards against Wave 2E-5 runtime policy wiring regressions:
//   1. Inbound & message `acceptEvent` idempotency (0 rate quota spent on duplicate), 409 conflict,
//      ignoring forged body `root`, merged periodic messages keeping all `accepted_event` rows,
//      honest legacy v66 backfill (unknown channel -> `external`, never `internal`), batch-wide
//      `external > owner > internal` origin, and cross-domain mid-turn steer isolation into a fresh context;
//   2. Pause epochs across global (`setPause`), project (`setProjectPaused`), lead (`setLeadPaused`),
//      and `sealRestore` + restart persistence invalidating stale tokens before `createRun`,
//      `rehostRun`, and `Runner.launch` (two-phase boundary: pre-start withdraws as `not_started`
//      without calling `host.start`, while already-sent unconfirmed retains run intent);
//   3. Dual hard circuit breaker: 60s root-chain 30 / agent+origin 120 ceiling committing open state
//      and single interrupt notification while rolling back the refused item; 10m window 5 consecutive
//      technical failures; single half-open probe bound to `(scope, generation, runId)`; non-technical
//      endings and unknown/business failures never counted as technical failures;
//   4. Host `internal` `settle_run` settling an `external` read-only Run while preserving frozen
//      `origin = external` on breaker settlement and follow-up wakeup/approval events, keeping
//      `execution-policy.ts`'s `external` read-only whitelist untouched, exposing zero model-callable
//      `settle_run` tool, and preventing double settlement/counting on `ended` replay or late/reassigned runs;
//   5. `answerApproval` / `overrideApproval` / `processDueApprovals` revision tracking, duplicate
//      consumption refusal, owner override at next revision, and owner answers never washing `external` taint;
//   6. Legacy v66 Run without `snapshot_json.policy` settling cleanly without elevated permissions;
//   7. Single-row MCP tool registration (`TOOL_DECLARATIONS`) 1:1 parity across all 57 tools for
//      `namesFor`/`list`/`call`, `effectiveAgentGrants` (`project ∩ lead`) intersection, narrowed
//      `internal` `eventConstraints`, and read-only cross-agent auth never opening `message_project`.
import './guard.ts';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ADAPTERS } from '../adapters/all.ts';
import { createLeadTurnManager } from '../node/lead-turn.ts';
import { createRunner } from '../runner/runner.ts';
import { prepareSnapshot } from '../runner/snapshot.ts';
import { Unreachable, type RemoteHost, type StartRequest, type StartedRound } from '../runner/host.ts';
import {
  PolicyError,
  authorizeAction,
  breakerScopeKey,
  type AgentHierarchy,
  type EventOrigin,
} from '../service/execution-policy.ts';
import { createLeadTurnAuth } from '../service/lead-turn-auth.ts';
import {
  agentIdFor,
  budgetKeyForScope,
  classifyRunEnd,
  parseSnapshotPolicy,
} from '../service/ledger-policy.ts';
import { openLedger } from '../service/ledger.ts';
import { createMachines } from '../service/machines.ts';
import { createRemoteLeadTurns } from '../service/remote-lead-turns.ts';
import { createSessionHost } from '../service/session-host.ts';
import { createSettings } from '../service/settings.ts';
import { DEFAULT_TRIGGER_POLICY } from '../service/triggers.ts';
import {
  CROSS_PROJECT_READ_ONLY_TOOLS,
  CROSS_PROJECT_WRITE_TOOLS,
  LEAD_ONLY_TOOLS,
  PROJECT_ROUTER_ONLY_TOOLS,
  TOOL_ACTION_KINDS,
  TOOL_DECLARATIONS,
  createTools,
} from '../service/tools.ts';
import { projectMessageReplyMetaOf } from '../shared/triggers.ts';
import {
  USER,
  accepting,
  fixture,
  memoryLogins,
  memoryMachines,
  ROUTER_TUNED,
  RUNNER_TUNED,
} from './helpers.ts';

const ROUTER = { actor: 'router' as const };
const BASE_MS = Date.parse('2026-12-08T00:00:00.000Z');
let keyCounter = 0;

function createMinimalTools(f: ReturnType<typeof fixture>) {
  return createTools({
    ledger: f.ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({ [f.login.login.id]: f.login.login }, f.ledger),
    machines: createMachines({ ledger: f.ledger }),
    accept: accepting(f.ledger),
  });
}

function makeInboundSource(f: ReturnType<typeof fixture>, projectId: string, leadRoutes?: Record<string, string>) {
  const keyId = `k-test-${++keyCounter}`;
  const src = f.ledger.createInboundSource(
    {
      name: `Webhook 外部源 ${keyCounter}`,
      kind: 'tycho-v1',
      project_ids: [projectId],
      result_reply: true,
      ...(leadRoutes ? { lead_routes: leadRoutes } : {}),
    },
    USER,
  );
  f.ledger.issueInboundKey(src.id, keyId, USER);
  return { ...src, keyId };
}

function deliverInbound(
  f: ReturnType<typeof fixture>,
  source: { id: string; keyId: string },
  projectId: string,
  eventId: string,
  data: Record<string, unknown>,
  now: Date,
  rawBody?: string,
) {
  const body = Buffer.from(rawBody ?? JSON.stringify({ eventId, ...data }), 'utf8');
  return f.ledger.receiveInbound(
    {
      sourceId: source.id,
      keyId: source.keyId,
      verdict: {
        status: 'events',
        eventIdSigned: true,
        events: [{ eventId, projectId, data }],
      },
      body,
    },
    now,
  );
}

// -----------------------------------------------------------------------------
// 1. Event acceptance, idempotency, conflict, root forgery, legacy backfill,
//    mixed-batch origin, cross-project reply taint, and cross-domain steer isolation
// -----------------------------------------------------------------------------

test('inbound & message acceptEvent: idempotency spends 0 quota, conflicts reject, forged body root is ignored, merged fires keep all events, legacy v66 backfills honestly', (t) => {
  let clockMs = BASE_MS;
  const f = fixture(t, { clock: () => clockMs });
  createSettings({ ledger: f.ledger }).set('policy.breakerRootChainLimit', 2, USER);

  // 1a. `receiveMessage`: exact duplicate returns original `{ id, state }` with zero writes; different payload throws EVENT_ID_CONFLICT.
  const first = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'req-1',
    actor: 'user',
    text: '第一条消息',
    projectId: f.projectId,
  });
  assert.equal(first.fresh, true);
  const firstAccepted = f.ledger.policy.listAcceptedByMessageId(first.id);
  assert.equal(firstAccepted.length, 1);
  assert.equal(firstAccepted[0]!.event.origin, 'owner');
  assert.equal(firstAccepted[0]!.event.rootEventId, firstAccepted[0]!.event.eventId);

  const beforeDup = f.dump();
  const dup = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'req-1',
    actor: 'user',
    text: '第一条消息',
    projectId: f.projectId,
  });
  assert.deepEqual({ ...dup }, { id: first.id, state: 'received' });
  assert.deepEqual(f.dump(), beforeDup, 'duplicate receiveMessage must perform zero DB writes');

  assert.throws(
    () => f.ledger.receiveMessage({
      channel: 'console',
      externalId: 'req-1',
      actor: 'user',
      text: '被篡改的消息',
      projectId: f.projectId,
    }),
    (err: unknown) => err instanceof PolicyError && err.code === 'EVENT_ID_CONFLICT',
  );

  // 1b. Inbound source: forged body `root` is ignored; exact duplicate spends 0 breaker quota; conflict refuses.
  const src = makeInboundSource(f, f.projectId);
  const now = new Date(clockMs);
  const forgedBody = JSON.stringify({ root: 'forged-root-id-999', payload: 'hello' });
  const in1 = deliverInbound(f, src, f.projectId, 'ev-in-1', { root: 'forged-root-id-999', msg: 'hi' }, now, forgedBody);
  assert.equal(in1?.status, 'accepted');
  const receipt1 = in1!.status === 'accepted' ? in1!.receipts[0]! : null;
  assert.equal(receipt1?.status, 'accepted');
  const msgId1 = receipt1?.status === 'accepted' ? receipt1.message_id! : '';
  const evs1 = f.ledger.policy.listAcceptedByMessageId(msgId1);
  assert.equal(evs1.length, 1);
  assert.equal(evs1[0]!.event.origin, 'external');
  assert.equal(evs1[0]!.event.rootEventId, evs1[0]!.event.eventId, 'forged body `root` must be ignored');
  assert.notEqual(evs1[0]!.event.rootEventId, 'forged-root-id-999');

  // Replaying the same inbound event 5 times must return duplicate=true and spend 0 breaker quota (limit is 2!).
  for (let i = 0; i < 5; i += 1) {
    const replay = deliverInbound(f, src, f.projectId, 'ev-in-1', { root: 'forged-root-id-999', msg: 'hi' }, now, forgedBody);
    assert.equal(replay?.status, 'accepted');
    const r = replay!.status === 'accepted' ? replay!.receipts[0]! : null;
    assert.equal(r?.status === 'accepted' && r.duplicate, true);
  }
  assert.equal(f.ledger.policy.listAcceptedByMessageId(msgId1).length, 1);

  // Different body under same `eventId` must be refused as `conflict`.
  const conflict = deliverInbound(f, src, f.projectId, 'ev-in-1', { msg: 'tampered' }, now, JSON.stringify({ msg: 'tampered' }));
  assert.equal(conflict?.status, 'refused');
  if (conflict?.status === 'refused') assert.equal(conflict.reason, 'conflict');

  // 1c. Periodic trigger merging 2 occurrences into one waiting message retains BOTH `accepted_event` rows.
  createSettings({ ledger: f.ledger }).set('policy.breakerRootChainLimit', 30, USER);
  const trigger = f.ledger.createTrigger(
    f.projectId,
    {
      name: '每五分钟巡检',
      instruction: '检查状态',
      source: 'schedule',
      schedule: { kind: 'every', every_ms: 5 * 60_000, anchor: new Date(clockMs).toISOString() },
    },
    USER,
    new Date(clockMs),
  );
  f.ledger.fireDue(new Date(clockMs + 5 * 60_000));
  f.ledger.fireDue(new Date(clockMs + 10 * 60_000));
  const fires = f.ledger.listTriggerFires({ triggerId: trigger.id, limit: 10 });
  assert.equal(fires.length, 2);
  const mergedMessageId = fires[0]!.message_id!;
  assert.equal(fires[1]!.message_id, mergedMessageId);
  const mergedEvents = f.ledger.policy.listAcceptedByMessageId(mergedMessageId);
  assert.equal(mergedEvents.length, 2, 'merged periodic message must retain every accepted_event row');

  // 1d. Legacy v66 queued message without `accepted_event` is honestly backfilled on first take;
  // unknown channel defaults to `external`, never `internal`, and spends 0 breaker quota.
  const otherProject = f.ledger.createProject({ name: '旧队列项目', loginMode: 'all' }, USER);
  f.force(
    `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id, basis)
     VALUES ('legacy-unknown-1', '2026-01-01T00:00:00Z', 'mystery_webhook', 'ext-leg-1', 'in', 'someone', '未知来源消息', 'received', '2026-01-01T00:00:00Z', ?, 'legacy')`,
    otherProject,
  );
  assert.equal(f.ledger.policy.listAcceptedByMessageId('legacy-unknown-1').length, 0);
  const takenLegacy = f.ledger.takeNextTurn(otherProject);
  assert.equal(takenLegacy?.message.id, 'legacy-unknown-1');
  const backfilled = f.ledger.policy.listAcceptedByMessageId('legacy-unknown-1');
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0]!.event.origin, 'external', 'unknown legacy channel must backfill as external, never internal');
  assert.equal(
    f.ledger.policy.peekBreakerState({ agentId: agentIdFor(otherProject), origin: 'external', budgetKey: budgetKeyForScope(otherProject) }),
    null,
    'legacy backfill must spend 0 rate-breaker quota',
  );
});

test('mixed-batch origin (external > owner > internal), cross-project external reply keeps taint, and cross-domain steer refuses and isolates into a fresh context', async (t) => {
  let hostStop: (() => Promise<void>) | undefined;
  t.after(async () => { await hostStop?.(); });

  const f = fixture(t);
  const caller = f.ledger.createProject({ name: '发起项目', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '目标项目', loginMode: 'all' }, USER);
  const src = makeInboundSource(f, caller);

  // External inbound in caller -> cross-project delivery -> target replies -> reply on `channel='internal'` MUST keep `origin='external'`.
  const inRes = deliverInbound(f, src, caller, 'ev-xp-1', { q: '查状态' }, new Date(BASE_MS));
  const inMsgId = inRes?.status === 'accepted' && inRes.receipts[0]?.status === 'accepted' ? inRes.receipts[0].message_id! : '';
  const delivery = f.ledger.messageProject(caller, target, '请只读查状态', {}, { ...ROUTER, messageId: inMsgId });
  assert.equal(delivery.origin, 'external');
  const deliveryRow = f.ledger.getMessage(delivery.message_id);
  const replyRow = f.ledger.settleProjectMessageReply(deliveryRow, { status: 'processed', replyText: '正常运行中' })!;
  assert.equal(replyRow.channel, 'internal');
  assert.equal(projectMessageReplyMetaOf(replyRow.text)?.origin, 'external');
  assert.equal(f.ledger.policy.resolveMessagePolicy(replyRow).origin, 'external');

  // An internal trusted message queued right behind an external-tainted internal reply MUST NOT be batched into the same turn.
  const trustedInternal = f.ledger.receiveMessage({
    channel: 'internal',
    externalId: 'trusted-after-ext-reply',
    actor: 'runner',
    text: '普通内部事件',
    projectId: caller,
  });
  // First take consumes `inMsgId` (external inbound) or finish it first so queue head is `replyRow`.
  f.force("UPDATE message SET state = 'processed' WHERE id = ?", inMsgId);
  const turn1 = f.ledger.takeNextTurn(caller)!;
  assert.equal(turn1.message.id, replyRow.id);
  assert.deepEqual(turn1.attached, [], 'must NOT batch trusted internal event with external-tainted reply');
  f.ledger.finishMessage(turn1.message.id, 'processed');
  const turn2 = f.ledger.takeNextTurn(caller)!;
  assert.equal(turn2.message.id, trustedInternal.id);
  assert.equal(f.ledger.policy.resolveMessagePolicy(turn2.message).origin, 'internal');
  f.ledger.finishMessage(turn2.message.id, 'processed');

  // Live SessionHost cross-domain mid-turn steer isolation:
  // Active owner turn on a steerable remote lead receives an external inbound message mid-turn.
  // The external message MUST NOT steer into the trusted turn; instead it waits and opens a fresh isolated context.
  const machine = f.ledger.getMachine('h1')!;
  const lead = f.ledger.createLead(
    f.projectId,
    {
      name: '域隔离分管',
      charter: '测试域隔离',
      placement_mode: 'machine',
      placement_machines: [machine.uid],
    },
    USER,
  );
  const leadSrc = makeInboundSource(f, f.projectId, { [f.projectId]: lead.id });

  let releaseTurn1!: () => void;
  const turn1Gate = new Promise<void>((resolve) => { releaseTurn1 = resolve; });
  let turn1StartedResolve!: () => void;
  const turn1Started = new Promise<void>((resolve) => { turn1StartedResolve = resolve; });
  let turn2DoneResolve!: () => void;
  const turn2Done = new Promise<void>((resolve) => { turn2DoneResolve = resolve; });
  const steeredTexts: string[] = [];
  const startedInputs: string[] = [];
  let turnCount = 0;

  const leadTurns = createLeadTurnManager({
    dataDir: f.dir,
    origin: 'http://127.0.0.1:8799',
    lookupEnv: async () => process.env,
    customRunner: async (cmd, _secrets, _signal, hooks) => {
      turnCount += 1;
      startedInputs.push(cmd.input_text);
      hooks.onSteerReady?.((text) => {
        steeredTexts.push(text);
        return true;
      });
      if (turnCount === 1) {
        turn1StartedResolve();
        await turn1Gate;
        return { ok: true, final_text: 'trusted-done', session_ref: 'sess-trusted-1' };
      }
      turn2DoneResolve();
      return { ok: true, final_text: 'external-done', session_ref: 'sess-external-2' };
    },
  });

  const leadTurnAuth = createLeadTurnAuth();
  const fakeNodes = {
    connected: (id: string) => id === machine.id,
    supportsLeadTurns: (id: string) => id === machine.id,
    reportedCapabilities: () => ({ phased_reply: 1 }),
    send: async (_machineId: string, command: any) => {
      if (command.kind === 'lead_turn_start') {
        const cred = remote.credentialForTurn(command.turn_id, machine.id)!;
        return leadTurns.start(command, cred);
      }
      if (command.kind === 'lead_turn_status') return leadTurns.status(command.turn_id);
      if (command.kind === 'lead_turn_stop') return leadTurns.stop(command.turn_id);
      if (command.kind === 'lead_turn_steer') return leadTurns.steer(command.turn_id, command.text);
      throw new Error(`unexpected command: ${command.kind}`);
    },
  } as any;

  const remote = createRemoteLeadTurns({
    ledger: f.ledger,
    nodes: fakeNodes,
    leadTurnAuth,
    toolNamesFor: () => ['list_tasks'],
    resolveLaunch: async () => ({ claude: ['codex'], executor: 'codex', executorVersion: '0.118.0' }),
    pollIntervalMs: 50,
  });

  // Mark earlier cross-project test messages processed so SessionHost only drives the remote lead under test.
  f.force("UPDATE message SET state = 'processed' WHERE state = 'received'");

  const host = createSessionHost({
    ...ROUTER_TUNED,
    ledger: f.ledger,
    dataDir: f.dir,
    launchWith: async () => ({ claude: ['codex'], executor: 'codex', executorVersion: '0.118.0' }),
    toolNames: ['list_tasks'],
    remoteLeadTurn: remote.runner,
    pollMs: 30,
    turnTimeoutMs: () => 30_000,
  });
  hostStop = () => host.stop();
  await host.start(1);

  const ownerMsg = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'lead-owner-1',
    actor: 'user',
    text: '主人首轮指令',
    projectId: f.projectId,
    leadId: lead.id,
  });
  host.kick();
  await turn1Started;

  // Same-domain arrival (owner) SHOULD steer into the active trusted turn.
  const ownerSteer = f.ledger.receiveMessage({
    channel: 'console',
    externalId: 'lead-owner-2',
    actor: 'user',
    text: '同域主人插话',
    projectId: f.projectId,
    leadId: lead.id,
  });
  host.kick();
  for (let i = 0; i < 40 && steeredTexts.length === 0; i += 1) await sleep(25);
  assert.equal(steeredTexts.length, 1, 'same-domain owner arrival should steer into active trusted turn');
  assert.match(steeredTexts[0]!, /同域主人插话/);

  // Cross-domain arrival (external inbound) MUST NOT steer into the active trusted turn.
  const extInbound = deliverInbound(f, leadSrc, f.projectId, 'ev-lead-ext-1', { alert: '外部告警' }, new Date(BASE_MS + 1000));
  const extMsgId = extInbound?.status === 'accepted' && extInbound.receipts[0]?.status === 'accepted' ? extInbound.receipts[0].message_id! : '';
  host.kick();
  await sleep(150);
  assert.equal(steeredTexts.length, 1, 'cross-domain external arrival MUST NOT steer into trusted turn');
  assert.equal(f.ledger.getMessage(extMsgId).state, 'received', 'external arrival stays queued until trusted turn ends');

  // Release turn 1 -> SessionHost must close the trusted context on privilege domain switch and open a fresh context for turn 2!
  releaseTurn1();
  await turn2Done;
  for (let i = 0; i < 40 && f.ledger.getMessage(extMsgId).state !== 'processed'; i += 1) await sleep(25);

  assert.equal(f.ledger.getMessage(ownerMsg.id).state, 'processed');
  assert.equal(f.ledger.getMessage(ownerSteer.id).state, 'processed');
  assert.equal(f.ledger.getMessage(extMsgId).state, 'processed');
  const contexts = f.ledger.listContexts(f.projectId).filter((c) => c.lead_id === lead.id);
  assert.equal(contexts.length, 2, 'privilege domain switch must rotate into a fresh isolated context');
  assert.equal(contexts[0]!.state, 'closed');
  assert.match(contexts[0]!.closed_reason ?? '', /权限域切换/);
  assert.equal(JSON.parse(contexts[0]!.launch_json ?? '{}').privilege_domain, 'trusted');
  assert.equal(JSON.parse(contexts[1]!.launch_json ?? '{}').privilege_domain, 'external');
});

// -----------------------------------------------------------------------------
// 2. Pause epochs across global / project / lead / sealRestore / restart & Runner two-phase barrier
// -----------------------------------------------------------------------------

test('pause epochs advance monotonically across global, project, lead, sealRestore, and restart; stale tokens fail before createRun, rehostRun, and Runner.launch (pre-start vs already-sent)', async (t) => {
  const f = fixture(t);
  const lead = f.ledger.createLead(f.projectId, { name: '暂停测试分管', charter: '测暂停代次' }, USER);

  // Monotonic pause epochs across all 3 layers (repeated identical toggles do not advance).
  const t0 = f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id);
  f.ledger.setPause(true, USER);
  const t1 = f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id);
  assert.notEqual(t1, t0);
  f.ledger.setPause(true, USER); // idempotent no-op
  assert.equal(f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id), t1);
  f.ledger.setPause(false, USER);

  const beforeProj = f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id);
  const pPaused = f.ledger.setProjectPaused(f.projectId, true, USER);
  assert.equal(pPaused.pause_epoch, 1);
  assert.notEqual(f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id), beforeProj);
  f.ledger.setProjectPaused(f.projectId, false, USER);
  assert.equal(f.ledger.getProject(f.projectId).pause_epoch, 2);

  const beforeLead = f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id);
  const lPaused = f.ledger.setLeadPaused(lead.id, true, USER);
  assert.equal(lPaused.pause_epoch, 1);
  assert.ok(lPaused.paused_at !== null);
  assert.equal(f.ledger.scopePaused(f.projectId, lead.id), true);
  assert.notEqual(f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id), beforeLead);

  // Paused lead blocks queuedTasks and createRun, while resuming restores both.
  const leadTask = f.ledger.createTask({ projectId: f.projectId, leadId: lead.id, title: '分管任务', goal: '目标', acceptance: '验收' }, USER);
  f.ledger.queueTask(leadTask.id, USER);
  assert.equal(f.ledger.queuedTasks().some((row) => row.id === leadTask.id), false);
  assert.throws(
    () => f.ledger.createRun(leadTask.id, { ...f.login, expectedRevision: leadTask.revision }, USER),
    /分管负责人已暂停/,
  );
  f.ledger.setLeadPaused(lead.id, false, USER);
  assert.equal(f.ledger.getLead(lead.id).pause_epoch, 2);

  // Persist across close + reopen, and verify stale token fails after restart!
  const tokenBeforeRestart = f.ledger.policy.pauseEpochTokenFor(f.projectId, lead.id);
  f.ledger.setLeadPaused(lead.id, true, USER);
  f.ledger.setLeadPaused(lead.id, false, USER);
  const dbPath = f.path;
  f.ledger.close();
  const reopened = openLedger(dbPath, { copyBeforeUpgrade: false });
  try {
    assert.equal(reopened.getLead(lead.id).pause_epoch, 4);
  assert.throws(
    () => reopened.createRun(
      leadTask.id,
      {
        ...f.login,
        expectedRevision: leadTask.revision,
        expectedPauseEpoch: tokenBeforeRestart,
      },
      USER,
    ),
    (err: unknown) => err instanceof PolicyError && err.code === 'STALE_PAUSE_EPOCH',
  );

  // `rehostRun` refuses after pause epoch changes!
  const runForRehost = reopened.createRun(
    leadTask.id,
    {
      ...f.login,
      expectedRevision: leadTask.revision,
    },
    USER,
  );
  reopened.setProjectPaused(f.projectId, true, USER);
  reopened.setProjectPaused(f.projectId, false, USER);
  assert.throws(
    () => reopened.rehostRun(runForRehost.id, f.login.machine),
    (err: unknown) => err instanceof PolicyError && err.code === 'STALE_PAUSE_EPOCH',
  );
  reopened.settleRun(runForRehost.id, null, null, { kind: 'lost', lost: { basis: 'not_started' } });

  // Runner two-phase barrier:
  // (a) Pause arrives during `host.place()` BEFORE `host.start()`: Runner settles `not_started` and NEVER calls `host.start()`.
  let startCalls = 0;
  let pauseDuringPlace = true;
  let startEnteredResolve!: () => void;
  const startEntered = new Promise<void>((resolve) => { startEnteredResolve = resolve; });
  let finishStartReject!: (err: Error) => void;
  const startPromise = new Promise<StartedRound>((_resolve, reject) => { finishStartReject = reject; });

  const stubHost: RemoteHost = {
    place: async () => {
      if (pauseDuringPlace) {
        reopened.setProjectPaused(f.projectId, true, USER);
      }
      return [];
    },
    start: async (_req: StartRequest) => {
      startCalls += 1;
      startEnteredResolve();
      return startPromise;
    },
    stop: async () => {},
    state: async () => ({ started: false, launcher_alive: false, pid_alive: false, marked: false, exit: null }),
    list: async () => [],
    readRange: async () => ({ bytes: Buffer.alloc(0), size: 0, mtime: 0 }),
    artifacts: async () => [],
    dropRun: async () => {},
    connected: () => true,
  };

  const runner = createRunner({
    ...RUNNER_TUNED,
    ledger: reopened,
    adapters: ADAPTERS,
    logins: memoryLogins({ [f.login.login.id]: f.login.login }, reopened),
    machines: memoryMachines({ [f.login.machine.id]: f.login.machine }),
    connect: () => stubHost,
  });

  const snapPreStart = prepareSnapshot(leadTask, f.login.login, ADAPTERS, { timeoutMs: 60_000 });
  const runPreStart = reopened.createRun(
    leadTask.id,
    {
      ...f.login,
      snapshot: snapPreStart,
      expectedRevision: leadTask.revision,
    },
    USER,
  );
  await runner.launch(runPreStart);
  assert.equal(startCalls, 0, 'pre-start pause epoch change must withdraw without ever calling host.start');
  assert.equal(reopened.getRun(runPreStart.id).state, 'ended');
  assert.equal(reopened.getRun(runPreStart.id).exit_kind, 'lost');

  // (b) Already-sent unconfirmed: `host.start()` already sent, THEN pause arrives while start is in flight -> Run intent is retained (NOT withdrawn as not_started)!
  reopened.setProjectPaused(f.projectId, false, USER);
  pauseDuringPlace = false;
  const inFlightTask = reopened.createTask({ projectId: f.projectId, leadId: lead.id, title: '在途启动任务', goal: '目标', acceptance: '验收' }, USER);
  reopened.queueTask(inFlightTask.id, USER);
  const snapInFlight = prepareSnapshot(inFlightTask, f.login.login, ADAPTERS, { timeoutMs: 60_000 });
  const runInFlight = reopened.createRun(
    inFlightTask.id,
    {
      ...f.login,
      snapshot: snapInFlight,
      expectedRevision: inFlightTask.revision,
    },
    USER,
  );
  const launching = runner.launch(runInFlight);
  await startEntered;
  assert.equal(startCalls, 1);
  reopened.setProjectPaused(f.projectId, true, USER);
  finishStartReject(new Unreachable('start reply lost after send'));
  await launching;
  assert.equal(reopened.getRun(runInFlight.id).state, 'launching', 'already-sent unconfirmed run must retain its intent for verify/settle');
  reopened.settleRun(runInFlight.id, 0, { status: 'done', summary: '完成', artifacts: [] });

  // `sealRestore` forces global pause AND advances `pause.epoch` so pre-restore tokens fail.
  const preRestoreToken = reopened.policy.pauseEpochTokenFor(f.projectId, lead.id);
  const preEpoch = reopened.policy.globalPauseState().pauseEpoch;
  reopened.sealRestore('backup-test.db');
  assert.equal(reopened.policy.globalPauseState().paused, true);
  assert.equal(reopened.policy.globalPauseState().pauseEpoch, preEpoch + 1);
  assert.throws(
    () => reopened.policy.verifyCurrentPauseEpoch(preRestoreToken, f.projectId, lead.id),
    (err: unknown) => err instanceof PolicyError && err.code === 'STALE_PAUSE_EPOCH',
  );
  } finally {
    reopened.close();
  }
});

// -----------------------------------------------------------------------------
// 3. Dual hard circuit breaker: rate (30/120) + technical failures (5 in 10m) +
//    single half-open probe bound to (scope, generation, runId) + non-technical exclusions
// -----------------------------------------------------------------------------

test('dual hard circuit breaker: 60s rate ceiling commits open + single interrupt while refusing item; 10m 5 technical failures open circuit; single half-open probe bound to (scope, generation, runId); non-technical endings never count', (t) => {
  let clockMs = BASE_MS;
  const f = fixture(t, {
    clock: () => clockMs,
    triggerPolicy: () => ({ ...DEFAULT_TRIGGER_POLICY, perTriggerPerMinute: 500, perMinute: 500, queueMax: 500 }),
  });

  // 3a. Root-chain rate ceiling (30 in 60s) via `messageProject`:
  // 29 deliveries succeed; the 30th reaches ceiling -> throws BREAKER_OPEN, commits NO 30th message,
  // commits `breaker_scope` open + `breaker.open` change + exactly ONE `breaker_open` notification!
  const caller = f.ledger.createProject({ name: '速率发起方', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '速率接收方', loginMode: 'all' }, USER);
  const rootMsg = f.ledger.receiveMessage({ channel: 'console', externalId: 'rate-root-1', actor: 'user', text: '根消息', projectId: caller });
  for (let i = 0; i < 29; i += 1) {
    f.ledger.messageProject(caller, target, `同步 #${i + 1}`, {}, { ...ROUTER, messageId: rootMsg.id });
  }
  const beforeTripCount = f.ledger.listMessages({ projectId: target, limit: 200 }).length;
  assert.equal(beforeTripCount, 29);

  assert.throws(
    () => f.ledger.messageProject(caller, target, '第 30 条触顶', {}, { ...ROUTER, messageId: rootMsg.id }),
    (err: unknown) => err instanceof PolicyError && err.code === 'BREAKER_OPEN',
  );
  // 30th message was NOT committed, while breaker open state + single interrupt notification WERE committed!
  assert.equal(f.ledger.listMessages({ projectId: target, limit: 200 }).length, 29);
  const targetScope = { agentId: agentIdFor(target), origin: 'owner' as EventOrigin, budgetKey: budgetKeyForScope(target) };
  const targetBreaker = f.ledger.policy.breakerStateOf(targetScope, () => clockMs)!;
  assert.equal(targetBreaker.state, 'open');
  assert.equal(targetBreaker.generation, 1);
  const breakerNotifsAfter1 = f.peek<{ id: string }>("SELECT id FROM outbox WHERE kind = 'breaker_open'");
  const breakerChangesAfter1 = f.peek<{ seq: number }>("SELECT seq FROM change WHERE action = 'breaker.open'");
  assert.equal(breakerNotifsAfter1.length, 1, 'first open generation emits exactly one interrupt');
  assert.equal(breakerChangesAfter1.length, 1);

  // Subsequent refused calls in the same open generation emit ZERO additional notifications.
  assert.throws(
    () => f.ledger.messageProject(caller, target, '第 31 条熔断中', {}, { ...ROUTER, messageId: rootMsg.id }),
    (err: unknown) => err instanceof PolicyError && err.code === 'BREAKER_OPEN',
  );
  assert.equal(f.peek("SELECT id FROM outbox WHERE kind = 'breaker_open'").length, 1);

  // 3b. Agent+origin wider rate ceiling (120 in 60s across distinct roots):
  // Test with an inbound source delivering 120 distinct events to a fresh project.
  const wideProject = f.ledger.createProject({ name: '宽速率项目', loginMode: 'all' }, USER);
  const wideSrc = makeInboundSource(f, wideProject);
  for (let i = 0; i < 119; i += 1) {
    const res = deliverInbound(f, wideSrc, wideProject, `wide-${i}`, { i }, new Date(clockMs));
    assert.equal(res?.status, 'accepted', `event ${i} should be accepted`);
  }
  const hit120 = deliverInbound(f, wideSrc, wideProject, 'wide-119', { i: 119 }, new Date(clockMs));
  assert.equal(hit120?.status, 'refused');
  if (hit120?.status === 'refused') assert.equal(hit120.reason, 'breaker_open');
  // Sibling scope (owner on wideProject) remains unaffected!
  const wideOwnerMsg = f.ledger.receiveMessage({ channel: 'console', externalId: 'wide-owner', actor: 'user', text: '主人不受外部熔断影响', projectId: wideProject });
  assert.equal(wideOwnerMsg.state, 'received');

  // 3c. Technical failure breaker (10m window, 5 consecutive technical failures -> open -> cooldown -> single half-open probe bound to (scope, generation, runId)):
  const failProj = f.ledger.createProject({ name: '技术失败熔断项目', loginMode: 'all' }, USER);
  const makeRun = (taskId: string) => f.ledger.createRun(
    taskId,
    { ...f.login, expectedRevision: f.task(taskId).revision },
    USER,
  );
  const failTask = f.ledger.createTask({ projectId: failProj, title: '熔断演练任务', goal: '目标', acceptance: '验收' }, USER);
  f.ledger.queueTask(failTask.id, USER);

  // Non-technical endings MUST NEVER count toward the 5-failure ceiling:
  // (1) interrupted / owner_cancel
  let r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 130, null, { kind: 'interrupted' });
  f.ledger.resumeTask(failTask.id, USER);
  // (2) waiting_person
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 0, { status: 'waiting', ask: [{ question: '要继续吗？' }] });
  const appId = f.ledger.listApprovals(failTask.id)[0]!.id;
  f.ledger.answerApproval(appId, ['继续'], 'user', 'console');
  // (3) waiting_timer / long_run_heartbeat
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 0, { status: 'waiting', later: { at: new Date(clockMs + 1000).toISOString(), about: '等构建' } });
  clockMs += 2000;
  assert.deepEqual(f.ledger.fireDueWakes(new Date(clockMs)), [failTask.id]);
  // (4) quota_rest
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 1, null, { kind: 'quota', quota: { message: '429 limit' } });
  f.ledger.endRest(f.login.login.id, USER);
  // (5) network_recovery_retry
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 1, null, { kind: 'network', reason: 'ECONNRESET' });
  f.ledger.endRest(f.login.login.id, USER);
  f.ledger.resumeTask(failTask.id, USER);
  // (6) business receipt failure (`exitCode === 0, status: 'failed'`) — not a technical crash!
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, 0, { status: 'failed', summary: '单测断言未通过' });
  f.ledger.resumeTask(failTask.id, USER);
  // (7) lost not_started — operational cancellation, not crash!
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, null, null, { kind: 'lost', lost: { basis: 'not_started' } });
  // (8) lost seen — expected machine/network loss governed by `run.maxLostContinuations`, not crash!
  r = makeRun(failTask.id);
  f.ledger.settleRun(r.id, null, null, { kind: 'lost', lost: { basis: 'seen' } });

  const failScope = { agentId: agentIdFor(failProj), origin: 'owner' as EventOrigin, budgetKey: budgetKeyForScope(failProj) };
  const snapAfterNonTech = f.ledger.policy.breakerStateOf(failScope, () => clockMs);
  assert.equal(snapAfterNonTech?.state, 'closed');
  assert.equal(snapAfterNonTech?.failureCount, 0, 'non-technical endings must count 0 technical failures');

  // Verify `classifyRunEnd` directly on ambiguous/unknown reason never guesses technical_failure.
  assert.equal(
    classifyRunEnd({ exitCode: 0, exitKind: 'failed', outcomeState: 'held', stopIntent: false, startupNetworkFailure: false, opts: { reason: '未知业务错误' } }).kind,
    'non_technical_end',
  );

  // Now produce 5 consecutive settled technical failures (`exitCode = 1`, crash) within 10 minutes!
  for (let i = 0; i < 5; i += 1) {
    clockMs += 10_000;
    const crashRun = makeRun(failTask.id);
    f.ledger.settleRun(crashRun.id, 1, null, { reason: `executor exited with code 1 (#${i + 1})` });
    if (i < 4) {
      assert.equal(f.ledger.policy.breakerStateOf(failScope, () => clockMs)?.state, 'closed');
      f.ledger.resumeTask(failTask.id, USER);
    }
  }
  const openedSnap = f.ledger.policy.breakerStateOf(failScope, () => clockMs)!;
  assert.equal(openedSnap.state, 'open');
  assert.equal(openedSnap.generation, 1);

  f.ledger.resumeTask(failTask.id, USER);
  assert.throws(
    () => makeRun(failTask.id),
    (err: unknown) => err instanceof PolicyError && err.code === 'BREAKER_OPEN',
  );

  // Advance clock past first cooldown rung (5 minutes) -> half_open grants EXACTLY ONE probe lease!
  clockMs += 5 * 60_000 + 1;
  const probeRun = makeRun(failTask.id);
  const probeMeta = parseSnapshotPolicy(probeRun.snapshot_json)!;
  assert.ok(probeMeta.probe_lease_id !== null, 'half-open admission must freeze probe_lease_id');
  assert.equal(probeMeta.probe_run_id, probeRun.id);
  assert.equal(probeMeta.breaker_generation, 1);

  // A second concurrent task in the same scope MUST be refused with BREAKER_HALF_OPEN_BUSY!
  const secondTask = f.ledger.createTask({ projectId: failProj, title: '并行任务', goal: '目标', acceptance: '验收' }, USER);
  f.ledger.queueTask(secondTask.id, USER);
  assert.throws(
    () => makeRun(secondTask.id),
    (err: unknown) => err instanceof PolicyError && err.code === 'BREAKER_HALF_OPEN_BUSY',
  );

  // A mismatched `runId` carrying the same lease cannot resolve the active probe!
  const mismatchDecision = f.ledger.policy.settleEffect({
    scope: failScope,
    end: { kind: 'reliable_success' },
    runId: 'wrong-run-id',
    probeLeaseId: probeMeta.probe_lease_id,
    expectedGeneration: probeMeta.breaker_generation,
    probeRunId: probeMeta.probe_run_id,
  }, () => clockMs);
  assert.equal(mismatchDecision.state, 'half_open', 'mismatched runId must NOT close half-open probe');

  // Settling the bound probe Run with reliable_success closes the circuit cleanly!
  f.ledger.settleRun(probeRun.id, 0, { status: 'done', summary: '探针恢复成功', artifacts: [] });
  assert.equal(f.ledger.policy.breakerStateOf(failScope, () => clockMs)?.state, 'closed');
  const afterClose = makeRun(secondTask.id);
  assert.equal(afterClose.state, 'launching');
});

// -----------------------------------------------------------------------------
// 4. Host `internal` `settle_run` for `external` Run + untouched whitelist +
//    no double settlement/counting on `ended` replay & late/reassigned settlement
// -----------------------------------------------------------------------------

test('Host settles external read-only Run via internal settle_run, keeps execution-policy external whitelist untouched, preserves external origin on follow-ups, and ignores replay/late double-counting', (t) => {
  let clockMs = BASE_MS;
  const f = fixture(t, { clock: () => clockMs });
  const tools = createMinimalTools(f);

  // 4a. `execution-policy.ts` external whitelist is untouched AND there is zero model-callable `settle_run` tool.
  const hierarchy: AgentHierarchy = {
    [agentIdFor(f.projectId)]: { parentAgentId: null, pausedAt: null, pauseEpoch: 0, grants: ['read_query', 'settle_run'] },
  };
  const extSettleAuth = authorizeAction({
    agentId: agentIdFor(f.projectId),
    origin: 'external',
    action: 'settle_run',
    hierarchy,
    globalPause: { paused: false, pauseEpoch: 0 },
    grants: ['read_query', 'settle_run'],
  });
  assert.equal(extSettleAuth.allowed, false);
  assert.equal(extSettleAuth.code, 'EXTERNAL_READ_ONLY');
  assert.equal(tools.names.includes('settle_run'), false);

  // 4b. Create an external-origin task (from inbound webhook) and start a Run.
  const src = makeInboundSource(f, f.projectId);
  const inRes = deliverInbound(f, src, f.projectId, 'ev-ext-run-1', { issue: '查问题' }, new Date(clockMs));
  const inMsgId = inRes?.status === 'accepted' && inRes.receipts[0]?.status === 'accepted' ? inRes.receipts[0].message_id! : '';
  const extTask = f.ledger.createTask(
    { projectId: f.projectId, title: '外部触发排查', goal: '只读排查', acceptance: '输出结论' },
    { ...ROUTER, messageId: inMsgId },
  );
  f.ledger.queueTask(extTask.id, USER);
  const extRun = f.ledger.createRun(
    extTask.id,
    { ...f.login, expectedRevision: extTask.revision },
    USER,
  );
  const frozenMeta = parseSnapshotPolicy(extRun.snapshot_json)!;
  assert.equal(frozenMeta.origin, 'external');
  assert.equal(frozenMeta.agent_id, agentIdFor(f.projectId));

  // Even while the project is PAUSED, Host `internal` `settleRun` MUST succeed!
  f.ledger.setProjectPaused(f.projectId, true, USER);
  const settled = f.ledger.settleRun(extRun.id, 1, null, { reason: 'worker crash' });
  assert.equal(settled.late, false);
  f.ledger.setProjectPaused(f.projectId, false, USER);

  // Frozen `external` breaker scope recorded the 1 technical failure; `internal` scope recorded 0!
  const extScope = { agentId: agentIdFor(f.projectId), origin: 'external' as EventOrigin, budgetKey: budgetKeyForScope(f.projectId) };
  const intScope = { agentId: agentIdFor(f.projectId), origin: 'internal' as EventOrigin, budgetKey: budgetKeyForScope(f.projectId) };
  assert.equal(f.ledger.policy.breakerStateOf(extScope, () => clockMs)?.failureCount, 1);
  assert.equal(f.ledger.policy.breakerStateOf(intScope, () => clockMs), null);

  // Follow-up settlement wakeup message preserves `origin = external`!
  const wakeup = f.ledger.listMessages({ projectId: f.projectId, limit: 50 }).find((m) => m.external_id === `run:${extRun.id}`)!;
  assert.ok(wakeup);
  assert.equal(f.ledger.policy.resolveMessagePolicy(wakeup).origin, 'external');

  // Replaying `settleRun` on an already-ended Run MUST NOT double-count technical failures!
  const replay = f.ledger.settleRun(extRun.id, 1, null, { reason: 'duplicate crash replay' });
  assert.equal(replay.late, true);
  assert.equal(f.ledger.policy.breakerStateOf(extScope, () => clockMs)?.failureCount, 1);

  // Late/stale revision settlement (`task.revision` moved while run was active) MUST NOT count as a fresh breaker failure!
  f.ledger.resumeTask(extTask.id, USER);
  const staleRun = f.ledger.createRun(
    extTask.id,
    { ...f.login, expectedRevision: f.task(extTask.id).revision },
    USER,
  );
  f.force('UPDATE task SET revision = revision + 1 WHERE id = ?', extTask.id);
  const lateRes = f.ledger.settleRun(staleRun.id, 1, null, { reason: 'late crash after revision bump' });
  assert.equal(lateRes.late, true);
  assert.equal(f.ledger.policy.breakerStateOf(extScope, () => clockMs)?.failureCount, 1, 'late revision settlement must not increment breaker failures');
});

// -----------------------------------------------------------------------------
// 5. `answerApproval` / `overrideApproval` / `processDueApprovals`:
//    revision validation, single consumption, owner override, and un-washable external taint
// -----------------------------------------------------------------------------

test('answerApproval, overrideApproval, and processDueApprovals enforce revisions and never let owner answers wash external taint', (t) => {
  const f = fixture(t);
  const src = makeInboundSource(f, f.projectId);
  const inRes = deliverInbound(f, src, f.projectId, 'ev-app-ext-1', { ask: '需要确认' }, new Date(BASE_MS));
  const inMsgId = inRes?.status === 'accepted' && inRes.receipts[0]?.status === 'accepted' ? inRes.receipts[0].message_id! : '';
  const extEventId = f.ledger.policy.listAcceptedByMessageId(inMsgId)[0]!.event.eventId;

  // 5a. Project-level blocking decision opened under an external turn.
  const decision = f.ledger.openProjectDecision(
    f.projectId,
    {
      title: '外部请求需要拍板',
      mode: 'blocking',
      questions: [{ question: '是否允许回读？', options: ['允许', '拒绝'], recommend: 0 }],
    },
    { ...ROUTER, messageId: inMsgId },
  );
  const proj0 = f.ledger.policy.readQuestionProjection(decision.id)!;
  assert.equal(proj0.record.threadOrigin, 'external');
  assert.equal(proj0.originEventId, extEventId);

  // Stale revision rejected!
  assert.throws(
    () => f.ledger.answerApproval(decision.id, ['允许'], 'user', 'console', undefined, { expectedRevision: 99 }),
    (err: unknown) => err instanceof PolicyError && err.code === 'INVALID_INPUT',
  );

  // Valid revision 1 consumed once.
  const ans1 = f.ledger.answerApproval(decision.id, ['允许'], 'user', 'console', undefined, { expectedRevision: 1 });
  assert.equal(ans1.status, 'accepted');

  // Re-consuming revision 1 rejected with ANSWER_ALREADY_CONSUMED!
  assert.throws(
    () => f.ledger.answerApproval(decision.id, ['拒绝'], 'user', 'console', undefined, { expectedRevision: 1 }),
    (err: unknown) => err instanceof PolicyError && err.code === 'ANSWER_ALREADY_CONSUMED',
  );

  // Wakeup message from owner's answer MUST preserve `origin = external` (owner cannot wash taint!).
  const ansMsg = f.ledger.listMessages({ projectId: f.projectId, limit: 50 }).find((m) => m.external_id === `approval_answer:${decision.id}`)!;
  assert.ok(ansMsg);
  assert.equal(f.ledger.policy.resolveMessagePolicy(ansMsg).origin, 'external', 'owner answer must NOT wash external taint');

  // Owner override advances `answer_revision` (1 -> 2), preserves `prior_answers_json`, AND keeps `origin = external`!
  const overridden = f.ledger.overrideApproval(decision.id, ['拒绝'], 'user', 'console');
  assert.equal(overridden.answer_revision, 2);
  assert.equal(overridden.prior_answers_json, JSON.stringify(['允许']));
  assert.equal(overridden.answers_json, JSON.stringify(['拒绝']));
  const overrideMsg = f.ledger.listMessages({ projectId: f.projectId, limit: 50 }).find((m) => m.external_id.startsWith(`approval_override:${decision.id}:`))!;
  assert.ok(overrideMsg);
  assert.equal(f.ledger.policy.resolveMessagePolicy(overrideMsg).origin, 'external', 'owner override must NOT wash external taint');

  // 5b. Timeout auto-proceed (`default_timeout`) preserves `origin = external`!
  const timedDecision = f.ledger.openProjectDecision(
    f.projectId,
    {
      title: '外部超时决策',
      mode: 'default_timeout',
      questions: [{ question: '默认走哪个？', options: ['甲', '乙'], recommend: 0 }],
      autoProceedAfterMinutes: 5,
    },
    { ...ROUTER, messageId: inMsgId },
  );
  const proceeded = f.ledger.processDueApprovals(new Date(Date.now() + 10 * 60_000));
  assert.ok(proceeded.includes(timedDecision.id));
  const autoMsg = f.ledger.listMessages({ projectId: f.projectId, limit: 50 }).find((m) => m.external_id === `approval_auto:${timedDecision.id}`)!;
  assert.ok(autoMsg);
  assert.equal(f.ledger.policy.resolveMessagePolicy(autoMsg).origin, 'external');

  // 5c. Worker question on external task answered by Router (`actor='router', via='router'`) keeps `external` taint on next Run!
  const extTask = f.ledger.createTask({ projectId: f.projectId, title: '外部问答任务', goal: '目标', acceptance: '验收' }, { ...ROUTER, messageId: inMsgId });
  f.ledger.queueTask(extTask.id, USER);
  const run1 = f.ledger.createRun(
    extTask.id,
    { ...f.login, expectedRevision: extTask.revision },
    USER,
  );
  f.ledger.settleRun(run1.id, 0, { status: 'waiting', ask: [{ question: '用哪个接口？' }] });
  const taskApp = f.ledger.listApprovals(extTask.id)[0]!;
  assert.equal(f.ledger.policy.readQuestionProjection(taskApp.id)?.record.threadOrigin, 'external');
  const routerAns = f.ledger.answerApproval(taskApp.id, ['只读接口'], 'router', 'router');
  assert.equal(routerAns.status, 'accepted');
  const run2 = f.ledger.createRun(
    extTask.id,
    { ...f.login, expectedRevision: f.task(extTask.id).revision },
    USER,
  );
  assert.equal(parseSnapshotPolicy(run2.snapshot_json)?.origin, 'external');
});

// -----------------------------------------------------------------------------
// 6. Legacy v66 Run without `snapshot_json.policy` settles cleanly without elevating permissions
// -----------------------------------------------------------------------------

test('legacy v66 Run without snapshot_json.policy settles cleanly without inventing breaker rows or elevating permissions', (t) => {
  const f = fixture(t);
  const task = f.queuedTask();
  const run = f.ledger.createRun(
    task.id,
    { ...f.login, expectedRevision: task.revision },
    USER,
  );
  // Strip `policy` from `snapshot_json` to simulate a pre-v67 in-flight Run, and clear breaker_scope.
  const stripped = JSON.parse(run.snapshot_json) as Record<string, unknown>;
  delete stripped.policy;
  f.force('UPDATE run SET snapshot_json = ? WHERE id = ?', JSON.stringify(stripped), run.id);
  f.force('DELETE FROM breaker_scope');
  assert.equal(parseSnapshotPolicy(f.run(run.id).snapshot_json), null);

  const settled = f.ledger.settleRun(run.id, 0, { status: 'done', summary: '旧轮次完成', artifacts: [] });
  assert.equal(settled.late, false);
  assert.equal(f.task(task.id).state, 'ready');
  assert.equal(f.peek('SELECT * FROM breaker_scope').length, 0, 'legacy run must not fabricate breaker_scope rows');
  const wakeup = f.ledger.listMessages({ projectId: f.projectId, limit: 50 }).find((m) => m.external_id === `run:${run.id}`)!;
  assert.equal(f.ledger.policy.resolveMessagePolicy(wakeup).origin, 'internal', 'legacy run wakeup must stay internal, never elevated to owner');
});

// -----------------------------------------------------------------------------
// 7. Single-row MCP tool registration (`TOOL_DECLARATIONS`) full-set audit
// -----------------------------------------------------------------------------

test('MCP single-row TOOL_DECLARATIONS drives namesFor/list/call consistently across all 59 tools, project∩lead grants, narrowed internal constraints, and external read-only gates', async (t) => {
  const f = fixture(t);
  const tools = createMinimalTools(f);

  // Exact 59-tool parity across every derived set.
  assert.equal(tools.names.length, 59);
  assert.deepEqual(Object.keys(TOOL_DECLARATIONS).toSorted(), tools.names.toSorted());
  assert.deepEqual(Object.keys(TOOL_ACTION_KINDS).toSorted(), tools.names.toSorted());
  assert.deepEqual([...CROSS_PROJECT_READ_ONLY_TOOLS, ...CROSS_PROJECT_WRITE_TOOLS].toSorted(), tools.names.toSorted());
  assert.equal(CROSS_PROJECT_READ_ONLY_TOOLS.size, 25);
  assert.equal(CROSS_PROJECT_WRITE_TOOLS.size, 34);
  assert.equal(PROJECT_ROUTER_ONLY_TOOLS.size, 4);
  assert.equal(LEAD_ONLY_TOOLS.size, 1);
  assert.equal(TOOL_ACTION_KINDS.message_project, 'delegate_write');
  assert.equal(CROSS_PROJECT_READ_ONLY_TOOLS.has('message_project'), false);
  assert.equal(Object.hasOwn(TOOL_DECLARATIONS, 'settle_run'), false);

  // `effectiveAgentGrants` (`project ∩ lead` intersection): a lead with `grants_override: ['accept', 'integrate', 'release']`
  // on a project holding only `['accept']` MUST NOT gain `merge` or `release` through `tools.call`!
  f.ledger.setProjectGrants(f.projectId, ['accept'], USER);
  const lead = f.ledger.createLead(
    f.projectId,
    { name: '权限交集分管', charter: '测试交集', grants_override: ['accept', 'integrate', 'release'] },
    USER,
  );
  const leadTask = f.ledger.createTask({ projectId: f.projectId, leadId: lead.id, title: '交付任务', goal: '目标', acceptance: '验收' }, USER);
  f.force("UPDATE task SET state = 'done' WHERE id = ?", leadTask.id);
  assert.equal(f.ledger.policy.effectiveActionGrants(f.projectId, lead.id).includes('merge'), false);
  assert.equal(f.ledger.policy.effectiveActionGrants(f.projectId, lead.id).includes('release'), false);
  const intRefused = await tools.call('integrate_task', { task_id: leadTask.id }, ROUTER, { projectId: f.projectId, leadId: lead.id, origin: 'owner' });
  assert.equal(intRefused.isError, true);
  assert.match(intRefused.content[0]!.text, /没有授权负责人自己/);
  const relRefused = await tools.call('release_task', { task_id: leadTask.id }, ROUTER, { projectId: f.projectId, leadId: lead.id, origin: 'owner' });
  assert.equal(relRefused.isError, true);
  assert.match(relRefused.content[0]!.text, /没有授权负责人自己/);

  // Narrowed `internal` `eventConstraints` (`['read_query', 'wiki_write']`) hides & refuses `create_task` / `message_project`
  // while keeping read tools and `write_wiki`.
  const narrowedScope = { projectId: f.projectId, origin: 'internal' as const, eventConstraints: ['read_query', 'wiki_write'] as const };
  const narrowedNames = tools.namesFor(narrowedScope);
  assert.ok(narrowedNames.includes('list_tasks'));
  assert.ok(narrowedNames.includes('write_wiki'));
  assert.equal(narrowedNames.includes('create_task'), false);
  assert.equal(narrowedNames.includes('message_project'), false);
  const narrowedCall = await tools.call('create_task', { title: 'x', goal: 'y' }, ROUTER, narrowedScope);
  assert.equal(narrowedCall.isError, true);
  assert.match(narrowedCall.content[0]!.text, /冻结约束/);

  // Direct external inbound allows read queries, `ask_user`, and `reply_to_inbound_source` (`reply`),
  // while refusing `create_task`, `write_wiki`, and `message_project` (read-only cross-agent auth never opens `message_project`).
  const directExtScope = { projectId: f.projectId, origin: 'external' as const };
  const directExtNames = tools.namesFor(directExtScope);
  assert.ok(directExtNames.includes('list_tasks'));
  assert.ok(directExtNames.includes('ask_user'));
  assert.ok(!directExtNames.includes('reply_to_inbound_source'), 'no authorized inbound receipt source');
  assert.equal(directExtNames.includes('message_project'), false);
  assert.equal(directExtNames.includes('create_task'), false);
  assert.equal(directExtNames.includes('write_wiki'), false);
  // All 4 config parity tools are strictly hidden & refused in `external` turns.
  for (const cfgTool of ['list_config_actions', 'list_config_proposals', 'propose_config_change', 'request_action_card']) {
    assert.equal(directExtNames.includes(cfgTool), false, `${cfgTool} must be hidden from external`);
  }
  const directMp = await tools.call('message_project', { project: 'other', message: 'hi' }, ROUTER, directExtScope);
  assert.equal(directMp.isError, true);
  assert.match(directMp.content[0]!.text, /只读模式/);

  // Cross-project external uses both the read-only list and the source-specific permissions.
  const crossExtScope = { projectId: f.projectId, origin: 'external' as const, crossProject: { origin: 'external' as const } };
  const crossExtNames = tools.namesFor(crossExtScope);
  assert.equal(crossExtNames.includes('reply_to_inbound_source'), false);
  assert.equal(crossExtNames.includes('message_project'), false);
  const ownerHistoryTools = new Set(['list_open_requests', 'list_unverified_requests', 'read_skill']);
  const mounted = tools.namesFor({ projectId: f.projectId });
  assert.deepEqual(crossExtNames.toSorted(), mounted.filter(name => CROSS_PROJECT_READ_ONLY_TOOLS.has(name) && !ownerHistoryTools.has(name)).toSorted());
  for (const name of ownerHistoryTools) {
    assert.equal(directExtNames.includes(name), false);
    assert.equal((await tools.call(name, {}, ROUTER, directExtScope)).isError, true);
    assert.equal((await tools.call(name, {}, ROUTER, crossExtScope)).isError, true);
  }

  // Stale `pauseEpoch` passed in scope refuses gated writes while still allowing read queries.
  const capturedEpoch = f.ledger.policy.pauseEpochTokenFor(f.projectId, null);
  f.ledger.setProjectPaused(f.projectId, true, USER);
  f.ledger.setProjectPaused(f.projectId, false, USER);
  const staleWrite = await tools.call(
    'create_task',
    { title: '过期代次任务', goal: '目标' },
    ROUTER,
    { projectId: f.projectId, origin: 'owner', pauseEpoch: capturedEpoch },
  );
  assert.equal(staleWrite.isError, true);
  assert.match(staleWrite.content[0]!.text, /pause epoch|暂停/i);
  const staleRead = await tools.call(
    'list_tasks',
    {},
    ROUTER,
    { projectId: f.projectId, origin: 'owner', pauseEpoch: capturedEpoch },
  );
  assert.equal(staleRead.isError, undefined);
});
