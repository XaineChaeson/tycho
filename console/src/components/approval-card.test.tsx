// Decision controls must keep answers intact and fold only text that overflows the reader.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { HashRouter } from 'react-router';
import { LiveContext } from '@/lib/live-context';
import type { Live } from '@/lib/live';
import { approvalsQuery, overviewQuery, taskQuery, tasksQuery } from '@/lib/queries';
import type { Approval, Overview, TaskPage } from '@/lib/types';
import { ApprovalCard, presentQuestion } from './approval-card';

afterEach(() => {
  vi.unstubAllGlobals();
});

function mountCard(card: Approval, onPost?: (path: string, body: unknown) => unknown) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    try {
      const result = onPost ? await onPost(path, body) : { ok: true };
      return { ok: true, status: 200, json: async () => result };
    } catch (error) {
      return { ok: false, status: 400, json: async () => ({ error: (error as Error).message }) };
    }
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <HashRouter>
        <ApprovalCard card={card} />
      </HashRouter>
    </QueryClientProvider>,
  );
  return { ...view, user: userEvent.setup(), calls };
}

test('presentQuestion parses legacy duplicated decide-tier review rejection into deduplicated heading and structured Markdown', () => {
  const legacy = [
    '审阅在决策档的产物上又打回了，系统不再升档，要你来定：带引号凭据未脱敏，飞书围栏被关闭。',
    '',
    '独立审阅打回了上一轮的产物：带引号凭据未脱敏，飞书围栏被关闭。',
    '',
    '1. 违反的要求：验收标准 2 要求双流截断后仍满足脱敏。',
    '   证据：src/tasks/alerts.py:245 未匹配带双引号的 token 值。',
    '   要改的范围：修正脱敏规则并补单测。',
    '2. 违反的要求：补充核验要求飞书渲染无破坏。',
    '   证据：src/tasks/alerts.py:800 直接拼接日志。',
    '   要改的范围：修正飞书日志围栏处理。',
    '',
    '按这些意见改，改完照常交回执。',
  ].join('\n');

  const presented = presentQuestion({
    question: legacy,
    about: '回答之后任务回到队列，回答的内容交给下一轮；不想再做就放弃这个任务',
  });

  expect(presented.title).toBe('审阅在决策档的产物上又打回了（2 项问题），系统不再升档，要你来定');
  expect(presented.detail).toContain('**审阅结论**：带引号凭据未脱敏，飞书围栏被关闭。');
  expect(presented.detail).toContain('1. **违反要求**：验收标准 2 要求双流截断后仍满足脱敏。');
  expect(presented.detail).toContain('   - **证据**：src/tasks/alerts.py:245 未匹配带双引号的 token 值。');
  expect(presented.detail).toContain('   - **修改范围**：修正脱敏规则并补单测。');
  expect(presented.detail).toContain('2. **违反要求**：补充核验要求飞书渲染无破坏。');
  expect(presented.detail?.match(/带引号凭据未脱敏/g)?.length).toBe(1);
  expect(presented.detail).not.toContain('按这些意见改，改完照常交回执');
  expect(presented.hint).toBe('回答之后任务回到队列，回答的内容交给下一轮；不想再做就放弃这个任务');
});

test('presentQuestion splits generic multi-line question into heading and Markdown detail', () => {
  const presented = presentQuestion({
    question: '请选择数据库迁移策略\n\n- 方案 A：在线双写\n- 方案 B：停机切换',
  });
  expect(presented.title).toBe('请选择数据库迁移策略');
  expect(presented.detail).toBe('- 方案 A：在线双写\n- 方案 B：停机切换');
  expect(presented.hint).toBeNull();
});

