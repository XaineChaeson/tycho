// Guards what the conversation is made of: a reply drawn twice or away from the message
// it answers, an internal event showing its JSON payload, an ignored message (someone
// off the whitelist) showing at all, an unfinished request that does not list what it
// had committed, an open question dropped because it is older than the page of messages,
// a reply still being written marked as cut off, the "since you last opened" line
// naming things that did not happen, and a cross-project message or its receipt drawn as an
// event line instead of the card of its own kind — including the rows the retired read-only
// ask wrote, which must still be recognised and never dropped.
import { expect, test } from 'vitest';
import { conversationItems, dateLabel, dayKey, hasTurn, summaryLine } from './conversation.ts';
import type { Approval, Message, TurnChanges } from './types.ts';

const inbound = (id: string, text: string, more: Partial<Message> = {}): Message => ({ id, direction: 'in', channel: 'console', external_id: `x-${id}`, text, state: 'processed', ...more });
const reply = (id: string, to: string, text: string, final = 1): Message => ({ id, direction: 'out', external_id: `reply:${to}`, text, state: null, final });
const card = (id: string, state = 'open'): Approval => ({ id, task_id: 't', task_title: '任务', state, questions: [{ question: '选哪个？' }], answers: null, answered_via: null });
const items = (messages: Message[], more: { changes?: Map<string, TurnChanges>; approvals?: Approval[]; sending?: string | null } = {}) =>
  conversationItems({ messages, changes: more.changes ?? new Map(), approvals: more.approvals ?? [], sending: more.sending ?? null });
const shape = (list: ReturnType<typeof items>) => list.map((item) => [item.kind, 'text' in item ? item.text : item.key]);

test('each reply stands once, under the message it answers, in the order things happened', () => {
  const list = items([reply('04', '03', '第二个答复'), inbound('03', '第二句'), reply('02', '01', '第一个答复'), inbound('01', '第一句')]);
  expect(shape(list)).toEqual([['mine', '第一句'], ['reply', '第一个答复'], ['mine', '第二句'], ['reply', '第二个答复']]);
});

test('a reply whose message is not on the page, and one that answers nothing, still show', () => {
  const list = items([reply('02', 'gone', '没有上文的答复'), { id: '03', direction: 'out', external_id: 'notice:1', text: '通知', state: null, final: 1 }]);
  expect(shape(list)).toEqual([['reply', '没有上文的答复'], ['reply', '通知']]);
});

test('an internal event is one line: its sentence, with states in words and no payload', () => {
  const [note] = items([inbound('01', '任务“甲”的 Run 已结算，任务转为 ready\n{"task_id":"t","receipt":null}', { channel: 'internal' })]);
  expect(note).toEqual({ key: 'in:01', kind: 'note', text: '任务“甲”的 Run 已结算，任务转为 待验收' });
});

test('processed internal and trigger messages in a project can open the turn that used them', () => {
  const list = items([
    inbound('01', '内部事件', { channel: 'internal', project_id: 'p' }),
    inbound('02', '签名来源', { channel: 'trigger', project_id: 'p' }),
    inbound('03', '尚未处理', { channel: 'trigger', project_id: 'p', state: 'received' }),
  ]);
  expect(list).toEqual([
    { key: 'in:01', kind: 'note', text: '内部事件', messageId: '01' },
    { key: 'in:02', kind: 'note', text: '签名来源', messageId: '02' },
    { key: 'in:03', kind: 'note', text: '尚未处理' },
  ]);
});

// docs/design/triggers.md §6: a trigger's message is not the owner's words; its first line says
// which trigger it was, and its reply sits under it like any other.
test('a trigger\'s message is one line of the service, not the owner\'s bubble, with its reply under it', () => {
  const list = items([
    inbound('01', '触发器“早检”：原定 2030-01-02 08:00（Asia/Shanghai）的时刻到了\n这条消息来自触发器 tr1（修订 1），不是主人说的话。', { channel: 'trigger' }),
    reply('02', '01', '构建正常'),
  ]);
  expect(shape(list)).toEqual([['note', '触发器“早检”：原定 2030-01-02 08:00（Asia/Shanghai）的时刻到了'], ['reply', '构建正常']]);
});

