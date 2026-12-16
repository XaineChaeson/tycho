// A flat thread list must not count the same work under its completed ancestors.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { deferred, go, open, P1_CONVERSATION, refusal, shellStream } from '@/test/harness';
import type { Task } from '@/lib/types';
import '../chat/index';

const now = '2026-12-15T08:00:00Z';
function row(id: string, state: string, extra: Partial<Task> = {}): Task {
  return { id, title: id, project_id: 'p1', state, updated_at: now, ...extra } as Task;
}
function parent(id: string, dot: 'held' | 'running', archived: boolean) {
  return row(id, 'done', {
    closed_at: now, thread_lifecycle: archived ? 'archived' : 'warm',
    thread_archived_at: archived ? now : null, resumable: !archived,
    run_spans: [{ id: id + '-old', state: 'ended', created_at: now, started_at: now, ended_at: now,
      exit_kind: 'completed', login_name: null, host: 'local' }],
    summary: { leaf: false, dot, counts: { done: 1, [dot]: 1 }, text: '' },
  });
}
function chat(handler: (path: string) => unknown) {
  return open('#/agents/p1/chat', ({ path }) => {
    if (path === '/api/projects') return { projects: ['p1', 'p2'].map(id => ({ id, name: id, sources: [] })) };
    if (path.endsWith('/leads')) return { leads: [{ id: 'a', name: '审校', state: 'active' }] };
    if (path.includes('/conversation')) return { ...P1_CONVERSATION, project: { id: path.split('/')[3], name: '试跑' } };
    if (path.startsWith('/api/messages?')) return { messages: [], changes: {} };
    if (path === '/api/accounts') return { accounts: [], machines: [], executors: [] };
    return handler(path);
  });
}
const rail = () => within(document.querySelector<HTMLElement>('[data-slot="v1-chat-companion"]')!);
const item = (id: string) => document.querySelector<HTMLElement>('[data-task-open="' + id + '"]')!;
const glyph = (el: HTMLElement) => el.querySelector('[data-slot="v1-status-glyph"]');
const changed = () => act(() => shellStream().emit('changed', { domain: 'tasks', project_id: 'p1' }));
afterEach(() => localStorage.clear());

test('the previous hold cannot offer resume while a completed thread detail is reloading', async () => {
  let current = row('recheck', 'held', { hold_kind: 'owner_paused' });
  const detail = () => ({ task: current, work: current, runs: [], children: [], approvals: [], inputs: [],
    releases: { packages: [], intent: null, last: null } });
  const fresh = deferred();
  const { user } = chat(path => {
    if (path === '/api/tasks?top=1') return { tasks: [current] };
    if (path === '/api/tasks/recheck') return current.state === 'held' ? detail() : fresh.promise;
  });
  await user.click(await screen.findByText('recheck'));
  await screen.findByRole('button', { name: '恢复执行' });
  await user.click(screen.getByRole('button', { name: '关闭检视器' }));
  await screen.findByText('recheck');
  current = parent('recheck', 'held', true);
  changed();
  await user.click(await screen.findByText('已结束的工作 (1)'));
  await user.click(await screen.findByText('recheck'));
  const title = await screen.findByRole('heading', { name: 'recheck' });
  expect(glyph(title.parentElement!)).toHaveAttribute('data-state', 'done');
  expect(screen.queryByRole('button', { name: '恢复执行' })).toBeNull();
  await act(async () => fresh.resolve(detail()));
  await screen.findByRole('button', { name: '附说明并续跑' });
  expect(screen.queryByRole('button', { name: '恢复执行' })).toBeNull();
});

test.each([2, 6])('five workers and one technical hold count once with %i parents archived', async archived => {
  const tasks = Array.from({ length: 6 }, (_, i) => parent('完成' + i, i === 5 ? 'held' : 'running', i < archived));
  const children = tasks.map((task, i) => row('子项' + i, i === 5 ? 'held' : 'running', {
    parent_id: task.id, lead_id: i % 2 ? 'a' : null, hold_kind: i === 5 ? 'technical_blocked' : undefined,
  }));
  const { user, calls } = chat(path => {
    if (path === '/api/tasks?top=1') return { tasks, children };
    if (path === '/api/tasks/完成5' || path === '/api/tasks/' + encodeURIComponent('完成5')) {
      const task = { ...tasks[5], revision: 1, goal: '核对完成记录', created_at: now };
      return { task, work: task, runs: [], approvals: [], inputs: [], children: children.slice(-1),
        releases: { packages: [], intent: null, last: null }, deliverables: [] };
    }
    return undefined;
  });
  await screen.findByText('子项5');
  expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent(/^实时线程6$/);
  expect(rail().getByText('在办与待处理 (6)')).toBeVisible();
  for (const child of children.slice(0, 5)) {
    expect(item(child.id)).toHaveTextContent('执行中');
    expect(glyph(item(child.id))).toHaveAttribute('data-state', 'running');
  }
  expect(item('子项5')).toHaveTextContent('技术受阻');
  expect(glyph(item('子项5'))).toHaveAttribute('data-state', 'held');
  expect(rail().queryByText(/待主人处理/)).toBeNull();
  await user.click(rail().getByText('已结束的工作 (6)'));
  await screen.findByText('完成5');
  for (const task of tasks) {
    expect(item(task.id)).toHaveTextContent('已完成');
    expect(glyph(item(task.id))).toHaveAttribute('data-state', 'done');
    expect(item(task.id).closest('details')).toBeTruthy();
  }
  await user.click(item('完成5'));
  await user.click(await screen.findByRole('button', { name: '派发 Brief 与本轮输入' }));
  await screen.findByText('核对完成记录');
  expect(glyph(document.querySelector<HTMLElement>('[data-slot="v1-inspector-topbar"]')!)).toHaveAttribute('data-state', 'done');
  expect(screen.queryByRole('button', { name: /^(恢复执行|续跑|暂停|中断)$/ })).toBeNull();
  expect(calls.filter(call => call.path.startsWith('/api/tasks'))).toEqual([]);
});

