// Guards the console's hold on the service while it is open: a broken stream retried in
// a tight loop or never again (the wait doubles from 1 second to 30 and starts over once
// a snapshot is read), a reconnect that keeps showing what it had instead of reading the
// snapshot again, an event that arrives while a snapshot is being read applied to the
// older picture and then overwritten by it, a reply's first words lost because no row
// for it has been pushed yet, a finished reply overwritten by a late draft, a sent
// message shown twice or locked after a POST acknowledgement, a timeout losing a draft,
// a silent stream never being replaced, a backlog overflow wiping a confirmed send, the
// "since you last opened" count read after the snapshot that resets it, an expired
// login going unnoticed behind a stream that only says "error", and a second console
// (React's double start in development) left listening after it was stopped. Across
// connections: a snapshot asked for by a connection that has since broken coming back
// late and putting its older picture over what the next connection already shows (a
// finished reply turned back into a half-written one, a turn that is over shown as at
// work again), or its return letting out the events the next connection holds back for
// its own snapshot; a list that connection asked for landing in the side column after
// the newer one; the browser's own reconnect of a broken stream running beside the
// console's, so that there are two; and a change made between a page's first read and
// the stream being opened, which no one was listening for, never reaching the page.
// And the text typed to the Router: lost when it is refused, or sent twice. And what keeps
// the rest fresh: a change the ledger committed left unread until a poll comes round, a burst
// of changes read again once per change, a conversation read again turn by turn (one read
// per request), a conversation shown again starting from nothing, and walking from one
// conversation to another reading every list of the console again.
import { createElement } from 'react';
import { renderHook } from '@testing-library/react';
import { useEndedTasks } from '@/v1/work/use-ended-tasks';
import { desktopDeviceQuery, desktopDevicesListQuery } from './desktop-device';
import { QueryClient, QueryClientProvider, QueryObserver, useQuery } from '@tanstack/react-query';
import { expect, onTestFinished, test, vi } from 'vitest';
import { session } from './api.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import { MESSAGE_REQUEST_HEADER } from '@shared/contracts/messages.ts';
import { processing } from './conversation.ts';
import { accountsOnlyQuery, accountsQuery, approvalsQuery, PAGE, projectTeamQuery, stateQuery, taskQuery, tasksQuery } from './queries.ts';
import { invalidateDomains } from './query-bus.ts';
import { createLive } from './live.ts';
import type { Message, ProjectFileSummary } from './types.ts';
import { deferred, FakeEventSource, holdClock, pass, refusal, serve, sources, type Handler } from '@/test/harness';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const inbound = (id: string, text: string, state = 'processed'): Message => ({ id, direction: 'in', channel: 'console', external_id: `x-${id}`, text, state });

function fixture(handler: Handler = () => undefined) {
  FakeEventSource.autoOpen = false;
  const service = serve(handler);
  const fetch = globalThis.fetch;
  let externalId: string | null = null;
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (path === '/api/messages' && init?.method === 'POST') externalId = new Headers(init.headers).get(MESSAGE_REQUEST_HEADER);
    return fetch(path, init);
  });
  const timers: { fn: () => void; delay: number }[] = [];
  // Reads again waiting for a burst of changes to be over.
  const gathered: (() => void)[] = [];
  let clock = 1000;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const live = createLive({
    client,
    schedule: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer; },
    cancel: (timer) => { const index = timers.findIndex((entry) => entry === timer); if (index >= 0) timers.splice(index, 1); },
    now: () => clock,
    gather: (fn) => { gathered.push(fn); return gathered.length; },
  });
  // The conversation in view: project p1, its segment s1 (docs/design/project-sessions.md §1).
  live.focusOn({ project: 'p1', segment: 's1' });
  onTestFinished(() => live.stop());
  const stream = (): FakeEventSource => sources.at(-1)!;
  return {
    ...service, live, client, timers, stream, gathered, externalId: () => externalId!,
    // The burst is over: what was changed is read again.
    gather() { for (const fn of gathered.splice(0)) fn(); },
    advance: (ms: number) => { clock += ms; },
    // The stream connects, and the snapshot it prompts is read.
    async connected() { stream().open(); await tick(); },
    async started() { live.start(); await tick(); },
    // The wait is over: the console tries again.
    async fire() { timers.shift()!.fn(); await tick(); },
    // The owner types a text and sends it.
    say(text: string) { live.type(text); return live.send(); },
    texts: () => [...live.getState().messages.values()].map((row) => row.text),
  };
}

test('the count of what happened while away is read before the snapshot that resets it', async () => {
  const f = fixture((call) => (call.path === '/api/summary' ? { delivered: 2, running: 0, waiting: 1 } : undefined));
  await f.started();
  expect(f.reads).toEqual(['/api/summary']);
  expect(f.live.getState().summary).toBe('上次打开以来：交付 2 件，1 件等你决定');
  await f.connected();
  expect(f.reads[1]).toBe('/api/messages?segment=s1&limit=50');
  expect(f.live.getState().connected).toBe(true);
});

test('expiry replaces the old attachment projection and survives a later status-only event', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  const row = inbound('a', '图', 'received');
  f.stream().emit('message', { ...row, attachments: [{
    id: 'img', project_id: 'p1', name: '图.png', size: 200, mime: 'image/png', kind: 'upload',
    origin: 'owner', summary: null, message_id: 'a', created_at: '', updated_at: '',
    is_ephemeral: true, is_image: true, previewable: false,
  }] });
  f.stream().emit('message', { ...row, expired_attachment_ids: ['img'] });
  f.stream().emit('message', row);
  expect(f.live.getState().messages.get('a')?.attachments).toBeUndefined();
  expect(f.live.getState().messages.get('a')?.expired_attachment_ids).toEqual(['img']);
});

test('a summary that cannot be read is said, and the console connects all the same', async () => {
  const f = fixture((call) => { if (call.path === '/api/summary') throw refusal('读不到', 500); return undefined; });
  await f.started();
  expect(f.live.getState().error).toBe('读不到');
  await f.connected();
  expect(f.live.getState().connected).toBe(true);
});

test('the snapshot holds the conversation and what each turn committed, in one read, and nothing for a message never taken up', async () => {
  const f = fixture((call) => {
    if (call.path === '/api/messages?segment=s1&limit=50') {
      return { messages: [inbound('01', '建任务'), inbound('02', '排着的', 'received'), inbound('03', '什么也没做')], changes: { '01': { changes: [{ action: 'task.create', at: 'x' }], tasks: [{ id: 't', title: '探针', state: 'queued' }] } } };
    }
    return undefined;
  });
  await f.started();
  await f.connected();
  expect(f.texts()).toEqual(['建任务', '排着的', '什么也没做']);
  expect(f.live.getState().changes.get('01')!.tasks).toHaveLength(1);
  // A turn the answer names nothing for changed nothing.
  expect(f.live.getState().changes.get('03')).toEqual({ changes: [], tasks: [] });
  expect(f.live.getState().changes.has('02')).toBe(false);
  expect(f.reads.filter((path) => path.endsWith('/changes'))).toEqual([]);
  expect(f.live.getState().lastUpdate).toBe(1000);
});

test('a broken stream is retried after 1 second, then twice as long each time up to 30, and from 1 again once a snapshot is read', async () => {
  const f = fixture();
  await f.started();
  const delays: number[] = [];
  for (let round = 0; round < 7; round += 1) {
    const broken = f.stream();
    broken.fail();
    expect(broken.closed).toBe(true);
    expect(f.live.getState().connected).toBe(false);
    expect(f.timers).toHaveLength(1);
    delays.push(f.timers[0]!.delay);
    await f.fire();
    expect(f.stream()).not.toBe(broken);
  }
  expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  await f.connected();
  expect(f.live.getState().connected).toBe(true);
  f.stream().fail();
  expect(f.timers[0]!.delay).toBe(1000);
});

test('one break schedules one retry, however many times the stream says so', async () => {
  const f = fixture();
  await f.started();
  const broken = f.stream();
  broken.fail();
  broken.fail();
  expect(f.timers).toHaveLength(1);
});

test('after a break the snapshot is read again: what the service has replaces what the page had, and the page in view reads again too', async () => {
  let rows = [inbound('01', '断线前')];
  const f = fixture((call) => (call.path === '/api/messages?segment=s1&limit=50' ? { messages: rows } : undefined));
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  await f.started();
  await f.connected();
  expect(f.texts()).toEqual(['断线前']);
  // The first snapshot too: the page's own read came before anyone was listening.
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(1);
  f.advance(60_000);
  f.stream().fail();
  expect(f.live.getState()).toMatchObject({ connected: false, lastUpdate: 1000 });
  rows = [inbound('01', '断线前'), inbound('02', '断线期间来的')];
  await f.fire();
  await f.connected();
  expect(f.texts()).toEqual(['断线前', '断线期间来的']);
  expect(f.live.getState()).toMatchObject({ connected: true, lastUpdate: 61_000 });
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(2);
});

