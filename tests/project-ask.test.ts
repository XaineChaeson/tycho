// Guards the cross-project read-only ask (docs/design/project-sessions.md §4) against: a model
// naming itself as the caller, or a foreign project's decision as its own evidence (provenance
// taken from the model); an ask reaching a project that was never granted, a stopped one, or the
// asking project itself; an unanswered flood of asks; more than one hop (a project answering an
// ask asking on); an ask being merged into another turn's batch or steered into a turn under way;
// the answer going to an IM chat instead of the asking project, being sent twice, standing bigger
// than the budget, or letting a turn that never ended leave the asking project waiting forever.
// Each of those is one way this ends with nobody able to say what an answer is an answer to.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { MessageRow } from '../service/messages.ts';
import type { Ctx } from '../service/ledger.ts';
import { createTools } from '../service/tools.ts';
import { createMachines } from '../service/machines.ts';
import { openLedger, type Ledger } from '../service/ledger.ts';
import { InputError } from '../service/errors.ts';
import { createNotify } from '../service/notify.ts';
import { startService } from '../service/main.ts';
import { HIDDEN_TEXT } from '../runner/redact.ts';
import {
  DEFAULT_PROJECT_ASK_POLICY, PROJECT_ASK_CHANNEL, PROJECT_ASK_QUESTION_MAX_BYTES, PROJECT_ASK_REPLY_MAX_BYTES,
  PROJECT_ASK_REPLY_PREFIX, PROJECT_ASK_SUMMARY_MAX_CHARS, fromOwner, projectAskMetaOf, projectAskReplyMetaOf,
  splitMessageMeta,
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

// The two projects every case is about: 甲 asks, 乙 is asked, and an owner's own message is what
// makes an ask's provenance checkable.
function projects(t: TestContext) {
  const f = fixture(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const { id: ownerMessageId } = f.ledger.receiveMessage({
    channel: 'console', externalId: 'owner-1', actor: 'user', text: '把这件事问清楚再回来', projectId: caller,
  });
  const tools = minimalTools(f.ledger);
  // What the service does: the caller is the scope the process was bound to, and the message the
  // turn was taken under is the only thing that can make an ask the owner's own request.
  const call = (
    name: string,
    args: unknown = {},
    scope: { projectId: string; leadId?: string | null; isCrossProjectAsk?: boolean } = { projectId: caller },
  ) => tools.call(name, args, { ...ROUTER, messageId: ownerMessageId }, scope);
  const ask = async (args: unknown = {}) => {
    const result = await call('ask_project', args);
    return { text: result.content[0]!.text, isError: result.isError === true, result };
  };
  const allow = (mode: 'allowlist' | 'all_projects' = 'allowlist', pairs = [{ from: caller, to: target }]) =>
    f.ledger.setProjectAskPolicy({ enabled: true, mode, pairs }, USER);
  return { f, caller, target, ownerMessageId, tools, call, ask, allow };
}

const message = (f: ReturnType<typeof fixture>, id: string): MessageRow => f.ledger.getMessage(id);
const answered = (result: { text: string }) => JSON.parse(result.text) as { message_id: string; ask_id: string };

// ---- The policy the owner keeps (a `setting`, no schema change) ----

test('the policy is off until the owner says otherwise, and a pair is what lets a project through', async (t) => {
  const { f, caller, target, ask } = projects(t);
  assert.deepEqual(f.ledger.getProjectAskPolicy(), DEFAULT_PROJECT_ASK_POLICY);
  const closed = await ask({ project: target, question: '乙项目的排期是什么？' });
  assert.equal(closed.isError, true);
  assert.match(closed.text, /还没有开启/);
  // A stored policy that is off still lets nothing through, pair or no pair.
  f.ledger.setProjectAskPolicy({ enabled: false, mode: 'all_projects', pairs: [] }, USER);
  assert.equal((await ask({ project: target, question: '在吗' })).isError, true);
  // An allowlist with this pair: through. Without it: refused with what to do about it.
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }] }, USER);
  assert.equal((await ask({ project: target, question: '乙项目的排期是什么？' })).isError, false);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [] }, USER);
  const unpaired = await ask({ project: target, question: '乙项目的排期是什么？' });
  assert.equal(unpaired.isError, true);
  assert.match(unpaired.text, /白名单里没有/);
  // `all_projects` is its own deliberate step, not a bigger allowlist.
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'all_projects', pairs: [] }, USER);
  assert.equal((await ask({ project: target, question: '乙项目的排期是什么？' })).isError, false);
});