test('a message from someone the service ignores is not part of the conversation', () => {
  expect(shape(items([inbound('01', '外人的话', { state: 'ignored' })]))).toEqual([['empty', 'empty']]);
});

test('an unfinished request lists what it had committed, says when it committed nothing, and that it is unknown while unread', () => {
  const changes = new Map([
    ['01', { changes: [{ action: 'task.create', at: '2026-11-05T00:00:00Z' }], tasks: [{ id: 't', title: '探针', state: 'queued' }] }],
    ['02', { changes: [], tasks: [] }],
  ]);
  const list = items([inbound('01', '建任务', { state: 'unverified' }), inbound('02', '再来', { state: 'unverified' }), inbound('03', '没读到', { state: 'unverified' })], { changes });
  expect(list.map(({ kind }) => kind)).toEqual(['mine', 'unverified', 'capsules', 'mine', 'unverified', 'mine', 'unverified']);
  expect(list[1]).toMatchObject({ messageId: '01', changes: [{ action: 'task.create' }] });
  expect(list[4]).toMatchObject({ messageId: '02', changes: [] });
  expect(list[6]).toMatchObject({ messageId: '03', changes: null });
});

test('a reply is cut off only when its turn is over: one being written is not', () => {
  const written = (state: string) => items([inbound('01', '问', { state }), reply('02', '01', '写到一半', 0)])[1];
  expect(written('processing')).toMatchObject({ kind: 'reply', incomplete: false });
  expect(written('unverified')).toMatchObject({ kind: 'reply', incomplete: true });
  expect(items([inbound('01', '问'), reply('02', '01', '写完了', 1)])[1]).toMatchObject({ incomplete: false });
});

test('a question stands where it was asked, and one still open shows however old it is', () => {
  const list = items([inbound('05', '后来的话')], { approvals: [card('01'), card('02', 'answered'), card('06', 'answered')] });
  // 01 is older than the page but still open; 02 is older and settled; 06 came after.
  expect(shape(list)).toEqual([['card', 'card:01'], ['mine', '后来的话'], ['card', 'card:06']]);
});

test('an empty new topic keeps open questions but never floods historical answered approvals', () => {
  const list = items([], { approvals: [card('01', 'open'), card('02', 'answered'), card('03', 'answered')] });
  expect(shape(list)).toEqual([['card', 'card:01']]);
  expect(shape(items([], { approvals: [card('02', 'answered')] }))).toEqual([['empty', 'empty']]);
});

test('what was just sent shows last until the ledger shows it back', () => {
  expect(shape(items([inbound('01', '早先')], { sending: '刚发的' }))).toEqual([['mine', '早先'], ['mine', '刚发的']]);
});

test('only a message the Router took up has a turn to read changes for', () => {
  expect(['received', 'ignored', 'processing', 'processed', 'unverified'].map((state) => hasTurn(inbound('01', 'x', { state })))).toEqual([false, false, true, true, true]);
  expect(hasTurn(reply('02', '01', 'y'))).toBe(false);
});

test('the line about the time away names only what happened', () => {
  expect(summaryLine({ delivered: 2, running: 1, waiting: 3 })).toBe('上次打开以来：交付 2 件，1 项在推进，3 件等你决定');
  expect(summaryLine({ delivered: 0, running: 1, waiting: 0 })).toBe('上次打开以来：1 项在推进');
  expect(summaryLine({ delivered: 0, running: 0, waiting: 0 })).toBe('');
});

