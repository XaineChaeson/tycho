// Guards zero-config delivery against dormant settings, fabricated provenance, self-delivery,
// writes from an external turn, executable legacy approvals, duplicate replies, and replies
// emitted while a transiently interrupted turn is still scheduled to retry.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { MessageRow } from '../service/messages.ts';
import type { Ctx } from '../service/ledger.ts';
import { createTools, CROSS_PROJECT_READ_ONLY_TOOLS, CROSS_PROJECT_WRITE_TOOLS, type CrossProjectTurn, type Scope } from '../service/tools.ts';
import { createMachines } from '../service/machines.ts';
import { openLedger, type Ledger } from '../service/ledger.ts';
import { InputError } from '../service/errors.ts';
import { createNotify } from '../service/notify.ts';
import { startService } from '../service/main.ts';
import { HIDDEN_TEXT } from '../runner/redact.ts';
import {
  PROJECT_MESSAGE_CHANNEL,
  PROJECT_MESSAGE_MAX_BYTES, PROJECT_MESSAGE_REPLY_MAX_BYTES, PROJECT_MESSAGE_REPLY_PREFIX, PROJECT_MESSAGE_SUMMARY_MAX_CHARS,
  fromOwner, projectMessageMetaOf, projectMessageOriginOf, projectMessageReplyMetaOf, projectMessageText,
  splitMessageMeta, type ProjectMessageMeta, type ProjectMessageOrigin,
} from '../shared/triggers.ts';
import { accepting, fixture, memoryLogins, noAccept, USER } from './helpers.ts';
import { consoleApp } from './console-helpers.ts';
import { options as hostOptions, setup as hostSetup } from './session-host-fixture.ts';
import { seedPage } from './wiki-seed.ts';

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
  return { f, caller, target, ownerMessageId, tools, call, send };
}

const message = (f: ReturnType<typeof fixture>, id: string): MessageRow => f.ledger.getMessage(id);
const delivered = (result: { text: string }) =>
  JSON.parse(result.text) as { message_id: string; delivery_id: string; origin: string };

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