test('a stored pair naming a project that is gone is dropped when it is read, and refused when it is written', async (t) => {
  const { f, caller, target } = projects(t);
  f.force(`INSERT INTO setting (id, created_at, key, value_json) VALUES ('ask', 'now', 'project_ask_policy', ?)`,
    JSON.stringify({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }, { from: caller, to: 'gone-project' }, { from: caller, to: target }] }));
  assert.deepEqual(f.ledger.getProjectAskPolicy(), {
    enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }],
  });
  assert.throws(
    () => f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: '无此项目' }] }, USER),
    (err: unknown) => err instanceof InputError && /不存在的项目/.test(err.message),
  );
});

test('the policy is checked strictly, and a pair said twice is one pair', async (t) => {
  const { f, caller, target } = projects(t);
  const bad: [string, unknown][] = [
    ['应为', 'all'],
    ['mode', { enabled: true, mode: 'everything', pairs: [] }],
    ['enabled', { enabled: 'yes', mode: 'allowlist', pairs: [] }],
    ['pairs 应为', { enabled: true, mode: 'allowlist', pairs: 'none' }],
    ['pairs 的每一项', { enabled: true, mode: 'allowlist', pairs: ['甲项目'] }],
    ['都要填', { enabled: true, mode: 'allowlist', pairs: [{ from: '', to: target }] }],
    ['自己问自己', { enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: caller }] }],
    ['不认识的字段', { enabled: true, mode: 'allowlist', pairs: [], note: 'x' }],
  ];
  for (const [what, value] of bad) {
    assert.throws(
      () => f.ledger.setProjectAskPolicy(value, USER),
      (err: unknown) => err instanceof InputError && /跨项目问询的设置有误/.test(err.message) && err.message.includes(what),
      `应拒绝：${what}`,
    );
  }
  const once = f.ledger.setProjectAskPolicy({
    enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }, { from: caller, to: target }],
  }, USER);
  assert.deepEqual(once.pairs, [{ from: caller, to: target }], '同一对待只算一对');
  assert.deepEqual(
    f.peek<{ actor: string }>(`SELECT actor FROM change WHERE action = 'project_ask.policy'`).map(({ actor }) => actor),
    ['user'],
  );
});

// ---- The four guardrails of one ask ----

test('the target is a project id or an exact name, and the asking project itself is never a target', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const byName = await ask({ project: '乙项目', question: '排期？' });
  assert.equal(byName.isError, false, byName.text);
  assert.equal(answered(byName).message_id, answered(byName).message_id);
  const row = message(f, answered(byName).message_id);
  assert.equal(row.project_id, target);
  // An exact name that is the caller: refused before anything is written.
  const self = await ask({ project: '甲项目', question: '在吗' });
  assert.equal(self.isError, true);
  assert.match(self.text, /不能问自己/);
  // A name no project has: refused with what a name may be.
  const absent = await ask({ project: '丙项目', question: '在吗' });
  assert.equal(absent.isError, true);
  assert.match(absent.text, /没有这个项目/);
  // Two projects of one name: the id is the way out, and the refusal names them both.
  const twin = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const ambiguous = await ask({ project: '乙项目', question: '在吗' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.text, /有 2 个项目叫/);
  assert.ok(ambiguous.text.includes(target) && ambiguous.text.includes(twin));
  // The twin reached by its id: refused by the whitelist, not by the name.
  const twinUnpaired = await ask({ project: twin, question: '在吗' });
  assert.equal(twinUnpaired.isError, true);
  assert.match(twinUnpaired.text, /白名单里没有/);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: twin }] }, USER);
  assert.equal((await ask({ project: twin, question: '在吗' })).isError, false, '按 ID 仍然问得到');
  assert.equal((await ask({})).isError, true, 'project 与 question 都是必填');
});