test('review escalation card renders structured Markdown, link to review task, and owner direct accept / abandon controls', async () => {
  const card: Approval = {
    id: 'ap-review-1',
    task_id: 'task-fix',
    task_title: '修复报警缺陷',
    project_id: 'proj-1',
    review_task_id: 'task-review-2',
    state: 'open',
    questions: [{
      question: '审阅在决策档的产物上又打回了（2 项问题），系统不再升档，要你来定',
      about: [
        '**审阅结论**：带引号凭据未脱敏',
        '',
        '1. **违反要求**：满足脱敏约束',
        '   - **证据**：`src/tasks/alerts.py:245`',
        '   - **修改范围**：修正脱敏规则',
      ].join('\n'),
      options: ['按审阅意见在决策档再改一轮'],
    }],
    answers: null,
    answered_via: null,
  };

  const app = mountCard(card);
  const region = screen.getByRole('region', { name: '等你决定 · 修复报警缺陷' });
  expect(within(region).getByRole('link', { name: '查看复审报告' })).toHaveAttribute('href', '#/dispatch?task=task-review-2');
  expect(within(region).getByText('审阅在决策档的产物上又打回了（2 项问题），系统不再升档，要你来定')).toBeInTheDocument();
  expect(within(region).getByText('src/tasks/alerts.py:245')).toBeInTheDocument();

  // Direct accept without review requires explicit basis and posts without_review: true.
  await app.user.click(within(region).getByRole('button', { name: '不经审阅验收' }));
  const confirmAccept = within(region).getByRole('button', { name: '确认不经审阅验收' });
  expect(confirmAccept).toBeDisabled();
  await app.user.type(within(region).getByRole('textbox', { name: '不经审阅验收依据' }), '边界场景可接受');
  expect(confirmAccept).toBeEnabled();
  await app.user.click(confirmAccept);
  expect(app.calls.some((c) => c.path === '/api/tasks/task-fix/accept' && JSON.stringify(c.body) === JSON.stringify({ basis: '边界场景可接受', without_review: true }))).toBe(true);

  // Direct abandon asks confirmation before posting.
  await app.user.click(within(region).getByRole('button', { name: '放弃任务' }));
  await app.user.type(within(region).getByRole('textbox', { name: '放弃理由' }), '改走其他方案');
  await app.user.click(within(region).getByRole('button', { name: '确认放弃' }));
  expect(app.calls.some((c) => c.path === '/api/tasks/task-fix/abandon' && JSON.stringify(c.body) === JSON.stringify({ reason: '改走其他方案' }))).toBe(true);
});

test('non-review approval card omits review-only shortcuts, offers direct abandon, and collapses very long detail with toggle', async () => {
  const longLines = Array.from({ length: 20 }, (_, i) => `${i + 1}. 详细背景说明条目 ${i + 1}：这里包含充足的上下文细节。`).join('\n');
  const card: Approval = {
    id: 'ap-normal-1',
    task_id: 'task-1',
    task_title: '普通选型',
    project_id: 'proj-1',
    review_task_id: null,
    state: 'open',
    questions: [{
      question: '选哪个方案？',
      about: longLines,
      options: ['方案一', '方案二'],
    }],
    answers: null,
    answered_via: null,
  };

  // jsdom has no layout. Give this card the dimensions of an actual long reading column.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 480, 400));
  const style = document.createElement('style');
  style.textContent = '* { line-height: 20px }';
  document.head.append(style);
  try {
    const app = mountCard(card);
    const region = screen.getByRole('region', { name: '等你决定 · 普通选型' });
    expect(within(region).queryByRole('link', { name: '查看复审报告' })).toBeNull();
    expect(within(region).queryByRole('button', { name: '不经审阅验收' })).toBeNull();

    // Direct abandon is also available on non-review open approvals with inline confirmation.
    await app.user.click(within(region).getByRole('button', { name: '放弃任务' }));
    await app.user.type(within(region).getByRole('textbox', { name: '放弃理由' }), '需求已取消');
    await app.user.click(within(region).getByRole('button', { name: '确认放弃' }));
    expect(app.calls.some((c) => c.path === '/api/tasks/task-1/abandon' && JSON.stringify(c.body) === JSON.stringify({ reason: '需求已取消' }))).toBe(true);

    const toggle = within(region).getByRole('button', { name: '展开全部' });
    const preview = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
    expect(preview).toContainElement(within(region).getByText(/详细背景说明条目 1：/));
    await app.user.click(toggle);
    expect(within(region).getByRole('button', { name: '收起明细' })).toBeInTheDocument();
  } finally {
    style.remove();
    vi.restoreAllMocks();
  }
});