test('a day between two days of a conversation, and none within one day', () => {
  const now = new Date('2026-11-06T12:00:00');
  expect(dateLabel('2026-11-06T09:00:00', now)).toBe('今天');
  expect(dateLabel('2026-11-05T23:59:00', now)).toBe('昨天');
  expect(dateLabel('2026-10-31T09:00:00', now)).toBe('2026 年 10 月 31 日');
  expect(dayKey('2026-11-06T23:30:00')).toBe(dayKey('2026-11-06T00:10:00'));
  expect(dayKey('2026-11-07T00:10:00')).not.toBe(dayKey('2026-11-06T23:30:00'));
});

test('messages of one day stand together; another day is told apart by a line', () => {
  const on = (dayOffset: number): string => {
    const at = new Date();
    at.setDate(at.getDate() + dayOffset);
    at.setHours(9, 0, 0, 0);
    return at.toISOString();
  };
  const list = items([
    inbound('01', '昨天的话', { created_at: on(-1) }),
    inbound('02', '今天的话', { created_at: on(0) }),
  ]);
  expect(list.map(({ kind }) => kind)).toEqual(['date', 'mine', 'date', 'mine']);
  const [first, , second] = list;
  expect(first).toMatchObject({ kind: 'date', text: '昨天' });
  expect(second).toMatchObject({ kind: 'date', text: '今天' });
  // A reply with no time of its own stays under the message it answers, in that day.
  const withReply = items([inbound('01', '问', { created_at: on(0) }), reply('02', '01', '答')]);
  expect(withReply.map(({ kind }) => kind)).toEqual(['date', 'mine', 'reply']);
});

test('replies after midnight stay under their question and date dividers never jump backward', () => {
  // Two questions asked before midnight, each answered just after it, followed by a message today:
  // paired replies keep their own timestamp without splitting the Q&A block or jumping back to "昨天".
  const at = (dayOffset: number, hours: number, minutes: number): string => {
    const when = new Date();
    when.setDate(when.getDate() + dayOffset);
    when.setHours(hours, minutes, 0, 0);
    return when.toISOString();
  };
  const list = items([
    inbound('01', '睡前问的', { created_at: at(-1, 23, 58) }),
    inbound('02', '接着又问', { created_at: at(-1, 23, 59) }),
    { ...reply('03', '01', '过了午夜才答'), created_at: at(0, 0, 1) },
    { ...reply('04', '02', '这条也是'), created_at: at(0, 0, 2) },
    inbound('05', '今天再问', { created_at: at(0, 0, 5) }),
  ]);
  expect(list.map(({ kind }) => kind)).toEqual(['date', 'mine', 'reply', 'mine', 'reply', 'date', 'mine']);
  expect(list.map((item) => ('text' in item ? item.text : ''))).toEqual(['昨天', '睡前问的', '过了午夜才答', '接着又问', '这条也是', '今天', '今天再问']);
  // Replies still keep their own midnight timestamps for display.
  expect(list[2]).toHaveProperty('at', at(0, 0, 1));
  expect(list[4]).toHaveProperty('at', at(0, 0, 2));
  // Every day line stands before something dated, and each carries a key of its own.
  const keys = list.map(({ key }) => key);
  expect(new Set(keys).size).toBe(keys.length);
  list.forEach((item, index) => {
    if (item.kind === 'date') expect(list[index + 1]!, `第 ${index + 1} 条分隔线后面没有东西`).toHaveProperty('at');
  });
});