test('delivery is zero-config and old setting rows cannot disable or hold it', async (t) => {
  const { f, caller, target, send } = projects(t);
  assert.equal((await send({ project: target, message: '首次同步' })).isError, false);
  const obsolete = [
    ['project_messaging_policy', JSON.stringify({ enabled: false, projects: { [target]: 'confirm' } })],
    ['project_ask_policy', JSON.stringify({ enabled: false, mode: 'allowlist', pairs: [] })],
  ];
  for (const [key, value] of obsolete) {
    f.force(`INSERT INTO setting (id, created_at, key, value_json) VALUES (?, 'now', ?, ?)`, key!, key!, value!);
  }
  const sent = await send({ project: target, message: '继续同步' });
  assert.equal(sent.isError, false, sent.text);
  const payload = delivered(sent);
  assert.equal(message(f, payload.message_id).project_id, target);
  assert.equal(message(f, payload.message_id).actor, caller);
  for (const key of ['pending_confirmation', 'target_inbound']) assert.equal(Object.hasOwn(payload, key), false);
  assert.equal(f.peek(`SELECT id FROM approval`).length, 0);
  assert.deepEqual(f.peek<{ key: string; value_json: string }>(
    `SELECT key, value_json FROM setting WHERE key IN ('project_messaging_policy', 'project_ask_policy') ORDER BY key DESC`,
  ).map(({ key, value_json }) => [key, value_json]), obsolete);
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

test('a stopped project refuses delivery without queueing', async (t) => {
  const { f, caller, target, send } = projects(t);
  f.ledger.setProjectPaused(target, true, USER);
  assert.match((await send({ project: target, message: '在吗' })).text, /已暂停/);
  f.ledger.setProjectPaused(target, false, USER);
  f.ledger.setProjectArchived(target, true, USER);
  assert.match((await send({ project: target, message: '在吗' })).text, /已归档/);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, 0);
  f.ledger.setProjectArchived(target, false, USER);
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

test('one turn can send seven messages without changing the self-delivery rule', async (t) => {
  const { f, caller, target, send } = projects(t);
  for (let index = 0; index < 7; index += 1) {
    const result = await send({ project: target, message: `第 ${index + 1} 条` });
    assert.equal(result.isError, false, result.text);
  }
  const self = await send({ project: caller, message: '不能自投' });
  assert.equal(self.isError, true);
  assert.match(self.text, /不能发给自己/);
  assert.equal(f.peek(`SELECT 1 FROM message WHERE channel = ?`, PROJECT_MESSAGE_CHANNEL).length, 7);
});

test('a thread can visit seven receiving turns and keeps its correlation and provenance', async (t) => {
  const { f, caller, target, ownerMessageId } = projects(t);
  const first = deliveredBy(f, caller, target, '同步', { ...ROUTER, messageId: ownerMessageId });
  let previous = first;
  for (let index = 1; index < 7; index += 1) {
    const sendFrom = previous.row.project_id!;
    const sendTo = sendFrom === target ? caller : target;
    previous = deliveredBy(f, sendFrom, sendTo, '补充同步', { ...ROUTER, messageId: previous.row.id });
    assert.equal(previous.meta.thread_id, first.meta.thread_id);
    assert.equal(previous.meta.correlation_id, first.meta.correlation_id);
    assert.equal(previous.meta.origin, 'owner');
  }
  for (const removed of ['hop', 'max_hops', 'root_project_id', 'chain']) {
    assert.equal(Object.hasOwn(previous.meta, removed), false, removed);
  }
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
  // Wave 2E-5: an external inbound turn (or any mixed batch containing an external message) is
  // mechanically refused from invoking `message_project` (`delegate_write`) via MCP tools, while
  // ledger-level `messageProject` provenance still composes `external > owner > internal`.
  const fromInboundTool = await send({ project: target, message: '外部同步' }, { projectId: caller }, { ...ROUTER, messageId: 'inbound-1' });
  assert.equal(fromInboundTool.isError, true);
  assert.match(fromInboundTool.text, /只读模式/);
  const fromInboundLedger = f.ledger.messageProject(caller, target, '外部同步', {}, { ...ROUTER, messageId: 'inbound-1' });
  assert.equal(projectMessageMetaOf(message(f, fromInboundLedger.message_id!).text)!.origin, 'external');

  // A mixed batch takes the least surprising reading: anything from outside wins, then the
  // owner's own words, then the service's.
  const { id: ownerTwo } = f.ledger.receiveMessage({ channel: 'console', externalId: 'owner-2', actor: 'user', text: '再看看', projectId: caller });
  const mixed = await send({ project: target, message: '混合批次' }, { projectId: caller }, { ...ROUTER, messageId: internalId, messageIds: [internalId, ownerTwo] });
  assert.equal(projectMessageMetaOf(message(f, delivered(mixed).message_id!).text)!.origin, 'owner');
  const mixedOutTool = await send({ project: target, message: '混合批次二' }, { projectId: caller }, { ...ROUTER, messageId: ownerTwo, messageIds: [ownerTwo, 'inbound-1'] });
  assert.equal(mixedOutTool.isError, true);
  assert.match(mixedOutTool.text, /只读模式/);
  const mixedOutLedger = f.ledger.messageProject(caller, target, '混合批次二', {}, { ...ROUTER, messageId: ownerTwo, messageIds: [ownerTwo, 'inbound-1'] });
  assert.equal(projectMessageMetaOf(message(f, mixedOutLedger.message_id!).text)!.origin, 'external');
  // A turn whose messages nobody can read is nobody's word.
  assert.equal(projectMessageOriginOf([]), 'internal');
  assert.equal(projectMessageOriginOf([{ channel: 'internal', actor: 'console', text: 'x' }]), 'owner', '主人拍板的决策唤醒是主人的');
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
  assert.equal(payload.origin, 'owner');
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
  assert.doesNotMatch(row.text, /第 \d+\/\d+ 跳|只读边界/);
  assert.match(row.text, /答复会自动回到/);
  assert.match(row.text, /无需再发客套消息/);
  assert.equal(projectMessageMetaOf(row.text)!.summary, '周排期');
  assert.equal(fromOwner(PROJECT_MESSAGE_CHANNEL), false, '跨项目消息不是主人说的话');
  const blocks = sent.result.content as { text: string }[];
  assert.equal(blocks.length, 2);
  assert.match(blocks[1]!.text, /异步契约/);
  assert.match(blocks[1]!.text, /不要轮询/);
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
  const { tools, target } = projects(t);
  const readOnly: CrossProjectTurn = {
    origin: 'external',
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
  const open: CrossProjectTurn = { origin: 'owner' };
  const owned = { projectId: target, crossProject: open };
  assert.ok(tools.namesFor(owned).includes('create_task'));
  const wrongArgs = await tools.call('get_task', { task_id: 'nope' }, ROUTER, owned);
  assert.equal(wrongArgs.isError, true, '参数错是参数错');
  assert.doesNotMatch(wrongArgs.content[0]!.text, /只读模式/, '不是只读拒绝');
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

test('opening an older ledger closes only pending retired delivery cards once during v66 → v67 upgrade and keeps their history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tycho-msg-v66-'));
  const opened: Ledger[] = [];
  t.after(() => {
    for (const item of opened) item.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const ledgerPath = join(dir, 'ledger.db');
  const caller = '01J00000000000000000000001';
  const target = '01J00000000000000000000002';
  const action = { kind: 'deliver_project_message', delivery: {
    to_project_id: target, body: '旧消息',
    decision_text: null, meta: {
      delivery_id: 'legacy-delivery', from_project_id: caller, from_project_name: '甲项目',
      origin: 'external', summary: '旧消息', read_only: false,
    },
  } };
  const questions = [{ question: '旧跨项目消息', options: ['批准投递并执行', '仅只读答复', '拒绝'] }];
  {
    using v66 = new DatabaseSync(ledgerPath);
    v66.exec('PRAGMA foreign_keys = ON');
    v66.exec(readFileSync(new URL('./fixtures/ledger/schema-v66.sql', import.meta.url), 'utf8'));
    v66.prepare(`INSERT INTO project (id, created_at, name, login_mode) VALUES (?, '2026-12-06T00:00:00.000Z', ?, 'all')`).run(caller, '甲项目');
    v66.prepare(`INSERT INTO project (id, created_at, name, login_mode) VALUES (?, '2026-12-06T00:00:00.000Z', ?, 'all')`).run(target, '乙项目');
    const insertApproval = v66.prepare(
      `INSERT INTO approval (id, created_at, project_id, title, questions_json, state, mode, answers_json, action_json)
       VALUES (?, '2026-12-06T00:00:00.000Z', ?, ?, ?, ?, 'blocking', ?, ?)`,
    );
    insertApproval.run('ap-old', target, '跨项目消息待确认', JSON.stringify(questions), 'open', null, JSON.stringify(action));
    insertApproval.run('ap-ordinary', caller, '普通决策', JSON.stringify(questions), 'open', null, null);
    insertApproval.run('historic-rejected', target, '曾经拒绝的消息', JSON.stringify(questions), 'answered', '["拒绝"]', JSON.stringify(action));
  }

  const upgraded = openLedger(ledgerPath, { log: () => {} });
  opened.push(upgraded);
  upgraded.setWhitelist({ console: ['user'] }, USER);
  assert.equal(upgraded.getApprovalCard('ap-old')?.state, 'closed');
  assert.equal(upgraded.getApprovalCard('ap-ordinary')?.state, 'open');
  assert.equal(upgraded.getApprovalCard('historic-rejected')?.answers_json, '["拒绝"]');
  assert.deepEqual(upgraded.answerApproval('ap-old', ['批准投递并执行'], 'user', 'console'), { status: 'closed' });
  upgraded.close();
  opened.pop();

  // Reopening an already-v67 ledger does not re-scan or add duplicate approval.close rows.
  const reopened = openLedger(ledgerPath, { log: () => {} });
  opened.push(reopened);
  assert.equal(reopened.getApprovalCard('ap-old')?.state, 'closed');
  reopened.close();
  opened.pop();

  using inspect = new DatabaseSync(ledgerPath, { readOnly: true });
  assert.equal(inspect.prepare(`SELECT id FROM message WHERE channel = ? OR external_id LIKE ? OR external_id = ?`)
    .all(PROJECT_MESSAGE_CHANNEL, PROJECT_MESSAGE_REPLY_PREFIX + '%', 'approval_answer:ap-old').length, 0);
  const postUpgrade = inspect.prepare(`SELECT action_json FROM approval WHERE id = ?`).get('ap-old') as { action_json: string };
  assert.deepEqual(JSON.parse(postUpgrade.action_json), action);
  assert.equal(inspect.prepare(`SELECT 1 FROM change WHERE action = 'approval.close' AND json_extract(detail_json, '$.approval_id') = ?`).all('ap-old').length, 1);
});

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
  const tools = minimalTools(f.ledger);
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
  const ownerTurn = await admittedTurnOf(host, f.projectId, owned.message_id!);
  assert.equal(ownerTurn.origin, 'owner');
  const ownerWrite = await tools.call('create_task', { title: '主人触发的任务', goal: '同步排期' }, ROUTER, scopeOfTurn(f.projectId, ownerTurn));
  assert.equal(ownerWrite.isError, undefined, ownerWrite.content[0]!.text);
  host.interrupt();
  await settled(owned.message_id!);

  // The same open project can act on an internal event.
  const internalId = f.ledger.receiveMessage({ channel: 'internal', externalId: 'event-open', actor: 'runner', text: '任务结算', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, internalId);
  const internal = f.ledger.messageProject(caller, f.projectId, '长回合 结算一下', {}, { ...ROUTER, messageId: internalId });
  host.kick();
  const internalTurn = await admittedTurnOf(host, f.projectId, internal.message_id!);
  assert.equal(internalTurn.origin, 'internal');
  assert.doesNotMatch(f.ledger.getMessage(internal.message_id!).text, /只读边界/);
  const internalScope = scopeOfTurn(f.projectId, internalTurn);
  assert.deepEqual(tools.namesFor(internalScope), tools.namesFor({ projectId: f.projectId }).filter(name => name !== 'read_skill'));
  assert.equal((await tools.call('read_skill', {}, ROUTER, internalScope)).isError, true);
  const written = await tools.call('create_task', { title: '内部触发的任务', goal: '同步排期' }, ROUTER, internalScope);
  assert.equal(written.isError, undefined, written.content[0]!.text);
  host.interrupt();
  await settled(internal.message_id!);

  const inboundId = f.ledger.receiveMessage({ channel: 'trigger', externalId: 'event-external', actor: 'inbound:calendar', text: '外部排期', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, inboundId);
  const external = f.ledger.messageProject(caller, f.projectId, '长回合 核对外部排期', {}, {
    ...ROUTER, messageId: ownerId, messageIds: [ownerId, inboundId],
  });
  host.kick();
  const externalTurn = await admittedTurnOf(host, f.projectId, external.message_id!);
  assert.equal(externalTurn.origin, 'external');
  const externalScope = scopeOfTurn(f.projectId, externalTurn);
  for (const name of CROSS_PROJECT_WRITE_TOOLS) {
    const refused = await tools.call(name, {}, ROUTER, externalScope);
    assert.equal(refused.isError, true, name);
    assert.match(refused.content[0]!.text, /只读模式/, name);
  }
  host.interrupt();
  await settled(external.message_id!);
});

// The Wiki reads a live process may make are decided by the origin the Host stamped on its batch,
// not by what the model says: a delivery carrying an external inbound row inherits `external`, and
// that turn is held to this project's own directories — while the owner's own words in a delivery
// leave the whole mounted vault open on demand. Read through the real admission a running process
// gets, so the plumbed value is the one the tools are authorized by.
test('the origin the Host stamped decides how far a live turn\u2019s Wiki reads reach', HOST, async (t) => {
  const { f, host, settled } = hostSetup(t);
  const tools = minimalTools(f.ledger);
  const caller = f.ledger.createProject({ name: '甲项目', loginMode: 'all' }, USER);
  const other = f.ledger.createProject({ name: '丙项目', loginMode: 'all' }, USER);
  const vault = await f.ledger.wiki.ensureDefaultVault();
  const room = `projects/${other}/secret.md`;
  await seedPage(f, { path: room, id: `projects/${other}/secret`, title: '别人的秘密', body: 'SECRET_ROOM_MARKER', project_ids: [other] });
  const cite = `wiki:${vault.id}/projects/${other}/secret`;
  await host.start(1);

  const ownerId = f.ledger.receiveMessage({ channel: 'console', externalId: 'owner-open', actor: 'user', text: '同步排期', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, ownerId);
  const inboundId = f.ledger.receiveMessage({ channel: 'trigger', externalId: 'event-external', actor: 'inbound:calendar', text: '外部排期', projectId: caller }).id;
  f.force(`UPDATE message SET state = 'processed' WHERE id = ?`, inboundId);
  // One delivery whose batch mixes the owner's own words with an external inbound row.
  const external = f.ledger.messageProject(caller, f.projectId, '长回合 核对外部排期', {}, {
    ...ROUTER, messageId: ownerId, messageIds: [ownerId, inboundId],
  });
  host.kick();
  const externalTurn = await admittedTurnOf(host, f.projectId, external.message_id!);
  assert.equal(externalTurn.origin, 'external', '混合批次 external > owner');
  const externalScope = scopeOfTurn(f.projectId, externalTurn);
  const refused = await tools.call('read_wiki', { cite }, ROUTER, externalScope);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /外部入站/);
  const refusedList = await tools.call('list_wiki', { vault_id: vault.id, path_prefix: `projects/${other}/` }, ROUTER, externalScope);
  assert.equal(refusedList.isError, true);
  assert.match(refusedList.content[0]!.text, /外部入站/);
  // This project's own scope is still readable.
  const own = await tools.call('list_wiki', { vault_id: vault.id }, ROUTER, externalScope);
  assert.equal(own.isError, undefined, own.content[0]!.text);
  host.interrupt();
  await settled(external.message_id!);

  const owned = f.ledger.messageProject(caller, f.projectId, '长回合 把排期同步进本项目', {}, { ...ROUTER, messageId: ownerId });
  host.kick();
  const ownerTurn = await admittedTurnOf(host, f.projectId, owned.message_id!);
  assert.equal(ownerTurn.origin, 'owner');
  const onDemand = await tools.call('read_wiki', { cite }, ROUTER, scopeOfTurn(f.projectId, ownerTurn));
  assert.equal(onDemand.isError, undefined, onDemand.content[0]!.text);
  assert.match(onDemand.content[0]!.text, /SECRET_ROOM_MARKER/);
  host.interrupt();
  await settled(owned.message_id!);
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
  const turn = await admittedTurnOf(host, f.projectId, sent.message_id!);
  assert.equal(turn.origin, 'owner');
  host.interrupt();
  await settled(sent.message_id!);
});

// ---- The owner's page ----

test('the retired settings endpoint returns 404 for reads and writes', async (t) => {
  const { get, send } = await consoleApp(t);
  assert.equal((await get('/api/settings/project-messaging')).status, 404);
  assert.equal((await send('PUT', '/api/settings/project-messaging', { enabled: false, projects: {} })).status, 404);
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
// ordinary one — and where the turn really came from — both read from the ledger by the Host itself,
// and bound to the message it is working. The token is looked up by the project that owns this
// message, never by position: a host runs one turn per project at a time, and a settled cross-project
// delivery leaves a reply in the sending project's inbox (`settleProjectMessageReply`), which wakes
// that project's own Router as a turn of its own. So with more than one project in the ledger,
// `toolTokens()` — every live process, in no promised order — can hold another project's turn while
// this one's process is still starting, and `[0]` would read that other turn's binding instead of
// this message's.
async function admittedTurnOf(
  host: { admitTool(token: string | undefined): unknown; toolTokens(): string[]; projectOfToken(token: string | undefined): string | undefined },
  projectId: string,
  messageId: string,
): Promise<{ crossProject?: CrossProjectTurn; origin: ProjectMessageOrigin }> {
  const taken = await until(() => {
    const token = host.toolTokens().find((each) => host.projectOfToken(each) === projectId);
    if (token === undefined) return undefined;
    const admission = host.admitTool(token) as { refused: string } | { messageId: string; crossProject?: CrossProjectTurn; origin: ProjectMessageOrigin; done(): void };
    if ('refused' in admission) return undefined;
    admission.done();
    return admission;
  }, `项目 ${projectId} 上处理这条消息的负责人进程开始受理工具`);
  assert.equal(taken.messageId, messageId, '受理的工具绑定在正在处理的这条消息上');
  return { origin: taken.origin, ...(taken.crossProject === undefined ? {} : { crossProject: taken.crossProject }) };
}

// The tool scope one admitted turn hands the tools: the project, where the turn really came from, and
// what a cross-project turn may do here.
function scopeOfTurn(projectId: string, turn: { origin: ProjectMessageOrigin; crossProject?: CrossProjectTurn }): Scope {
  return { projectId, origin: turn.origin, ...(turn.crossProject === undefined ? {} : { crossProject: turn.crossProject }) };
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
    origin: 'external', thread_id: 'th', correlation_id: '01D',
    summary: '摘要', verified_decision_id: null, read_only: true,
  };
  const text = projectMessageText(meta, '正文', null);
  assert.equal(projectMessageMetaOf(text)!.delivery_id, '01D');
  assert.equal(splitMessageMeta(text).body.trimEnd().split('\n').at(-1), '正文');
  assert.doesNotMatch(text, /第 \d+\/\d+ 跳/);
  assert.match(text, /外部触发/);
  assert.match(text, /只读边界/);
});