test('3-option decide-tier review escalation card submits chosen native option smoothly', async () => {
  const card: Approval = {
    id: 'ap-review-3opt',
    task_id: 'task-3opt',
    task_title: '核心重构',
    project_id: 'proj-1',
    review_task_id: 'task-review-9',
    state: 'open',
    questions: [{
      question: '审阅在决策档的产物上又打回了（1 项问题），系统不再升档，要你来定',
      about: '**审阅结论**：边界测试不足',
      options: ['按审阅意见在决策档再改一轮', '不经审阅直接验收', '放弃这个任务'],
    }],
    answers: null,
    answered_via: null,
  };

  const app = mountCard(card);
  const region = screen.getByRole('region', { name: '等你决定 · 核心重构' });
  await app.user.click(within(region).getByRole('button', { name: '不经审阅直接验收' }));
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));
  expect(app.calls.some((c) => c.path === '/api/approvals/ap-review-3opt/answer' && JSON.stringify(c.body) === JSON.stringify({ answers: ['不经审阅直接验收'] }))).toBe(true);
});

// ---- what a card does between the click and the service having taken the answer ----
//
// The card used to await a four-domain invalidation (`approvals`, `tasks`, `overview` and
// every page read) before it left the pending state: a submit the service accepted in under
// 5 ms kept the button disabled for the whole re-read, and the stream's own `changed` then
// read everything again. What these tests hold: pending from the click, confirmed from the
// answer itself, the record written into each cache that holds it, and the one read that is
// still owed started only when no stream will send it.

interface Request { path: string; method: string; body: unknown }

// What a test throws when the browser never got an answer at all (offline, stopped): the
// stub rejects the way `fetch` does, instead of answering with a status.
const unreachable = (error: Error): Error => Object.assign(error, { unreachable: true });

const refusal = (text: string, status: number): Error => Object.assign(new Error(text), { status, body: { error: text } });

const abortError = (): Error => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

const overviewOf = (approvals: Approval[]): Overview => ({
  counts: { waiting: approvals.length, moving: 0, ready: 0 },
  approvals,
  moving: [],
  recent: [],
  state: {} as Overview['state'],
});

// The reads a confirmed decision must not drag along, answered as an idle service would, so
// "not read again" is a request the test cannot see rather than one it cannot answer.
function idleAnswer(path: string): unknown {
  if (path === '/api/approvals') return { approvals: [] };
  if (path === '/api/tasks?top=1') return { tasks: [], children: [] };
  if (path === '/api/overview') return overviewOf([]);
  return {};
}

function standIn(handler: (call: { method: string; path: string; body: unknown }) => unknown) {
  const calls: Request[] = [];
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ path, method, body });
    if (method === 'GET') reads.push(path);
    try {
      const answer = await handler({ method, path, body });
      return { ok: true, status: 200, json: async () => (answer === undefined ? idleAnswer(path) : answer) };
    } catch (error) {
      if ((error as { unreachable?: boolean }).unreachable === true) throw error;
      const { status = 500, body: errorBody } = error as { status?: number; body?: unknown };
      return { ok: false, status, json: async () => errorBody ?? { error: (error as Error).message } };
    }
  });
  return { calls, reads };
}

// Keeps the reads a confirmed decision may not drag along active, so a stray invalidation
// is a request a test sees. `staleTime` is infinite here so that mounting them is not itself
// a read: with the caches seeded, every request a test sees was asked for by the card.
function ReadProbes() {
  useQuery({ ...approvalsQuery, staleTime: Infinity });
  useQuery({ ...overviewQuery, staleTime: Infinity });
  useQuery({ ...tasksQuery, staleTime: Infinity });
  return null;
}

