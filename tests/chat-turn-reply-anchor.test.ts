// Guards server-side confirmed turn ownership (`turn_message_id`) and paginated `changes`
// projection against: eager-steered or opening-batch messages losing their primary turn anchor
// in `/api/messages`, `/api/projects/:id/conversation`, or SSE `message` events; rejected,
// requeued, or timed-out `unverified` steers falsely inheriting a stale or unconfirmed
// `turn_message_id`; requeued messages re-taken as primary or into a new turn keeping their
// previous `turn_message_id`; cross-segment/cross-lead/cross-project anchor bleed; paginated
// pages missing `changes[turn_message_id]` when the head message scrolled out of view; legacy
// rows lacking `message.take` failing instead of returning `null`; and full table scans on
// `change`.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hydrateMessageEvent } from '../service/http.ts';
import type { MessageRow } from '../service/messages.ts';
import { createSessionHost } from '../service/session-host.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, fixture, ROUTER_TUNED, USER } from './helpers.ts';

const json = async (response: Response): Promise<any> => response.json();

interface ProjectedMessage extends MessageRow {
  turn_message_id?: string | null;
}

test('GET /api/messages, conversation view, and hydrateMessageEvent project turn_message_id for eager steer and paginated missing anchors', async (t) => {
  const { f, get } = await consoleApp(t);
  const { ledger, projectId } = f;

  const m1 = ledger.receiveMessage({ channel: 'console', externalId: 'c1', actor: 'console', text: '第一句', projectId }).id;
  const taken = ledger.takeNextTurn(projectId);
  assert.ok(taken);
  assert.equal(taken.message.id, m1);
  const segId = taken.message.segment_id!;

  const m2 = ledger.receiveMessage({ channel: 'console', externalId: 'c2', actor: 'console', text: '热插一', projectId }).id;
  const m3 = ledger.receiveMessage({ channel: 'console', externalId: 'c3', actor: 'console', text: '热插二', projectId }).id;
  const steered = ledger.attachSteeredMessages(projectId, null, m1, segId, [m2, m3]);
  assert.deepEqual(steered.map(({ id }) => id), [m2, m3]);

  // While still processing, all three members confirm ownership under m1.
  const processingPage = await json(await get(`/api/messages?segment=${segId}&limit=10`));
  const processingMap = new Map<string, string | null>(
    (processingPage.messages as ProjectedMessage[]).map((row) => [row.id, row.turn_message_id ?? null]),
  );
  assert.equal(processingMap.get(m1), m1);
  assert.equal(processingMap.get(m2), m1);
  assert.equal(processingMap.get(m3), m1);

  // Commit 3 tasks under the primary message m1, write final reply, and settle all 3 messages.
  const t1 = ledger.createTask({ projectId, title: '任务一', goal: 'g1' }, { actor: 'router', messageId: m1 });
  const t2 = ledger.createTask({ projectId, title: '任务二', goal: 'g2' }, { actor: 'router', messageId: m1 });
  const t3 = ledger.createTask({ projectId, title: '任务三', goal: 'g3' }, { actor: 'router', messageId: m1 });
  const reply = ledger.writeOutbound({ channel: 'console', text: '三条一起答复', final: true, replyTo: m1 });
  ledger.finishMessage(m1, 'processed');
  ledger.finishMessage(m2, 'processed');
  ledger.finishMessage(m3, 'processed');

  // Full page projection.
  const full = await json(await get(`/api/messages?segment=${segId}&limit=10`));
  const byId = new Map<string, ProjectedMessage>((full.messages as ProjectedMessage[]).map((row) => [row.id, row]));
  assert.equal(byId.get(m1)?.turn_message_id, m1);
  assert.equal(byId.get(m2)?.turn_message_id, m1);
  assert.equal(byId.get(m3)?.turn_message_id, m1);
  assert.equal(Object.hasOwn(byId.get(reply.id)!, 'turn_message_id'), false);
  assert.deepEqual(
    full.changes[m1].tasks.map((task: { id: string }) => task.id).sort(),
    [t1.id, t2.id, t3.id].sort(),
  );

  // Conversation endpoint shares the same hydration.
  const conv = await json(await get(`/api/projects/${projectId}/conversation`));
  const convById = new Map<string, ProjectedMessage>((conv.messages as ProjectedMessage[]).map((row) => [row.id, row]));
  assert.equal(convById.get(m1)?.turn_message_id, m1);
  assert.equal(convById.get(m2)?.turn_message_id, m1);
  assert.equal(convById.get(m3)?.turn_message_id, m1);

  // SSE event hydration matches and stays idempotent on repeat calls.
  const hydratedM2 = hydrateMessageEvent(ledger, ledger.getMessage(m2)) as ProjectedMessage;
  assert.equal(hydratedM2.turn_message_id, m1);
  assert.strictEqual(hydrateMessageEvent(ledger, hydratedM2), hydratedM2);

  // Paginated page where m1 has slid out of the window: [m2, m3, reply].
  const paged = await json(await get(`/api/messages?segment=${segId}&limit=3`));
  assert.deepEqual((paged.messages as ProjectedMessage[]).map(({ id }) => id), [m2, m3, reply.id]);
  assert.equal(paged.messages[0].turn_message_id, m1);
  assert.equal(paged.messages[1].turn_message_id, m1);
  assert.ok(paged.changes[m1], '分页缺锚时必须附带主消息 m1 的 changes');
  assert.deepEqual(
    paged.changes[m1].tasks.map((task: { id: string }) => task.id).sort(),
    [t1.id, t2.id, t3.id].sort(),
  );
  assert.equal(paged.has_more, true);
});