test('a paused or archived target is refused, and an ask carries the asking project\'s own name and id', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  f.ledger.setProjectPaused(target, true, USER);
  const paused = await ask({ project: target, question: '在吗' });
  assert.equal(paused.isError, true);
  assert.match(paused.text, /已暂停/);
  f.ledger.setProjectPaused(target, false, USER);
  f.ledger.setProjectArchived(target, true, USER);
  const archived = await ask({ project: target, question: '在吗' });
  assert.equal(archived.isError, true);
  assert.match(archived.text, /已归档/);
  f.ledger.setProjectArchived(target, false, USER);
  const ok = await ask({ project: target, question: '在吗' });
  assert.equal(ok.isError, false);
  const meta = projectAskMetaOf(message(f, answered(ok).message_id).text)!;
  assert.deepEqual([meta.caller_project_id, meta.caller_project_name], [caller, '甲项目']);
});

test('a question past the byte budget, an empty one and a long summary are each refused by name', async (t) => {
  const { target, ask, allow } = projects(t);
  allow();
  const empty = await ask({ project: target, question: '   ' });
  assert.equal(empty.isError, true);
  assert.match(empty.text, /不能为空/);
  const long = await ask({ project: target, question: '字'.repeat(PROJECT_ASK_QUESTION_MAX_BYTES) });
  assert.equal(long.isError, true);
  assert.match(long.text, new RegExp(`最多 ${PROJECT_ASK_QUESTION_MAX_BYTES} 字节`));
  // Exactly the budget, in ASCII: the boundary itself passes.
  assert.equal((await ask({ project: target, question: 'a'.repeat(PROJECT_ASK_QUESTION_MAX_BYTES) })).isError, false);
  const summary = await ask({ project: target, question: '在吗', summary: '要'.repeat(PROJECT_ASK_SUMMARY_MAX_CHARS + 1) });
  assert.equal(summary.isError, true);
  assert.match(summary.text, new RegExp(`摘要最多 ${PROJECT_ASK_SUMMARY_MAX_CHARS} 个字`));
});

test('a caller may ask one target three times unanswered, and not a fourth time', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const pending: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const asked = await ask({ project: target, question: `第 ${index + 1} 个问题` });
    assert.equal(asked.isError, false, asked.text);
    pending.push(answered(asked).message_id);
  }
  const fourth = await ask({ project: target, question: '第四个问题' });
  assert.equal(fourth.isError, true);
  assert.match(fourth.text, /已经有 3 条问询/);
  // Another project asking the same target is not held back by 甲's queue.
  const other = f.ledger.createProject({ name: '丁项目', loginMode: 'all' }, USER);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'all_projects', pairs: [] }, USER);
  const tools = minimalTools(f.ledger);
  assert.ok(!(await tools.call('ask_project', { project: target, question: '丁的问' }, ROUTER, { projectId: other })).isError);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'project_ask' AND actor = ?`, other).length, 1);
  // An answered one no longer counts: the cap is on what is unanswered.
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, pending[0]!);
  assert.equal((await ask({ project: target, question: '第五个问题' })).isError, false);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'project_ask' AND actor = ? AND state = 'received'`, caller).length, 3);
});

// ---- Provenance, and the decision a caller cites ----

test('the caller is the scope the process was bound to, and only the owner\'s own message is its origin', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  // The schema has no field for the caller: a model naming one is refused before it reaches here.
  const named = await ask({ project: target, question: '在吗', caller_project_id: '乙项目' });
  assert.equal(named.isError, true);
  assert.match(named.text, /caller_project_id/);
  const asked = await ask({ project: target, question: '在吗' });
  const meta = projectAskMetaOf(message(f, answered(asked).message_id).text)!;
  assert.equal(meta.caller_project_id, caller, '发起方由作用域派生');
  assert.equal(meta.caller_lead_id, null);
  assert.equal(meta.origin_owner_message_id, f.peek<{ id: string }>(`SELECT id FROM message WHERE channel = 'console'`)[0]!.id);
  // A turn taken under an internal event is the service's words, so no origin is claimed.
  const { id: internalId } = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-1', actor: 'runner', text: '任务结算', projectId: caller });
  const tools = minimalTools(f.ledger);
  const result = await tools.call('ask_project', { project: target, question: '在吗' }, { ...ROUTER, messageId: internalId }, { projectId: caller });
  assert.equal(result.isError, undefined);
  const second = projectAskMetaOf(message(f, answered({ text: result.content[0]!.text }).message_id).text)!;
  assert.equal(second.origin_owner_message_id, null, '内部事件不是主人的原话');
});