test('eager-steered turn anchors final reply and task capsules after the last confirmed visible input', () => {
  const tasks = [
    { id: 't1', title: '任务一', state: 'queued' },
    { id: 't2', title: '任务二', state: 'queued' },
    { id: 't3', title: '任务三', state: 'queued' },
  ];
  const changes = new Map<string, TurnChanges>([
    ['msg-1', { changes: tasks.map(() => ({ action: 'task.create', at: '2026-12-04T00:00:00Z' })), tasks }],
  ]);
  // Production reproduction order: reply minted after all 3 inputs.
  const list = items([
    inbound('msg-1', '主消息', { turn_message_id: 'msg-1' }),
    inbound('msg-2', '热插一', { turn_message_id: 'msg-1' }),
    inbound('msg-3', '热插二', { turn_message_id: 'msg-1' }),
    reply('msg-4', 'msg-1', '合并答复'),
  ], { changes });
  expect(shape(list)).toEqual([
    ['mine', '主消息'],
    ['mine', '热插一'],
    ['mine', '热插二'],
    ['reply', '合并答复'],
    ['capsules', 'tasks:msg-1'],
  ]);
  const capsuleItem = list[4];
  expect(capsuleItem?.kind === 'capsules' ? capsuleItem.tasks.map((task) => task.id) : []).toEqual(['t1', 't2', 't3']);

  // Also when streaming draft minted reply:<head> with an earlier ULID before msg-2/msg-3 were steered.
  const earlyReply = items([
    inbound('01', '主消息', { turn_message_id: '01' }),
    reply('02', '01', '早起草后定稿'),
    inbound('03', '热插一', { turn_message_id: '01' }),
    inbound('04', '热插二', { turn_message_id: '01' }),
  ], { changes: new Map([['01', changes.get('msg-1')!]]) });
  expect(shape(earlyReply)).toEqual([
    ['mine', '主消息'],
    ['mine', '热插一'],
    ['mine', '热插二'],
    ['reply', '早起草后定稿'],
    ['capsules', 'tasks:01'],
  ]);
});

test('opening coalesced batches (internal and console) anchor reply and capsules after the last batched row', () => {
  const internalBatch = items([
    inbound('01', '事件一', { channel: 'internal', turn_message_id: '01' }),
    inbound('02', '事件二', { channel: 'internal', turn_message_id: '01' }),
    inbound('03', '事件三', { channel: 'internal', turn_message_id: '01' }),
    reply('04', '01', '统一汇报'),
  ]);
  expect(shape(internalBatch)).toEqual([
    ['note', '事件一'],
    ['note', '事件二'],
    ['note', '事件三'],
    ['reply', '统一汇报'],
  ]);

  const consoleBatch = items([
    inbound('11', '批次一', { channel: 'console', turn_message_id: '11' }),
    inbound('12', '批次二', { channel: 'console', turn_message_id: '11' }),
    reply('13', '11', '合并回复'),
  ]);
  expect(shape(consoleBatch)).toEqual([
    ['mine', '批次一'],
    ['mine', '批次二'],
    ['reply', '合并回复'],
  ]);
});

test('out-of-order SSE: draft before steer ACK shifts smoothly once ACK arrives, and approval cards stay in place', () => {
  const m1 = inbound('01', '主问', { state: 'processing', turn_message_id: '01' });
  const draft = reply('02', '01', '正在回复...', 0);
  const approval = card('03', 'open');
  const m2Queued = inbound('04', '追问一', { state: 'received', turn_message_id: null });

  // Before steer ACK: m2 is still queued, so draft stays under m1 and m2 stays after it.
  const beforeAck = items([m1, draft, m2Queued], { approvals: [approval] });
  expect(beforeAck[3]).toMatchObject({ kind: 'mine', queued: true });
  expect(shape(beforeAck)).toEqual([
    ['mine', '主问'],
    ['reply', '正在回复...'],
    ['card', 'card:03'],
    ['mine', '追问一'],
  ]);
  expect(beforeAck[1]).toMatchObject({ kind: 'reply', incomplete: false });

  // After first ACK: approval stays at 03, draft moves after m2.
  const m2Acked = inbound('04', '追问一', { state: 'processing', turn_message_id: '01' });
  const afterAck1 = items([m1, draft, m2Acked], { approvals: [approval] });
  expect(shape(afterAck1)).toEqual([
    ['mine', '主问'],
    ['card', 'card:03'],
    ['mine', '追问一'],
    ['reply', '正在回复...'],
  ]);

  // After second ACK and finalized reply.
  const m3Acked = inbound('05', '追问二', { state: 'processed', turn_message_id: '01' });
  const afterFinal = items([
    { ...m1, state: 'processed' },
    reply('02', '01', '全部答复', 1),
    { ...m2Acked, state: 'processed' },
    m3Acked,
  ], { approvals: [approval] });
  expect(shape(afterFinal)).toEqual([
    ['mine', '主问'],
    ['card', 'card:03'],
    ['mine', '追问一'],
    ['mine', '追问二'],
    ['reply', '全部答复'],
  ]);
});

