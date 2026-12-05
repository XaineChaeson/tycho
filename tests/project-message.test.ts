// Guards cross-project messaging (docs/design/project-sessions.md §4) against: a policy nobody
// configured keeping projects apart (default OFF), a damaged or older setting taking the service
// down or silently keeping a project shut; a model naming itself as the sender, or forging what
// really set a thread going; a message reaching a project that shut it out, a stopped one, or the
// sender itself; a thread that never ends and a turn that floods; a write slipped through a
// read-only turn, or a read-only turn losing the tools it legitimately has; an owner's "confirm"
// card delivering anything other than what the owner chose; an answer that goes out twice, goes to
// an IM chat, or is never sent at all because a turn died; and the two HTTP routes not being the
// owner's own.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { MessageRow } from '../service/messages.ts';
import type { Ctx } from '../service/ledger.ts';
import { createTools, CROSS_PROJECT_READ_ONLY_TOOLS, CROSS_PROJECT_WRITE_TOOLS, type CrossProjectTurn } from '../service/tools.ts';
import { createMachines } from '../service/machines.ts';
import { openLedger, type Ledger } from '../service/ledger.ts';
import { InputError } from '../service/errors.ts';
import { createNotify } from '../service/notify.ts';
import { startService } from '../service/main.ts';
import { HIDDEN_TEXT } from '../runner/redact.ts';
import {
  DEFAULT_PROJECT_MESSAGE_POLICY, PROJECT_MESSAGE_CHANNEL, PROJECT_MESSAGE_FANOUT_MAX, PROJECT_MESSAGE_HOP_LIMIT,
  PROJECT_MESSAGE_MAX_BYTES, PROJECT_MESSAGE_REPLY_MAX_BYTES, PROJECT_MESSAGE_REPLY_PREFIX, PROJECT_MESSAGE_SUMMARY_MAX_CHARS,
  fromOwner, projectMessageMetaOf, projectMessageOriginOf, projectMessageReplyMetaOf, projectMessageText,
  splitMessageMeta, type ProjectMessageMeta, type ProjectMessageOrigin,
} from '../shared/triggers.ts';
import { accepting, fixture, memoryLogins, noAccept, USER } from './helpers.ts';
import { consoleApp } from './console-helpers.ts';
import { options as hostOptions, setup as hostSetup } from './session-host-fixture.ts';

const HOST = hostOptions;
const ROUTER: Ctx = { actor: 'router' };
const FAKE = join(import.meta.dirname, 'fake-claude.mjs');

const minimalTools = (ledger: Ledger) =>
  createTools({
    ledger,
    runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} },
    logins: memoryLogins({}),
    machines: createMachines({ ledger }),
    accept: accepting(ledger),
  });

// The two projects every case is about: 甲 sends, 乙 receives.
function projects(t: TestContext) {
  const f = fixture(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const { id: ownerMessageId } = f.ledger.receiveMessage({
    channel: 'console', externalId: 'owner-1', actor: 'user', text: '把这件事同步给对方', projectId: caller,
  });
  const tools = minimalTools(f.ledger);
  // What the service does: the sender is the scope the process was bound to, and the message the
  // turn was taken under is the only thing that can make a send the owner's own.
  const call = (
    name: string,
    args: unknown = {},
    scope: { projectId: string; leadId?: string | null; crossProject?: CrossProjectTurn } = { projectId: caller },
    ctx: Ctx = { ...ROUTER, messageId: ownerMessageId },
  ) => tools.call(name, args, ctx, scope);
  const send = async (
    args: unknown = {},
    scope: { projectId: string; leadId?: string | null; crossProject?: CrossProjectTurn } = { projectId: caller },
    ctx: Ctx = { ...ROUTER, messageId: ownerMessageId },
  ) => {
    const result = await call('message_project', args, scope, ctx);
    return { text: result.content[0]!.text, isError: result.isError === true, result };
  };
  const policy = (patch: Partial<{ enabled: boolean; maxHops: number; projects: Record<string, string> }> = {}) =>
    f.ledger.setProjectMessagingPolicy({ enabled: true, maxHops: 3, projects: {}, ...patch }, USER);
  return { f, caller, target, ownerMessageId, tools, call, send, policy };
}

const message = (f: ReturnType<typeof fixture>, id: string): MessageRow => f.ledger.getMessage(id);
const delivered = (result: { text: string }) =>
  JSON.parse(result.text) as { message_id: string | null; delivery_id: string; pending_confirmation: boolean; hop: number; max_hops: number; origin: string };

// One cross-project message as the Host would have written it, without a turn: the sender's
// Router turn is what this stands in for.
function deliveredBy(
  f: ReturnType<typeof fixture>,
  from: string,
  to: string,
  body = '排期同步',
  ctx: Ctx = ROUTER,
): { row: MessageRow; meta: ProjectMessageMeta } {
  const res = f.ledger.messageProject(from, to, body, {}, ctx);
  assert.ok(res.message_id !== null, '默认策略下应当直接投递');
  const row = message(f, res.message_id!);
  return { row, meta: projectMessageMetaOf(row.text)! };
}

// ---- The policy the owner keeps (a `setting`, no schema change) ----

test('cross-project messaging is on by default, and a setting nobody wrote or one that is damaged reads as the defaults', async (t) => {
  const { f } = projects(t);
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), DEFAULT_PROJECT_MESSAGE_POLICY);
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), { enabled: true, maxHops: 3, projects: {} }, '默认开启且默认 3 跳');
  // The read-only ask this replaced stored another shape under another key: it is not read at all.
  f.force(`INSERT INTO setting (id, created_at, key, value_json) VALUES ('old', 'now', 'project_ask_policy', ?)`,
    JSON.stringify({ enabled: false, mode: 'allowlist', pairs: [{ from: 'a', to: 'b' }] }));
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), DEFAULT_PROJECT_MESSAGE_POLICY, '旧策略不再是权限，也不挡默认互通');
  // A damaged row is normalized at the entrance rather than stopping every send.
  f.force(`INSERT INTO setting (id, created_at, key, value_json) VALUES ('bad', 'now', 'project_messaging_policy', ?)`,
    '{"enabled":"yes","maxHops":99}');
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), DEFAULT_PROJECT_MESSAGE_POLICY);
  f.force(`UPDATE setting SET value_json = ? WHERE key = 'project_messaging_policy'`, 'not json at all');
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), DEFAULT_PROJECT_MESSAGE_POLICY);
  // An entry naming a project that is gone is dropped when it is read, and refused when written.
  f.force(`UPDATE setting SET value_json = ? WHERE key = 'project_messaging_policy'`,
    JSON.stringify({ enabled: true, maxHops: 3, projects: { 'gone-project': 'off' } }));
  assert.deepEqual(f.ledger.getProjectMessagingPolicy().projects, {});
});

