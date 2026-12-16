// A flat thread list must not count the same work under its completed ancestors.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { deferred, go, holdClock, open, pass, P1_CONVERSATION, refusal, shellStream } from '@/test/harness';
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

test.each(['success', 'failure', 'revoked', 'late hold', 'reopened'])(
  'a history-only completion displaces a cached pause through %s', async outcome => {
    holdClock();
    const held = row('archive', 'held', { hold_kind: 'owner_paused' });
    const done = { ...parent('archive', 'held', true), updated_at: '2026-12-16T08:00:00Z' };
    const runs = [{ ...done.run_spans![0], id: 'failed', exit_kind: 'failed' }, ...done.run_spans!];
    const detail = (task: Task) => ({ task, work: task, runs: task === done ? runs : [], children: [],
      approvals: [], inputs: [], releases: { packages: [], intent: null, last: null } });
    let current: Task | undefined = held;
    const fresh = deferred();
    const { user, waiting, calls } = chat(path => {
      if (path === '/api/tasks?top=1') return current ? { tasks: [current] } : { tasks: [], ended_counts: { p1: 1 } };
      if (path.startsWith('/api/tasks/ended?')) return { works: [done], children: [], total: 1, next: null };
      if (path === '/api/tasks/archive') return current ? detail(current) : fresh.promise;
    });
    const resume = () => screen.queryByRole('button', { name: '恢复执行' });
    const state = () => glyph(slot('v1-inspector-topbar'));
    await user.click(await screen.findByText('archive'));
    expect(await screen.findByRole('button', { name: '恢复执行' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '关闭检视器' }));
    await screen.findByText('archive');
    current = undefined;
    changed();
    await user.click(await screen.findByText('已结束的工作'));
    await user.click(await screen.findByText('archive'));
    await waitFor(() => expect(waiting('/api/tasks/archive')).toBeGreaterThan(0));
    expect(state()).toHaveAttribute('data-state', 'done');
    expect(resume()).toBeNull();
    if (outcome === 'revoked' || outcome === 'failure') {
      fresh.reject(refusal('读取失败', outcome === 'revoked' ? 403 : 500));
      await screen.findByText(outcome === 'revoked' ? '无权查看或操作此线程' : '暂时无法读取线程');
      if (outcome === 'revoked') expect(slot('v1-inspector-topbar')).toBeNull();
    } else if (outcome === 'reopened') {
      current = row('archive', 'running');
      changed();
      await waitFor(() => expect(state()).toHaveAttribute('data-state', 'running'));
      fresh.resolve(detail(held));
      await pass();
      expect(state()).toHaveAttribute('data-state', 'running');
    } else if (outcome === 'late hold') {
      fresh.resolve(detail(held));
      await waitFor(() => expect(waiting('/api/tasks/archive')).toBe(0));
      await pass();
      expect(state()).toHaveAttribute('data-state', 'done');
    } else {
      fresh.resolve(detail(done));
      await waitFor(() => expect(document.querySelectorAll('article[data-round-id]')).toHaveLength(2));
      await user.click(await capsule(1));
      await waitFor(() => expect(document.querySelector('article[data-round-id="failed"]')).toHaveAttribute('data-round-selected', 'true'));
    }
    expect(resume()).toBeNull();
    expect(calls.filter(call => call.path.startsWith('/api/tasks'))).toEqual([]);
  },
);

test('a pending history selection cannot follow navigation or return with an old response', async () => {
  holdClock();
  const old = row('past', 'abandoned');
  const slow = deferred();
  const next = deferred();
  let first = true;
  const { user, waiting, calls } = chat(path => {
    if (path === '/api/tasks?top=1') return { tasks: [], ended_counts: { p1: 1 } };
    if (path.startsWith('/api/tasks/ended?')) return { works: [old], children: [], total: 1, next: null };
    if (path === '/api/tasks/past') return first ? slow.promise : next.promise;
  });
  await user.click(await screen.findByText('已结束的工作'));
  await user.click(await screen.findByText('past'));
  await screen.findByRole('heading', { name: 'past' });
  await waitFor(() => expect(waiting('/api/tasks/past')).toBeGreaterThan(0));
  first = false;
  for (const url of ['p1/chat?lead=a&thread=past', 'p2/chat?thread=past', 'p1/chat?thread=past']) {
    await go('#/agents/' + url);
    await waitFor(() => expect(slot('v1-inspector-topbar')).toBeTruthy());
    expect(screen.queryByRole('heading', { name: 'past' })).toBeNull();
  }
  slow.resolve({ task: row('past', 'held', { hold_kind: 'owner_paused' }) });
  await pass();
  expect(screen.queryByRole('button', { name: '恢复执行' })).toBeNull();
  expect(calls.filter(call => call.path.startsWith('/api/tasks'))).toEqual([]);
});