test('rejected, requeued, and unverified messages never steal an earlier turn reply, even with stale turn_message_id', () => {
  const list = items([
    inbound('01', '第一轮主问', { state: 'processed', turn_message_id: '01' }),
    inbound('02', '超时未确认', { state: 'unverified', turn_message_id: '01' }),
    inbound('03', '被拒或退队', { state: 'received', turn_message_id: '01' }),
    reply('04', '01', '第一轮答复'),
    inbound('05', '退队后重取为主', { state: 'processed', turn_message_id: '05' }),
    reply('06', '05', '第二轮答复'),
  ]);
  expect(shape(list)).toEqual([
    ['mine', '第一轮主问'],
    ['reply', '第一轮答复'],
    ['mine', '超时未确认'],
    ['unverified', 'unverified:02'],
    ['mine', '被拒或退队'],
    ['mine', '退队后重取为主'],
    ['reply', '第二轮答复'],
  ]);

  // Re-taken as subordinate of a new turn 05 anchors 05's reply under the re-taken message.
  const retaken = items([
    inbound('01', '旧主', { state: 'processed', turn_message_id: '01' }),
    reply('02', '01', '旧答'),
    inbound('05', '新主', { state: 'processed', turn_message_id: '05' }),
    inbound('06', '换轮重取', { state: 'processed', turn_message_id: '05' }),
    reply('07', '05', '新答'),
  ]);
  expect(shape(retaken)).toEqual([
    ['mine', '旧主'],
    ['reply', '旧答'],
    ['mine', '新主'],
    ['mine', '换轮重取'],
    ['reply', '新答'],
  ]);
});

test('turn with zero tool calls or with task capsules and no reply text still anchors after last confirmed input', () => {
  const noTools = items([
    inbound('01', '问一', { turn_message_id: '01' }),
    inbound('02', '问二', { turn_message_id: '01' }),
    reply('03', '01', '纯文字答复'),
  ]);
  expect(shape(noTools)).toEqual([['mine', '问一'], ['mine', '问二'], ['reply', '纯文字答复']]);

  const capsulesOnly = items([
    inbound('01', '建个任务', { turn_message_id: '01' }),
    inbound('02', '顺便加个参数', { turn_message_id: '01' }),
  ], {
    changes: new Map([
      ['01', { changes: [{ action: 'task.create', at: '2026-12-04T00:00:00Z' }], tasks: [{ id: 't1', title: '探针', state: 'queued' }] }],
    ]),
  });
  expect(shape(capsulesOnly)).toEqual([
    ['mine', '建个任务'],
    ['mine', '顺便加个参数'],
    ['capsules', 'tasks:01'],
  ]);
});