const streaming = { getState: () => ({ connected: true }) } as unknown as Live;
const noStream = { getState: () => ({ connected: false }) } as unknown as Live;

// Only `approvals` is what the card writes into a Task page; nothing else of it is read here.
const taskPageOf = (card: Approval): TaskPage => ({ approvals: [card] } as unknown as TaskPage);

function openCard(patch: Partial<Approval>): Approval {
  return {
    id: 'ap-open',
    task_id: 'task-1',
    task_title: '普通选型',
    project_id: 'p1',
    state: 'open',
    questions: [{ question: '选哪个方案？', options: ['方案一', '方案二'], recommend: 0 }],
    answers: null,
    answered_via: null,
    ...patch,
  };
}

function mountCards(
  cards: readonly Approval[],
  options: {
    handler?: (call: { method: string; path: string; body: unknown }) => unknown;
    live?: Live;
    seeded?: (client: QueryClient) => void;
    onActionComplete?: (approvalId?: string) => void;
  } = {},
) {
  const service = standIn(options.handler ?? (() => undefined));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // What the page already holds when the card is clicked: mounting the probes is then no
  // read of its own, and a request in `reads` is one something asked for.
  client.setQueryData(approvalsQuery.queryKey, []);
  client.setQueryData(overviewQuery.queryKey, overviewOf([]));
  client.setQueryData(tasksQuery.queryKey, { tasks: [], children: [] });
  options.seeded?.(client);
  const view = render(
    <QueryClientProvider client={client}>
      <LiveContext value={options.live ?? null}>
        <HashRouter>
          <ReadProbes />
          {cards.map((card, index) => <ApprovalCard key={index} card={card} onActionComplete={options.onActionComplete} />)}
        </HashRouter>
      </LiveContext>
    </QueryClientProvider>,
  );
  return { ...view, ...service, client, user: userEvent.setup() };
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test('an answer the service took confirms the card in place: pending at once, no wide re-read', async () => {
  const card = openCard({ id: 'ap-instant' });
  const posting = deferred<unknown>();
  const advanced: (string | undefined)[] = [];
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => {
      client.setQueryData(approvalsQuery.queryKey, [card]);
      client.setQueryData(overviewQuery.queryKey, overviewOf([card]));
      client.setQueryData(taskQuery('task-1').queryKey, taskPageOf(card));
    },
    handler: ({ path }) => (path === '/api/approvals/ap-instant/answer' ? posting.promise : undefined),
    onActionComplete: (id) => advanced.push(id),
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 普通选型' });
  await app.user.click(within(region).getByRole('button', { name: '方案二' }));
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  // Pending from the click, before the service has answered anything.
  expect(within(region).getByRole('button', { name: '发送中' })).toBeDisabled();
  expect(app.calls.filter((call) => call.method === 'POST')).toEqual([
    { path: '/api/approvals/ap-instant/answer', method: 'POST', body: { answers: ['方案二'] } },
  ]);
  expect(advanced).toEqual([]);

  posting.resolve({ status: 'accepted' });
  await waitFor(() => expect(advanced).toEqual(['ap-instant']));
  expect(within(region).getByRole('button', { name: '提交答复' })).toBeEnabled();

  // Every cache that held the decision holds what was committed.
  const answered = (app.client.getQueryData<Approval[]>(approvalsQuery.queryKey) ?? [])[0]!;
  expect(answered.state).toBe('answered');
  expect(answered.answers).toEqual(['方案二']);
  expect(answered.answered_by).toBe('console');
  expect(answered.answered_via).toBe('console');
  expect(typeof answered.decided_at).toBe('string');

  const overview = app.client.getQueryData<Overview>(overviewQuery.queryKey)!;
  expect(overview.approvals).toEqual([]);
  expect(overview.counts.waiting).toBe(0);
  expect(overview.recent_decisions?.map((each) => each.id)).toEqual(['ap-instant']);

  expect(app.client.getQueryData<TaskPage>(taskQuery('task-1').queryKey)!.approvals[0]!.state).toBe('answered');

  // Nothing was read again to confirm it: with the stream up, `changed` is what keeps the
  // rest of the page in step, and overview / tasks / projects were never asked.
  expect(app.reads.slice(before)).toEqual([]);
});

test('with the stream down, a confirmed decision is reconciled by its own reads alone', async () => {
  const card = openCard({ id: 'ap-offline' });
  const app = mountCards([card], {
    live: noStream,
    seeded: (client) => {
      client.setQueryData(approvalsQuery.queryKey, [card]);
      client.setQueryData(overviewQuery.queryKey, overviewOf([card]));
    },
    handler: ({ path }) => (path === '/api/approvals' ? { approvals: [{ ...card, state: 'answered' }] } : undefined),
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 普通选型' });
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '方案一' }));
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  await waitFor(() => expect(app.reads.slice(before)).toContain('/api/approvals'));
  expect(app.reads.slice(before).filter((path) => path !== '/api/approvals')).toEqual([]);
});

