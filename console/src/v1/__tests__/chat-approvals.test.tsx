// Keep newer decisions reachable when unrelated projects and settled cards fill the first page.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { DEFAULT_HISTORY_LIMIT } from '@shared/history-page';
import { QueryClient } from '@tanstack/react-query';
import { chatApprovalsQuery } from '@/lib/chat-approvals';
import { session } from '@/lib/api';
import { deferred, go, holdClock, open, pass, refusal, serve as serveApi, shellStream, type Handler } from '@/test/harness';
import '../chat/index';

function card(n: number, state = 'open', lead: string | null = null, project = 'reader') {
  return {
    id: String(n).padStart(26, '0'), project_id: project, lead_id: lead, task_id: null,
    task_title: '校样 ' + n, state, questions: [{ question: '保留插图 ' + n + '？', options: ['保留', '移除'] }],
    answers: state === 'answered' ? ['保留'] : null, answered_via: null,
  };
}

type Row = ReturnType<typeof card>;
function serve(rows: Row[], intercept?: Handler): Handler {
  return call => {
    const result = intercept?.(call);
    if (result !== undefined) return result;
    const url = new URL(call.path, 'http://localhost');
    const q = url.searchParams;
    const project = { id: 'reader', name: '读者' };
    if (url.pathname === '/api/projects') return { projects: [project] };
    if (url.pathname === '/api/projects/reader/conversation') return {
      project, writable: true, segment: 'now', segments: [{ id: 'now', state: 'current', seq: 1 }],
    };
    if (url.pathname === '/api/messages') return { messages: [], changes: {} };
    if (url.pathname === '/api/approvals') {
      const matches = rows.filter(row =>
        (!q.has('project_id') || q.get('project_id') === row.project_id) &&
        (!q.has('lead_id') || q.get('lead_id') === (row.lead_id ?? 'root')) &&
        (!q.has('state') || q.get('state') === row.state) &&
        (!q.has('cursor') || row.id > q.get('cursor')!));
      if (q.get('order') === 'desc') matches.reverse();
      const approvals = matches.slice(0, Number(q.get('limit')) || DEFAULT_HISTORY_LIMIT);
      const more = approvals.length < matches.length;
      return { approvals, has_more: more, next_cursor: more ? approvals.at(-1)!.id : null };
    }
  };
}

const chat = '#/agents/reader/chat';
const pinned = () => document.querySelector('[data-slot="v1-chat-pinned-decisions"]');

test('two earlier foreign cards and 40 answers cannot hide the last four decisions after reload', async () => {
  const rows = [card(0, 'open', null, 'other'), card(1, 'open', null, 'other'),
    ...Array.from({ length: 52 }, (_, i) => card(i + 2, i < 40 ? 'answered' : 'open'))];
  const first = open(chat, serve(rows));
  await waitFor(() => expect(pinned()).toHaveTextContent('12 项待拍板'));
  expect(pinned()?.querySelectorAll('button')).toHaveLength(12);
  expect(await screen.findByText('保留插图 53？')).toBeVisible();
  expect(screen.queryByText('保留插图 0？')).toBeNull();
  first.unmount();
  for (const row of rows.slice(42, 50)) row.state = 'answered';
  open(chat, serve(rows));
  await waitFor(() => expect(pinned()).toHaveTextContent('4 项待拍板'));
  expect(await screen.findByText('保留插图 50？')).toBeVisible();
});

const isOpenRead = (path: string) => path.startsWith('/api/approvals?') && path.includes('state=open');
const many = () => Array.from({ length: DEFAULT_HISTORY_LIMIT * 2 + 1 }, (_, i) => card(i + 100));