const reply = (id: string, to: string, text: string, final: number): Message => ({ id, direction: 'out', external_id: `reply:${to}`, text, state: null, final });
// Each read of the conversation waits for the test to answer it, oldest first.
function gatedSnapshots() {
  const gates: ReturnType<typeof deferred<{ messages: Message[] }>>[] = [];
  const handler: Handler = (call) => {
    if (call.path !== '/api/messages?segment=s1&limit=50') return undefined;
    gates.push(deferred());
    return gates.at(-1)!.promise;
  };
  return { gates, handler };
}

test('a snapshot asked for by a connection that broke comes back after the next connection shows the finished reply: it is dropped whole', async () => {
  const { gates, handler } = gatedSnapshots();
  const f = fixture(handler);
  await f.started();
  // Connection A asks for its snapshot, and breaks before the answer.
  f.stream().open();
  await tick();
  expect(gates).toHaveLength(1);
  f.stream().fail();
  // Connection B reads the reply as it was finished.
  await f.fire();
  f.stream().open();
  await tick();
  gates[1]!.resolve({ messages: [inbound('01', '问', 'processed'), reply('02', '01', '写完了。', 1)] });
  await tick();
  expect(f.live.getState().connected).toBe(true);
  f.gather();
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  // A's answer, from when the reply was half written.
  gates[0]!.resolve({ messages: [inbound('01', '问', 'processing'), reply('02', '01', '写到一', 0)] });
  await tick();
  expect(f.live.getState().messages.get('02')).toMatchObject({ text: '写完了。', final: 1 });
  // What the page calls "负责人在处理".
  expect(processing(f.live.getState().messages.values())).toBeUndefined();
  expect(f.live.getState().connected).toBe(true);
  // Nor does it have the lists read again: they would be read for a connection that is over.
  f.gather();
  expect(refreshed).not.toHaveBeenCalled();
});

test('the late return of an earlier connection\'s snapshot lets out nothing the next connection holds back for its own', async () => {
  const { gates, handler } = gatedSnapshots();
  const f = fixture(handler);
  await f.started();
  f.stream().open();
  await tick();
  f.stream().fail();
  await f.fire();
  f.stream().open();
  await tick();
  // Pushed to B while B's snapshot is read: newer than what that read will bring.
  f.stream().emit('message', inbound('01', '问', 'processed'));
  gates[0]!.resolve({ messages: [] });
  await tick();
  expect(f.texts(), '上一轮的读取回来，把这一轮压着的事件放了出去').toEqual([]);
  gates[1]!.resolve({ messages: [inbound('01', '问', 'processing')] });
  await tick();
  expect([...f.live.getState().messages.values()].map((row) => row.state)).toEqual(['processed']);
  expect(f.live.getState().connected).toBe(true);
});

test('a stream that broke is closed before the console connects again: the browser\'s own reconnect never runs beside it', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  const broken = f.stream();
  broken.fail();
  await f.fire();
  expect(f.stream()).not.toBe(broken);
  // What a browser does with a broken stream nobody closed: connects it again.
  broken.open();
  await f.connected();
  expect(sources.filter((source) => !source.closed)).toEqual([f.stream()]);
  expect(f.reads.filter((path) => path === '/api/messages?segment=s1&limit=50'), '两条连接各读了一遍快照').toHaveLength(2);
});

test('a snapshot that cannot be read says why, asks what state the service is in, and tries again', async () => {
  let down = true;
  const f = fixture((call) => { if (down && call.path === '/api/messages?segment=s1&limit=50') throw refusal('账本不可用', 503); return undefined; });
  await f.started();
  await f.connected();
  expect(f.live.getState()).toMatchObject({ connected: false, error: '账本不可用' });
  expect(f.timers.map(({ delay }) => delay)).toEqual([1000]);
  down = false;
  await f.fire();
  await f.connected();
  expect(f.live.getState().connected).toBe(true);
});

test('an expired login is noticed on the retry: the stream itself only says "error"', async () => {
  const f = fixture((call) => { if (call.path === '/api/state') throw refusal('需要登录', 401); return undefined; });
  await f.started();
  f.stream().fail();
  expect(session.toLogin).not.toHaveBeenCalled();
  await f.fire();
  expect(session.toLogin).toHaveBeenCalled();
});

test('an event that arrives while the snapshot is read waits for it, and is then applied on top', async () => {
  const gate = deferred<{ messages: Message[] }>();
  const f = fixture((call) => (call.path === '/api/messages?segment=s1&limit=50' ? gate.promise : undefined));
  await f.started();
  f.stream().open();
  await tick();
  // Pushed while the read is on its way: newer than what the read will bring.
  f.stream().emit('message', inbound('01', '问', 'processed'));
  expect(f.texts()).toEqual([]);
  gate.resolve({ messages: [inbound('01', '问', 'processing')] });
  await tick();
  expect([...f.live.getState().messages.values()].map((row) => row.state)).toEqual(['processed']);
});

test('a reply shows from its first words, grows as it is written, and its last word stands', async () => {
  const f = fixture((call) => (call.path === '/api/messages?segment=s1&limit=50' ? { messages: [inbound('01', '问', 'processing')] } : undefined));
  await f.started();
  await f.connected();
  f.stream().emit('delta', { message_id: '02', text: '好', reply_to: '01', project_id: 'p1', segment_id: 's1' });
  expect(f.live.getState().messages.get('02')).toMatchObject({ direction: 'out', external_id: 'reply:01', text: '好', final: 0 });
  f.stream().emit('delta', { message_id: '02', text: '好的，我来', reply_to: '01', project_id: 'p1', segment_id: 's1' });
  expect(f.live.getState().messages.get('02')!.text).toBe('好的，我来');
  f.stream().emit('message', { id: '02', direction: 'out', external_id: 'reply:01', text: '好的，我来办。', state: null, final: 1 });
  // A draft that was on its way when the reply was finished changes nothing.
  f.stream().emit('delta', { message_id: '02', text: '好的，我', reply_to: '01', project_id: 'p1', segment_id: 's1' });
  expect(f.live.getState().messages.get('02')).toMatchObject({ text: '好的，我来办。', final: 1 });
});

test('a POST acknowledgement releases the box without SSE and its row is shown once', async () => {
  const answer = deferred<{ id: string }>();
  const f = fixture((call) => (call.path === '/api/messages' && call.method === 'POST' ? answer.promise : undefined));
  await f.started();
  await f.connected();
  const sent = f.say('你好');
  expect(f.live.getState().sending).toBe('你好');
  // A second send while the first is on its way is not taken.
  expect(await f.say('再来')).toBe(false);
  answer.resolve({ id: '01' });
  expect(await sent).toBe(true);
  expect(f.live.getState().sending).toBeNull();
  expect(f.texts()).toEqual(['你好']);
  f.stream().emit('message', inbound('01', '你好', 'received'));
  expect(f.live.getState().sending).toBeNull();
  expect(f.texts()).toEqual(['你好']);
  expect(f.calls).toEqual([{ path: '/api/messages', method: 'POST', body: { text: '你好', project_id: 'p1', topic: 's1' } }]);
});

test('the event can beat the answer to the send, and with no stream it never comes: neither leaves the message pending', async () => {
  const answer = deferred<{ id: string }>();
  const f = fixture((call) => (call.method === 'POST' ? answer.promise : undefined));
  await f.started();
  await f.connected();
  const early = f.say('先到的事件');
  f.stream().emit('message', { ...inbound('01', '先到的事件', 'received'), external_id: f.externalId(), project_id: 'p1' });
  // The service publishes the row before it answers the send, so this is the usual
  // order in a browser: from here on the row stands for the message, and showing the
  // pending one beside it would show it twice.
  expect(f.live.getState().sending).toBeNull();
  expect(f.texts()).toEqual(['先到的事件']);
  answer.resolve({ id: '01' });
  await early;
  expect(f.live.getState().sending).toBeNull();

  // Somebody else's message arriving while the send is on its way is not taken for it.
  const other = deferred<{ id: string }>();
  const busy = fixture((call) => (call.method === 'POST' ? other.promise : undefined));
  await busy.started();
  await busy.connected();
  const mine = busy.say('我发的');
  busy.stream().emit('message', { ...inbound('05', '我发的', 'received'), channel: 'wecom' });
  busy.stream().emit('message', { ...inbound('06', '我发的', 'received'), project_id: 'p1' });
  expect(busy.live.getState().sending).toBe('我发的');
  other.resolve({ id: '07' });
  await mine;
  expect(busy.live.getState().sending).toBeNull();
  busy.stream().emit('message', inbound('07', '我发的', 'received'));
  expect(busy.live.getState().sending).toBeNull();

  const offline = fixture((call) => (call.method === 'POST' ? { id: '09' } : undefined));
  await offline.started();
  expect(await offline.say('没有流')).toBe(true);
  expect(offline.live.getState().sending).toBeNull();
});