test('one decision mounted twice answers once, and the lock is let go when the answer is in', async () => {
  const card = openCard({ id: 'ap-locked' });
  const firstPost = deferred<unknown>();
  let posts = 0;
  const app = mountCards([card, card], {
    live: streaming,
    handler: ({ path }) => {
      if (path !== '/api/approvals/ap-locked/answer') return undefined;
      posts += 1;
      return posts === 1 ? firstPost.promise : { status: 'accepted' };
    },
  });
  const regions = await screen.findAllByRole('region', { name: '等你决定 · 普通选型' });
  const [first, second] = [regions[0]!, regions[1]!];
  await app.user.click(within(first).getByRole('button', { name: '方案一' }));
  await app.user.click(within(first).getByRole('button', { name: '提交答复' }));

  // The same decision anywhere is pending, and a click there is not a second POST.
  expect(posts).toBe(1);
  expect(within(second).getByRole('button', { name: '发送中' })).toBeDisabled();

  firstPost.resolve({ status: 'accepted' });
  await waitFor(() => expect(within(second).getByRole('button', { name: '提交答复' })).toBeEnabled());

  // Given back in `finally`: answering again — here from the other mount — is possible.
  await app.user.click(within(second).getByRole('button', { name: '方案一' }));
  await app.user.click(within(second).getByRole('button', { name: '提交答复' }));
  await waitFor(() => expect(posts).toBe(2));
});

test('a submit that failed gives the card back with its answer, and marks nothing answered', async () => {
  const card = openCard({ id: 'ap-failed' });
  const advanced: (string | undefined)[] = [];
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => { client.setQueryData(approvalsQuery.queryKey, [card]); },
    handler: ({ path }) => {
      if (path !== '/api/approvals/ap-failed/answer') return undefined;
      throw unreachable(new TypeError('Failed to fetch'));
    },
    onActionComplete: (id) => advanced.push(id),
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 普通选型' });
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '方案二' }));
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  expect(await within(region).findByRole('alert')).toHaveTextContent('Failed to fetch');
  expect(within(region).getByRole('button', { name: '提交答复' })).toBeEnabled();
  // The answer is still the owner's to send again, unchanged.
  expect(within(region).getByRole('button', { name: '方案二' })).toHaveAttribute('aria-pressed', 'true');
  expect(advanced).toEqual([]);
  expect((app.client.getQueryData<Approval[]>(approvalsQuery.queryKey) ?? [])[0]!.state).toBe('open');
  expect(app.reads.slice(before)).toEqual([]);
});

test('a decision another tab already answered is read again on 409, and is not marked answered here', async () => {
  const card = openCard({ id: 'ap-conflict' });
  const elsewhere = { ...card, state: 'answered', answers: ['别人定的'], answered_by: 'console', answered_via: 'console' };
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => { client.setQueryData(approvalsQuery.queryKey, [card]); },
    handler: ({ path }) => {
      if (path === '/api/approvals/ap-conflict/answer') throw refusal('问题已关闭', 409);
      if (path === '/api/approvals') return { approvals: [elsewhere] };
      return undefined;
    },
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 普通选型' });
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '方案一' }));
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  expect(await within(region).findByRole('alert')).toHaveTextContent('问题已关闭');
  // The one decision is read again to take the service's truth over this tab's — and only it.
  await waitFor(() => expect(app.reads.slice(before)).toEqual(['/api/approvals']));
  await waitFor(() => expect(app.client.getQueryData<Approval[]>(approvalsQuery.queryKey)).toEqual([elsewhere]));
});