test('the policy is checked strictly when it is written, and `open` is not written down', async (t) => {
  const { f, target } = projects(t);
  const bad: [string, unknown][] = [
    ['应为', 'all'],
    ['有不认识的字段', { enabled: true, maxHops: 3, projects: {}, mode: 'allowlist' }],
    ['enabled 应为', { enabled: 'yes', maxHops: 3, projects: {} }],
    ['maxHops 应为', { enabled: true, maxHops: 0, projects: {} }],
    ['maxHops 应为', { enabled: true, maxHops: PROJECT_MESSAGE_HOP_LIMIT + 1, projects: {} }],
    ['maxHops 应为', { enabled: true, maxHops: 2.5, projects: {} }],
    ['projects 应为', { enabled: true, maxHops: 3, projects: [] }],
    ['入站策略只能是', { enabled: true, maxHops: 3, projects: { [target]: 'allow' } }],
  ];
  for (const [what, value] of bad) {
    assert.throws(
      () => f.ledger.setProjectMessagingPolicy(value, USER),
      (err: unknown) => err instanceof InputError && /跨项目协作的设置有误/.test(err.message) && err.message.includes(what),
      `应拒绝：${what}`,
    );
  }
  // An entry naming a project nobody has: refused by name, before anything is stored.
  assert.throws(
    () => f.ledger.setProjectMessagingPolicy({ enabled: true, maxHops: 3, projects: { '无此项目': 'off' } }, USER),
    (err: unknown) => err instanceof InputError && /不存在的项目/.test(err.message),
  );
  const saved = f.ledger.setProjectMessagingPolicy({ enabled: true, maxHops: 5, projects: { [target]: 'confirm' } }, USER);
  assert.deepEqual(saved, { enabled: true, maxHops: 5, projects: { [target]: 'confirm' } });
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), saved);
  // Writing `open` says nothing an unlisted project does not already get.
  assert.deepEqual(f.ledger.setProjectMessagingPolicy({ enabled: true, maxHops: 3, projects: { [target]: 'open' } }, USER).projects, {});
  assert.deepEqual(
    f.peek<{ actor: string }>(`SELECT actor FROM change WHERE action = 'project_message.policy'`).map(({ actor }) => actor),
    ['user', 'user'],
  );
});

// ---- What one send refuses, before anything is written ----

test('the target is a project id or an exact name, and the sending project itself is never a target', async (t) => {
  const { f, caller, target, send } = projects(t);
  const byName = await send({ project: '乙项目', message: '排期同步一下' });
  assert.equal(byName.isError, false, byName.text);
  assert.equal(message(f, delivered(byName).message_id!).project_id, target);
  const self = await send({ project: '甲项目', message: '在吗' });
  assert.equal(self.isError, true);
  assert.match(self.text, /不能发给自己/);
  const absent = await send({ project: '丙项目', message: '在吗' });
  assert.equal(absent.isError, true);
  assert.match(absent.text, /没有这个项目/);
  const twin = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const ambiguous = await send({ project: '乙项目', message: '在吗' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /有 2 个项目叫/);
  assert.ok(ambiguous.text.includes(target) && ambiguous.text.includes(twin));
  assert.equal((await send({ project: twin, message: '在吗' })).isError, false, '按 ID 仍然发得到');
  assert.equal((await send({})).isError, true, 'project 与 message 都是必填');
  assert.equal((await send({ project: target, message: '   ' })).isError, true);
});

test('a stopped project, a project that shut the door, and the global switch each refuse by name without queueing', async (t) => {
  const { f, caller, target, send, policy } = projects(t);
  f.ledger.setProjectPaused(target, true, USER);
  const paused = await send({ project: target, message: '在吗' });
  assert.equal(paused.isError, true);
  assert.match(paused.text, /已暂停/);
  f.ledger.setProjectPaused(target, false, USER);
  f.ledger.setProjectArchived(target, true, USER);
  assert.match((await send({ project: target, message: '在吗' })).text, /已归档/);
  f.ledger.setProjectArchived(target, false, USER);

  policy({ projects: { [target]: 'off' } });
  const off = await send({ project: target, message: '在吗' });
  assert.equal(off.isError, true);
  assert.match(off.text, /拒收/);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, 0, '被拒收的什么都没写');
  f.ledger.setProjectMessagingPolicy({ enabled: false, maxHops: 3, projects: {} }, USER);
  const closed = await send({ project: target, message: '在吗' });
  assert.equal(closed.isError, true);
  assert.match(closed.text, /还没有开启/);
  f.ledger.setProjectMessagingPolicy({ enabled: true, maxHops: 3, projects: {} }, USER);
  assert.equal((await send({ project: target, message: '在吗' })).isError, false);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ? AND actor = ?`, PROJECT_MESSAGE_CHANNEL, caller).length, 1);
});

test('a message past the byte budget, an empty one and a long summary are each refused by name', async (t) => {
  const { target, send } = projects(t);
  const long = await send({ project: target, message: '字'.repeat(PROJECT_MESSAGE_MAX_BYTES) });
  assert.equal(long.isError, true);
  assert.match(long.text, new RegExp(`最多 ${PROJECT_MESSAGE_MAX_BYTES} 字节`));
  // Exactly the budget, in ASCII: the boundary itself passes.
  assert.equal((await send({ project: target, message: 'a'.repeat(PROJECT_MESSAGE_MAX_BYTES) })).isError, false);
  const summary = await send({ project: target, message: '在吗', summary: '要'.repeat(PROJECT_MESSAGE_SUMMARY_MAX_CHARS + 1) });
  assert.equal(summary.isError, true);
  assert.match(summary.text, new RegExp(`摘要最多 ${PROJECT_MESSAGE_SUMMARY_MAX_CHARS} 个字`));
});

test('one turn sends at most the fan-out budget, and counts only what it actually sent', async (t) => {
  const { f, caller, target, send } = projects(t);
  for (let index = 0; index < PROJECT_MESSAGE_FANOUT_MAX; index += 1) {
    assert.equal((await send({ project: target, message: `第 ${index + 1} 条` })).isError, false, `第 ${index + 1} 条`);
  }
  const sixth = await send({ project: target, message: '第六条' });
  assert.equal(sixth.isError, true);
  assert.match(sixth.text, new RegExp(`上限 ${PROJECT_MESSAGE_FANOUT_MAX} 条`));
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, PROJECT_MESSAGE_FANOUT_MAX);
  // A refusal is not a send: the same turn may still send one more after one was refused for
  // another reason, and another turn starts its own count.
  const other = f.ledger.createProject({ name: '丁项目', loginMode: 'all' }, USER);
  assert.equal((await send({ project: other, message: '换个目标' })).isError, true, '这一回合的额度已经用完');
  const fresh = await send({ project: target, message: '新的一回合' });
  assert.equal(fresh.isError, true, '同一条消息就是同一个回合');
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ? AND actor = ?`, PROJECT_MESSAGE_CHANNEL, caller).length, PROJECT_MESSAGE_FANOUT_MAX);
});