test('a decision the caller cites is verified by the ledger, and a foreign or task-level one is refused', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const mine = f.ledger.openProjectDecision(caller, {
    title: '甲项目的路线', mode: 'blocking', questions: [{ question: '走哪条路？', options: ['一', '二'], recommend: 0 }],
  }, USER);
  f.ledger.answerApproval(mine.id, ['一'], 'user', 'console');
  const verified = await ask({ project: target, question: '按这条路，乙项目怎么接？', decision_id: mine.id });
  assert.equal(verified.isError, false, verified.text);
  assert.equal((JSON.parse(verified.text) as { verified_decision_id: string }).verified_decision_id, mine.id);
  const body = message(f, answered(verified).message_id).text;
  assert.match(body, /账本核验的决策原件/);
  assert.match(body, /仅供参考，非目标项目授权/);
  assert.match(body, /Q1: 走哪条路？/);
  assert.match(body, /A1: 一/);
  // A decision of the other project: never evidence for this caller.
  const foreign = f.ledger.openProjectDecision(target, {
    title: '乙项目的路线', mode: 'blocking', questions: [{ question: '乙怎么走？' }],
  }, USER);
  const forged = await ask({ project: target, question: '看这个决策', decision_id: foreign.id });
  assert.equal(forged.isError, true);
  assert.match(forged.text, /找不到本项目已拍板的项目级决策/);
  // A task-level approval of this project is not a project-level decision either.
  const task = f.ledger.createTask({ projectId: caller, title: '一项工作', goal: '目标' }, USER);
  f.force(`INSERT INTO approval (id, created_at, task_id, project_id, title, task_revision, questions_json, state, mode)
    VALUES ('a-task', 'now', ?, ?, '任务级', 1, '[{"question":"行不行？"}]', 'open', 'blocking')`, task.id, caller);
  assert.equal((await ask({ project: target, question: '看这个', decision_id: 'a-task' })).isError, true);
  // A decision id that names nothing at all.
  assert.equal((await ask({ project: target, question: '看这个', decision_id: 'not-a-decision' })).isError, true);
  // Without one, nothing is attached.
  const plain = await ask({ project: target, question: '只是问一句' });
  assert.equal(projectAskMetaOf(message(f, answered(plain).message_id).text)!.verified_decision_id, null);
});

// ---- The message that lands, and the turn it gets ----

test('the ask lands in the target project\'s inbox on its own channel, as a read-only question', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const asked = await ask({ project: target, question: '乙项目这周的排期是什么？\n期望回答：里程碑与风险', summary: '周排期' });
  assert.equal(asked.isError, false, asked.text);
  const payload = JSON.parse(asked.text) as { asked: boolean; ask_id: string; message_id: string; async: boolean };
  assert.deepEqual([payload.asked, payload.async], [true, true]);
  const row = message(f, payload.message_id);
  assert.deepEqual(
    [row.channel, row.direction, row.state, row.project_id, row.lead_id, row.actor, row.task_id, row.basis],
    [PROJECT_ASK_CHANNEL, 'in', 'received', target, null, caller, null, 'object'],
  );
  assert.equal(row.external_id, `project_ask:${payload.ask_id}`);
  assert.ok(row.text.includes('乙项目这周的排期是什么？'));
  assert.ok(row.text.includes('期望回答：里程碑与风险'), '期望回答要点随问询送达');
  assert.match(row.text, /只读边界/);
  assert.match(row.text, /不得因此擅自执行写操作/);
  assert.match(row.text, /本回合不提供 ask_project/);
  assert.equal(projectAskMetaOf(row.text)!.summary, '周排期');
  assert.equal(fromOwner(PROJECT_ASK_CHANNEL), false, '外部问询不是主人说的话');
  // The second text block is the asynchronous contract, and content[0] stays structured.
  const blocks = asked.result.content as { text: string }[];
  assert.equal(blocks.length, 2);
  assert.match(blocks[1]!.text, /异步契约/);
  assert.match(blocks[1]!.text, /不要轮询/);
});