test('opening coalesced batch (internal and console take rows) resolves turn_message_id to the head message', async (t) => {
  const { f, get } = await consoleApp(t);
  const { ledger, projectId } = f;

  const i1 = ledger.receiveMessage({ channel: 'internal', externalId: 'i1', actor: 'service', text: '事件一', projectId }).id;
  const i2 = ledger.receiveMessage({ channel: 'internal', externalId: 'i2', actor: 'service', text: '事件二', projectId }).id;
  const i3 = ledger.receiveMessage({ channel: 'internal', externalId: 'i3', actor: 'service', text: '事件三', projectId }).id;
  const taken = ledger.takeNextTurn(projectId);
  assert.ok(taken);
  assert.equal(taken.message.id, i1);
  assert.deepEqual(taken.attached.map(({ id }) => id), [i2, i3]);
  const segId = taken.message.segment_id!;
  ledger.finishMessage(i1, 'processed');
  ledger.finishMessage(i2, 'processed');
  ledger.finishMessage(i3, 'processed');

  // Also verify non-steered opening-batch console message.take rows resolve identically.
  const c1 = ledger.receiveMessage({ channel: 'console', externalId: 'cb1', actor: 'console', text: '批次一', projectId }).id;
  const c2 = ledger.receiveMessage({ channel: 'console', externalId: 'cb2', actor: 'console', text: '批次二', projectId }).id;
  const cTaken = ledger.takeNextTurn(projectId);
  assert.equal(cTaken?.message.id, c1);
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, segId, c2);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-console-batch', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: c2, project_id: projectId, segment_id: segId, turn_message_id: c1 }),
  );
  ledger.finishMessage(c1, 'processed');

  const body = await json(await get(`/api/messages?segment=${segId}&limit=20`));
  const byId = new Map<string, string | null>(
    (body.messages as ProjectedMessage[]).map((row) => [row.id, row.turn_message_id ?? null]),
  );
  assert.equal(byId.get(i1), i1);
  assert.equal(byId.get(i2), i1);
  assert.equal(byId.get(i3), i1);
  assert.equal(byId.get(c1), c1);
  assert.equal(byId.get(c2), c1);
});