test('queued machine actions and paged decisions keep separate permissions in the same chat', async () => {
  const rows = Array.from({ length: DEFAULT_HISTORY_LIMIT + 1 }, (_, i) => card(i + 1));
  const task = { id: 'queued', project_id: 'reader', state: 'queued', title: '核对校样', source: null,
    waiting: { full: [], no_machine: [], outdated: ['press'] } };
  let denied = false;
  const { reads, calls } = open(chat, serve(rows, ({ path }) => {
    if (path === '/api/tasks?top=1') return { tasks: [task] };
    if (path === '/api/accounts') return { accounts: [], logical_accounts: [] };
    if (path === '/api/machines') return { host_version: '1.7.2', machines: [
      { id: 'press', uid: 'registered', node: { connected: true, release: { version: '1.7.1' } } },
    ] };
    if (denied && isOpenRead(path)) throw refusal('拒绝', 403);
  }));
  await waitFor(() => expect(pinned()).toHaveTextContent('51 项待拍板'));
  const request = await screen.findByRole('button', { name: '拟改派请求' });
  expect(screen.getByRole('link', { name: /press/ })).toHaveAttribute('href', '#/compute?tab=machines&machine=press&check=version');
  expect(reads.filter(isOpenRead)).toHaveLength(2);
  fireEvent.click(pinned()!.querySelectorAll('button')[50]!);
  expect(document.activeElement).toHaveAttribute('id', 'approval-' + rows[50]!.id);
  denied = true;
  act(() => shellStream().emit('changed', { domain: 'approvals' }));
  await screen.findByText('无权查看拍板事项');
  expect(pinned()).toBeNull();
  expect(request).toBeVisible();
  expect(request).toBeEnabled();
  expect(calls.filter(c => c.method === 'POST')).toHaveLength(0);
});

test('reads just three open pages, once each, and rejects a repeated cursor', async () => {
  const rows = many();
  const { reads } = serveApi(serve(rows));
  const client = new QueryClient();
  const query = chatApprovalsQuery('reader', null, 'open');
  expect(await client.fetchQuery(query)).toEqual(rows);
  expect(reads).toEqual(['', '&cursor=' + rows[49]!.id, '&cursor=' + rows[99]!.id]
    .map(cursor => '/api/approvals?project_id=reader&lead_id=root&state=open' + cursor));
  const loop = serveApi(() => ({ approvals: [rows[0]], has_more: true, next_cursor: rows[0]!.id }));
  await expect(client.fetchQuery(query)).rejects.toThrow();
  expect(loop.reads).toHaveLength(2);
});

test('a failed second page stays unknown until retry, and the last card can be focused', async () => {
  let fail = true;
  const rows = many();
  const { user } = open(chat, serve(rows, ({ path }) => {
    if (fail && isOpenRead(path) && path.includes('cursor=')) throw refusal('中断', 503);
  }));
  expect(await screen.findByText(/待拍板事项没读全/)).toBeVisible();
  expect(pinned()).toBeNull();
  fail = false;
  await user.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(pinned()).toHaveTextContent('101 项待拍板'));
  const last = pinned()!.querySelectorAll('button')[100]!;
  fireEvent.click(last);
  expect(document.activeElement).toHaveAttribute('id', 'approval-' + rows.at(-1)!.id);
  expect(screen.getByPlaceholderText(/发消息给/)).toBeVisible();
});

test('an old root read cannot appear in the lead chat, even after switching back', async () => {
  holdClock();
  const old = deferred();
  const rows = [card(301), card(302, 'open', 'edit'), card(303, 'open', 'other'), card(304, 'open', null, 'outside')];
  let pause = true;
  const { waiting, reads } = open(chat, serve(rows, ({ path }) => {
    if (path === '/api/overview') return { approvals: rows, counts: { waiting: 4 } };
    if (path.endsWith('/leads')) return { leads: [{ id: 'edit', name: '编辑', state: 'active', pending_messages: 0 }] };
    if (pause && isOpenRead(path) && path.includes('lead_id=root')) return old.promise;
  }));
  await waitFor(() => expect(waiting(reads.find(isOpenRead) ?? 'missing')).toBe(1));
  await go(chat + '?lead=edit');
  expect(await screen.findByText('保留插图 302？')).toBeVisible();
  expect(pinned()).toHaveTextContent('1 项待拍板');
  expect(pinned()).toHaveTextContent(/共 3 项/);
  expect(screen.getByRole('link', {name: '校样 302'})).toHaveAttribute('href', '#/agents/reader/chat?lead=edit');
  pause = false;
  rows[0]!.state = 'answered';
  await go(chat);
  await waitFor(() => expect(reads.filter(path => isOpenRead(path) && path.includes('lead_id=root')).length).toBeGreaterThan(1));
  old.resolve({ approvals: [card(301)], has_more: false, next_cursor: null });
  await pass();
  expect(document.querySelector('[data-slot="approval-card"]')).toBeNull();
  expect(pinned()).toHaveTextContent('0 项待拍板');
});