test('an ask is a turn of its own: never merged with an internal event, and never steered', async (t) => {
  const { f, target, ask, allow } = projects(t);
  allow();
  const first = answered(await ask({ project: target, question: '第一个问题' }));
  const behind = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-behind', actor: 'runner', text: '结算', projectId: target });
  const alone = f.ledger.takeNextTurn(target)!;
  assert.equal(alone.message.id, first.message_id);
  assert.deepEqual(alone.attached, [], '跨项目问询不与内部事件合批');
  f.ledger.finishMessage(first.message_id, 'processed');
  const eventTurn = f.ledger.takeNextTurn(target)!;
  assert.equal(eventTurn.message.id, behind.id);
  f.ledger.finishMessage(behind.id, 'processed');
  // An internal event first, the ask behind it: the event's turn does not swallow the ask.
  const ahead = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-ahead', actor: 'runner', text: '结算', projectId: target });
  const second = answered(await ask({ project: target, question: '第二个问题' }));
  const aheadTurn = f.ledger.takeNextTurn(target)!;
  assert.equal(aheadTurn.message.id, ahead.id);
  assert.deepEqual(aheadTurn.attached, []);
  f.ledger.finishMessage(ahead.id, 'processed');
  const askTurn = f.ledger.takeNextTurn(target)!;
  assert.equal(askTurn.message.id, second.message_id);
  assert.deepEqual(askTurn.attached, []);
  assert.ok(askTurn.message.text.startsWith('[跨项目只读问询]'), '固定服务端包装');
  f.ledger.finishMessage(second.message_id, 'processed');
  // In a steer's queue: the run stops at the ask, so no steer ever carries it into another turn.
  const third = answered(await ask({ project: target, question: '第三个问题' }));
  assert.deepEqual(f.ledger.peekSteerableMessages(target), [], '问询排在最前时不插任何人');
  const taken = f.ledger.takeNextTurn(target)!;
  assert.equal(taken.message.id, third.message_id);
  f.ledger.finishMessage(third.message_id, 'processed');
  // A word ahead of the ask is offered; the run stops before the ask.
  const aheadInternal = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-last', actor: 'runner', text: '结算', projectId: target });
  const fourth = answered(await ask({ project: target, question: '第四个问题' }));
  const steerable = f.ledger.peekSteerableMessages(target);
  assert.deepEqual(steerable.map(({ id }) => id), [aheadInternal.id]);
  assert.ok(!steerable.some(({ id }) => id === fourth.message_id), '问询不会被插进别人的回合');
});

// ---- One hop, static and dynamic ----