test('a thread stops at its hop budget, and the budget follows the thread rather than the sender', async (t) => {
  const { f, caller, target, send, policy } = projects(t);
  policy({ maxHops: 2 });
  const third = f.ledger.createProject({ name: '丙项目', loginMode: 'all' }, USER);
  const fourth = f.ledger.createProject({ name: '丁项目', loginMode: 'all' }, USER);
  const first = deliveredBy(f, caller, target);
  assert.deepEqual([first.meta.hop, first.meta.max_hops, first.meta.chain], [1, 2, [caller, target]]);
  // 甲 → 乙 → 丙 is the second hop: allowed, and the budget travels with the thread.
  const second = deliveredBy(f, target, third, '再往下传', { ...ROUTER, messageId: first.row.id });
  assert.deepEqual([second.meta.hop, second.meta.max_hops], [2, 2]);
  assert.deepEqual(second.meta.chain, [caller, target, third]);
  assert.equal(second.meta.thread_id, first.meta.thread_id, '线程 id 一路继承');
  assert.equal(second.meta.correlation_id, first.meta.correlation_id);
  assert.equal(second.meta.root_project_id, caller);
  const thirdHop = await send(
    { project: fourth, message: '还想再传' },
    { projectId: third },
    { ...ROUTER, messageId: second.row.id },
  );
  assert.equal(thirdHop.isError, true);
  assert.match(thirdHop.text, /达到上限 2 跳/);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ? AND project_id = ?`, PROJECT_MESSAGE_CHANNEL, fourth).length, 0);
});

// ---- Provenance, and the decision a sender cites ----

test('the sender is the scope the process was bound to, and the trigger source is read from the batch', async (t) => {
  const { f, caller, target, send } = projects(t);
  const named = await send({ project: target, message: '在吗', from_project_id: '乙项目' });
  assert.equal(named.isError, true);
  assert.match(named.text, /from_project_id/);

  // The owner's own words: the message the turn was taken under is the owner's channel.
  const owned = projectMessageMetaOf(message(f, delivered(await send({ project: target, message: '在吗' })).message_id!).text)!;
  assert.equal(owned.origin, 'owner');

  // An internal event is the service's own; nothing the model says changes that.
  const { id: internalId } = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-1', actor: 'runner', text: '任务结算', projectId: caller });
  const internal = await send({ project: target, message: '结算同步' }, { projectId: caller }, { ...ROUTER, messageId: internalId });
  assert.equal(projectMessageMetaOf(message(f, delivered(internal).message_id!).text)!.origin, 'internal');

  // A trigger is the service's own clock or an event; an inbound source is somebody outside.
  const insert = (id: string, channel: string, actor: string, text: string) => f.force(
    `INSERT INTO message (id, created_at, channel, external_id, direction, actor, text, state, at, project_id, basis)
     VALUES (?, 'now', ?, ?, 'in', ?, ?, 'received', 'now', ?, 'trigger')`,
    id, channel, `${channel}:${id}`, actor, text, caller,
  );
  insert('trig-1', 'trigger', 'trigger:r1', '定时');
  const fromTrigger = await send({ project: target, message: '定时同步' }, { projectId: caller }, { ...ROUTER, messageId: 'trig-1' });
  assert.equal(projectMessageMetaOf(message(f, delivered(fromTrigger).message_id!).text)!.origin, 'internal');
  insert('inbound-1', 'trigger', 'inbound:src-1', '外部事件');
  const fromInbound = await send({ project: target, message: '外部同步' }, { projectId: caller }, { ...ROUTER, messageId: 'inbound-1' });
  assert.equal(projectMessageMetaOf(message(f, delivered(fromInbound).message_id!).text)!.origin, 'external');

  // A mixed batch takes the least surprising reading: anything from outside wins, then the
  // owner's own words, then the service's.
  const { id: ownerTwo } = f.ledger.receiveMessage({ channel: 'console', externalId: 'owner-2', actor: 'user', text: '再看看', projectId: caller });
  const mixed = await send({ project: target, message: '混合批次' }, { projectId: caller }, { ...ROUTER, messageId: internalId, messageIds: [internalId, ownerTwo] });
  assert.equal(projectMessageMetaOf(message(f, delivered(mixed).message_id!).text)!.origin, 'owner');
  const mixedOut = await send({ project: target, message: '混合批次二' }, { projectId: caller }, { ...ROUTER, messageId: ownerTwo, messageIds: [ownerTwo, 'inbound-1'] });
  assert.equal(projectMessageMetaOf(message(f, delivered(mixedOut).message_id!).text)!.origin, 'external');
  // A turn whose messages nobody can read is nobody's word.
  assert.equal(projectMessageOriginOf([]), 'internal');
  assert.equal(projectMessageOriginOf([{ channel: 'internal', actor: 'console', text: 'x' }]), 'owner', '主人拍板的决策唤醒是主人的');
});

test('a thread carries its real source along instead of restarting as an internal one', async (t) => {
  const { f, caller, target } = projects(t);
  const third = f.ledger.createProject({ name: '丙项目', loginMode: 'all' }, USER);
  const first = deliveredBy(f, caller, target, '同步一件事');
  // The hop that forwards it is a turn of the receiving project; whatever set that project going
  // is not the thread's source, so the source travels with the thread unchanged.
  const second = deliveredBy(f, target, third, '继续', { ...ROUTER, messageId: first.row.id });
  assert.equal(second.meta.origin, first.meta.origin);
  assert.equal(second.meta.root_project_id, caller);
  assert.equal(second.meta.thread_id, first.meta.thread_id);
});

test('a decision the sender cites is verified by the ledger, and a foreign or task-level one is refused', async (t) => {
  const { f, caller, target, send } = projects(t);
  const mine = f.ledger.openProjectDecision(caller, {
    title: '甲项目的路线', mode: 'blocking', questions: [{ question: '走哪条路？', options: ['一', '二'], recommend: 0 }],
  }, USER);
  f.ledger.answerApproval(mine.id, ['一'], 'user', 'console');
  const verified = await send({ project: target, message: '按这条路，乙项目怎么接？', decision_id: mine.id });
  assert.equal(verified.isError, false, verified.text);
  assert.equal((JSON.parse(verified.text) as { verified_decision_id: string }).verified_decision_id, mine.id);
  const body = message(f, delivered(verified).message_id!).text;
  assert.match(body, /账本核验的决策原件/);
  assert.match(body, /仅供参考，非目标项目授权/);
  assert.match(body, /Q1: 走哪条路？/);
  assert.match(body, /A1: 一/);
  const foreign = f.ledger.openProjectDecision(target, {
    title: '乙项目的路线', mode: 'blocking', questions: [{ question: '乙怎么走？' }],
  }, USER);
  const forged = await send({ project: target, message: '看这个决策', decision_id: foreign.id });
  assert.equal(forged.isError, true);
  assert.match(forged.text, /找不到本项目已拍板的项目级决策/);
  const task = f.ledger.createTask({ projectId: caller, title: '一项工作', goal: '目标' }, USER);
  f.force(`INSERT INTO approval (id, created_at, task_id, project_id, title, task_revision, questions_json, state, mode)
    VALUES ('a-task', 'now', ?, ?, '任务级', 1, '[{"question":"行不行？"}]', 'open', 'blocking')`, task.id, caller);
  assert.equal((await send({ project: target, message: '看这个', decision_id: 'a-task' })).isError, true);
  assert.equal((await send({ project: target, message: '看这个', decision_id: 'not-a-decision' })).isError, true);
  const plain = await send({ project: target, message: '只是同步一下' });
  assert.equal(projectMessageMetaOf(message(f, delivered(plain).message_id!).text)!.verified_decision_id, null);
});

// ---- The message that lands, and the turn it gets ----

test('the message lands in the receiving project\'s inbox on its own channel, with the banner and the metadata', async (t) => {
  const { f, caller, target, send } = projects(t);
  const sent = await send({ project: target, message: '乙项目这周的排期是什么？\n期望回答：里程碑与风险', summary: '周排期' });
  assert.equal(sent.isError, false, sent.text);
  const payload = delivered(sent);
  assert.deepEqual([payload.pending_confirmation, payload.hop, payload.max_hops, payload.origin], [false, 1, 3, 'owner']);
  const row = message(f, payload.message_id!);
  assert.deepEqual(
    [row.channel, row.direction, row.state, row.project_id, row.lead_id, row.actor, row.task_id, row.basis],
    [PROJECT_MESSAGE_CHANNEL, 'in', 'received', target, null, caller, null, 'object'],
  );
  assert.equal(row.external_id, `${PROJECT_MESSAGE_CHANNEL}:${payload.delivery_id}`);
  assert.ok(row.text.includes('乙项目这周的排期是什么？'));
  assert.ok(row.text.includes('期望回答：里程碑与风险'), '期望回答要点随消息送达');
  assert.match(row.text, /处理边界/);
  assert.match(row.text, /主人对话触发/);
  assert.match(row.text, /第 1\/3 跳/);
  assert.match(row.text, /可以调用 message_project 回问发起方/);
  assert.equal(projectMessageMetaOf(row.text)!.summary, '周排期');
  assert.equal(fromOwner(PROJECT_MESSAGE_CHANNEL), false, '跨项目消息不是主人说的话');
  const blocks = sent.result.content as { text: string }[];
  assert.equal(blocks.length, 2);
  assert.match(blocks[1]!.text, /异步契约/);
  assert.match(blocks[1]!.text, /不要轮询/);
});

test('a read-only delivery says so in the same banner the receiving Router reads', async (t) => {
  const { f, caller, target, policy } = projects(t);
  policy({ projects: { [target]: 'read_only' } });
  const { row } = deliveredBy(f, caller, target);
  assert.match(row.text, /只读边界/);
  assert.match(row.text, /一律被机械拒绝/);
  assert.doesNotMatch(row.text, /处理边界/);
});

test('a cross-project message is a turn of its own: never merged with an internal event, and never steered', async (t) => {
  const { f, caller, target } = projects(t);
  const first = deliveredBy(f, caller, target).row;
  const behind = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-behind', actor: 'runner', text: '结算', projectId: target });
  const alone = f.ledger.takeNextTurn(target)!;
  assert.equal(alone.message.id, first.id);
  assert.deepEqual(alone.attached, [], '跨项目消息不与内部事件合批');
  f.ledger.finishMessage(first.id, 'processed');
  f.ledger.finishMessage(f.ledger.takeNextTurn(target)!.message.id, 'processed');
  assert.equal(f.ledger.getMessage(behind.id).state, 'processed');
  // In a steer's queue: the run stops at the message, so no steer ever carries it into another turn.
  const ahead = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-ahead', actor: 'runner', text: '结算', projectId: target });
  const third = deliveredBy(f, caller, target).row;
  assert.deepEqual(f.ledger.peekSteerableMessages(target).map(({ id }) => id), [ahead.id], '排在跨项目消息之后的不会被插进别人的回合');
  f.ledger.finishMessage(f.ledger.takeNextTurn(target)!.message.id, 'processed');
  const taken = f.ledger.takeNextTurn(target)!;
  assert.equal(taken.message.id, third.id);
  assert.deepEqual(taken.attached, []);
  assert.ok(taken.message.text.startsWith('[跨项目消息]'), '固定服务端横幅');
  f.ledger.finishMessage(third.id, 'processed');
});

// ---- The read-only gate ----

test('the read-only list is every tool this program has, and none of them twice', (t) => {
  const { tools } = projects(t);
  assert.deepEqual(
    [...CROSS_PROJECT_READ_ONLY_TOOLS].filter((name) => CROSS_PROJECT_WRITE_TOOLS.has(name)),
    [],
    '两个清单不能重叠',
  );
  assert.deepEqual(
    [...CROSS_PROJECT_READ_ONLY_TOOLS, ...CROSS_PROJECT_WRITE_TOOLS].toSorted(),
    tools.names.toSorted(),
    '每个工具都要被明确归入只读或写：新增工具时在这里做决定',
  );
  assert.ok(CROSS_PROJECT_READ_ONLY_TOOLS.has('ask_user'), '确实需要写时可以请主人拍板');
});

test('a read-only cross-project turn keeps what it may read and loses every tool that changes anything', async (t) => {
  const { tools, caller, target } = projects(t);
  const readOnly: CrossProjectTurn = {
    origin: 'internal', fromProjectId: caller, fromProjectName: '甲项目', hop: 1, maxHops: 3, readOnly: true,
  };
  const here = { projectId: target, crossProject: readOnly };
  const names = tools.namesFor(here);
  assert.ok(names.includes('get_project') && names.includes('list_tasks') && names.includes('read_wiki'));
  assert.ok(names.includes('ask_user'), '只读也要能请主人拍板');
  for (const blocked of ['create_task', 'write_wiki', 'write_project_file', 'post_group_update', 'message_project', 'create_trigger']) {
    assert.ok(!names.includes(blocked), `${blocked} 应当不在只读回合的工具清单里`);
    const refused = await tools.call(blocked, {}, ROUTER, here);
    assert.equal(refused.isError, true, `${blocked} 应当被硬拒`);
    assert.match(refused.content[0]!.text, /只读模式/);
  }
  // An owner's own words in an `open` project: the ordinary tool set, and no refusal.
  const open: CrossProjectTurn = { ...readOnly, origin: 'owner', readOnly: false };
  const owned = { projectId: target, crossProject: open };
  assert.ok(tools.namesFor(owned).includes('create_task'));
  const wrongArgs = await tools.call('get_task', { task_id: 'nope' }, ROUTER, owned);
  assert.equal(wrongArgs.isError, true, '参数错是参数错');
  assert.doesNotMatch(wrongArgs.content[0]!.text, /只读模式/, '不是只读拒绝');
});

test('the hop ceiling hides and refuses message_project in the turn that reached it, without touching read tools', async (t) => {
  const { tools, caller, target } = projects(t);
  const here = {
    projectId: target,
    crossProject: { origin: 'owner', fromProjectId: caller, fromProjectName: '甲项目', hop: 3, maxHops: 3, readOnly: false } satisfies CrossProjectTurn,
  };
  assert.ok(!tools.namesFor(here).includes('message_project'), '静态隐藏');
  const refused = await tools.call('message_project', { project: caller, message: '再传' }, ROUTER, here);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /达到上限 3 跳/);
  assert.ok(tools.namesFor(here).includes('create_task'), '到达跳数上限并不把回合变成只读');
});

test('the project\'s Router and its Domain Leads both get message_project, and the old tool is gone', (t) => {
  const { tools, caller } = projects(t);
  // A Domain Lead coordinates inside its own project; talking to another project is the same
  // handover either way, and the Host stamps the sender the turn was bound to.
  const lead = { projectId: caller, leadId: 'lead-1' };
  assert.ok(tools.namesFor(lead).includes('message_project'));
  assert.ok(tools.namesFor({ projectId: caller }).includes('message_project'));
  assert.ok(!tools.names.includes('ask_project'), '旧工具已经原地换掉，不留双轨');
});

// ---- The owner's `confirm` card ----

test('a project that asks to confirm gets a decision card instead of a woken Router, and the owner\'s answer delivers it', async (t) => {
  const { f, caller, target, send, policy } = projects(t);
  policy({ projects: { [target]: 'confirm' } });
  const parked = delivered(await send({ project: target, message: '把接口对齐一下', summary: '接口对齐' }));
  assert.equal(parked.pending_confirmation, true);
  assert.equal(parked.message_id, null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, 0, '主人拍板前不落地、不唤醒');
  const card = f.peek<{ id: string; title: string; questions_json: string; action_json: string; state: string; project_id: string }>(
    `SELECT id, title, questions_json, action_json, state, project_id FROM approval WHERE task_id IS NULL`)[0]!;
  assert.equal(card.project_id, target);
  assert.match(card.title, /接口对齐/);
  const question = (JSON.parse(card.questions_json) as { question: string; options: string[] }[])[0]!;
  assert.deepEqual(question.options, ['批准投递并执行', '仅只读答复', '拒绝']);
  assert.match(question.question, /甲项目/);
  assert.match(question.question, /主人对话触发/);
  assert.match(question.question, /第 1\/3 跳/);
  assert.match(question.question, /把接口对齐一下/);

  // 「批准投递并执行」: the message is delivered, and the owner's own word is behind it now.
  assert.deepEqual(f.ledger.answerApproval(card.id, ['批准投递并执行'], 'user', 'console'), { status: 'accepted' });
  const rows = f.peek<{ id: string; text: string; state: string; actor: string }>(
    `SELECT id, text, state, actor FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL);
  assert.equal(rows.length, 1);
  const meta = projectMessageMetaOf(rows[0]!.text)!;
  assert.deepEqual([meta.origin, meta.read_only, meta.delivery_id], ['owner', false, parked.delivery_id]);
  assert.equal(rows[0]!.actor, caller);
  assert.match(rows[0]!.text, /处理边界/);
  // The delivery is its own turn: no second internal notice about the same decision.
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'internal' AND external_id LIKE 'approval_answer:%'`).length, 0);
});

test('the owner\'s other two answers narrow the delivery to read-only or refuse it with a回执 back to the sender', async (t) => {
  const { f, caller, target, send, policy } = projects(t);
  policy({ projects: { [target]: 'confirm' } });
  const onlyRead = delivered(await send({ project: target, message: '只读看一下', summary: '只读' }));
  const cardA = f.peek<{ id: string }>(`SELECT id FROM approval WHERE task_id IS NULL`)[0]!;
  f.ledger.answerApproval(cardA.id, ['仅只读答复'], 'user', 'console');
  const deliveredRow = f.peek<{ text: string }>(`SELECT text FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL)[0]!;
  const metaA = projectMessageMetaOf(deliveredRow.text)!;
  assert.deepEqual([metaA.origin, metaA.read_only], ['owner', true]);
  assert.match(deliveredRow.text, /只读边界/);

  const refused = delivered(await send({ project: target, message: '这条不要发', summary: '拒收' }));
  const cardB = f.peek<{ id: string }>(`SELECT id FROM approval WHERE task_id IS NULL AND state = 'open'`)[0]!;
  assert.equal(f.ledger.answerApproval(cardB.id, ['拒绝'], 'user', 'console').status, 'accepted');
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, 1, '被拒的那条没有落地');
  const replies = f.peek<{ external_id: string; text: string; project_id: string }>(
    `SELECT external_id, text, project_id FROM message WHERE external_id LIKE ?`, PROJECT_MESSAGE_REPLY_PREFIX + '%');
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.external_id, PROJECT_MESSAGE_REPLY_PREFIX + refused.delivery_id);
  assert.equal(replies[0]!.project_id, caller, '回执回到发起项目');
  const replyMeta = projectMessageReplyMetaOf(replies[0]!.text)!;
  assert.deepEqual([replyMeta.status, replyMeta.delivery_id, replyMeta.from_project_id], ['rejected', refused.delivery_id, target]);
  assert.match(replyMeta.reason!, /拒绝/);
  assert.match(splitMessageMeta(replies[0]!.text).body, /没有投递/);
});