test('overflow reads the hydrated row even if the send frame was dropped and the first snapshot was stale', async () => {
  const { gates, handler } = gatedSnapshots();
  const answer = deferred<{ id: string }>();
  const f = fixture((call) => call.method === 'POST' ? answer.promise : handler(call));
  await f.started();
  f.stream().open();
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  for (let index = 0; index <= 250; index += 1) {
    f.stream().emit('message', inbound(String(index), 'queued'));
  }
  const file = { id: 'img', project_id: 'p1', name: 'pic.png' } as ProjectFileSummary;
  f.live.addAttachment(file);
  const sent = f.say('confirmed');
  f.stream().emit('message', { ...inbound('sent', 'confirmed'), external_id: f.externalId(), project_id: 'p1' });
  gates[0]!.resolve({ messages: [] });
  await vi.waitFor(() => expect(gates).toHaveLength(2));
  expect(f.live.getState().sending).toBe('confirmed');
  const row = {
    ...inbound('sent', 'confirmed'), external_id: f.externalId(), project_id: 'p1',
    turn_message_id: 'head', expired_attachment_ids: ['img'],
  };
  gates[1]!.resolve({ messages: [row] });
  await vi.waitFor(() => expect([...f.live.getState().messages.values()]).toEqual([row]));
  expect(f.live.getState()).toMatchObject({ sending: null, sendingAttachments: [] });
  answer.resolve({ id: row.id });
  expect(await sent).toBe(true);
  f.stream().emit('message', { ...row, turn_message_id: undefined, expired_attachment_ids: undefined });
  expect(f.live.getState().sending).toBeNull();
  expect(f.live.getState().messages.get('sent')).toMatchObject({ turn_message_id: 'head', expired_attachment_ids: ['img'] });
  expect(f.live.getState().messages.get('sent')?.attachments).toBeUndefined();
});

test('a snapshot that hydrates the send before POST returns keeps its turn and expired attachments', async () => {
  const { gates, handler } = gatedSnapshots();
  const answer = deferred<{ id: string }>();
  const f = fixture((call) => call.method === 'POST' ? answer.promise : handler(call));
  await f.started();
  f.stream().open();
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  const sent = f.say('saved');
  const row = { ...inbound('sent', 'saved'), turn_message_id: 'head', expired_attachment_ids: ['img'] };
  gates[0]!.resolve({ messages: [row] });
  await vi.waitFor(() => expect(f.live.getState().loaded).toBe(true));
  answer.resolve({ id: row.id });
  expect(await sent).toBe(true);
  expect(f.live.getState().sending).toBeNull();
  expect([...f.live.getState().messages.values()]).toEqual([row]);
});

test('a suspended POST is aborted at 15 seconds and restores the originating lead draft', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const fetch = globalThis.fetch;
  const aborted = vi.fn();
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return fetch(path, init);
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => { aborted(); reject(init.signal!.reason); }, { once: true });
    });
  });
  const focus = { project: 'p1', lead: 'ops', segment: null };
  f.live.focusOn(focus);
  const file = { id: 'img', project_id: 'p1', name: 'pic.png' } as ProjectFileSummary;
  const reference: ComposerReference = { kind: 'task', id: 't1', title: 'Task', state: 'queued', detail: '' };
  f.live.addAttachment(file);
  f.live.addReference(reference);
  f.live.addQuote({ source: 'Earlier message', excerpt: 'Context' });
  const sent = f.say('Draft with an attachment');
  f.live.focusOn({ project: 'p1', segment: 's1' });
  f.live.type('Root draft');
  await vi.advanceTimersByTimeAsync(14_999);
  expect(aborted).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await sent).toBe(false);
  expect(aborted).toHaveBeenCalledTimes(1);
  expect(f.live.getState().draft).toBe('Root draft');
  f.live.focusOn(focus);
  expect(f.live.getState()).toMatchObject({
    sending: null, draft: 'Draft with an attachment', attachments: [file], references: [reference],
    quotes: [{ excerpt: 'Context' }], refused: expect.stringMatching(/超时.*重试/),
  });
});

test('ping and application frames keep the stream alive, then silence reconnects and reads a snapshot', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  const stream = f.stream();
  f.advance(15_000);
  stream.emit('ping', {});
  f.advance(15_000);
  stream.emit('changed', {});
  f.advance(5_000);
  await f.fire();
  expect(stream.closed).toBe(false);
  expect(f.timers.map(({ delay }) => delay)).toEqual([30_000]);
  f.advance(30_000);
  await f.fire();
  expect(stream.closed).toBe(true);
  expect(f.live.getState().connected).toBe(false);
  await f.fire();
  expect(f.stream()).not.toBe(stream);
  await f.connected();
  expect(f.reads.filter((path) => path.startsWith('/api/messages?'))).toHaveLength(2);
  f.live.stop();
  expect(f.timers).toHaveLength(0);
});

test('a hidden page pauses its watchdog and checks a stale stream once when visible again', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get');
  hidden.mockReturnValue(false);
  const f = fixture();
  try {
    await f.started();
    await f.connected();
    const stream = f.stream();
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    f.advance(120_000);
    expect(f.timers).toHaveLength(0);
    expect(stream.closed).toBe(false);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(stream.closed).toBe(true);
    expect(f.timers.map(({ delay }) => delay)).toEqual([1000]);
  } finally {
    f.live.stop();
    hidden.mockRestore();
  }
});

test('a message the service refuses is not pending, and its reason is said', async () => {
  const f = fixture((call) => { if (call.method === 'POST') throw refusal('账本不可用，服务处于降级模式', 503); return undefined; });
  await f.started();
  await f.connected();
  expect(await f.say('发不出去')).toBe(false);
  // The text is the draft again, with why.
  expect(f.live.getState()).toMatchObject({ sending: null, draft: '发不出去', refused: '账本不可用，服务处于降级模式' });
  // Typing over it lets the reason go.
  f.live.type('发不出去的');
  expect(f.live.getState()).toMatchObject({ draft: '发不出去的', refused: null });
  expect(await f.say('   ')).toBe(false);
  expect(f.calls).toHaveLength(1);
});

test('a text begun while another is being sent is kept when that one is refused: both are in the draft', async () => {
  const answer = deferred<{ id: string }>();
  const f = fixture((call) => (call.method === 'POST' ? answer.promise : undefined));
  await f.started();
  await f.connected();
  const sent = f.say('第一句');
  expect(f.live.getState()).toMatchObject({ sending: '第一句', draft: '' });
  // From another page: "在负责人里谈这项工作".
  f.live.type('关于工作 甲：');
  answer.reject(refusal('账本不可用', 503));
  expect(await sent).toBe(false);
  expect(f.live.getState()).toMatchObject({ sending: null, draft: '第一句\n关于工作 甲：', refused: '账本不可用' });
});

test('a task that changes state shows at once in the capsule under its turn; the lists wait for the change the ledger tells of', async () => {
  const f = fixture((call) => {
    if (call.path === '/api/messages?segment=s1&limit=50') return { messages: [inbound('01', '建任务')], changes: { '01': { changes: [{ action: 'task.create', at: 'x' }], tasks: [{ id: 't', title: '探针', state: 'queued' }] } } };
    return undefined;
  });
  await f.started();
  await f.connected();
  f.gather();
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  f.stream().emit('task', { id: 't', state: 'running' });
  expect(f.live.getState().changes.get('01')!.tasks).toEqual([{ id: 't', title: '探针', state: 'running' }]);
  expect(f.gathered).toHaveLength(0);
  f.stream().emit('changed', {});
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(1);
});

test('a turn that ends has its changes read, and the work and the questions with the change the ledger tells of', async () => {
  const f = fixture((call) => (call.path === '/api/messages/01/changes' ? { changes: [{ action: 'task.create', at: 'x' }], tasks: [] } : undefined));
  await f.started();
  await f.connected();
  f.gather();
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  f.stream().emit('message', inbound('01', '建任务', 'processed'));
  await tick();
  expect(f.live.getState().changes.get('01')!.changes).toHaveLength(1);
  f.stream().emit('changed', {});
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(1);
});

test('a console that was stopped listens to nothing and tries nothing again', async () => {
  const f = fixture();
  f.live.start();
  f.live.stop();
  await tick();
  // Started and stopped before its first read came back: no stream is ever opened.
  expect(sources).toHaveLength(0);
  await f.started();
  const stream = f.stream();
  f.live.stop();
  expect(stream.closed).toBe(true);
  stream.fail();
  expect(f.timers).toHaveLength(0);
});

// docs/design/project-sessions.md §1, §2: a message goes to the project in view, and what was
// typed to one project's Router is not in another's box.
test('each project keeps its own draft, and a send goes to the project in view', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.live.type('给甲的');
  f.live.focusOn({ project: 'p2', segment: null });
  expect(f.live.getState().draft).toBe('');
  f.live.type('给乙的');
  await f.live.send();
  expect(f.calls.at(-1)).toEqual({ path: '/api/messages', method: 'POST', body: { text: '给乙的', project_id: 'p2' } });
  f.live.focusOn({ project: 'p1', segment: 's1' });
  expect(f.live.getState().draft).toBe('给甲的');
  f.live.focusOn(null);
  f.live.type('哪儿也不去');
  expect(await f.live.send()).toBe(false);
  expect(f.live.getState().refused).toMatch(/要在一个项目的页面里/);
});