test('ask_project is hidden while a turn is answering an ask, and refused outright at the call', async (t) => {
  const { f, tools, caller, target, ask, allow } = projects(t);
  allow();
  const here = { projectId: caller };
  assert.ok(tools.namesFor(here).includes('ask_project'));
  assert.ok(tools.list(here).some(({ name }) => name === 'ask_project'));
  const inside = { projectId: caller, isCrossProjectAsk: true };
  assert.ok(!tools.namesFor(inside).includes('ask_project'), '静态隐藏');
  assert.ok(!tools.list(inside).some(({ name }) => name === 'ask_project'));
  const refused = await tools.call('ask_project', { project: target, question: '再问一个' }, ROUTER, inside);
  assert.equal(refused.isError, true, '动态硬拒：进程缓存了旧清单也拦得住');
  assert.match(refused.content[0]!.text, /最多 1 跳/);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'project_ask'`).length, 0, '被硬拒的调用什么都没写');
  // A lead never gets it either: the guardrail is for the project's own Router.
  const lead = { projectId: caller, leadId: 'lead-1' };
  assert.ok(!tools.namesFor(lead).includes('ask_project'));
  assert.equal((await tools.call('ask_project', { project: target, question: 'x' }, ROUTER, lead)).isError, true);
  assert.equal((await ask({ project: target, question: '正常的一问' })).isError, false);
});

// ---- The answer that comes back ----

test('the answer comes back to the asking project redacted, cut to the budget and exactly once', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const asked = answered(await ask({ project: target, question: '问一句' }));
  const askMessage = f.ledger.takeNextTurn(target)!.message;
  assert.equal(askMessage.id, asked.message_id);
  const reply = f.ledger.settleProjectAskReply(askMessage, { status: 'processed', replyText: '乙项目的答复正文', replyMessageId: 'reply-of-b' })!;
  assert.deepEqual(
    [reply.channel, reply.direction, reply.state, reply.project_id, reply.external_id],
    ['internal', 'in', 'received', caller, PROJECT_ASK_REPLY_PREFIX + asked.message_id],
  );
  const meta = projectAskReplyMetaOf(reply.text)!;
  assert.deepEqual(
    [meta.status, meta.target_project_id, meta.target_project_name, meta.reply_message_id, meta.truncated, meta.reason],
    ['processed', target, '乙项目', 'reply-of-b', false, null],
  );
  assert.match(splitMessageMeta(reply.text).body, /乙项目的答复正文/);
  // Idempotent: a second settlement of the same ask sends nothing and rewrites nothing.
  assert.equal(f.ledger.settleProjectAskReply(askMessage, { status: 'processed', replyText: '又一次' }), null);
  assert.equal(f.ledger.settleProjectAskReply(askMessage, { status: 'unverified', reason: '再标一次' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = 'internal' AND external_id LIKE 'project_ask_reply:%'`).length, 1);
  assert.equal(f.ledger.getMessage(reply.id).text, reply.text, '先到的那一份没有被改写');
  // A plain internal message is nobody's ask.
  const plain = f.ledger.receiveMessage({ channel: 'internal', externalId: 'plain', actor: 'runner', text: '结算', projectId: target });
  assert.equal(f.ledger.settleProjectAskReply(message(f, plain.id), { status: 'processed', replyText: '不是答复' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE external_id = 'project_ask_reply:plain'`).length, 0);
});

test('what the answer may not say is cut to the byte budget, and the cut names where the whole text is', async (t) => {
  const { f, target, ask, allow } = projects(t);
  allow();
  const asked = answered(await ask({ project: target, question: '长答复' }));
  const askMessage = f.ledger.takeNextTurn(target)!.message;
  const token = 'a'.repeat(64);
  const reply = f.ledger.settleProjectAskReply(askMessage, {
    status: 'processed',
    replyText: `开头 ${token} ${'字'.repeat(6_000)}`,
    replyMessageId: 'reply-long',
  })!;
  const body = splitMessageMeta(reply.text).body;
  assert.ok(Buffer.byteLength(body, 'utf8') <= PROJECT_ASK_REPLY_MAX_BYTES, `正文 ${Buffer.byteLength(body, 'utf8')} 字节`);
  assert.ok(!body.includes('\uFFFD'), '截断不留下半个码点');
  assert.equal(projectAskReplyMetaOf(reply.text)!.truncated, true);
  assert.match(body, /内容已截断/);
  assert.match(body, /reply-long/, '截断时指到哪里读全文');
  assert.ok(!body.includes(token), '机器加入材料不随答复外流');
  assert.ok(body.includes(HIDDEN_TEXT));
});

test('an answer for a caller that is gone or put away is not written at all', async (t) => {
  const { f, caller, target, ask, allow } = projects(t);
  allow();
  const asked = answered(await ask({ project: target, question: '问一句' }));
  const askMessage = f.ledger.takeNextTurn(target)!.message;
  f.ledger.setProjectArchived(caller, true, USER);
  assert.equal(f.ledger.settleProjectAskReply(askMessage, { status: 'processed', replyText: '答复' }), null);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE external_id = ?`, PROJECT_ASK_REPLY_PREFIX + asked.message_id).length, 0);
  f.ledger.setProjectArchived(caller, false, USER);
  // The same ask, once the caller is back: written once.
  assert.equal(f.ledger.settleProjectAskReply(askMessage, { status: 'processed', replyText: '答复' })!.project_id, caller);
  // A caller that was deleted outright: the answer has nowhere to go and blocks nothing.
  f.ledger.setProjectArchived(caller, true, USER);
  f.ledger.deleteProject(caller, '甲项目', USER);
  assert.equal(f.ledger.settleProjectAskReply(askMessage, { status: 'processed', replyText: '又一次' }), null);
});