test('rejected, requeued, re-taken (as primary or new batch member), unverified, and legacy messages obey confirmed-take semantics', async (t) => {
  const { f, get } = await consoleApp(t);
  const { ledger, projectId } = f;

  // 1. Primary m1 with:
  //    - mRejected (never taken -> stays received)
  //    - mUnknown (timed-out steer: attachSteeredMessages + finishMessage('unverified'))
  //    - mRequeuedPrimary (steered into m1, requeued, later taken as its OWN primary turn)
  //    - mRequeuedFollower (steered into m1, requeued, later steered into m5)
  const m1 = ledger.receiveMessage({ channel: 'console', externalId: 's1', actor: 'console', text: '主1', projectId }).id;
  const t1 = ledger.takeNextTurn(projectId)!;
  const segId = t1.message.segment_id!;

  const mRejected = ledger.receiveMessage({ channel: 'console', externalId: 's2', actor: 'console', text: '被拒', projectId }).id;
  const mUnknown = ledger.receiveMessage({ channel: 'console', externalId: 's3', actor: 'console', text: '超时未知', projectId }).id;
  const mRequeuedPrimary = ledger.receiveMessage({ channel: 'console', externalId: 's4', actor: 'console', text: '退队变主', projectId }).id;
  const mRequeuedFollower = ledger.receiveMessage({ channel: 'console', externalId: 's5', actor: 'console', text: '退队换轮', projectId }).id;

  // Simulate confirmed take then requeue on mRequeuedPrimary & mRequeuedFollower.
  ledger.attachSteeredMessages(projectId, null, m1, segId, [mRequeuedPrimary, mRequeuedFollower]);
  ledger.requeueMessage(mRequeuedPrimary, '续接被拒');
  ledger.requeueMessage(mRequeuedFollower, '续接被拒');

  // While back in `received`, stale message.take must NOT leak turn_message_id.
  const midMap = ledger.confirmedTurnMessageIds([
    ledger.getMessage(mRejected),
    ledger.getMessage(mRequeuedPrimary),
    ledger.getMessage(mRequeuedFollower),
  ]);
  assert.equal(midMap.get(mRejected), null);
  assert.equal(midMap.get(mRequeuedPrimary), null);
  assert.equal(midMap.get(mRequeuedFollower), null);

  // Simulate settleUnknownSteers: attachSteeredMessages + finishMessage('unverified') while m1 finishes processed.
  ledger.transaction(() => {
    ledger.attachSteeredMessages(projectId, null, m1, segId, [mUnknown]);
    ledger.finishMessage(mUnknown, 'unverified');
  });
  ledger.finishMessage(m1, 'processed');

  // Next turn takes mRejected (processed as its own turn).
  const t2 = ledger.takeNextTurn(projectId)!;
  assert.equal(t2.message.id, mRejected);
  ledger.finishMessage(mRejected, 'processed');

  // Next turn takes mRequeuedPrimary as its OWN primary (no turn_message_id in latest message.take).
  const t3 = ledger.takeNextTurn(projectId)!;
  assert.equal(t3.message.id, mRequeuedPrimary);
  ledger.finishMessage(mRequeuedPrimary, 'processed');

  // Now m5 starts a new turn and steers mRequeuedFollower into m5.
  // First mark mRequeuedFollower temporarily after m5 by creating m5 and taking via direct steer after requeue.
  const t4 = ledger.takeNextTurn(projectId)!;
  assert.equal(t4.message.id, mRequeuedFollower);
  ledger.requeueMessage(mRequeuedFollower, '再次放回');
  const m5 = ledger.receiveMessage({ channel: 'console', externalId: 's6', actor: 'console', text: '新主', projectId }).id;
  // Take mRequeuedFollower after assigning m5 to verify latest take wins when steered into m5.
  f.force(`UPDATE message SET state = 'processing', segment_id = ? WHERE id = ?`, segId, m5);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-m5-take', '2026-12-04T00:01:00Z', '2026-12-04T00:01:00Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: m5, project_id: projectId, segment_id: segId }),
  );
  ledger.attachSteeredMessages(projectId, null, m5, segId, [mRequeuedFollower]);
  ledger.finishMessage(m5, 'processed');
  ledger.finishMessage(mRequeuedFollower, 'processed');

  // Crashed turn: both head and steered message become unverified -> neither reports confirmed turn_message_id.
  const mCrash1 = ledger.receiveMessage({ channel: 'console', externalId: 'sc1', actor: 'console', text: '崩主', projectId }).id;
  const tc = ledger.takeNextTurn(projectId)!;
  assert.equal(tc.message.id, mCrash1);
  const mCrash2 = ledger.receiveMessage({ channel: 'console', externalId: 'sc2', actor: 'console', text: '崩从', projectId }).id;
  ledger.attachSteeredMessages(projectId, null, mCrash1, segId, [mCrash2]);
  ledger.markProcessingUnverified([]);

  // Legacy message without any `message.take` row in `change`.
  const mLegacy = ledger.receiveMessage({ channel: 'console', externalId: 'sl1', actor: 'console', text: '老数据', projectId }).id;
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, segId, mLegacy);

  const body = await json(await get(`/api/messages?segment=${segId}&limit=30`));
  const byId = new Map<string, string | null>(
    (body.messages as ProjectedMessage[]).map((row) => [row.id, row.turn_message_id ?? null]),
  );
  assert.equal(byId.get(m1), m1);
  assert.equal(byId.get(mUnknown), null, '超时未确认的 unverified 消息不得误归到 m1');
  assert.equal(byId.get(mRejected), mRejected);
  assert.equal(byId.get(mRequeuedPrimary), mRequeuedPrimary, '退队后作为主消息重取不得残留旧 turn_message_id');
  assert.equal(byId.get(mRequeuedFollower), m5, '退队后被新回合热插应指向新主消息 m5');
  assert.equal(byId.get(mCrash1), null);
  assert.equal(byId.get(mCrash2), null);
  assert.equal(byId.get(mLegacy), null, '缺少 message.take 的老数据应平滑回退为 null');
});