test('nine individual rows stay distinct through overlapping history and reconnect', async () => {
  holdClock();
  const finished = ['first', 'second', 'third', 'fourth', 'fifth'].map((id, i) => parent(id, 'held', i === 0 || i === 2));
  const abandoned = row('withdrawn', 'abandoned');
  const active = [row('accept', 'ready', { attention_owner: 'owner' }),
    row('timer', 'waiting_timer', { wake_at: '2037-01-12T03:00:00Z', reason: '复查' })];
  const child = row('blocked', 'held', { parent_id: 'third', hold_kind: 'technical_blocked', attention_owner: 'none' });
  const { user, reads } = chat(path => {
    if (path === '/api/tasks?top=1') return { tasks: [...active, ...finished.slice(0, 4)], children: [child], ended_counts: { p1: 5 } };
    if (path.startsWith('/api/tasks/ended?')) return path.includes('after=')
      ? { works: [finished[4], abandoned], children: [row('blocked', 'done')], next: null, total: 5 }
      : { works: finished.filter(t => t.id !== 'third'), children: [], next: 'older', total: 5 };
  });
  await user.click(await screen.findByText('已结束的工作'));
  await user.click(await screen.findByRole('button', { name: '加载更多' }));
  await screen.findByText('withdrawn');
  const check = () => {
    expect(rail().getByRole('tab', { name: /实时线程/ })).toHaveTextContent(/^实时线程3$/);
    expect(rail().getByText('待主人处理 (1)')).toBeVisible();
    expect(rail().getByText('在办与待处理 (2)')).toBeVisible();
    expect(rail().getAllByText(/^技术受阻/)).toHaveLength(1);
    expect(item('accept')).toHaveTextContent('等你验收');
    expect(item('timer')).toHaveTextContent(/已预约.*UTC.*系统唤醒.*复查/);
    expect(glyph(item('timer'))).toHaveAttribute('data-tone', 'review');
    expect(document.querySelectorAll('details[open] [data-task-open]')).toHaveLength(6);
    for (const task of [...finished, abandoned]) expect(glyph(item(task.id))).toHaveAttribute('data-state', task.state);
  };
  check();
  const old = shellStream();
  const start = reads.length;
  act(() => old.fail());
  await pass(1100);
  await waitFor(() => expect(reads.slice(start).some(p => p.includes('after=older'))).toBe(true));
  expect(reads.slice(start)).toContain('/api/tasks?top=1');
  expect(shellStream()).not.toBe(old);
  act(() => old.emit('task', { id: 'first', state: 'held' }));
  await pass();
  check();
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

function roundTrip() {
  const run = (round: number, state: string) => {
    const executor = round === 1 ? 'claude' : 'codex';
    const model = round === 1 ? 'fixture-a' : 'fixture-b';
    return {
      id: 'step-' + round, task_id: 'child', task_revision: Math.min(2, round), executor, state,
      host: 'lab-' + round, created_at: now, started_at: now, ended_at: state === 'ended' ? now : null,
      exit_kind: state === 'ended' ? (round === 2 ? 'lost' : 'completed') : null,
      model: { name: model, source: 'reported' }, worker_receipt: { executor, requested: { model }, confirmed: { model } },
      ...(round === 1 ? { prefer_executor: 'codex', placed_by: 'order' } : {}),
      instruction: round === 1
        ? { goal: '初轮目标', acceptance: '初轮验收', inputs: [{ id: 'i', text: '初轮补充' }], files: ['first.csv'] }
        : { goal: '次轮目标', acceptance: '次轮验收', inputs: [{ id: 'i', text: '次轮补充' }], files: ['second.csv'] },
    };
  };
  let stage = 'held';
  let retried = false;
  let denied = false;
  const snapshot = deferred();
  const next = { executor: 'codex', model: 'fixture-next' };
  const service = chat(path => {
    const archived = stage === 'done';
    const root = parent('root', stage === 'held' ? 'held' : 'running', true);
    if (archived) root.summary = { leaf: false, dot: 'done', counts: { done: 2 }, text: '' };
    const runs = [run(1, 'ended'), run(2, 'ended')];
    if (retried) runs.push(run(3, stage === 'running' ? 'running' : 'ended'));
    const child = {
      ...row('child', stage, { parent_id: root.id, lead_id: 'a' }), revision: 3, goal: '当前定义',
      latest_run: runs.at(-1), hold_kind: stage === 'held' ? 'technical_blocked' : null,
      attention_owner: stage === 'ready' ? 'owner' : 'none', thread_lifecycle: archived ? 'archived' : 'warm',
    };
    const queued = stage === 'queued' && !retried
      ? { selection: { executor: 'codex', model: 'fixture-b' }, input_count: 0, source: 'retry', locked: true } : null;
    const base = { work: root, approvals: [], children: [], inputs: [], releases: { packages: [], intent: null, last: null } };
    if (path === '/api/tasks?top=1') return { tasks: [root], children: [child] };
    if (path === '/api/tasks/child') {
      if (denied) throw refusal('无权读取', 403);
      return { ...base, task: child, runs, queued_round: queued, worker_model: next };
    }
    if (path === '/api/tasks/root') return { ...base, task: root, children: [child],
      runs: [{ ...run(1, 'ended'), task_id: 'root', id: 'root-run', instruction: null }] };
    if (path === '/api/tasks/child/chat-model') return {
      selection: next, requested: next, inherited: {}, models: [], groups: [], worker_effect: { queued_round: queued },
    };
    if (path === '/api/tasks/child/dispatch-diagnostics') return null;
    if (path === '/api/runs/step-1/snapshot') return snapshot.promise;
    if (path === '/api/runs/step-1/events') return { events: [
      { kind: 'tool.start', id: 'first', name: 'read', title: '初轮读文件', category: 'read' },
    ] };
    if (path.endsWith('/events')) return { events: [] };
  });
  return {
    ...service, snapshot,
    set(value: string) {
      stage = value;
      if (stage === 'running') retried = true;
    },
    deny() { denied = true; changed(); },
  };
}

const slot = (name: string) => document.querySelector<HTMLElement>('[data-slot="' + name + '"]')!;
const card = (round: number) => document.querySelector<HTMLElement>('article[data-round-id="step-' + round + '"]')!;
const capsule = (round: number) => screen.findByRole('button', { name: new RegExp('查看第 ' + round + ' 轮') });

test('a slow detail cannot turn the latest summary into a fictitious first round', async () => {
  holdClock();
  const pending = deferred();
  const latest = { id: 'last', state: 'ended', created_at: now, ended_at: now, host: 'last-node' };
  const task = { ...parent('waiting', 'held', true), latest_run: latest };
  const { user, waiting } = chat(path => {
    if (path === '/api/tasks?top=1') return { tasks: [task] };
    if (path === '/api/tasks/waiting') return pending.promise;
  });
  await user.click(await screen.findByText('已结束的工作 (1)'));
  await user.click(await screen.findByText('waiting'));
  await waitFor(() => expect(waiting('/api/tasks/waiting')).toBeGreaterThan(0));
  await pass();
  expect(glyph(slot('v1-inspector-topbar'))).toHaveAttribute('data-state', 'done');
  expect(slot('round-turn-card')).toBeNull();
  pending.resolve({ task, runs: [{ ...latest, id: 'first' }, latest], children: [], inputs: [], approvals: [],
    releases: { packages: [], intent: null, last: null } });
  expect(await capsule(2)).toHaveAttribute('data-round-id', 'last');
});

test('historical diff events never become the running retry pulse', async () => {
  holdClock();
  const { user, set } = roundTrip();
  set('running');
  await user.click(await screen.findByText('child'));
  await user.click(await capsule(1));
  await within(card(1)).findByText('初轮读文件');
  await user.click(screen.getByRole('tab', { name: '变更 Diff' }));
  await pass();
  expect(slot('v1-cockpit-pulse')).toBeNull();
  expect(slot('v1-run-identity')).toHaveTextContent('lab-3');
  await user.click(screen.getByRole('tab', { name: '实时流' }));
  expect(slot('v1-cockpit-pulse')).not.toHaveTextContent('初轮读文件');
});

test('reading R1 keeps the live retry identity and frozen choices separate from the next input', async () => {
  const { user, set } = roundTrip();
  set('running');
  await user.click(await screen.findByText('child'));
  await user.click(await capsule(1));
  await waitFor(() => expect(card(1)).toHaveAttribute('data-round-selected', 'true'));
  expect(slot('v1-run-identity')).toHaveTextContent('Worker 执行中');
  expect(slot('v1-run-identity')).toHaveTextContent('lab-3');
  expect(slot('v1-run-identity')).not.toHaveTextContent('fixture-a');
  expect(slot('worker-round-effect')).toHaveTextContent('fixture-b');
  expect(card(1)).toHaveTextContent('fixture-a');
  expect(card(1)).not.toHaveTextContent('fixture-b');
});

test('leaving the child inspector does not select its historical round or tab on the archived parent', async () => {
  const { user } = roundTrip();
  await user.click(await screen.findByText('child'));
  await user.click(await capsule(1));
  await user.click(screen.getByRole('tab', { name: '派发诊断' }));
  await user.click(screen.getByRole('button', { name: '关闭检视器' }));
  await user.click(await screen.findByText('已结束的工作 (1)'));
  await user.click(await screen.findByText('root'));
  await screen.findByRole('heading', { name: 'root' });
  expect(window.location.hash).not.toContain('step-1');
  expect(screen.queryByText('找不到链接指定的轮次。')).toBeNull();
  expect(screen.getByRole('tab', { name: '实时流' })).toHaveAttribute('aria-selected', 'true');
  expect(glyph(slot('v1-inspector-topbar'))).toHaveAttribute('data-state', 'done');
});

test('R1 and R2 keep separate instructions, files and placement while the child is blocked', async () => {
  const { user } = roundTrip();
  await screen.findByText('child');
  expect(item('child')).toHaveTextContent('技术受阻');
  await user.click(item('child'));
  for (const round of [1, 2]) {
    await user.click(await capsule(round));
    const selected = card(round);
    await user.click(within(selected).getByRole('button', { name: /展开指令/ }));
    const label = round === 1 ? '初轮' : '次轮';
    for (const field of ['目标', '验收', '补充']) expect(selected).toHaveTextContent(label + field);
    expect(selected).toHaveTextContent(round === 1 ? 'first.csv' : 'second.csv');
    expect(selected).not.toHaveTextContent(round === 1 ? /次轮|second.csv|fixture-b/ : /初轮|first.csv|fixture-a/);
    expect(selected).not.toHaveTextContent(/当前定义|fixture-next/);
  }
  await user.click(screen.getByRole('tab', { name: '派发诊断' }));
  expect(slot('round-placement')).toHaveTextContent('第 2 轮派发记录');
  expect(slot('round-placement')).toHaveTextContent('派发依据未记录');
  await user.click(await capsule(1));
  expect(slot('round-placement')).toHaveTextContent('当时偏好 codex · 实际执行器 claude');
  expect(slot('round-placement')).toHaveTextContent('改选原因未记录');
  expect(slot('v1-run-identity')).toHaveTextContent('技术受阻');
});

test('the inspected child keeps R1 across retry, reconnect, acceptance, archival and reopening until access is revoked', async () => {
  holdClock();
  const { user, set, snapshot, deny, waiting } = roundTrip();
  await user.click(await screen.findByText('child'));
  await user.click(await capsule(1));
  set('queued');
  changed();
  await waitFor(() => expect(slot('worker-round-effect')).toHaveTextContent('重试轮次'));
  expect(slot('worker-round-effect')).toHaveTextContent('fixture-b');
  expect(slot('worker-round-effect')).toHaveAttribute('data-locked', 'true');
  const old = shellStream();
  act(() => old.fail());
  set('running');
  await pass(1000);
  await capsule(3);
  expect(shellStream()).not.toBe(old);
  expect(card(1)).toHaveAttribute('data-round-selected', 'true');
  expect(card(3)).toHaveTextContent('fixture-b');
  expect(card(3)).not.toHaveTextContent('fixture-next');
  expect(slot('v1-run-identity')).toHaveTextContent('lab-3');
  set('ready');
  changed();
  await waitFor(() => expect(glyph(slot('v1-inspector-topbar'))).toHaveAttribute('data-state', 'ready'));
  expect(slot('v1-run-identity')).toHaveTextContent('验收');
  set('done');
  changed();
  await waitFor(() => expect(glyph(slot('v1-inspector-topbar'))).toHaveAttribute('data-state', 'done'));
  expect(screen.queryByRole('button', { name: '恢复执行' })).toBeNull();
  set('queued');
  changed();
  await waitFor(() => expect(glyph(slot('v1-inspector-topbar'))).toHaveAttribute('data-state', 'queued'));
  await user.click(screen.getByRole('button', { name: '派发 Brief 与本轮输入' }));
  await user.click(screen.getByRole('button', { name: /冻结输入 · 第 1 轮/ }));
  await waitFor(() => expect(waiting('/api/runs/step-1/snapshot')).toBeGreaterThan(0));
  deny();
  await screen.findByText('无权查看或操作此线程');
  snapshot.resolve({ snapshot: { brief: '迟到原文' } });
  old.emit('task', { id: 'child', state: 'held' });
  await pass();
  expect(document.body).not.toHaveTextContent(/初轮补充|迟到原文|first.csv|fixture-a|fixture-b/);
  expect(slot('v1-thread-cockpit')).toBeNull();
});