// ---- The answer that comes back ----

test('the answer comes back to the sending project redacted, cut to the budget and exactly once', async (t) => {
  const { f, caller, target } = projects(t);
  const sent = deliveredBy(f, caller, target);
  f.ledger.takeNextTurn(target);
  const reply = f.ledger.settleProjectMessageReply(sent.row, { status: 'processed', replyText: '乙项目的答复正文', replyMessageId: 'reply-of-b' })!;
  assert.deepEqual(
    [reply.channel, reply.direction, reply.state, reply.project_id, reply.external_id],
    ['internal', 'in', 'received', caller, PROJECT_MESSAGE_REPLY_PREFIX + sent.meta.delivery_id],
  );
  const meta = projectMessageReplyMetaOf(reply.text)!;
  assert.deepEqual(
    [meta.status, meta.from_project_id, meta.from_project_name, meta.reply_message_id, meta.truncated, meta.reason],
    ['processed', target, '乙项目', 'reply-of-b', false, null],
  );
  assert.match(splitMessageMeta(reply.text).body, /乙项目的答复正文/);
  // Idempotent: a second settlement of the same delivery sends nothing and rewrites nothing.
  assert.equal(f.ledger.settleProjectMessageReply(sent.row, { status: 'processed', replyText: '又一次' }), null);
  assert.equal(f.ledger.settleProjectMessageReply(sent.row, { status: 'unverified', reason: '再标一次' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'internal' AND external_id LIKE ?`, PROJECT_MESSAGE_REPLY_PREFIX + '%').length, 1);
  assert.equal(f.ledger.getMessage(reply.id).text, reply.text, '先到的那一份没有被改写');
  // A plain internal message is nobody's cross-project delivery.
  const plain = f.ledger.receiveMessage({ channel: 'internal', externalId: 'plain', actor: 'runner', text: '结算', projectId: target });
  assert.equal(f.ledger.settleProjectMessageReply(message(f, plain.id), { status: 'processed', replyText: '不是答复' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE external_id = ?`, PROJECT_MESSAGE_REPLY_PREFIX + 'plain').length, 0);
});

test('what the answer may not say is cut to the byte budget, and the cut names where the whole text is', async (t) => {
  const { f, caller, target } = projects(t);
  const sent = deliveredBy(f, caller, target);
  f.ledger.takeNextTurn(target);
  const token = 'a'.repeat(64);
  const reply = f.ledger.settleProjectMessageReply(sent.row, {
    status: 'processed',
    replyText: `开头 ${token} ${'字'.repeat(12_000)}`,
    replyMessageId: 'reply-long',
  })!;
  const body = splitMessageMeta(reply.text).body;
  assert.ok(Buffer.byteLength(body, 'utf8') <= PROJECT_MESSAGE_REPLY_MAX_BYTES, `正文 ${Buffer.byteLength(body, 'utf8')} 字节`);
  assert.ok(!body.includes('\uFFFD'), '截断不留下半个码点');
  assert.equal(projectMessageReplyMetaOf(reply.text)!.truncated, true);
  assert.match(body, /内容已截断/);
  assert.match(body, /reply-long/, '截断时指到哪里读全文');
  assert.ok(!body.includes(token), '机器加入材料不随答复外流');
  assert.ok(body.includes(HIDDEN_TEXT));
});

test('an answer for a sender that is gone or put away is not written at all', async (t) => {
  const { f, caller, target } = projects(t);
  const sent = deliveredBy(f, caller, target);
  f.ledger.setProjectArchived(caller, true, USER);
  assert.equal(f.ledger.settleProjectMessageReply(sent.row, { status: 'processed', replyText: '答复' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE external_id = ?`, PROJECT_MESSAGE_REPLY_PREFIX + sent.meta.delivery_id).length, 0);
  f.ledger.setProjectArchived(caller, false, USER);
  assert.equal(f.ledger.settleProjectMessageReply(sent.row, { status: 'processed', replyText: '答复' })!.project_id, caller);
  // A sender that was deleted outright: the answer has nowhere to go and blocks nothing.
  f.ledger.setProjectArchived(caller, true, USER);
  f.ledger.deleteProject(caller, '甲项目', USER);
  assert.equal(f.ledger.settleProjectMessageReply(sent.row, { status: 'processed', replyText: '又一次' }), null);
});

test('a delivery that was not confirmed is answered as that, in the receiving project\'s own words', async (t) => {
  const { f, caller, target } = projects(t);
  const sent = deliveredBy(f, caller, target);
  f.ledger.takeNextTurn(target);
  const reply = f.ledger.settleProjectMessageReply(sent.row, { status: 'unverified', reason: '收到这条跨项目消息的项目这一轮没有正常结束' })!;
  const meta = projectMessageReplyMetaOf(reply.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /没有正常结束/);
  assert.match(splitMessageMeta(reply.text).body, /无法确认/);
  assert.deepEqual([meta.reply_message_id, meta.truncated], [null, false]);
});

test('a cross-project message never reaches an IM chat', async (t) => {
  const { f, caller, target } = projects(t);
  f.ledger.setWhitelist({ wecom: ['user'], console: ['user'] }, USER);
  const sent: string[] = [];
  const notify = createNotify({ ledger: f.ledger, owner: () => 'user', direct: async (text) => { sent.push(text); }, log: () => {} });
  const delivery = deliveredBy(f, caller, target);
  const out = f.ledger.writeOutbound({ channel: PROJECT_MESSAGE_CHANNEL, text: '答复', final: true, replyTo: delivery.row.id });
  notify.finalReply(delivery.row, out);
  notify.unverified(delivery.row);
  assert.deepEqual(sent, [], '收到消息的项目不为跨项目消息打扰主人');
  assert.equal(f.peek(`SELECT 1 FROM outbox`).length, 0);
});

// ---- The three ways a turn ends ----

test('a delivery a turn answered comes back to the sending project by itself', HOST, async (t) => {
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const sent = f.ledger.messageProject(caller, f.projectId, '乙项目这周的排期是什么？', {}, ROUTER);
  await host.start(1);
  assert.equal(await settled(sent.message_id!), 'processed');
  const replies = f.peek<{ external_id: string; text: string }>(
    `SELECT external_id, text FROM message WHERE channel = 'internal' AND external_id LIKE ?`, PROJECT_MESSAGE_REPLY_PREFIX + '%');
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.external_id, PROJECT_MESSAGE_REPLY_PREFIX + sent.delivery_id);
  const meta = projectMessageReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'processed');
  assert.equal(meta.from_project_id, f.projectId);
  assert.equal(meta.truncated, false);
  assert.match(splitMessageMeta(replies[0]!.text).body, /回复：/, '收到消息的项目这一轮的最终回复就是答复');
  assert.equal(f.ledger.getMessage(sent.message_id!).state, 'processed');
});

test('a delivery whose turn keeps losing the network is answered as unconfirmed only once the retries are spent', HOST, async (t) => {
  const context = hostSetup(t, { FAKE_CLAUDE_NETWORK_WORD: 'FLAKE' }, { transientRetryDelaysMs: [500, 500, 500] });
  const { f, host, settled, send } = context;
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  await host.start(1);
  // A first turn opens the context, so the delivery's own turn is the one that loses the link.
  await settled(send('先来一条'));
  const sent = f.ledger.messageProject(caller, f.projectId, 'FLAKE 乙项目这周的排期是什么？', {}, ROUTER);
  const replies = () => f.peek(`SELECT 1 FROM message WHERE external_id LIKE ?`, PROJECT_MESSAGE_REPLY_PREFIX + '%').length;

  // The delivery goes back to the queue and is tried again: the sending project must not be told
  // it was unconfirmed while a retry is still coming.
  await until(() => f.peek(`SELECT 1 FROM change WHERE action = 'message.requeue'`).length >= 1, '消息回到队列');
  assert.equal(replies(), 0, '重试期间不得提前回投失败回执');
  assert.deepEqual(f.ledger.getMessage(sent.message_id!).state, 'received');

  assert.equal(await settled(sent.message_id!), 'unverified');
  assert.equal(replies(), 1);
  const replied = f.peek<{ text: string }>(`SELECT text FROM message WHERE external_id = ?`, PROJECT_MESSAGE_REPLY_PREFIX + sent.delivery_id);
  assert.equal(projectMessageReplyMetaOf(replied[0]!.text)!.status, 'unverified');
});

test('a delivery whose turn died is answered as unconfirmed, not left waiting', HOST, async (t) => {
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  // The stand-in CLI ends the turn mid-way on this word, as a process that died does.
  const sent = f.ledger.messageProject(caller, f.projectId, '崩溃', {}, ROUTER);
  await host.start(1);
  assert.equal(await settled(sent.message_id!), 'unverified');
  const replies = f.peek<{ text: string }>(`SELECT text FROM message WHERE channel = 'internal' AND external_id LIKE ?`, PROJECT_MESSAGE_REPLY_PREFIX + '%');
  assert.equal(replies.length, 1);
  const meta = projectMessageReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /没有正常结束/);
});

test('the turn that works a delivery is bound to what the Host stamped, not to what a model claims', HOST, async (t) => {
  // A turn whose text carries 长回合 is held open by the stand-in CLI, so the admission can be
  // read while the turn really is under way; the interrupt is what ends it.
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  await host.start(1);

  // The owner's own words set this thread going, so the turn here may act. The row is put out of
  // the queue all the same: this project's only turn is the one working the delivery. The sending
  // project has a turn of its own whenever a settled delivery left it a reply, so the admission
  // below is read from this project's process by name, not from the first live one.
  const ownerId = f.ledger.receiveMessage({ channel: 'console', externalId: 'owner-open', actor: 'user', text: '同步排期', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, ownerId);
  const owned = f.ledger.messageProject(caller, f.projectId, '长回合 请把排期同步进本项目', {}, { ...ROUTER, messageId: ownerId });
  host.kick();
  const ownerTurn = await admittedCrossProject(host, f.projectId, owned.message_id!);
  assert.deepEqual(
    [ownerTurn?.origin, ownerTurn?.readOnly, ownerTurn?.fromProjectId, ownerTurn?.fromProjectName, ownerTurn?.hop, ownerTurn?.maxHops],
    ['owner', false, caller, '甲项目', 1, 3],
  );
  host.interrupt();
  await settled(owned.message_id!);

  // An internal event set this one going: the same project, the same policy, a read-only turn.
  const internalId = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-readonly', actor: 'runner', text: '任务结算', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, internalId);
  const internal = f.ledger.messageProject(caller, f.projectId, '长回合 结算一下', {}, { ...ROUTER, messageId: internalId });
  host.kick();
  const internalTurn = await admittedCrossProject(host, f.projectId, internal.message_id!);
  assert.deepEqual([internalTurn?.origin, internalTurn?.readOnly], ['internal', true]);
  host.interrupt();
  await settled(internal.message_id!);
});

test('the delivery turn is read from this project, even while another project is held mid-turn', HOST, async (t) => {
  // What made the case above flaky, made here without timing: a host runs one turn per project, and
  // `toolTokens()` lists every live process in no promised order. The sending project's Router is
  // held mid-turn on purpose (长回合 waits for the interrupt), so an admission read from the first
  // live process would be read from the other project — and the delivery's own turn, whose binding
  // the assertion is about, would never be looked at.
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  await host.start(1);
  const held = f.ledger.receiveMessage({ channel: 'console', externalId: 'held-open', actor: 'user', text: '长回合 先占住本项目的负责人', projectId: caller }).id;
  host.kick();
  await until(() => {
    const token = host.toolTokens().find((each) => host.projectOfToken(each) === caller);
    if (token === undefined) return false;
    const admission = host.admitTool(token) as { refused: string } | { done(): void };
    if ('refused' in admission) return false;
    admission.done();
    return true;
  }, '甲项目的负责人这一轮先占住');
  const sent = f.ledger.messageProject(caller, f.projectId, '长回合 把排期同步进本项目', {}, { ...ROUTER, messageId: held });
  host.kick();
  const turn = await admittedCrossProject(host, f.projectId, sent.message_id!);
  assert.deepEqual([turn?.origin, turn?.readOnly, turn?.fromProjectId], ['owner', false, caller]);
  host.interrupt();
  await settled(sent.message_id!);
});

// ---- The owner's page ----

test('GET and PUT /api/settings/project-messaging carry the whole policy with what the page renders it by', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const body = async (response: Response) => (await response.json()) as {
    policy: { enabled: boolean; maxHops: number; projects: Record<string, string> };
    projects: { id: string; name: string }[];
    hop_limit: number;
  };
  const initial = await body(await get('/api/settings/project-messaging'));
  assert.deepEqual(initial.policy, { enabled: true, maxHops: 3, projects: {} });
  assert.equal(initial.hop_limit, PROJECT_MESSAGE_HOP_LIMIT);
  assert.ok(initial.projects.some(({ id }) => id === caller) && initial.projects.some(({ id }) => id === target));

  const saved = await send('PUT', '/api/settings/project-messaging', {
    enabled: true, maxHops: 4, projects: { [target]: 'confirm' },
  });
  assert.equal(saved.status, 200);
  const after = await body(saved);
  assert.deepEqual(after.policy, { enabled: true, maxHops: 4, projects: { [target]: 'confirm' } });
  assert.deepEqual(f.ledger.getProjectMessagingPolicy().projects, { [target]: 'confirm' });
  // `open` is the default and is not written down.
  assert.deepEqual((await body(await send('PUT', '/api/settings/project-messaging', {
    enabled: true, maxHops: 3, projects: { [target]: 'open' },
  }))).policy.projects, {});
  // What the service refuses, it refuses with its own words.
  for (const [what, value] of [
    ['有不认识的字段', { enabled: true, maxHops: 3, projects: {}, mode: 'allowlist' }],
    ['maxHops 应为', { enabled: true, maxHops: 0, projects: {} }],
    ['入站策略只能是', { enabled: true, maxHops: 3, projects: { [target]: 'everything' } }],
    ['projects 应为', { enabled: true, maxHops: 3, projects: [] }],
  ] as [string, unknown][]) {
    const refused = await send('PUT', '/api/settings/project-messaging', value);
    assert.equal(refused.status, 400, what);
    const told = (await refused.json()) as { error: string };
    assert.match(told.error, /跨项目协作的设置有误/);
    assert.match(told.error, new RegExp(what));
  }
  // An entry naming a project nobody has is refused too, in the words of that check.
  const missing = await send('PUT', '/api/settings/project-messaging', { enabled: true, maxHops: 3, projects: { '无此项目': 'off' } });
  assert.equal(missing.status, 400);
  assert.match(((await missing.json()) as { error: string }).error, /不存在的项目/);
  assert.deepEqual(f.ledger.getProjectMessagingPolicy(), { enabled: true, maxHops: 3, projects: {} });
});

test('the old page for the read-only ask is gone, rather than answering a second way', async (t) => {
  const { get } = await consoleApp(t);
  assert.equal((await get('/api/settings/project-ask')).status, 404);
});

async function until<T>(read: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(20);
  }
}

// The admission one live turn of this host hands its process: what tells a read-only turn from an
// ordinary one, read from the ledger by the Host itself — and bound to the message it is working.
// The token is looked up by the project that owns this message, never by position: a host runs one
// turn per project at a time, and a settled cross-project delivery leaves a reply in the sending
// project's inbox (`settleProjectMessageReply`), which wakes that project's own Router as a turn
// of its own. So with more than one project in the ledger, `toolTokens()` — every live process,
// in no promised order — can hold another project's turn while this one's process is still
// starting, and `[0]` would read that other turn's binding instead of this message's.
async function admittedCrossProject(
  host: { admitTool(token: string | undefined): unknown; toolTokens(): string[]; projectOfToken(token: string | undefined): string | undefined },
  projectId: string,
  messageId: string,
): Promise<CrossProjectTurn | undefined> {
  const taken = await until(() => {
    const token = host.toolTokens().find((each) => host.projectOfToken(each) === projectId);
    if (token === undefined) return undefined;
    const admission = host.admitTool(token) as { refused: string } | { messageId: string; crossProject?: CrossProjectTurn; done(): void };
    if ('refused' in admission) return undefined;
    admission.done();
    return admission;
  }, `项目 ${projectId} 上处理这条消息的负责人进程开始受理工具`);
  assert.equal(taken.messageId, messageId, '受理的工具绑定在正在处理的这条消息上');
  return taken.crossProject;
}
// One service left halting on a delivery is the restart case: it is kept here rather than in the
// turn tests because it reads a ledger the service opened itself.
test('a delivery a restart left in processing is answered as unverified, once per delivery', { timeout: 60_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-message-restart-'));
  const before = openLedger(join(dataDir, 'ledger.db'));
  const caller = before.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = before.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const sent = before.messageProject(caller, target, '重启前的一条消息', {}, ROUTER);
  before.takeNextTurn(target);
  assert.equal(before.getMessage(sent.message_id!).state, 'processing');
  before.close();
  const tools = createTools({ ledger: undefined as never, runner: { interrupt: async () => 'ended', events: () => [], abandon: async () => {} }, logins: memoryLogins({}), machines: undefined as never, accept: noAccept });
  Object.assign(process.env, { FAKE_CLAUDE_LOG: join(dataDir, 'fake.log'), FAKE_CLAUDE_TOOLS: JSON.stringify(tools.names.map((name) => `mcp__tycho__${name}`)) });
  const service = await startService({ dataDir, port: 0, claude: [process.execPath, FAKE], dispatchIntervalMs: 50 });
  // The service goes down before the directory goes away: a Router still holding a file in it
  // would leave a directory nothing can remove.
  t.after(async () => {
    await service.stop();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await until(() => service.ledger.getMessage(sent.message_id!).state === 'unverified', '重启把遗留消息置为待核实');
  const replies = service.ledger.listMessages({ projectId: caller, limit: 20 })
    .filter(({ external_id: externalId }) => externalId.startsWith(PROJECT_MESSAGE_REPLY_PREFIX));
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.external_id, PROJECT_MESSAGE_REPLY_PREFIX + sent.delivery_id);
  const meta = projectMessageReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /服务重启/);
});

// The Host's own words are the only copy of the banner: what a console reader takes off a row is
// the same text the receiving Router read.
test('the banner is one text, and both readers parse the same metadata line', () => {
  const meta: ProjectMessageMeta = {
    delivery_id: '01D', from_project_id: 'p-a', from_project_name: '甲', from_lead_id: null,
    origin: 'external', hop: 2, max_hops: 3, thread_id: 'th', correlation_id: '01D',
    root_project_id: 'p-a', chain: ['p-a', 'p-b'], summary: '摘要', verified_decision_id: null, read_only: true,
  };
  const text = projectMessageText(meta, '正文', null);
  assert.equal(projectMessageMetaOf(text)!.delivery_id, '01D');
  assert.equal(splitMessageMeta(text).body.trimEnd().split('\n').at(-1), '正文');
  assert.match(text, /第 2\/3 跳/);
  assert.match(text, /外部触发/);
  assert.match(text, /只读边界/);
});