test('turn_message_id enforces segment, lead, project, and anchor-state isolation and uses change action index', (t) => {
  const f = fixture(t);
  const { ledger, projectId, peek } = f;
  const otherProject = ledger.createProject({ name: 'other' }, USER);
  const leadA = ledger.createLead(projectId, { name: '分管甲', charter: 'a' }, USER);
  const leadB = ledger.createLead(projectId, { name: '分管乙', charter: 'b' }, USER);

  // Segment 1 head
  const seg1Head = ledger.receiveMessage({ channel: 'console', externalId: 'iso-s1', actor: 'user', text: 's1', projectId }).id;
  const seg1 = ledger.takeNextTurn(projectId)!.message.segment_id!;
  ledger.finishMessage(seg1Head, 'processed');

  // Segment 2 message with corrupted take pointing to segment 1 head
  const seg2 = ledger.newTopic(projectId, USER).id;
  const seg2Msg = ledger.receiveMessage({ channel: 'console', externalId: 'iso-s2', actor: 'user', text: 's2', projectId }).id;
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, seg2, seg2Msg);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-cross-seg', '2026-12-04T00:02:00Z', '2026-12-04T00:02:00Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: seg2Msg, project_id: projectId, segment_id: seg2, turn_message_id: seg1Head }),
  );

  // Lead A head vs Lead B message with corrupted take pointing to Lead A head
  const leadAHead = ledger.receiveMessage({ channel: 'console', externalId: 'iso-la', actor: 'user', text: 'la', projectId, leadId: leadA.id }).id;
  const leadASeg = ledger.takeNextTurn(projectId, undefined, leadA.id)!.message.segment_id!;
  const leadAFollower = ledger.receiveMessage({ channel: 'console', externalId: 'iso-la2', actor: 'user', text: 'la2', projectId, leadId: leadA.id }).id;
  ledger.attachSteeredMessages(projectId, leadA.id, leadAHead, leadASeg, [leadAFollower]);
  ledger.finishMessage(leadAHead, 'processed');
  ledger.finishMessage(leadAFollower, 'processed');

  const leadBMsg = ledger.receiveMessage({ channel: 'console', externalId: 'iso-lb', actor: 'user', text: 'lb', projectId, leadId: leadB.id }).id;
  const leadBSeg = ledger.ensureSegment(projectId, leadB.id).id;
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, leadBSeg, leadBMsg);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-cross-lead', '2026-12-04T00:02:01Z', '2026-12-04T00:02:01Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: leadBMsg, project_id: projectId, segment_id: leadBSeg, lead_id: leadB.id, turn_message_id: leadAHead }),
  );

  // Other project message pointing to seg1Head
  const otherMsg = ledger.receiveMessage({ channel: 'console', externalId: 'iso-op', actor: 'user', text: 'op', projectId: otherProject }).id;
  const otherSeg = ledger.ensureSegment(otherProject).id;
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, otherSeg, otherMsg);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-cross-proj', '2026-12-04T00:02:02Z', '2026-12-04T00:02:02Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: otherMsg, project_id: otherProject, segment_id: otherSeg, turn_message_id: seg1Head }),
  );

  // Follower whose anchor is unverified must return null.
  const unvHead = ledger.receiveMessage({ channel: 'console', externalId: 'iso-uh', actor: 'user', text: 'uh', projectId }).id;
  const unvSeg = ledger.takeNextTurn(projectId)!.message.segment_id!;
  ledger.finishMessage(unvHead, 'unverified');
  const unvFollower = ledger.receiveMessage({ channel: 'console', externalId: 'iso-uf', actor: 'user', text: 'uf', projectId }).id;
  f.force(`UPDATE message SET state = 'processed', segment_id = ? WHERE id = ?`, unvSeg, unvFollower);
  f.force(
    `INSERT INTO change (id, created_at, at, actor, action, detail_json) VALUES ('ch-unv-anchor', '2026-12-04T00:02:03Z', '2026-12-04T00:02:03Z', 'session-host', 'message.take', ?)`,
    JSON.stringify({ message_id: unvFollower, project_id: projectId, segment_id: unvSeg, turn_message_id: unvHead }),
  );

  const turns = ledger.confirmedTurnMessageIds([
    ledger.getMessage(seg2Msg),
    ledger.getMessage(leadAFollower),
    ledger.getMessage(leadBMsg),
    ledger.getMessage(otherMsg),
    ledger.getMessage(unvFollower),
  ]);
  assert.equal(turns.get(seg2Msg), null);
  assert.equal(turns.get(leadAFollower), leadAHead);
  assert.equal(turns.get(leadBMsg), null);
  assert.equal(turns.get(otherMsg), null);
  assert.equal(turns.get(unvFollower), null);

  const plan = peek<{ detail: string }>(
    `EXPLAIN QUERY PLAN
     SELECT json_extract(detail_json, '$.message_id') AS msg_id, action, detail_json
     FROM change
     WHERE action IN ('message.take', 'message.requeue', 'message.assign')
       AND json_extract(detail_json, '$.message_id') IN (?)
     ORDER BY seq DESC`,
    leadAFollower,
  ).map((r) => r.detail).join(' | ');
  assert.match(plan, /perf_change_by_action_at/, `expected index scan on change, got: ${plan}`);
  assert.doesNotMatch(plan, /\bSCAN change\b/, `must not full-scan change, got: ${plan}`);
});