// Review of step 1: several projects stream at once. A draft says which request it answers, and
// in which project and segment; nothing is guessed from whichever message is being handled.
test('drafts of two projects written at once each go under their own request', async () => {
  const f = fixture((call) => (call.path === '/api/messages?segment=s1&limit=50'
    ? { messages: [inbound('a1', '甲问', 'processing'), { ...inbound('b1', '乙问', 'processing'), project_id: 'p2', segment_id: 's9' }] }
    : undefined));
  await f.started();
  await f.connected();
  f.stream().emit('delta', { message_id: 'b-reply', text: '乙的草稿', reply_to: 'b1', project_id: 'p2', segment_id: 's9' });
  f.stream().emit('delta', { message_id: 'a-reply', text: '甲的草稿', reply_to: 'a1', project_id: 'p1', segment_id: 's1' });
  expect(f.live.getState().messages.get('b-reply')).toMatchObject({ external_id: 'reply:b1', project_id: 'p2', segment_id: 's9', text: '乙的草稿' });
  expect(f.live.getState().messages.get('a-reply')).toMatchObject({ external_id: 'reply:a1', project_id: 'p1', segment_id: 's1', text: '甲的草稿' });
});

// docs/design/console.md, 数据怎么保持新: one word from the service that the ledger changed,
// and what is on screen is read again, once for a burst.
test('a change the ledger committed has what is on screen read again, once for a burst of them', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  f.stream().emit('changed', {});
  f.stream().emit('changed', {});
  f.stream().emit('changed', {});
  expect(refreshed).not.toHaveBeenCalled();
  expect(f.gathered).toHaveLength(1);
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(1);
  // The next burst is read again too.
  f.stream().emit('changed', {});
  f.gather();
  expect(refreshed).toHaveBeenCalledTimes(2);
});

// Review: rows the console read while no conversation was in view, or another one was, belong to
// no conversation that comes into view after; and a project whose queue gets its first segment
// is still the same conversation.
test('a conversation comes into view with none of the rows read for the overview or for another conversation', async () => {
  const f = fixture((call) => (call.path === '/api/messages?limit=1' ? { messages: [{ ...inbound('x', '等归属的'), project_id: null, segment_id: null }] }
    : call.path === '/api/messages?segment=s2&limit=50' ? { messages: [{ ...inbound('02', '乙的'), project_id: 'p2', segment_id: 's2' }] } : undefined));
  f.live.focusOn(null);
  await f.started();
  await f.connected();
  expect(f.live.getState().messages.size).toBe(0);
  f.live.focusOn({ project: 'p2', segment: 's2' });
  expect(f.live.getState().messages.size).toBe(0);
  await tick();
  expect(f.texts()).toEqual(['乙的']);
});

test('a project whose queue is given its first segment keeps what it shows while that segment is read', async () => {
  const f = fixture((call) => (call.path === '/api/messages?project=p3&limit=50' ? { messages: [{ ...inbound('01', '第一句', 'received'), project_id: 'p3', segment_id: null }] } : undefined));
  f.live.focusOn({ project: 'p3', segment: null });
  await f.started();
  await f.connected();
  expect(f.live.getState().loaded).toBe(true);
  f.live.focusOn({ project: 'p3', segment: 'new' });
  expect(f.live.getState()).toMatchObject({ loaded: true });
  expect(f.texts()).toEqual(['第一句']);
});

test('a conversation brought into view reads its own messages and nothing else, and one shown again starts from what was read', async () => {
  const f = fixture((call) => (call.path === '/api/messages?segment=s1&limit=50' ? { messages: [inbound('01', '甲的')] }
    : call.path === '/api/messages?segment=s2&limit=50' ? { messages: [{ ...inbound('02', '乙的'), project_id: 'p2', segment_id: 's2' }] } : undefined));
  await f.started();
  await f.connected();
  f.gather();
  expect(f.live.getState().loaded).toBe(true);
  const before = f.reads.length;
  const refreshed = vi.spyOn(f.client, 'invalidateQueries');
  f.live.focusOn({ project: 'p2', segment: 's2' });
  // Not read yet: the page shows the shape of what is coming, not the rows of the one before.
  expect(f.live.getState().loaded).toBe(false);
  await tick();
  expect(f.reads.slice(before)).toEqual(['/api/messages?segment=s2&limit=50']);
  expect(f.live.getState().loaded).toBe(true);
  f.gather();
  expect(refreshed).not.toHaveBeenCalled();
  // Back to the first: what was read of it is there at once, and read again behind it.
  f.live.focusOn({ project: 'p1', segment: 's1' });
  expect(f.live.getState().loaded).toBe(true);
  expect(f.live.getState().messages.get('01')!.text).toBe('甲的');
  await tick();
  // Leaving every conversation reads nothing.
  const left = f.reads.length;
  f.live.focusOn(null);
  await tick();
  expect(f.reads.slice(left)).toEqual([]);
});

test('in-flight project send stays scoped to its project and never locks another project composer', async () => {
  let resolveSend!: (val: { id: string }) => void;
  const f = fixture((call) => {
    if (call.path === '/api/messages' && call.method === 'POST') {
      return new Promise<{ id: string }>((resolve) => { resolveSend = resolve; });
    }
    return undefined;
  });
  await f.started();
  await f.connected();
  f.live.type('给项目一的消息');
  const pending = f.live.send();
  expect(f.live.getState().sending).toBe('给项目一的消息');

  // Switching to project p2 must NOT show p1's pending send or lock p2's composer.
  f.live.focusOn({ project: 'p2', segment: 's2' });
  expect(f.live.getState().sending).toBeNull();

  // Switching back to p1 restores p1's in-flight send indicator.
  f.live.focusOn({ project: 'p1', segment: 's1' });
  expect(f.live.getState().sending).toBe('给项目一的消息');

  resolveSend({ id: 'm-p1' });
  await pending;
});

test('task quotes stay isolated per task and revision-guarded clearTaskDraft never erases newer edits', () => {
  const f = fixture();
  const rev1 = f.live.setTaskDraft('task-alpha', '第一版指令');
  expect(f.live.addTaskQuote('task-alpha', { source: '汇报', sourceKey: 'report', excerpt: 'Alpha 证据' })).toBe(true);
  expect(f.live.getTaskQuotes('task-beta')).toHaveLength(0);

  // Newer edit advances revision; stale ack for rev1 must not wipe the newer draft.
  const rev2 = f.live.setTaskDraft('task-alpha', '更新后的新指令');
  expect(rev2).toBeGreaterThan(rev1);
  expect(f.live.clearTaskDraft('task-alpha', rev1)).toBe(false);
  expect(f.live.getTaskDraft('task-alpha')).toBe('更新后的新指令');
  expect(f.live.clearTaskDraft('task-alpha', rev2)).toBe(true);
  expect(f.live.getTaskDraft('task-alpha')).toBe('');
  expect(f.live.getTaskQuotes('task-alpha')).toHaveLength(0);
});

test('Domain Lead attachments, quotes, and streaming deltas stay strictly isolated from Project Root', async () => {
  const f = fixture();
  await f.started();
  await f.connected();

  // Focus Domain Lead `lead-1` under project `p1`.
  f.live.focusOn({ project: 'p1', lead: 'lead-1', segment: null });
  f.live.addAttachment({
    id: 'file-lead',
    project_id: 'p1',
    name: 'lead.png',
    mime: 'image/png',
    size: 128,
    kind: 'upload',
    origin: 'owner',
    summary: null,
    message_id: null,
    created_at: '2026-12-02T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    previewable: true,
    is_image: true,
    is_ephemeral: true,
  });
  expect(f.live.addQuote({ source: '分管消息', excerpt: '只在分管展示' })).toBe(true);
  expect(f.live.getState().attachments.map((a) => a.id)).toEqual(['file-lead']);
  expect(f.live.getState().quotes).toHaveLength(1);

  // Switch to Project Root -> MUST NOT inherit lead-1's attachments or quotes!
  f.live.focusOn({ project: 'p1', lead: null, segment: 's1' });
  expect(f.live.getState().attachments).toEqual([]);
  expect(f.live.getState().quotes).toEqual([]);

  // Switch back to Domain Lead `lead-1` -> restores lead-1's attachments and quotes intact!
  f.live.focusOn({ project: 'p1', lead: 'lead-1', segment: null });
  await tick();
  expect(f.live.getState().attachments.map((a) => a.id)).toEqual(['file-lead']);
  expect(f.live.getState().quotes).toHaveLength(1);

  // Streaming delta carries `lead_id` and ignores malformed empty `message_id`.
  f.stream().emit('delta', { message_id: 'd-lead', text: '分管回复中', reply_to: 'm-lead', project_id: 'p1', segment_id: null, lead_id: 'lead-1' });
  expect(f.live.getState().messages.get('d-lead')).toMatchObject({ id: 'd-lead', lead_id: 'lead-1', text: '分管回复中', final: 0 });
  f.stream().emit('delta', { message_id: '', text: 'ghost' });
  expect(f.live.getState().messages.has('')).toBe(false);
});