test('pagination missing anchor attaches reply and changes to last visible member, and orphan replies stay put', () => {
  const changes = new Map<string, TurnChanges>([
    ['01', { changes: [{ action: 'task.create', at: '2026-12-04T00:00:00Z' }], tasks: [{ id: 't1', title: '跨页任务', state: 'running' }] }],
  ]);
  // Head `01` scrolled off the page; `02` and `03` remain visible.
  const activeDraft = items([
    reply('01b', '01', '流式草稿', 0),
    inbound('02', '热插一', { state: 'processing', turn_message_id: '01' }),
    inbound('03', '热插二', { state: 'processing', turn_message_id: '01' }),
  ], { changes });
  expect(shape(activeDraft)).toEqual([
    ['mine', '热插一'],
    ['mine', '热插二'],
    ['reply', '流式草稿'],
    ['capsules', 'tasks:01'],
  ]);
  expect(activeDraft[2]).toMatchObject({ kind: 'reply', incomplete: false });

  // Same missing-anchor draft when member is already settled (`processed`) is marked incomplete.
  const cutoffDraft = items([
    inbound('02', '热插一', { state: 'processed', turn_message_id: '01' }),
    reply('03', '01', '截断草稿', 0),
  ]);
  expect(cutoffDraft[1]).toMatchObject({ kind: 'reply', incomplete: true });

  // No visible member at all: orphan reply stays in original chronological position, deduplicated by id.
  const orphan = items([
    inbound('01', '别的话'),
    reply('02', 'gone', '孤立回复'),
    reply('02', 'gone', '孤立回复'),
    inbound('03', '后面的话'),
  ]);
  expect(shape(orphan)).toEqual([
    ['mine', '别的话'],
    ['reply', '孤立回复'],
    ['mine', '后面的话'],
  ]);
});

test('a partial replay preserves expired attachments on the anchored reply', () => {
  const answer = reply('03', '01', '回复');
  const list = items([
    inbound('01', '主问', { turn_message_id: '01' }),
    inbound('02', '追问', { turn_message_id: '01' }),
    { ...answer, expired_attachment_ids: ['img'] },
    answer,
  ]);
  expect(list[2]).toMatchObject({ kind: 'reply', id: '03', expiredAttachmentIds: ['img'] });
});

test('duplicate SSE events dedupe by message id and never downgrade a final reply to a draft', () => {
  const list = items([
    inbound('01', '主问', { turn_message_id: '01' }),
    inbound('01', '主问', { turn_message_id: '01' }),
    inbound('02', '追问', { turn_message_id: '01' }),
    reply('03', '01', '定稿回复', 1),
    reply('03', '01', '旧草稿', 0),
  ]);
  expect(shape(list)).toEqual([
    ['mine', '主问'],
    ['mine', '追问'],
    ['reply', '定稿回复'],
  ]);
  expect(list[2]).toMatchObject({ kind: 'reply', text: '定稿回复', incomplete: false });
});

test('segment and lead isolation prevent cross-scope turn anchoring, and legacy null turn_message_id falls back cleanly', () => {
  const crossSegment = items([
    inbound('01', '一段主问', { project_id: 'p1', segment_id: 's1', lead_id: null, turn_message_id: '01' }),
    inbound('02', '二段串入', { project_id: 'p1', segment_id: 's2', lead_id: null, turn_message_id: '01' }),
    { ...reply('03', '01', '一段答复'), project_id: 'p1', segment_id: 's1', lead_id: null },
  ]);
  expect(shape(crossSegment)).toEqual([
    ['mine', '一段主问'],
    ['reply', '一段答复'],
    ['mine', '二段串入'],
  ]);

  const crossLead = items([
    inbound('01', '分管甲主问', { project_id: 'p1', segment_id: 'sa', lead_id: 'lead-a', turn_message_id: '01' }),
    inbound('02', '分管乙串入', { project_id: 'p1', segment_id: 'sb', lead_id: 'lead-b', turn_message_id: '01' }),
    { ...reply('03', '01', '分管甲答复'), project_id: 'p1', segment_id: 'sa', lead_id: 'lead-a' },
  ]);
  expect(shape(crossLead)).toEqual([
    ['mine', '分管甲主问'],
    ['reply', '分管甲答复'],
    ['mine', '分管乙串入'],
  ]);

  const legacyNull = items([
    inbound('01', '老消息', { turn_message_id: null }),
    reply('02', '01', '老答复'),
  ]);
  expect(shape(legacyNull)).toEqual([['mine', '老消息'], ['reply', '老答复']]);
});