test('ready ownership, approvals, pins and snooze survive mixed levels and lead changes', async () => {
  const tasks = [
    parent('已归档父项', 'held', true),
    row('主人验收', 'ready', { summary: parent('上级', 'running', false).summary, attention_owner: 'owner' }),
    row('分管验收', 'ready', { summary: parent('上级', 'held', false).summary, attention_owner: 'lead', lead_id: 'a', lead_name: '审校' }),
    row('常驻', 'done', { thread_pinned: true }),
    row('别处', 'running', { project_id: 'p2' }),
  ];
  const children = [
    row('中间层', 'done', { lead_id: 'a', parent_id: '已归档父项' }),
    row('审核请求', 'waiting_person', { lead_id: 'a', parent_id: '中间层' }),
    row('执行', 'running', { parent_id: '主人验收' }),
    row('受阻', 'held', { lead_id: 'a', parent_id: '分管验收', hold_kind: 'technical_blocked' }),
  ];
  const { user } = chat(path => path === '/api/tasks?top=1' ? { tasks, children } : undefined);
  await screen.findByText('审核请求');
  expect(rail().getByText('待主人处理 (2)')).toBeVisible();
  expect(rail().getByText('在办与待处理 (3)')).toBeVisible();
  expect(rail().getByText('置顶常驻 (1)')).toBeVisible();
  expect(item('主人验收')).toHaveTextContent('等你验收');
  expect(item('分管验收')).toHaveTextContent('审校验收');
  await user.click(within(item('执行').parentElement!).getByRole('button', { name: '静默' }));
  expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent('实时线程4');
  await user.click(rail().getByRole('button', { name: /已静默/ }));
  await user.click(rail().getByRole('button', { name: '取消静默' }));
  await go('#/agents/p1/chat?lead=a');
  await waitFor(() => expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent('实时线程3'));
  expect(item('执行')).toBeNull();
  expect(item('别处')).toBeNull();
  await go('#/agents/p2/chat');
  await screen.findByText('别处');
  expect(item('审核请求')).toBeNull();
});

test('a real review and delegated acceptance keep their own labels next to a draft container', async () => {
  const tasks = [
    row('分组', 'draft', { summary: { leaf: false, dot: 'running', counts: { running: 1 }, text: '' } }),
    row('常驻分组', 'draft', { thread_pinned: true }),
    row('验收中', 'ready', { attention_owner: 'router', acceptance_handoff: 'router_processing' }),
    row('送审', 'ready', { active_review: '复核', attention_owner: 'none' }),
  ];
  const children = [row('复核', 'running', { parent_id: '分组' }), row('完工', 'done', { parent_id: '常驻分组' })];
  chat(path => path === '/api/tasks?top=1' ? { tasks, children } : undefined);
  await screen.findByText('送审');
  expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent(/^实时线程3$/);
  expect(rail().getByText('常驻分组')).toBeVisible();
  expect(rail().getByText('置顶常驻 (1)')).toBeVisible();
  expect(item('送审')).toHaveTextContent('审阅中');
  expect(item('验收中')).toHaveTextContent('负责人验收');
  expect(glyph(item('复核'))).toHaveAttribute('data-state', 'running');
});

test('history only supplements the current listing, including across overlap, reopen and revocation', async () => {
  let current = parent('最新', 'held', true);
  let denied = false;
  const old = row('旧项', 'done');
  const { user } = chat(path => {
    if (path === '/api/tasks?top=1') {
      if (denied) throw refusal('拒绝读取', 403);
      return { tasks: [current], ended_counts: { p1: 3 } };
    }
    if (path.startsWith('/api/tasks/ended?')) return path.includes('after=')
      ? { works: [old, row('更早', 'done')], children: [], next: null, total: 3 }
      : { works: [old, row('最新', 'done')], children: [row('中间层', 'draft', { parent_id: '旧项' }), row('末项', 'done', { parent_id: '中间层' })], next: 'next', total: 3 };
  });
  await user.click(await screen.findByText('已结束的工作'));
  await user.click(await screen.findByRole('button', { name: '加载更多' }));
  await screen.findByText('更早');
  expect(rail().getAllByText('旧项')).toHaveLength(1);
  expect(rail().getAllByText('最新')).toHaveLength(1);
  expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent(/^实时线程$/);
  current = row('最新', 'running');
  changed();
  await waitFor(() => expect(glyph(item('最新'))).toHaveAttribute('data-state', 'running'));
  expect(rail().getAllByText('最新')).toHaveLength(1);
  expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent(/^实时线程1$/);
  current = parent('最新', 'running', false);
  changed();
  await waitFor(() => expect(glyph(item('最新'))).toHaveAttribute('data-state', 'done'));
  denied = true;
  changed();
  await waitFor(() => expect(item('最新')).toBeNull());
  expect(item('旧项')).toBeNull();
});