test('a submit the browser stopped says nothing at all', async () => {
  const card = openCard({ id: 'ap-stopped' });
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => { client.setQueryData(approvalsQuery.queryKey, [card]); },
    handler: () => { throw unreachable(abortError()); },
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 普通选型' });
  await app.user.click(within(region).getByRole('button', { name: '方案一' }));
  await app.user.click(within(region).getByRole('button', { name: '提交答复' }));

  await waitFor(() => expect(within(region).getByRole('button', { name: '提交答复' })).toBeEnabled());
  expect(within(region).queryByRole('alert')).toBeNull();
  expect((app.client.getQueryData<Approval[]>(approvalsQuery.queryKey) ?? [])[0]!.state).toBe('open');
});

test('the review card direct accept closes the decision where it is, without a wide re-read', async () => {
  const card = openCard({ id: 'ap-review', task_id: 'task-fix', task_title: '修复报警缺陷', review_task_id: 'task-review' });
  const advanced: (string | undefined)[] = [];
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => {
      client.setQueryData(approvalsQuery.queryKey, [card]);
      client.setQueryData(overviewQuery.queryKey, overviewOf([card]));
    },
    handler: ({ path }) => (path === '/api/tasks/task-fix/accept' ? { task: { id: 'task-fix', state: 'done' } } : undefined),
    onActionComplete: (id) => advanced.push(id),
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 修复报警缺陷' });
  const before = app.reads.length;
  await app.user.click(within(region).getByRole('button', { name: '不经审阅验收' }));
  await app.user.type(within(region).getByRole('textbox', { name: '不经审阅验收依据' }), '边界可接受');
  await app.user.click(within(region).getByRole('button', { name: '确认不经审阅验收' }));

  await waitFor(() => expect(advanced).toEqual(['ap-review']));
  expect(app.calls.filter((call) => call.method === 'POST')).toEqual([
    { path: '/api/tasks/task-fix/accept', method: 'POST', body: { basis: '边界可接受', without_review: true } },
  ]);
  // Accepting closes every open decision of that Task; the card says so at once.
  expect((app.client.getQueryData<Approval[]>(approvalsQuery.queryKey) ?? [])[0]!.state).toBe('closed');
  expect(app.client.getQueryData<Overview>(overviewQuery.queryKey)!.counts.waiting).toBe(0);
  expect(app.reads.slice(before)).toEqual([]);
});

test('a refused abandon leaves the review card open, with the reason and the note still there', async () => {
  const card = openCard({ id: 'ap-abandon', task_id: 'task-fix', task_title: '修复报警缺陷', review_task_id: 'task-review' });
  const advanced: (string | undefined)[] = [];
  const app = mountCards([card], {
    live: streaming,
    seeded: (client) => { client.setQueryData(approvalsQuery.queryKey, [card]); },
    handler: ({ path }) => {
      if (path === '/api/tasks/task-fix/abandon') throw refusal('任务已经在收尾', 409);
      return undefined;
    },
    onActionComplete: (id) => advanced.push(id),
  });
  const region = await screen.findByRole('region', { name: '等你决定 · 修复报警缺陷' });
  await app.user.click(within(region).getByRole('button', { name: '放弃任务' }));
  await app.user.type(within(region).getByRole('textbox', { name: '放弃理由' }), '改走别的方案');
  await app.user.click(within(region).getByRole('button', { name: '确认放弃' }));

  expect(await within(region).findByRole('alert')).toHaveTextContent('任务已经在收尾');
  expect(advanced).toEqual([]);
  expect((app.client.getQueryData<Approval[]>(approvalsQuery.queryKey) ?? [])[0]!.state).toBe('open');
  expect(within(region).getByRole('textbox', { name: '放弃理由' })).toHaveValue('改走别的方案');
});

