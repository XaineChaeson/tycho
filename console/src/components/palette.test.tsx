// A focused palette must handle one Escape even during layer handoff, without dismissing IME input.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { holdClock, open, pass, serve, shellStream } from '@/test/harness';
import { Palette } from './palette';

const leaf = (dot: string) => ({ dot, text: '', counts: {}, leaf: true });
const binding = (over: object = {}) => ({ enabled: true, loading: 'on_demand', project_ids: null, machine_ids: null, ...over });
const skill = (over: object = {}) => ({
  id: 'dir-deploy', slug: 'deploy', name: '部署到机器', description: '上线时用',
  body: '', bytes: 10, sha256: 'a'.repeat(64), rel_path: 'deploy/SKILL.md',
  binding: binding(), ...over,
});

// The palette must list enabled host directory skills and take the user to the selected one.
test('the palette offers the host skills directory and opens one on the skills page', async () => {
  const { user } = open('#/', (call) => {
    if (call.path === '/api/skills') {
      return {
        dir: '/data/skills',
        skills: [
          skill(),
          skill({ id: 'dir-imported', slug: 'imported', name: '从库里带来的' }),
          skill({ id: 'dir-off', slug: 'off', name: '关掉的', binding: binding({ enabled: false }) }),
        ],
        ignored: [],
      };
    }
    return undefined;
  });

  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const palette = await screen.findByRole('dialog', { name: '搜索或跳转' });
  expect(within(palette).getByRole('option', { name: /^技能$/ })).toBeVisible();
  await user.type(within(palette).getByRole('combobox'), '技能');
  expect(await within(palette).findByRole('group', { name: '技能' })).toBeInTheDocument();

  const option = await within(palette).findByRole('option', { name: /部署到机器/ });
  expect(within(palette).getByRole('option', { name: /从库里带来的/ })).toBeInTheDocument();
  expect(within(palette).queryByRole('option', { name: /关掉的/ })).toBeNull();
  await user.click(option);
  await waitFor(() => expect(window.location.hash).toBe('#/skills?skill=deploy'));
  expect(await screen.findByRole('heading', { name: '部署到机器' })).toBeVisible();
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const reopened = await screen.findByRole('dialog', { name: '搜索或跳转' });
  const recent = await within(reopened).findByRole('group', { name: '最近打开' });
  expect(within(recent).getByRole('option', { name: '部署到机器' })).toBeVisible();
});

test('Ctrl+K palette indexes child sub-tasks and review tasks and navigates to /task/:id', async () => {
  const { user } = open('#/', (call) => {
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          { id: 'w1', title: '支付模块重构', state: 'running', reason: null, summary: leaf('running') },
        ],
        children: [
          { id: 'c1', parent_id: 'w1', title: '独立审阅：支付回调验签', state: 'ready', reason: null, summary: leaf('ready') },
          { id: 'c2', parent_id: 'w1', title: '补充单元测试', state: 'queued', reason: null, summary: leaf('queued') },
        ],
      };
    }
    return undefined;
  });

  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const palette = await screen.findByRole('dialog', { name: '搜索或跳转' });

  const search = within(palette).getByRole('combobox', { name: '搜索或跳转' });
  await user.type(search, '验签');
  const option = await within(palette).findByRole('option', { name: /独立审阅：支付回调验签/ });
  expect(option).toHaveTextContent('支付模块重构');
  await user.click(option);
  await waitFor(() => expect(window.location.hash).toBe('#/dispatch?task=c1'));
});

test('priority-sorts tasks on open, freezes order across SSE updates while open, and supports Alt+1..6 quick jump', async () => {
  let tasks = [
    { id: 'w-done', title: '可续接任务', state: 'done', updated_at: '2026-11-25T10:00:00Z', summary: leaf('done') },
    { id: 'w-run', title: '进行中任务', state: 'running', updated_at: '2026-11-25T10:01:00Z', summary: leaf('running') },
    { id: 'w-ready', title: '待验收任务', state: 'ready', updated_at: '2026-11-25T10:02:00Z', summary: leaf('ready') },
    { id: 'w-wait', title: '待处理任务', state: 'waiting_person', updated_at: '2026-11-25T10:03:00Z', summary: leaf('waiting_person') },
  ];

  const { user } = open('#/', (call) => {
    if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    return undefined;
  });

  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const palette = await screen.findByRole('dialog', { name: '搜索或跳转' });

  const workTitles = () => within(palette)
    .getAllByRole('option')
    .map((el) => el.textContent ?? '')
    .filter((text) => text.includes('任务'));

  await waitFor(() => {
    expect(workTitles().map((t) => t.slice(0, 5))).toEqual([
      '待处理任务',
      '待验收任务',
      '进行中任务',
      '可续接任务',
    ]);
  });

  // Top tasks show 1..4 index hints when search is empty
  expect(within(palette).getByRole('option', { name: /待处理任务/ })).toHaveTextContent('1');
  expect(within(palette).getByRole('option', { name: /待验收任务/ })).toHaveTextContent('2');

  // SSE update changes w-done into waiting_person while palette is open: order must stay frozen!
  tasks = [
    { id: 'w-done', title: '可续接任务', state: 'waiting_person', updated_at: '2026-11-25T10:10:00Z', summary: leaf('waiting_person') },
    { id: 'w-run', title: '进行中任务', state: 'running', updated_at: '2026-11-25T10:01:00Z', summary: leaf('running') },
    { id: 'w-ready', title: '待验收任务', state: 'ready', updated_at: '2026-11-25T10:02:00Z', summary: leaf('ready') },
    { id: 'w-wait', title: '待处理任务', state: 'done', updated_at: '2026-11-25T10:03:00Z', summary: leaf('done') },
  ];
  await act(async () => { shellStream().emit('changed', {}); });
  await waitFor(() => {
    expect(within(palette).getByRole('option', { name: /待处理任务/ })).toHaveTextContent('已完成');
  });
  expect(workTitles().map((t) => t.slice(0, 5))).toEqual([
    '待处理任务',
    '待验收任务',
    '进行中任务',
    '可续接任务',
  ]);

  // Alt+2 jumps directly to the 2nd task (w-ready) when search is empty
  fireEvent.keyDown(window, { key: '2', code: 'Digit2', altKey: true });
  await waitFor(() => expect(window.location.hash).toBe('#/dispatch?task=w-ready'));

  // Contextual quick action: 查看账号与额度
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const reopened = await screen.findByRole('dialog', { name: '搜索或跳转' });
  await user.click(within(reopened).getByRole('option', { name: '查看账号与额度' }));
  await waitFor(() => expect(window.location.hash).toBe('#/compute'));
});