test('snapshot keeps turn head changes on paginated missing-anchor pages, and SSE refreshes turn head changes', async () => {
  const f = fixture((call) => {
    if (call.path === '/api/messages?segment=s1&limit=50') {
      return {
        messages: [
          { ...inbound('02', '热插一', 'processing'), turn_message_id: '01' },
          reply('03', '01', '草稿中', 0),
        ],
        changes: {
          '01': { changes: [{ action: 'task.create', at: 'x' }], tasks: [{ id: 't1', title: '跨页任务', state: 'queued' }] },
        },
      };
    }
    if (call.path === '/api/messages/01/changes') {
      return {
        changes: [{ action: 'task.create', at: 'x' }],
        tasks: [{ id: 't1', title: '跨页任务', state: 'running' }],
      };
    }
    return undefined;
  });
  await f.started();
  await f.connected();

  expect(f.live.getState().changes.get('01')?.tasks).toEqual([{ id: 't1', title: '跨页任务', state: 'queued' }]);

  // Live steer ACK on `04` refreshes `/api/messages/01/changes`, not empty `/api/messages/04/changes`.
  f.stream().emit('message', { ...inbound('04', '热插二', 'processing'), turn_message_id: '01' });
  await tick();
  expect(f.reads).toContain('/api/messages/01/changes');
  expect(f.reads).not.toContain('/api/messages/04/changes');
  expect(f.live.getState().changes.get('01')?.tasks[0]?.state).toBe('running');

  // Task SSE update while only steered subordinate is `processing` also targets `01`.
  const beforeTaskReads = f.reads.filter((path) => path === '/api/messages/01/changes').length;
  f.stream().emit('task', { id: 't1', state: 'done' });
  await tick();
  expect(f.reads.filter((path) => path === '/api/messages/01/changes').length).toBeGreaterThan(beforeTaskReads);
  expect(f.reads).not.toContain('/api/messages/02/changes');

  // Requeue event clears turn_message_id back to null.
  f.stream().emit('message', { ...inbound('04', '热插二', 'received'), turn_message_id: null });
  expect(f.live.getState().messages.get('04')?.turn_message_id).toBeNull();

  // Duplicate stale draft SSE message cannot downgrade an already finalized reply.
  f.stream().emit('message', reply('03', '01', '最终定稿', 1));
  f.stream().emit('message', reply('03', '01', '重放草稿', 0));
  expect(f.live.getState().messages.get('03')).toMatchObject({ text: '最终定稿', final: 1 });
});

test('changed frames preserve each project and lead scope throughout a burst', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  const keys = [
    ['page', 'conversation', 'p1', 'lead-a', null], ['page', 'conversation', 'p1', 'lead-b', null],
    ['page', 'conversation', 'p2', null, null], ['page', 'conversation', 'p2', 'lead-a', null],
    ['page', 'wiki'],
  ];
  keys.forEach((key) => f.client.setQueryData(key, {}));
  f.stream().emit('changed', { domains: ['projects'], project_id: 'p1', lead_id: 'lead-a' });
  f.stream().emit('changed', { domains: ['projects'], project_id: 'p2', lead_id: null });
  f.gather();
  expect(keys.map((key) => f.client.getQueryState(key)?.isInvalidated)).toEqual([true, false, true, false, false]);
  // A missing lead applies to the entire project; an explicit null names only its root.
  f.stream().emit('changed', { domains: ['projects'], project_id: 'p1' });
  f.stream().emit('changed', { domains: ['projects'], project_id: 'p1', lead_id: null });
  f.gather();
  expect(f.client.getQueryState(keys[1]!)?.isInvalidated).toBe(true);
  f.stream().emit('changed', { domains: ['projects', 'new-domain'] });
  f.gather();
  expect(keys.every((key) => f.client.getQueryState(key)?.isInvalidated)).toBe(true);
});

test('first subscription only revalidates reads already mounted before it opened', async () => {
  const f = fixture();
  const before = ['page', 'old'];
  const after = ['page', 'new'];
  f.client.setQueryData(before, {});
  await f.started();
  f.stream().open();
  f.client.setQueryData(after, {});
  await tick();
  f.gather();
  expect(f.client.getQueryState(before)?.isInvalidated).toBe(true);
  expect(f.client.getQueryState(after)?.isInvalidated).toBe(false);
});

test('router activity keeps the latest 64 events of the focused processing turn and clears on settlement', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.stream().emit('message', { ...inbound('m', 'work', 'processing'), project_id: 'p1', segment_id: 's1' });
  const frame = { message_id: 'm', project_id: 'p1', lead_id: null, event: { kind: 'tool.start', id: 'x', name: 'read', title: 'Read', category: 'read' } };
  f.stream().emit('router_step', frame);
  f.stream().emit('router_step', frame);
  expect(f.live.getState().routerSteps.get('m')?.count).toBe(1);
  for (let i = 0; i < 70; i++) f.stream().emit('router_step', { ...frame, event: { ...frame.event, id: String(i) }, turn_count: i + 1 });
  f.stream().emit('router_step', { ...frame, lead_id: 'other', turn_count: 99 });
  expect(f.live.getState().routerSteps.get('m')?.count).toBe(70);
  expect(f.live.getState().routerSteps.get('m')?.events).toHaveLength(64);
  f.stream().emit('message', { ...inbound('m', 'work', 'processed'), project_id: 'p1', segment_id: 's1' });
  expect(f.live.getState().routerSteps.size).toBe(0);
});

test('wiki events refresh the page, search, audit and patrol while a file update reaches only its own paginated catalogue', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  const keys = [
    ['page', 'v1-wiki-page', 'v', 'p1', 'topic', ''],
    ['page', 'v1-wiki-page', 'v', 'p1', 'topic', 'commit-a'],
    ['page', 'v1-wiki-search', 'v', 'p1', 'term'],
    ['page', 'wiki-commits', 'v', ''], ['page', 'v1-wiki-lint', 'v'],
    ['page', 'v1-file-catalog', 'p1', 'all', '', 50, 'pages'],
    ['page', 'v1-file-catalog', 'p2', 'all', '', 50, 'pages'],
  ];
  keys.forEach(key => f.client.setQueryData(key, {}));
  f.stream().emit('changed', { domains: ['knowledge'], project_id: 'p1' });
  f.stream().emit('changed', { domains: ['files'], project_id: 'p1' });
  f.gather();
  expect(keys.map(key => f.client.getQueryState(key)?.isInvalidated)).toEqual([true, true, true, true, true, true, false]);
});

test('a first subscription that never opens releases cold routes and retries', async () => {
  const f = fixture();
  await f.started();
  const silent = f.stream();
  expect(f.live.getState().subscriptionReady).toBe(false);
  f.advance(f.timers[0]!.delay);
  await f.fire();
  expect(silent.closed).toBe(true);
  expect(f.live.getState().subscriptionReady).toBe(true);
  await f.fire();
  await f.connected();
  expect(f.live.getState().connected).toBe(true);
});

test('a scoped task change refreshes aggregate and matching ended-task searches only', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  const filters = [['', ''], ['p1', ''], ['p1', 'root'], ['p1', 'a'], ['p2', 'root']];
  const keys = filters.map(filters => ['page', 'ended-tasks', ...filters, 'needle']);
  keys.forEach(key => f.client.setQueryData(key, {}));
  f.stream().emit('changed', { domains: ['tasks'], project_id: 'p1', lead_id: null });
  f.gather();
  expect(keys.map(key => f.client.getQueryState(key)?.isInvalidated)).toEqual([true, true, true, false, false]);
});

test('a hard refresh restores a topic draft and a new topic starts empty', () => {
  const first = fixture();
  first.live.type('topic one');
  first.live.addQuote({ source: 'first message', excerpt: 'keep this' });
  const second = fixture();
  expect(second.live.getState().draft).toBe('topic one');
  expect(second.live.getState().quotes[0]?.excerpt).toBe('keep this');
  second.live.focusOn({ project: 'p1', segment: 's2' });
  expect(second.live.getState().draft).toBe('');
  second.live.focusOn({ project: 'p1', segment: 's1' });
  expect(second.live.getState().draft).toBe('topic one');
});

test('the pre-segment draft and late uploads belong to the first real topic, including after reload', () => {
  const { live } = fixture();
  live.focusOn({ project: 'p-new', lead: 'ops', segment: null });
  live.type('in the queue');
  const afterRefresh = fixture().live;
  const first = { project: 'p-new', lead: 'ops', segment: 's-first' };
  afterRefresh.focusOn(first, 's-first');
  expect(afterRefresh.getState().draft).toBe('in the queue');
  afterRefresh.focusOn({ ...first, segment: 's-next' }, 's-first');
  afterRefresh.addAttachment({ id: 'late', project_id: 'p-new', name: 'late.md' } as ProjectFileSummary, 'ops', null);
  expect(afterRefresh.getState().attachments).toEqual([]);
  afterRefresh.focusOn(first, 's-first');
  expect(afterRefresh.getState().attachments.map(item => item.id)).toEqual(['late']);
});

test('a refused send during first segment creation unlocks that topic and restores the original input', async () => {
  const response = deferred<{ id: string }>();
  const { live, say } = fixture(call => call.method === 'POST' ? response.promise : undefined);
  const project = 'first-send';
  live.focusOn({ project, segment: null });
  const file = { id: 'proof', project_id: project, name: 'evidence.md' } as ProjectFileSummary;
  live.addAttachment(file);
  const sent = say('before first segment');
  live.focusOn({ project, segment: 'first' }, 'first');
  response.reject(refusal('unavailable', 503));
  expect(await sent).toBe(false);
  expect(live.getState()).toMatchObject({ sending: null, draft: 'before first segment', attachments: [file] });
});