test('an ask that was not confirmed is answered as that, in the asking project\'s own words', async (t) => {
  const { f, target, ask, allow } = projects(t);
  allow();
  const asked = answered(await ask({ project: target, question: '问一句' }));
  const askMessage = f.ledger.takeNextTurn(target)!.message;
  const reply = f.ledger.settleProjectAskReply(askMessage, { status: 'unverified', reason: '目标项目的负责人这一轮没有正常结束' })!;
  const meta = projectAskReplyMetaOf(reply.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /没有正常结束/);
  assert.match(splitMessageMeta(reply.text).body, /未确认完成|无法确认/);
  assert.deepEqual([meta.reply_message_id, meta.truncated], [null, false]);
});

test('a cross-project ask never reaches an IM chat', async (t) => {
  const { f, target, ask, allow } = projects(t);
  allow();
  f.ledger.setWhitelist({ wecom: ['owner'], console: ['console'] }, USER);
  const sent: string[] = [];
  const notify = createNotify({ ledger: f.ledger, owner: () => 'owner', direct: async (text) => { sent.push(text); }, log: () => {} });
  const asked = answered(await ask({ project: target, question: '问一句' }));
  const askMessage = message(f, asked.message_id);
  const out = f.ledger.writeOutbound({ channel: PROJECT_ASK_CHANNEL, text: '答复', final: true, replyTo: askMessage.id });
  notify.finalReply(askMessage, out);
  notify.unverified(askMessage);
  assert.deepEqual(sent, [], '被问的项目不为外部问询打扰主人');
  assert.equal(f.peek(`SELECT 1 FROM outbox`).length, 0);
});

// ---- The three ways a turn ends ----

test('an ask a turn answered comes back to the asking project by itself', HOST, async (t) => {
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: f.projectId }] }, USER);
  const asked = f.ledger.askProject(caller, f.projectId, '乙项目这周的排期是什么？', {}, ROUTER);
  await host.start(1);
  assert.equal(await settled(asked.message_id), 'processed');
  const replies = f.peek<{ external_id: string; text: string }>(`SELECT external_id, text FROM message WHERE channel = 'internal' AND external_id LIKE 'project_ask_reply:%'`);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.external_id, PROJECT_ASK_REPLY_PREFIX + asked.message_id);
  const meta = projectAskReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'processed');
  assert.equal(meta.target_project_id, f.projectId);
  assert.equal(meta.truncated, false);
  assert.match(splitMessageMeta(replies[0]!.text).body, /回复：/, '目标项目这一轮的最终回复就是答复');
  assert.equal(f.ledger.getMessage(asked.message_id).state, 'processed');
});

test('an ask whose turn keeps losing the network is answered as unconfirmed only once the retries are spent', HOST, async (t) => {
  const context = hostSetup(t, { FAKE_CLAUDE_NETWORK_WORD: 'FLAKE' }, { transientRetryDelaysMs: [500, 500, 500] });
  const { f, host, settled, send } = context;
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: f.projectId }] }, USER);
  await host.start(1);
  // A first turn opens the context, so the ask's own turn is the one that loses the link.
  await settled(send('先来一条'));
  const asked = f.ledger.askProject(caller, f.projectId, 'FLAKE 乙项目这周的排期是什么？', {}, ROUTER);
  const replies = () => f.peek(`SELECT 1 FROM message WHERE external_id LIKE 'project_ask_reply:%'`).length;

  // The ask goes back to the queue and is tried again: the asking project must not be told it was
  // unconfirmed while a retry is still coming.
  await until(() => f.peek(`SELECT 1 FROM change WHERE action = 'message.requeue'`).length >= 1, '问询回到队列');
  assert.equal(replies(), 0, '重试期间不得提前回投失败回执');
  assert.deepEqual(f.ledger.getMessage(asked.message_id).state, 'received');

  assert.equal(await settled(asked.message_id), 'unverified');
  assert.equal(replies(), 1);
  const replied = f.peek<{ text: string }>(`SELECT text FROM message WHERE external_id = ?`, PROJECT_ASK_REPLY_PREFIX + asked.message_id);
  assert.equal(projectAskReplyMetaOf(replied[0]!.text)!.status, 'unverified');
});