// project-sessions §4: a cross-project message and its receipt are cards of their own, never the
// owner's bubble and never an internal event's gray line; a message that only carries the channel
// without the metadata line is not one of them and stays a plain line. The row's own state rides
// along, so the card can say how the turn working it stands.
test('a cross-project message and its receipt get kinds of their own, and one without the metadata line stays an event', () => {
  const message = {
    delivery_id: 'd1', from_project_id: 'p2', from_project_name: '行情研究', from_lead_id: null,
    origin: 'owner', hop: 2, max_hops: 3, thread_id: 't1', correlation_id: 'd1', root_project_id: 'p2',
    chain: ['p2', 'p1'], summary: '想确认字段口径', verified_decision_id: null, read_only: false,
  };
  const receipt = {
    delivery_id: 'd1', status: 'processed', from_project_id: 'p2', from_project_name: '行情研究',
    reply_message_id: null, truncated: false, reason: null,
  };
  const list = items([
    inbound('01', `消息内容\n${JSON.stringify(message)}`, { channel: 'project_message', state: 'processing' }),
    inbound('02', `回执内容\n${JSON.stringify(receipt)}`, { channel: 'internal', external_id: 'project_message_reply:d1' }),
    inbound('03', '没有元数据的消息', { channel: 'project_message' }),
    inbound('04', '普通内部事件', { channel: 'internal' }),
  ]);
  expect(list.map(({ kind }) => kind)).toEqual(['project_message', 'project_message_reply', 'note', 'note']);
  expect(list[0]).toMatchObject({ body: '消息内容', state: 'processing', meta: { from_project_name: '行情研究', delivery_id: 'd1' } });
  expect(list[1]).toMatchObject({ body: '回执内容', meta: { status: 'processed', from_project_id: 'p2' } });
  expect(list[2]).toMatchObject({ text: '没有元数据的消息' });
});

// Rows the retired read-only ask wrote are still in ledgers (shared/triggers.ts
// LEGACY_PROJECT_ASK_CHANNEL). Their old metadata is read locally and mapped onto the new one —
// read-only, and the origin only what its own owner-message id proves — and a legacy row
// whose metadata is absent or unrecognisable keeps the plain event line it has today.
test('a row the retired read-only ask wrote is read as a read-only cross-project message', () => {
  const ask = {
    ask_id: 'a1', caller_project_id: 'p2', caller_project_name: '行情研究', caller_lead_id: null,
    origin_owner_message_id: 'm-1', verified_decision_id: 'd-9', summary: '想确认字段口径',
  };
  const answer = {
    ask_id: 'a1', status: 'processed', target_project_id: 'p3', target_project_name: '文档站',
    reply_message_id: 'm-7', truncated: true, reason: null,
  };
  const list = items([
    inbound('01', `问的内容\n${JSON.stringify(ask)}`, { channel: 'project_ask', state: 'processed' }),
    inbound('02', `答的内容\n${JSON.stringify(answer)}`, { channel: 'internal', external_id: 'project_ask_reply:a1' }),
    inbound('03', '没有元数据的问询', { channel: 'project_ask' }),
    inbound('04', '没有元数据的回执', { channel: 'internal', external_id: 'project_ask_reply:a2' }),
  ]);
  expect(list.map(({ kind }) => kind)).toEqual(['project_message', 'project_message_reply', 'note', 'note']);
  expect(list[0]).toMatchObject({
    body: '问的内容',
    state: 'processed',
    meta: {
      delivery_id: 'a1', from_project_id: 'p2', from_project_name: '行情研究', from_lead_id: null,
      origin: 'owner', thread_id: 'a1', correlation_id: 'a1',
      summary: '想确认字段口径', verified_decision_id: 'd-9', read_only: true,
    },
  });
  expect(list[1]).toMatchObject({
    body: '答的内容',
    meta: {
      delivery_id: 'a1', status: 'processed', from_project_id: 'p3', from_project_name: '文档站',
      reply_message_id: 'm-7', truncated: true, reason: null,
    },
  });
  expect(list[2]).toMatchObject({ text: '没有元数据的问询' });
  expect(list[3]).toMatchObject({ text: '没有元数据的回执' });
});