test('reconnect shares the state read with the active query while recovering messages', async () => {
  const gate = deferred<object>();
  const f = fixture(call => call.path === '/api/state' ? gate.promise : undefined);
  await f.started();
  await f.connected();
  f.gather();
  f.client.setQueryData(stateQuery.queryKey, {});
  const observer = new QueryObserver(f.client, { ...stateQuery, staleTime: Infinity });
  onTestFinished(observer.subscribe(() => {}));
  f.stream().fail();
  await f.fire();
  await f.connected();
  f.gather();
  expect(f.reads.filter(path => path === '/api/state')).toHaveLength(1);
  gate.resolve({ recovery: true });
  await vi.waitFor(() => expect(f.client.getQueryData(stateQuery.queryKey)).toEqual({ recovery: true }));
  expect(f.live.getState().connected).toBe(true);
});

test('older pages retain turn facts across stream refresh and reset with the conversation', async () => {
  const newest = Array.from({length: 50}, (_, i) => inbound(String(100 + i), String(i)));
  const f = fixture(({path}) => {
    if (path === '/api/messages?segment=s1&limit=50&before=100') return {
      messages: [inbound('099', 'older'), newest[0]], has_more: false,
      changes: {'099': {changes: [{action: 'task.create', at: 'now'}], tasks: []}},
    };
    if (path === '/api/messages?segment=s1&limit=50') return {messages: newest, has_more: true};
  });
  await f.started();
  await f.connected();
  expect(f.live.getState().hasEarlier).toBe(true);
  await f.live.loadEarlier();
  expect(f.live.getState().messages.size).toBe(51);
  f.stream().fail();
  await f.fire();
  await f.connected();
  expect(f.live.getState().messages.get('099')?.text).toBe('older');
  expect(f.live.getState().changes.get('099')?.changes).toHaveLength(1);
  expect(f.live.getState().hasEarlier).toBe(false);
  f.live.focusOn({project: 'p1', segment: 's2'});
  expect(f.live.getState().messages.has('099')).toBe(false);
});

test('a failed earlier read retries its cursor and a late page cannot enter a reopened topic', async () => {
  const late = deferred<{messages: Message[]}>();
  let attempts = 0;
  const f = fixture(({path}) => {
    if (path.includes('&before=')) {
      if (++attempts === 1) throw refusal('暂时读不到', 503);
      return late.promise;
    }
    if (path.startsWith('/api/messages?segment=')) return {messages: [inbound('50', 'newest')], has_more: true};
  });
  await f.started();
  await f.connected();
  await f.live.loadEarlier();
  expect(f.live.getState().earlierError).toContain('暂时读不到');
  const pending = f.live.loadEarlier();
  expect(f.live.getState().loadingEarlier).toBe(true);
  await f.live.loadEarlier();
  f.live.focusOn({project:'p1', segment:'s2'});
  f.live.focusOn({project:'p1', segment:'s1'});
  late.resolve({messages:[inbound('01','late')]});
  await pending;
  expect(attempts).toBe(2);
  expect(f.live.getState().messages.has('01')).toBe(false);
  expect(f.live.getState().loadingEarlier).toBe(false);
});

test('a sign-in notification only revalidates sign-in views, leaving project reads alone', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  const keys = [['page','sign-in','current'],['page','projects'],['page','accounts-and-machines']];
  keys.forEach(key => f.client.setQueryData(key, {}));
  f.stream().emit('changed', {domains:['sign-in']});
  f.gather();
  expect(keys.map(key => f.client.getQueryState(key)?.isInvalidated)).toEqual([true,false,false]);
});

test('live.send sends expected_model_version from seen snapshot and preserves draft/attachments/references without auto-resend on 409 MODEL_SELECTION_STALE', async () => {
  let rejectStale = true;
  const sentBodies: Array<Record<string, unknown>> = [];
  const f = fixture((call) => {
    if (call.method === 'POST' && call.path === '/api/messages') {
      sentBodies.push(call.body as Record<string, unknown>);
      if (rejectStale) throw refusal('话题模型选择已变更，请刷新后再提交', 409, { code: 'MODEL_SELECTION_STALE' });
      return { id: 'm-ok-1' };
    }
    return undefined;
  });
  await f.started();
  await f.connected();

  f.live.type('保留这条草稿');
  f.live.addAttachment({
    id: 'att-1', project_id: 'p1', name: 'spec.md', mime: 'text/markdown', size: 64,
    kind: 'upload', origin: 'owner', summary: null, message_id: null,
    created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z',
    previewable: true, is_image: false, is_ephemeral: true,
  });
  f.live.addReference({
    kind: 'wiki', vault_id: 'v1', vault: '主库', page_id: 'pg1', path: 'guide.md',
    title: '指南', detail: '指南摘要', loading: 'on_demand', commit: null, indexed_commit: null,
  });

  // Send using snapshot version 0 while another tab changed model -> 409 MODEL_SELECTION_STALE.
  const firstOk = await f.live.send(undefined, { expectedModelVersion: 0 });
  expect(firstOk).toBe(false);
  expect(sentBodies).toHaveLength(1);
  expect(sentBodies[0]?.expected_model_version).toBe(0);
  // Draft, attachment, and reference MUST remain intact with ZERO auto-retry.
  expect(f.live.getState().draft).toBe('保留这条草稿');
  expect(f.live.getState().attachments.map((a) => a.id)).toEqual(['att-1']);
  expect(f.live.getState().references).toHaveLength(1);
  expect(f.live.getState().refusedCode).toBe('MODEL_SELECTION_STALE');
  expect(f.live.getState().refused).toContain('模型已在别处更新');

  // After user refreshes & confirms version 1 -> sends once cleanly.
  rejectStale = false;
  f.live.clearRefused();
  expect(f.live.getState().refused).toBeNull();
  const secondOk = await f.live.send(undefined, { expectedModelVersion: 1 });
  expect(secondOk).toBe(true);
  expect(sentBodies).toHaveLength(2);
  expect(sentBodies[1]?.expected_model_version).toBe(1);
});

test('reconnect replaces a wake with the current listing and a late old stream cannot restore it', async () => {
  const f = fixture(call => call.path === '/api/tasks?top=1' ? { tasks: [{ id: 'a', state: 'running' }] } : undefined);
  await f.started();
  await f.connected();
  f.gather();
  f.client.setQueryData(tasksQuery.queryKey, { tasks: [{ id: 'a', state: 'waiting_timer', wake_at: '2032-01-01T16:00:00Z' }] });
  const observer = new QueryObserver(f.client, { ...tasksQuery, staleTime: Infinity });
  onTestFinished(observer.subscribe(() => {}));
  const old = f.stream();
  old.fail();
  await f.fire();
  await f.connected();
  f.gather();
  const fresh = { tasks: [{ id: 'a', state: 'running' }] };
  await vi.waitFor(() => expect(f.client.getQueryData(tasksQuery.queryKey)).toEqual(fresh));
  old.emit('task', { id: 'a', state: 'waiting_timer' });
  f.stream().emit('task', { id: 'a', state: 'waiting_timer' });
  f.gather();
  expect(f.client.getQueryData(tasksQuery.queryKey)).toEqual(fresh);
  expect(f.reads.filter(path => path === '/api/tasks?top=1')).toHaveLength(1);
});

// A second change can revoke inherited access while the first team response is in flight.
async function teamFixture() {
  const f = fixture();
  await f.started();
  await f.connected();
  f.gather();
  function team(project: string, variant = 'live', initial = true, lasting = false) {
    const queryKey = ['page', 'project-leads', project, 'team', variant];
    const reads: ReturnType<typeof deferred<string[]>>[] = [];
    if (initial) f.client.setQueryData(queryKey, ['accept']);
    const observer = new QueryObserver(f.client, {
      queryKey, meta: { lasting }, staleTime: Infinity,
      queryFn: () => {
        const gate = deferred<string[]>();
        reads.push(gate);
        return gate.promise;
      },
    });
    onTestFinished(observer.subscribe(() => {}));
    return { reads, data: () => f.client.getQueryData(queryKey) };
  }
  return { ...f, team };
}

test('a visible team reads the first matching frame once, without advancing unrelated domains', async () => {
  const f = await teamFixture();
  const live = f.team('p1');
  const all = f.team('p1', 'all');
  const other = f.team('p2');
  const conversation = ['page', 'conversation', 'p1', null, null];
  const signIn = ['page', 'sign-in'];
  f.client.setQueryData(conversation, {});
  f.client.setQueryData(signIn, {});
  f.stream().emit('changed', { project_id: 'p1', domains: ['projects', 'leads'] });
  expect(live.reads).toHaveLength(1);
  expect(all.reads).toHaveLength(1);
  expect(f.client.getQueryState(conversation)?.isInvalidated).toBe(false);
  expect(f.client.getQueryState(signIn)?.isInvalidated).toBe(false);
  f.stream().emit('changed', { domain: 'leads', project_id: 'p2' });
  f.stream().emit('changed', { domains: ['tasks', 'sign-in'], project_id: 'p1' });
  expect(other.reads).toHaveLength(0);
  f.gather();
  expect(f.client.getQueryState(conversation)?.isInvalidated).toBe(true);
  expect(f.client.getQueryState(signIn)?.isInvalidated).toBe(true);
  expect(other.reads).toHaveLength(1);
  expect(live.reads).toHaveLength(1);
  expect(all.reads).toHaveLength(1);
});