test.each([401, 403])('a %i refusal discards previously loaded decisions and does not retry', async status => {
  holdClock();
  let deny = false;
  const { reads } = open(chat, serve([card(401)], ({ path }) => {
    if (deny && isOpenRead(path)) throw refusal('拒绝', status);
  }));
  await screen.findByText('保留插图 401？');
  await pass(300);
  const before = reads.filter(isOpenRead).length;
  deny = true;
  act(() => shellStream().emit('changed', { domain: 'approvals' }));
  await screen.findByText('无权查看拍板事项');
  await pass(1000);
  expect(pinned()).toBeNull();
  expect(screen.queryByText('保留插图 401？')).toBeNull();
  expect(reads.filter(isOpenRead)).toHaveLength(before + 1);
  expect(session.toLogin).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
});

test.each([200, 409, 403])('double submission during disconnect and a late %i receipt', async status => {
  holdClock();
  const post = deferred();
  const rows = [card(501)];
  const { calls } = open(chat, serve(rows, ({ method }) => method === 'POST' ? post.promise : undefined));
  await screen.findByText('保留插图 501？');
  act(() => shellStream().fail());
  fireEvent.click(screen.getByRole('button', { name: '保留' }));
  const button = screen.getByRole('button', { name: '提交答复' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  if (status !== 403) rows[0]!.state = 'answered';
  if (status === 200) post.resolve({ status: 'accepted' });
  else post.reject(refusal('拒绝', status));
  await waitFor(() => expect(pinned()).toBeNull());
  if (status === 403) expect(screen.getByText('无权查看拍板事项')).toBeVisible();
  await pass();
  expect(calls.filter(c => c.path.endsWith('/answer'))).toHaveLength(1);
  expect(screen.queryByText('提交答复')).toBeNull();
});

test('settled records use only the newest page of each state and never count as pending', async () => {
  const rows = [...many().map(row => ({ ...row, state: 'answered' })), card(210, 'closed')];
  const { reads } = serveApi(serve(rows));
  const client = new QueryClient();
  const history = await client.fetchQuery(chatApprovalsQuery('reader', null, 'history'));
  expect(history).toHaveLength(DEFAULT_HISTORY_LIMIT + 1);
  expect(history?.map(row => row.state)).toContain('closed');
  expect(await client.fetchQuery(chatApprovalsQuery('reader', null, 'open'))).toEqual([]);
  expect(reads).toHaveLength(3);
  expect(reads.some(path => path.includes('cursor='))).toBe(false);
});

test('a change during the initial cursor chain replaces the whole snapshot, even if the old page arrives last', async () => {
  holdClock();
  const slow = deferred();
  const rows = many();
  const { reads } = open(chat, serve(rows, ({ path }) => {
    if (isOpenRead(path) && path.includes('cursor=')) return slow.promise;
  }));
  await waitFor(() => expect(reads.some(path => path.includes('cursor='))).toBe(true));
  rows.splice(0, rows.length, card(611));
  act(() => shellStream().emit('changed', { domain: 'approvals' }));
  await screen.findByText('保留插图 611？');
  slow.resolve({ approvals: [card(612)], has_more: false, next_cursor: null });
  await pass();
  expect(pinned()).toHaveTextContent('1 项待拍板');
  expect(pinned()?.querySelector('button')).toHaveTextContent('校样 611');
  expect(screen.queryByText('保留插图 612？')).toBeNull();
});

test('a connected answer cancels pre-commit reads and cannot be undone by the delayed response', async () => {
  holdClock();
  const stale = deferred();
  let refreshing = false;
  const rows = [card(701), card(702)];
  const { waiting, reads } = open(chat, serve(rows, ({ path, method }) => {
    if (method === 'POST') {
      rows[0]!.state = 'answered';
      refreshing = false;
      return { status: 'accepted' };
    }
    if (refreshing && isOpenRead(path)) return stale.promise;
  }));
  await screen.findByText('保留插图 701？');
  await pass(300);
  refreshing = true;
  act(() => shellStream().emit('changed', { domain: 'approvals' }));
  await waitFor(() => expect(waiting(reads.find(isOpenRead)!)).toBe(1));
  fireEvent.click(screen.getAllByRole('button', { name: '保留' })[0]!);
  fireEvent.click(screen.getAllByRole('button', { name: '提交答复' })[0]!);
  await waitFor(() => expect(pinned()).toHaveTextContent('1 项待拍板'));
  stale.resolve({ approvals: [card(701), card(702)], has_more: false, next_cursor: null });
  await pass();
  expect(screen.queryByText('保留插图 701？')).toBeNull();
  expect(screen.getByText('保留插图 702？')).toBeVisible();
});