test.each([
  ['push.quietHoursUtcOffsetMinutes', '通知时区偏移', 'spinbutton', '通知时区偏移'],
  ['backup.dir', '备份目录', 'textbox', '备份目录'],
  ['gateway.localPort', '网关端口', 'spinbutton', '网关端口'],
  ['config.agentAutoApply', '自动应用低风险调优', 'checkbox', '允许自动应用低风险调优'],
] as const)('global search opens the editable control for %s', async (key, title, role, label) => {
  const { reads, user } = open('#/inbox', (call) => {
    if (call.path.startsWith('/api/settings')) return { settings: [{ key, title, help: '', type: key === 'backup.dir' ? 'directory' : key === 'config.agentAutoApply' ? 'boolean' : 'integer', value: key === 'config.agentAutoApply' ? false : 3000, default: key === 'config.agentAutoApply' ? false : 3000 }] };
    return undefined;
  });
  await screen.findByRole('heading', { level: 1, name: '收件箱' });
  expect(reads).not.toContain('/api/settings');
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const dialog = await screen.findByRole('dialog', { name: '搜索或跳转' });
  await user.type(within(dialog).getByRole('combobox'), key);
  await user.click(await within(dialog).findByRole('option', { name: new RegExp(title) }));
  const control = await screen.findByRole(role, { name: label });
  expect(control).toBeVisible();
  if (key === 'config.agentAutoApply') expect(control).toHaveFocus();
});

test('a config.agentAutoApply bookmark focuses the auto-apply toggle and dispatch_slots opens slots tab', async () => {
  const first = open('#/settings/config.agentAutoApply', () => undefined);
  expect(await screen.findByRole('checkbox', { name: '允许自动应用低风险调优' })).toHaveFocus();
  first.unmount();

  open('#/settings/dispatch_slots', () => undefined);
  await waitFor(() => expect(window.location.hash).toBe('#/compute?setting=dispatch_slots&edit=slots'));
});

test.each([false, true])('Escape closes the palette once after composition (lower layer cancelled: %s)', async cancelled => {
  holdClock();
  serve();
  const change = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <Palette open onOpenChange={change} onDismiss={vi.fn()} recent={[]} onNewProject={vi.fn()} onVisit={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const input = screen.getByRole('combobox');
  const escape = (isComposing: boolean) => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing });
    if (cancelled) event.preventDefault();
    fireEvent(input, event);
  };
  escape(true);
  await pass();
  expect(input).toHaveFocus();
  expect(change).not.toHaveBeenCalled();
  escape(false);
  await pass();
  expect(change).toHaveBeenCalledExactlyOnceWith(false);
});

test('opening from the sidebar puts actions ahead of cold history and Escape returns to the opener', async () => {
  const { user } = open('#/dispatch', call => call.path === '/api/tasks?top=1'
    ? { tasks: Array.from({ length: 55 }, (_, i) => ({ id: 'old-' + i, title: '归档记录 ' + i, state: 'done', summary: leaf('done') })), children: [] }
    : undefined);
  const button = await screen.findByRole('button', { name: '命令面板' });
  await user.click(button);
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getAllByRole('option')[0]).toHaveTextContent('查看账号与额度');
  expect(within(dialog).queryByRole('option', { name: /归档记录 54/ })).toBeNull();
  await user.type(within(dialog).getByRole('combobox'), '归档记录 54');
  expect(await within(dialog).findByRole('option', { name: /归档记录 54/ })).toBeVisible();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(button).toHaveFocus());
  const create = screen.getByRole('button', { name: '新建智能体' });
  await user.click(create);
  await screen.findByRole('dialog', { name: '新建智能体' });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(create).toHaveFocus());
});

test.each(['定时', '日程', '触发器', 'schedule', 'triggers'])('search %s opens the global schedule', async term => {
  const { user } = open('#/dispatch', () => undefined);
  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const palette = within(await screen.findByRole('dialog', { name: '搜索或跳转' }));
  await user.type(palette.getByRole('combobox'), term);
  await user.click(await palette.findByRole('option', { name: /^定时$/ }));
  await waitFor(() => expect(window.location.hash).toBe('#/schedule'));
});