test('SessionHost SSE message broadcasts include confirmed turn_message_id across draft-before-ACK steer, rejected steer, unknown steer timeout, and requeue', async (t) => {
  const f = fixture(t);
  const { ledger, projectId } = f;
  const lead = ledger.createLead(projectId, { name: '远程分管', charter: 'test' }, USER);

  const events: Array<{ type: string; data: any }> = [];
  const waiters: Array<{ pred: (ev: { type: string; data: any }) => boolean; resolve: (ev: { type: string; data: any }) => void }> = [];
  const pushEvent = (type: string, data: any) => {
    const ev = { type, data };
    events.push(ev);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.pred(ev)) {
        const hit = waiters.splice(i, 1)[0]!;
        hit.resolve(ev);
      }
    }
  };
  let releaseTurn: ((res: { ok: boolean; replied: boolean; finalText?: string; notDelivered?: boolean; interrupted?: boolean }) => void) | undefined;
  let triggerSteerReady!: () => void;
  let emitDraft!: (chunk: string) => void;
  let emitSteerOutcomes!: (outcomes: readonly { request_id: string; status: 'accepted' | 'rejected'; reason?: string }[]) => void;
  let steerMode: 'accept' | 'reject' | 'timeout' = 'accept';
  let onSteerCalled: ((ids: readonly string[]) => void) | undefined;
  let turnCalls = 0;

  let hostTurnStarted: (() => void) | undefined;
  const waitTurnStart = (timeoutMs = 4000) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      hostTurnStarted = undefined;
      reject(new Error('timeout waiting for remote turn start'));
    }, timeoutMs);
    hostTurnStarted = () => {
      clearTimeout(timer);
      hostTurnStarted = undefined;
      resolve();
    };
  });

  const finishActiveTurn = (res: { ok: boolean; replied: boolean; finalText?: string; notDelivered?: boolean; interrupted?: boolean }) => {
    const fn = releaseTurn;
    releaseTurn = undefined;
    fn?.(res);
  };

  const host = createSessionHost({
    ledger,
    dataDir: f.dir,
    ...ROUTER_TUNED,
    initTimeoutMs: () => 5000,
    interruptGraceMs: () => 1000,
    turnTimeoutMs: () => 5000,
    launchWith: async () => ({ claude: [process.execPath, '-e', ''], executor: 'codex', tier: claudeTier('t.json') }),
    toolNames: ['list_tasks'],
    publish: (type, data) => { pushEvent(type, data); },
    remoteLeadTurn: {
      shouldHandle: () => ({ mode: 'machine', machineId: 'm1', machineUid: 'u1', localAccess: 'readonly' }),
      resolveLaunch: async () => ({ claude: [process.execPath, '-e', ''], executor: 'codex', tier: claudeTier('t.json') }),
      runTurn: async ({ onDraft, onSteerReady, onSteerOutcomes }) => {
        turnCalls += 1;
        emitDraft = onDraft;
        triggerSteerReady = onSteerReady ?? (() => {});
        emitSteerOutcomes = onSteerOutcomes ?? (() => {});
        hostTurnStarted?.();
        return await new Promise((resolve) => { releaseTurn = resolve; });
      },
      stopTurn: async () => {
        finishActiveTurn({ ok: false, replied: false, interrupted: true });
      },
      steerTurn: async (_p, _l, _text, ids) => {
        const mode = steerMode;
        const result = mode === 'accept'
          ? { steered: true, outcome: 'accepted' as const, requestId: `req-${ids[0]}` }
          : mode === 'reject'
            ? { steered: false, outcome: 'rejected' as const, reason: 'busy' }
            : { steered: false, outcome: 'unknown' as const, requestId: `unk-${ids[0]}`, reason: 'timeout' };
        onSteerCalled?.(ids);
        return result;
      },
    },
  });
  const waitForEvent = (pred: (ev: { type: string; data: any }) => boolean, timeoutMs = 4000) => {
    const existing = events.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise<{ type: string; data: any }>((resolve, reject) => {
      const entry = {
        pred,
        resolve: (ev: { type: string; data: any }) => {
          clearTimeout(timer);
          resolve(ev);
        },
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`timeout waiting for SSE event; saw ${events.length} events`));
      }, timeoutMs);
      waiters.push(entry);
    });
  };
  const nextSteer = (timeoutMs = 4000) => new Promise<readonly string[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      onSteerCalled = undefined;
      reject(new Error('timeout waiting for steerTurn call'));
    }, timeoutMs);
    onSteerCalled = (ids) => {
      clearTimeout(timer);
      onSteerCalled = undefined;
      resolve(ids);
    };
  });

  const receiveUser = (externalId: string, text: string): string => {
    const rec = ledger.receiveMessage({ channel: 'console', externalId, actor: 'user', text, projectId, leadId: lead.id });
    assert.equal(rec.state, 'received');
    return rec.id;
  };

  try {
    // Start Turn 1 with m1.
    const started1 = waitTurnStart();
    const m1 = receiveUser('r1', '主问题');
    await host.start(1);
    await started1;

    // Draft arrives BEFORE m2 steer ACK!
    emitDraft('先起草...');
    await waitForEvent((e) => e.type === 'delta' && e.data.reply_to === m1);

    // Send m2 and accept steer immediately.
    steerMode = 'accept';
    const m2 = receiveUser('r2', '补充二');
    triggerSteerReady();
    const m2Proc = await waitForEvent((e) => e.type === 'message' && e.data.id === m2 && e.data.state === 'processing');
    assert.equal(m2Proc.data.turn_message_id, m1);

    // Send m3 -> timeout (unknown), then reconcile via late accepted outcome before turn end.
    steerMode = 'timeout';
    const m3 = receiveUser('r3', '延迟确认三');
    const steer3 = nextSteer();
    triggerSteerReady();
    assert.deepEqual(await steer3, [m3]);
    // Let trySteerActiveTurn record unknownSteers in the microtask continuation before delivering outcome.
    await Promise.resolve();
    await Promise.resolve();
    emitSteerOutcomes([{ request_id: `unk-${m3}`, status: 'accepted' }]);
    const m3Proc = await waitForEvent((e) => e.type === 'message' && e.data.id === m3 && e.data.state === 'processing');
    assert.equal(m3Proc.data.turn_message_id, m1);

    // Send m4 -> timeout (unknown) and stays unresolved -> settles as unverified with turn_message_id: null.
    steerMode = 'timeout';
    const m4 = receiveUser('r4', '超时四');
    const steer4 = nextSteer();
    triggerSteerReady();
    assert.deepEqual(await steer4, [m4]);
    await Promise.resolve();
    await Promise.resolve();

    // Send m5 -> explicitly rejected -> stays received for Turn 2, never absorbed into Turn 1.
    steerMode = 'reject';
    const m5 = receiveUser('r5', '被拒五');
    const steer5 = nextSteer();
    triggerSteerReady();
    assert.deepEqual(await steer5, [m5]);

    // Finish Turn 1 -> m1, m2, m3 processed with turn_message_id: m1; m4 unverified with turn_message_id: null;
    // m5 starts Turn 2 as its own primary, then notDelivered triggers requeue -> received with turn_message_id: null.
    const started2 = waitTurnStart();
    finishActiveTurn({ ok: true, replied: true, finalText: '合并答复完成' });
    const m1Done = await waitForEvent((e) => e.type === 'message' && e.data.id === m1 && e.data.state === 'processed');
    const m2Done = await waitForEvent((e) => e.type === 'message' && e.data.id === m2 && e.data.state === 'processed');
    const m3Done = await waitForEvent((e) => e.type === 'message' && e.data.id === m3 && e.data.state === 'processed');
    const m4Unv = await waitForEvent((e) => e.type === 'message' && e.data.id === m4 && e.data.state === 'unverified');
    assert.equal(m1Done.data.turn_message_id, m1);
    assert.equal(m2Done.data.turn_message_id, m1);
    assert.equal(m3Done.data.turn_message_id, m1);
    assert.equal(m4Unv.data.turn_message_id, null);

    await started2;
    assert.equal(turnCalls, 2);
    const m5Proc = await waitForEvent((e) => e.type === 'message' && e.data.id === m5 && e.data.state === 'processing');
    assert.equal(m5Proc.data.turn_message_id, m5);
    finishActiveTurn({ ok: false, replied: false, notDelivered: true });
    const m5Req = await waitForEvent((e) => e.type === 'message' && e.data.id === m5 && e.data.state === 'received');
    assert.equal(m5Req.data.turn_message_id, null);
  } finally {
    // Stop before `fixture(t)` closes SQLite (node:test runs `t.after` in FIFO order).
    finishActiveTurn({ ok: false, replied: false, interrupted: true });
    await host.stop();
  }
});