test('unknown and empty frames coalesce subsequent team revocations and reject a late response', async () => {
  const f = await teamFixture();
  const team = f.team('p1');
  const lasting = f.team('p2', 'live', true, true);
  const cold = ['page', 'project-leads', 'p3'];
  f.client.setQueryData(cold, {});
  f.stream().emit('changed', {});
  expect(team.reads).toHaveLength(1);
  f.stream().emit('changed', { domain: 'leads,new-domain' });
  f.stream().emit('changed', {});
  expect(team.reads).toHaveLength(1);
  f.gather();
  expect(team.reads).toHaveLength(2);
  expect(lasting.reads).toHaveLength(0);
  expect(f.client.getQueryState(cold)?.isInvalidated).toBe(true);
  team.reads[1]!.resolve([]);
  await vi.waitFor(() => expect(team.data()).toEqual([]));
  team.reads[0]!.resolve(['release']);
  await team.reads[0]!.promise;
  expect(team.data()).toEqual([]);
});

test('a save can finish its team read before the collected notification checks for a revocation', async () => {
  const f = await teamFixture();
  const settings = f.team('p1', 'all');
  const live = f.team('p2');
  const save = invalidateDomains(f.client, ['leads', 'projects'], { projectId: 'p1' });
  f.stream().emit('changed', {});
  expect(settings.reads).toHaveLength(1);
  expect(live.reads).toHaveLength(1);
  settings.reads[0]!.resolve(['accept', 'release']);
  await save;
  expect(settings.data()).toEqual(['accept', 'release']);
  f.gather();
  expect(live.reads).toHaveLength(1);
  expect(settings.reads).toHaveLength(2);
  settings.reads[1]!.resolve([]);
  await vi.waitFor(() => expect(settings.data()).toEqual([]));
});

test('a refetch still pending at collection cannot overwrite later changes', async () => {
  const f = await teamFixture();
  const team = f.team('p1', 'all');
  const save = invalidateDomains(f.client, ['leads', 'projects'], { projectId: 'p1' });
  f.stream().emit('changed', {});
  f.stream().emit('changed', { domains: ['projects', 'leads'], project_id: 'p1' });
  expect(team.reads).toHaveLength(1);
  f.gather();
  expect(team.reads).toHaveLength(2);
  team.reads[1]!.resolve([]);
  await save;
  expect(team.data()).toEqual([]);
  team.reads[0]!.resolve(['release']);
  await team.reads[0]!.promise;
  expect(team.data()).toEqual([]);
});

test('an old team snapshot still loading at the first change cannot stand in for a fresh read', async () => {
  const f = await teamFixture();
  const team = f.team('p1', 'all', false);
  expect(team.reads).toHaveLength(1);
  f.stream().emit('changed', {});
  expect(team.reads).toHaveLength(2);
  f.gather();
  expect(team.reads).toHaveLength(2);
  team.reads[0]!.resolve(['release']);
  team.reads[1]!.resolve([]);
  await vi.waitFor(() => expect(team.data()).toEqual([]));
  f.stream().fail();
  await f.fire();
  await f.connected();
  f.gather();
  expect(team.reads).toHaveLength(3);
});

test('background team waits for the ordinary collection window', async () => {
  const f = await teamFixture();
  const team = f.team('p1');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  onTestFinished(() => hidden.mockRestore());
  f.stream().emit('changed', {});
  expect(team.reads).toHaveLength(0);
  f.gather();
  expect(team.reads).toHaveLength(1);
});

test('continuous team changes use one trailing read per window until quiet', async () => {
  const f = await teamFixture();
  const team = f.team('p1');
  const pending = f.team('p1', 'all');
  f.stream().emit('changed', { domain: 'leads' });
  expect(team.reads).toHaveLength(1);
  f.advance(200);
  f.stream().emit('changed', { domain: 'leads' });
  f.advance(50);
  f.gather();
  expect(team.reads).toHaveLength(2);
  f.advance(150);
  f.stream().emit('changed', {});
  f.advance(200);
  f.stream().emit('changed', {});
  expect(team.reads).toHaveLength(2);
  f.advance(50);
  f.gather();
  expect(team.reads).toHaveLength(3);
  team.reads[2]!.resolve([]);
  await vi.waitFor(() => expect(team.data()).toEqual([]));
  f.advance(300);
  f.stream().emit('changed', { domain: 'leads' });
  expect(team.reads).toHaveLength(4);
  expect(pending.reads).toHaveLength(3);
  f.gather();
  expect(team.reads).toHaveLength(4);
  expect(pending.reads).toHaveLength(4);
});

test('reconnect supersedes a team request begun before the disconnect', async () => {
  const f = await teamFixture();
  const team = f.team('p1', 'live', false);
  f.stream().fail();
  await f.fire();
  await f.connected();
  f.gather();
  expect(team.reads).toHaveLength(2);
  team.reads[1]!.resolve([]);
  team.reads[0]!.resolve(['accept']);
  await vi.waitFor(() => expect(team.data()).toEqual([]));
});

test('a retried reply replaces the previous attempt even when it receives a new outbound id', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  const turn = (attempt_seq: number, state: string) => ({ ...inbound('01', '核对', state), attempt_seq });
  const chunk = (attempt_seq: number) => ({ message_id: '02', reply_to: '01', text: '上一轮草稿', attempt_seq });
  f.stream().emit('message', turn(1, 'processing'));
  f.stream().emit('delta', chunk(1));
  f.stream().emit('message', turn(1, 'received'));
  expect(f.texts()).not.toContain('上一轮草稿');
  f.stream().emit('message', turn(2, 'processing'));
  f.stream().emit('delta', chunk(1));
  f.stream().emit('message', reply('03', '01', '第一段\n第二段', 1));
  f.stream().emit('message', turn(2, 'processed'));
  f.stream().emit('delta', chunk(1));
  expect(f.texts()).toEqual(['核对', '第一段\n第二段']);
});

test('retrying a turn evicts stale final=0 drafts, replaces with fresh ULID final=1, and blocks late cross-ULID deltas', async () => {
  const f = fixture();
  await f.started();
  await f.connected();
  const scope = { project_id: 'p1', segment_id: 's1', lead_id: null };
  // Attempt 1 streams a draft under ULID d1.
  f.stream().emit('message', { ...inbound('m1', '问', 'processing'), ...scope });
  f.stream().emit('delta', { message_id: 'd1', reply_to: 'm1', text: '旧尝试草稿', ...scope });
  expect(f.live.getState().messages.get('d1')?.text).toBe('旧尝试草稿');
  // Transient retry returns inbound message to state='received' -> evicts stale draft d1.
  f.stream().emit('message', { ...inbound('m1', '问', 'received'), ...scope });
  expect(f.live.getState().messages.has('d1')).toBe(false);
  // Attempt 2 streams under new ULID d2, then finalizes under d3 (or same id) -> single final row.
  f.stream().emit('message', { ...inbound('m1', '问', 'processing'), ...scope });
  f.stream().emit('delta', { message_id: 'd2', reply_to: 'm1', text: '新尝试草稿', ...scope });
  expect([...f.live.getState().messages.values()].filter((m) => m.external_id === 'reply:m1')).toHaveLength(1);
  f.stream().emit('message', { ...reply('d3', 'm1', '最终完整定稿', 1), ...scope });
  const settled = [...f.live.getState().messages.values()].filter((m) => m.external_id === 'reply:m1');
  expect(settled).toHaveLength(1);
  expect(settled[0]).toMatchObject({ id: 'd3', final: 1, text: '最终完整定稿' });
  // Late delta from older ULID d1/d2 cannot revive or duplicate after final=1.
  f.stream().emit('delta', { message_id: 'd2', reply_to: 'm1', text: '迟到旧草稿', ...scope });
  const afterLate = [...f.live.getState().messages.values()].filter((m) => m.external_id === 'reply:m1');
  expect(afterLate).toHaveLength(1);
  expect(afterLate[0]).toMatchObject({ id: 'd3', final: 1, text: '最终完整定稿' });
});

// A reconnect may arrive before the first list read resolves. Its stale rows must never win.
test('reconnect supersedes the initial thread read even before any listing is cached', async () => {
  const first = deferred();
  const done = { tasks: [{ id: 'a', state: 'done', thread_lifecycle: 'archived' }] };
  let reads = 0;
  const f = fixture(call => call.path === '/api/tasks?top=1' ? (++reads === 1 ? first.promise : done) : undefined);
  await f.started();
  await f.connected();
  f.gather();
  const observer = new QueryObserver(f.client, { ...tasksQuery, staleTime: Infinity });
  onTestFinished(observer.subscribe(() => {}));
  const old = f.stream();
  old.fail();
  await f.fire();
  await f.connected();
  f.gather();
  first.resolve({ tasks: [{ id: 'a', state: 'held' }] });
  await vi.waitFor(() => expect(observer.getCurrentResult().isSuccess).toBe(true));
  old.emit('task', { id: 'a', state: 'running' });
  f.stream().emit('task', { id: 'a', state: 'held' });
  f.gather();
  expect(observer.getCurrentResult().data).toEqual(done);
  expect(reads).toBe(2);
});