test('an ask whose turn died is answered as unconfirmed, not left waiting', HOST, async (t) => {
  const { f, host, settled } = hostSetup(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  f.ledger.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: f.projectId }] }, USER);
  // The stand-in CLI ends the turn mid-way on this word, as a process that died does.
  const asked = f.ledger.askProject(caller, f.projectId, '崩溃', {}, ROUTER);
  await host.start(1);
  assert.equal(await settled(asked.message_id), 'unverified');
  const replies = f.peek<{ text: string }>(`SELECT text FROM message WHERE channel = 'internal' AND external_id LIKE 'project_ask_reply:%'`);
  assert.equal(replies.length, 1);
  const meta = projectAskReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /没有正常结束/);
});

test('an ask a restart left in processing is answered as unverified, once per ask', { timeout: 60_000 }, async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tycho-ask-restart-'));
  // The ledger the service's start-up reads: one ask left mid-turn by a crash, and the asking
  // project waiting for an answer that was never written.
  const before = openLedger(join(dataDir, 'ledger.db'));
  const caller = before.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = before.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  before.setProjectAskPolicy({ enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }] }, USER);
  const asked = before.askProject(caller, target, '重启前的一问', {}, ROUTER);
  before.takeNextTurn(target);
  assert.equal(before.getMessage(asked.message_id).state, 'processing');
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
  await until(() => service.ledger.getMessage(asked.message_id).state === 'unverified', '重启把遗留问询置为待核实');
  const replies = service.ledger.listMessages({ projectId: caller, limit: 20 })
    .filter(({ external_id: externalId }) => externalId.startsWith(PROJECT_ASK_REPLY_PREFIX));
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.external_id, PROJECT_ASK_REPLY_PREFIX + asked.message_id);
  const meta = projectAskReplyMetaOf(replies[0]!.text)!;
  assert.equal(meta.status, 'unverified');
  assert.match(meta.reason!, /服务重启/);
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

// ---- The owner's page ----

test('GET and PUT /api/settings/project-ask carry the whole policy with what the page renders it by', async (t) => {
  const { f, get, send } = await consoleApp(t);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const target = f.ledger.createProject({ name: '乙项目', loginMode: 'all' }, USER);
  const body = async (response: Response) => (await response.json()) as {
    enabled: boolean; mode: string; pairs: { from: string; to: string }[]; projects: { id: string; name: string }[];
  };
  const initial = await body(await get('/api/settings/project-ask'));
  assert.deepEqual([initial.enabled, initial.mode, initial.pairs], [false, 'allowlist', []]);
  assert.deepEqual(initial.projects.map(({ name }) => name).sort(), ['乙项目', '甲项目', '试跑']);

  const saved = await send('PUT', '/api/settings/project-ask', { enabled: true, mode: 'allowlist', pairs: [{ from: caller, to: target }] });
  assert.equal(saved.status, 200);
  const after = await body(saved);
  assert.deepEqual([after.enabled, after.mode], [true, 'allowlist']);
  assert.deepEqual(after.pairs, [{ from: caller, to: target }]);
  assert.deepEqual(f.ledger.getProjectAskPolicy().pairs, [{ from: caller, to: target }]);

  // A pair that asks itself, names nobody, or is malformed: each refused with its reason.
  const selfPair = await send('PUT', '/api/settings/project-ask', { enabled: true, mode: 'allowlist', pairs: [{ from: target, to: target }] });
  assert.equal(selfPair.status, 400);
  assert.match((await selfPair.json() as { error: string }).error, /跨项目问询的设置有误/);
  assert.equal((await send('PUT', '/api/settings/project-ask', { enabled: true, mode: 'all_projects', pairs: [{ from: caller, to: '无此项目' }] })).status, 400);
  assert.equal((await send('PUT', '/api/settings/project-ask', { enabled: true, mode: 'everything', pairs: [] })).status, 400);
  assert.equal((await send('PUT', '/api/settings/project-ask', { enabled: true, mode: 'allowlist', pairs: [], extra: 1 })).status, 400);
  // A pair naming a project the owner has since deleted: read as gone, not as a permission.
  f.ledger.deleteProject(target, '乙项目', USER);
  const filtered = await body(await get('/api/settings/project-ask'));
  assert.deepEqual(filtered.pairs, []);
  assert.deepEqual(f.ledger.getProjectAskPolicy().pairs, []);
});