test('single question hides index prefix while multi-question shows 01/02 sequence and on-demand custom note', async () => {
  const single = openCard({
    id: 'ap-single-clean',
    task_title: '单题确认 01M99TASK000000000000000088',
    questions: [{ question: '是否开启夜间巡检？', options: ['开启', '暂不'], recommend: 0 }],
  });
  const singleApp = mountCards([single]);
  const singleRegion = await screen.findByRole('region', { name: /单题确认/ });
  expect(singleRegion.textContent).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  expect(singleRegion.textContent).not.toMatch(/\bQ1\b|\b01\b/);
  // Custom input stays collapsed until "其他" is selected.
  expect(within(singleRegion).queryByRole('textbox', { name: '其他答复' })).toBeNull();
  await singleApp.user.click(within(singleRegion).getByRole('button', { name: /其他/ }));
  const customBox = within(singleRegion).getByRole('textbox', { name: '其他答复' });
  expect(customBox).toBeVisible();
  await singleApp.user.type(customBox, '改为每周三 03:00 执行');
  await singleApp.user.click(within(singleRegion).getByRole('button', { name: '提交答复' }));
  expect(singleApp.calls).toContainEqual({
    path: '/api/approvals/ap-single-clean/answer',
    method: 'POST',
    body: { answers: ['改为每周三 03:00 执行'] },
  });
  singleApp.unmount();

  const multi = openCard({
    id: 'ap-multi-clean',
    task_title: '多题发布核对',
    questions: [
      { question: '切流时间窗？', options: ['10:00', '14:30'], recommend: 0 },
      { question: '是否保留跨机备份？', options: ['保留', '仅本地'], recommend: 0 },
    ],
  });
  mountCards([multi]);
  const multiRegion = await screen.findByRole('region', { name: /多题发布核对/ });
  expect(within(multiRegion).getByText('01')).toBeVisible();
  expect(within(multiRegion).getByText('02')).toBeVisible();
});

test('settled owner and terminal cards render as compact collapsible read-only summary cards with zero disabled form controls', async () => {
  const settledOwner = openCard({
    id: 'ap-owner-done',
    task_id: 'task-done-1',
    task_state: 'done',
    task_title: '已完成发布的窗口确认',
    state: 'answered',
    answers: ['工作日 10:00 切流并留 30 分钟观测'],
    answered_by: 'console',
    answered_via: 'console',
    decided_at: '2026-12-09T07:30:00Z',
    questions: [{
      question: '本次发布窗口选哪一段？',
      about: '背景明细只在展开后阅读。',
      options: ['工作日 10:00 切流并留 30 分钟观测', '延后一天'],
    }],
  });

  const app = mountCards([settledOwner]);
  const region = await screen.findByRole('region', { name: '已完成发布的窗口确认' });
  const details = region.querySelector('details');
  expect(details).not.toBeNull();
  expect(details).not.toHaveAttribute('open');
  // Collapsed summary shows status, title, and concise answer without any form controls or buttons.
  expect(within(region).getByText('主人拍板')).toBeVisible();
  expect(within(region).getByText(/工作日 10:00 切流/)).toBeVisible();
  expect(within(region).queryByRole('button')).toBeNull();
  expect(within(region).queryByRole('textbox')).toBeNull();
  expect(within(region).queryByRole('radio')).toBeNull();

  // Expanding shows strictly read-only full question + detail with zero interactive form controls.
  await app.user.click(region.querySelector('summary')!);
  expect(details).toHaveAttribute('open');
  expect(within(region).getByText('本次发布窗口选哪一段？')).toBeVisible();
  expect(within(region).getByText('背景明细只在展开后阅读。')).toBeVisible();
  expect(within(region).queryByRole('button')).toBeNull();
  expect(within(region).queryByRole('textbox')).toBeNull();
});