// A revoked grant can invalidate history and live quota while both first reads are still pending.
test('a scoped revocation after a project switch replaces only matching cold reads', async () => {
  const f = fixture(call => call.path === '/api/messages?segment=s2&limit=50' ? { messages: [] } : undefined);
  await f.started();
  await f.connected();
  f.gather();
  const watch = (queryKey: string[], lasting = false) => {
    const reads: ReturnType<typeof deferred<string>>[] = [];
    const observer = new QueryObserver(f.client, {
      queryKey, meta: { lasting }, queryFn: () => {
        const gate = deferred<string>();
        reads.push(gate);
        return gate.promise;
      },
    });
    onTestFinished(observer.subscribe(() => {}));
    return { reads, data: () => observer.getCurrentResult().data };
  };
  const affected = [
    [PAGE, 'project-leads', 'p1', 'team', 'live'], taskQuery('t1').queryKey,
    [PAGE, 'ended-tasks', 'p1', 'root', 'needle'], tasksQuery.queryKey, approvalsQuery.queryKey,
    accountsQuery.queryKey, accountsOnlyQuery.queryKey,
  ].map(key => watch(key));
  f.live.focusOn({ project: 'p2', segment: 's2' });
  await vi.waitFor(() => expect(f.live.getState().loaded).toBe(true));
  holdClock();
  const untouched = [
    watch([PAGE, 'ended-tasks', 'p2', 'root']), watch([PAGE, 'ended-tasks', 'p1', 'other']),
    watch([PAGE, 'project-leads', 'p2']), watch([PAGE, 'task', 'frozen'], true), watch([PAGE, 'quota']),
  ];
  f.stream().emit('changed', { domains: ['tasks', 'approvals', 'leads', 'accounts', 'quota'], project_id: 'p1', lead_id: null });
  f.gather();
  expect(affected.map(q => q.reads.length)).toEqual([2, 2, 2, 2, 2, 2, 2]);
  for (const q of affected) q.reads[1]!.resolve('revoked');
  for (const q of untouched) q.reads[0]!.resolve('kept');
  await pass();
  for (const q of affected) q.reads[0]!.resolve('stale');
  await pass();
  for (const q of affected) expect(q.data()).toBe('revoked');
  for (const q of untouched) {
    expect(q.reads).toHaveLength(1);
    expect(q.data()).toBe('kept');
  }
});

test('reconnect replaces the initial account page and popover together even if the old machine list returns last', async () => {
  const oldMachines = deferred();
  const oldAccounts = deferred();
  let accounts = 0;
  let machines = 0;
  const current = { logical_accounts: [], accounts: [], dispatch_config_version: 'current' };
  const f = fixture(call => {
    if (call.path === '/api/accounts') return ++accounts === 1 ? oldAccounts.promise : current;
    if (call.path === '/api/machines') return ++machines === 1 ? oldMachines.promise : { machines: [], invites: [], pools: [] };
  });
  await f.started();
  await f.connected();
  f.gather();
  const page = new QueryObserver(f.client, accountsQuery);
  const widget = new QueryObserver(f.client, accountsOnlyQuery);
  onTestFinished(page.subscribe(() => {}));
  onTestFinished(widget.subscribe(() => {}));
  f.stream().fail();
  await f.fire();
  await f.connected();
  f.gather();
  expect([accounts, machines]).toEqual([2, 2]);
  await vi.waitFor(() => {
    for (const view of [page, widget]) expect(view.getCurrentResult().data).toMatchObject(current);
  });
  holdClock();
  oldAccounts.resolve({ ...current, dispatch_config_version: 'old' });
  oldMachines.resolve({ machines: [{ id: 'old' }] });
  await pass();
  for (const view of [page, widget]) expect(view.getCurrentResult().data).toMatchObject({ ...current, machines: [] });
});

// Deliberately let superseded HTTP responses finish, including those that ignore abort.
test.each(['reconnect', 'machine event', 'domain save', 'project edit', 'project save'])('%s cannot revive a revoked device alongside fresh accounts and history', async mode => {
  const projectOnly = mode.startsWith('project');
  const device = '/api/desktop/device?project_id=p1';
  const other = '/api/desktop/device?project_id=p2';
  const list = '/api/desktop/devices';
  const history = '/api/tasks/ended?limit=50&project=p1&lead=root';
  const allowed = {
    install_id: 'test-device', device_label: 'Test', platform: 'test', arch: 'test', app_version: '1',
    execution_opt_in: true, machine_uid: 'uid-test', machine_id: 'test', machine_connected: true,
    execution_state: 'ready', project_state: 'ready', project_authorized: true,
    created_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-01T00:00:00Z', revoked_at: null,
  } as const;
  const revoked = { ...allowed, project_authorized: false, project_state: 'unauthorized_project' };
  const fresh = new Map<string, unknown>([
    [device, { device: revoked }], [other, { device: null }], [list, { devices: [] }],
    ['/api/accounts', { logical_accounts: [], accounts: [], dispatch_config_version: 'current' }],
    ['/api/machines', { machines: [], invites: [], pools: [] }],
    ['/api/projects/p1/leads', { leads: [] }], ['/api/tasks?top=1', { tasks: [] }],
    ['/api/tasks/t1', { task: { id: 't1', state: 'done' } }], ['/api/approvals', { approvals: [] }],
    [history, { works: [], children: [], next: null, total: 0 }],
  ]);
  const pending = new Map<string, ReturnType<typeof deferred>>();
  const f = fixture(({ path }) => {
    if (path === '/api/messages?segment=s2&limit=50') return { messages: [] };
    if (!fresh.has(path) || pending.has(path)) return fresh.get(path);
    const gate = deferred();
    pending.set(path, gate);
    return gate.promise;
  });
  await f.started();
  await f.connected();
  f.gather();
  // Another project's visible cached data must survive its own pending refetch.
  if (mode === 'project save') f.client.setQueryData(desktopDeviceQuery('p2').queryKey, { device: allowed, unsupported: false });
  const { result } = renderHook(() => ({
    device: useQuery(desktopDeviceQuery('p1')).data,
    other: useQuery({ ...desktopDeviceQuery('p2'), refetchOnMount: 'always' }).data,
    list: useQuery(desktopDevicesListQuery).data,
    accounts: useQuery(accountsQuery).data,
    widget: useQuery(accountsOnlyQuery).data,
    team: useQuery(projectTeamQuery('p1')).data,
    tasks: useQuery(tasksQuery).data,
    detail: useQuery(taskQuery('t1')).data,
    approvals: useQuery(approvalsQuery).data,
    history: useEndedTasks('p1', 'root', '', true).query.data,
  }), { wrapper: ({ children }) => createElement(QueryClientProvider, { client: f.client }, children) });
  await vi.waitFor(() => expect(pending.size).toBe(fresh.size));
  const domains = ['tasks', 'approvals', 'leads', 'accounts', projectOnly ? 'projects' : 'machines'] as const;
  if (mode === 'reconnect') {
    f.stream().fail();
    await f.fire();
    await f.connected();
  } else if (mode.endsWith('save')) {
    void invalidateDomains(f.client, domains, projectOnly ? { projectId: 'p1', leadId: null } : {});
  } else {
    f.live.focusOn({ project: 'p2', segment: 's2' });
    await vi.waitFor(() => expect(f.live.getState().loaded).toBe(true));
    f.stream().emit('changed', { domains, project_id: 'p1', lead_id: null });
  }
  f.gather();
  const scopedOut = (path: string) => projectOnly && (path === list || path === other);
  const counts = (path: string) => f.reads.filter(read => read === path).length;
  expect(Object.fromEntries([...fresh.keys()].map(path => [path, counts(path)]))).toEqual(
    Object.fromEntries([...fresh.keys()].map(path => [path, scopedOut(path) ? 1 : 2])),
  );
  await vi.waitFor(() => expect(result.current.device?.device).toMatchObject(revoked));
  if (mode === 'project save') expect(result.current.other?.device?.project_authorized).toBe(true);
  holdClock();
  const old = { id: 'old' };
  for (const [path, gate] of pending) {
    gate.resolve(scopedOut(path) ? fresh.get(path) : {
      device: allowed, devices: [allowed], accounts: [old], machines: [old], dispatch_config_version: 'old',
      leads: [old], tasks: [old], task: old, approvals: [old], works: [old], children: [], next: null,
    });
  }
  await pass();
  expect(result.current).toMatchObject({
    device: { device: revoked }, other: { device: null }, list: { devices: [] },
    accounts: { dispatch_config_version: 'current', machines: [] }, widget: { dispatch_config_version: 'current' },
    team: { leads: [] }, tasks: { tasks: [] }, detail: { task: { state: 'done' } }, approvals: [],
    history: { pages: [{ works: [] }] },
  });
});