// A legacy ask the owner did not stand behind is internal, never faked as the owner's word; and a
// receipt that carries no recognised status said only that it was not confirmed.
test('a legacy ask with no owner message behind it is internal, and a statusless receipt is unverified', () => {
  const ask = { ask_id: 'a2', caller_project_id: 'p2', caller_project_name: '行情研究', origin_owner_message_id: null };
  const answer = { ask_id: 'a3', target_project_id: 'p3', target_project_name: '文档站' };
  const list = items([
    inbound('01', `问的内容\n${JSON.stringify(ask)}`, { channel: 'project_ask', state: 'unverified' }),
    inbound('02', `答的内容\n${JSON.stringify(answer)}`, { channel: 'internal', external_id: 'project_ask_reply:a3' }),
  ]);
  const receipt = list.find((item) => item.kind === 'project_message_reply');
  expect(list[0]).toMatchObject({
    kind: 'project_message',
    state: 'unverified',
    meta: { origin: 'internal', summary: '', verified_decision_id: null, read_only: true },
  });
  expect(receipt).toMatchObject({
    kind: 'project_message_reply',
    meta: { status: 'unverified', truncated: false, reason: null, reply_message_id: null },
  });
});

test('the last batch reply takes the trajectory of the head even across a page boundary', () => {
  const steps = { count: 3, started_at: 'a', finished_at: 'z' };
  const common = { project_id: 'p', segment_id: 's' };
  const items = conversationItems({
    messages: [
      { ...common, id: 'm2', channel: 'console', direction: 'in', external_id: 'x', state: 'processed', text: 'steer', turn_message_id: 'm1' },
      { ...common, id: 'r', direction: 'out', external_id: 'reply:m1', state: null, final: 1, text: 'done' },
    ],
    changes: new Map([['m1', { changes: [], tasks: [], steps }]]), approvals: [], sending: null,
  });
  expect(items.find((item) => item.kind === 'reply')).toMatchObject({ turnMessageId: 'm1', steps });
});

test('duplicate reply:<turn> rows in the same scope collapse to final=1 (or latest draft) without crossing lead scopes', () => {
  const scopeA = { project_id: 'p1', segment_id: 's1', lead_id: null };
  const scopeB = { project_id: 'p1', segment_id: 's1', lead_id: 'lead-2' };
  const settled = items([
    inbound('m1', '问', { ...scopeA, state: 'processed' }),
    { ...reply('01A', 'm1', '旧草稿', 0), ...scopeA },
    { ...reply('01B', 'm1', '正式定稿', 1), ...scopeA },
  ]);
  expect(shape(settled)).toEqual([['mine', '问'], ['reply', '正式定稿']]);

  const twoDrafts = items([
    inbound('m2', '问二', { ...scopeA, state: 'processing' }),
    { ...reply('02A', 'm2', '第一次尝试草稿', 0), ...scopeA },
    { ...reply('02B', 'm2', '第二次尝试草稿', 0), ...scopeA },
  ]);
  expect(shape(twoDrafts)).toEqual([['mine', '问二'], ['reply', '第二次尝试草稿']]);

  // Distinct lead scopes keep their own rows intact.
  const distinct = items([
    { ...reply('03A', 'shared', '总控答复', 1), ...scopeA },
    { ...reply('03B', 'shared', '分管答复', 1), ...scopeB },
  ]);
  expect(shape(distinct)).toEqual([['reply', '总控答复'], ['reply', '分管答复']]);
});
