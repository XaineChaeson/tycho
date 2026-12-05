import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open, type Call } from '@/test/harness';

const PROJECT = {
  id: 'p1',
  name: '试跑',
  sources: [],
  login_mode: 'all',
  logins: [],
  machines: [],
  spawn_machines: false,
  grants: ['accept'],
  moving: 0,
  waiting: 0,
  pool: [],
};

test('project settings marks modified switches inline as 未保存 and names dirty tabs in the sticky bar', async () => {
  const calls: Call[] = [];
  let current = { ...PROJECT };
  const { user } = open('#/projects/p1/settings', (call) => {
    if (call.method === 'GET' && call.path === '/api/projects') return { projects: [current] };
    if (call.method === 'GET' && call.path === '/api/accounts') return { accounts: [], executors: [], permission_modes: {} };
    if (call.method === 'GET' && call.path === '/api/machines') return { machines: [], invites: [] };
    if (call.method === 'PUT' && call.path === '/api/projects/p1') {
      calls.push(call);
      current = { ...current, ...(call.body as Partial<typeof PROJECT>) };
      return { project: current };
    }
    return undefined;
  });

  const article = await screen.findByRole('article', { name: '项目 试跑' });

  // Flip a grant switch on 负责人与权限.
  await user.click(within(article).getByRole('tab', { name: '负责人与权限' }));
  const grantsRegion = within(article).getByRole('region', { name: '试跑 负责人可以自己做' });
  expect(within(grantsRegion).queryByText('未保存')).toBeNull();
  await user.click(within(grantsRegion).getByRole('switch', { name: '上线' }));
  expect(within(grantsRegion).getByText('未保存')).toBeInTheDocument();
  expect(article).toHaveTextContent('（负责人与权限）');

  // Flip spawn_machines on 登录与机器.
  await user.click(within(article).getByRole('tab', { name: '登录与机器' }));
  const spawnRegion = within(article).getByRole('region', { name: '试跑 允许派生机器' });
  await user.click(within(spawnRegion).getByRole('switch', { name: '允许派生机器' }));
  expect(within(spawnRegion).getByText('未保存')).toBeInTheDocument();
  expect(article).toHaveTextContent('（负责人与权限、登录与机器）');

  // Save clears all inline 未保存 badges and the sticky bar.
  await user.click(within(article).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(calls).toEqual([
    { path: '/api/projects/p1', method: 'PUT', body: { grants: ['accept', 'release'], spawn_machines: true } },
  ]));
  await waitFor(() => expect(within(article).queryByText('有改动还没保存')).toBeNull());
  expect(within(spawnRegion).queryByText('未保存')).toBeNull();
});

test('project settings enriches selected login rows and edits per-project dispatch_slots with route split and reset to global default', async () => {
  const calls: Call[] = [];
  let current: Record<string, unknown> = {
    ...PROJECT,
    login_mode: 'selected',
    logins: ['a1', 'a2', 'ml-lan', 'ml-official'],
    pool: ['a1', 'a2', 'ml-lan', 'ml-official'],
    dispatch_order: null,
    dispatch_slots: null,
    effective_dispatch_order: {
      light: ['a2', 'ml-lan', 'ml-official'],
      standard: ['a1', 'a2', 'ml-lan', 'ml-official'],
      decide: ['a1'],
    },
  };
  const accounts = [
    {
      id: 'a1',
      name: '主力 Claude',
      executor: 'claude',
      credential: 'set',
      tiers: {
        standard: { kind: 'content', text: '{"model":"sonnet"}' },
        decide: { kind: 'content', text: '{"model":"opus"}' },
      },
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
    },
    {
      id: 'a2',
      name: '主力 Codex',
      executor: 'codex',
      credential: 'set',
      tiers: {
        light: { kind: 'content', text: 'model="mini"' },
        standard: { kind: 'content', text: 'model="codex"' },
      },
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
    },
    {
      id: 'a3',
      name: '未选 Gemini',
      executor: 'gemini',
      credential: 'set',
      tiers: {
        standard: { kind: 'content', text: 'model="pro"' },
      },
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
    },
  ];
  const machines = [
    {
      id: 'OFFICE-WIN',
      uid: 'u-office',
      host: 'OFFICE-WIN',
      note: null,
      node: { node_id: 'n1', connected: true },
      logins: [
        {
          id: 'ml-lan',
          name: 'OFFICE-WIN/dsh',
          executor: 'dsh',
          configured: true,
          route_label: 'lan-gw',
          tiers: {
            standard: { kind: 'content', text: '- id: agent-default-model\n  config:\n    provider: "lan-gw"\n    model: deepseek-flash\n' },
          },
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          status: { active_runs: 0, max_runs: null, rest: null, usage: [] },
          queued_tasks: 0,
          refused: false,
          usable_here: true,
        },
      ],
    },
    {
      id: 'HOME-WIN',
      uid: 'u-home',
      host: 'HOME-WIN',
      note: null,
      node: { node_id: 'n2', connected: true },
      logins: [
        {
          id: 'ml-official',
          name: 'HOME-WIN/dsh',
          executor: 'dsh',
          configured: true,
          route_label: 'deepseek-official',
          tiers: {
            standard: { kind: 'content', text: '- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-v4.1-flash\n' },
          },
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          status: { active_runs: 0, max_runs: null, rest: null, usage: [] },
          queued_tasks: 0,
          refused: false,
          usable_here: true,
        },
      ],
    },
  ];

  const { user } = open('#/projects/p1/settings', (call) => {
    if (call.method === 'GET' && call.path === '/api/projects') return { projects: [current] };
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return {
        accounts,
        executors: ['claude', 'codex', 'gemini', 'dsh'],
        permission_modes: {},
        dispatch_order: { light: ['a2'], standard: ['a1', 'a2'] },
        dispatch_slots: {
          light: { p1: ['a2'], p2: [], off: [] },
          standard: { p1: ['a1', 'executor:dsh:lan-gw'], p2: ['a2', 'executor:dsh:deepseek-official'], off: [] },

        },
      };
    }
    if (call.method === 'GET' && call.path === '/api/machines') return { machines, invites: [] };
    if (call.method === 'PUT' && call.path === '/api/projects/p1') {
      calls.push(call);
      const body = call.body as { dispatch_slots?: Record<string, unknown> | null };
      current = {
        ...current,
        ...body,
      };
      return { project: current };
    }
    return undefined;
  });

  const article = await screen.findByRole('article', { name: '项目 试跑' });
  await user.click(within(article).getByRole('tab', { name: '登录与机器' }));

  // Enriched login rows under 只用所选 display executor badge + configured tier tags.
  const loginsList = await within(article).findByRole('list', { name: '允许的账号' });
  const claudeRow = within(loginsList).getByRole('checkbox', { name: '账号 主力 Claude' }).closest('li')!;
  expect(claudeRow).toHaveTextContent('claude');
  expect(claudeRow).toHaveTextContent('标准档');

  // Default mode: 沿用全局默认策略 shows distinct dsh routes cleanly in preview.
  const slotSection = within(article).getByRole('region', { name: '试跑 项目派发策略' });
  expect(within(slotSection).getByRole('radio', { name: '沿用全局默认策略' })).toBeChecked();
  expect(slotSection).toHaveTextContent('主力 Claude + DSH · lan-gw');
  expect(slotSection).toHaveTextContent('DSH · deepseek-official');

  // Switch to 自定义项目策略: renders unified P1/P2/停 matrix filtered to project logins (a3 excluded).
  await user.click(within(slotSection).getByRole('radio', { name: '自定义项目策略' }));
  const matrix = within(slotSection).getByRole('region', { name: '试跑 项目派发策略矩阵' });
  expect(matrix).toHaveTextContent('主力 Claude');
  expect(matrix).toHaveTextContent('DSH · lan-gw');
  expect(matrix).toHaveTextContent('DSH · deepseek-official');
  expect(matrix).not.toHaveTextContent('未选 Gemini');

  // Exclude paid deepseek-official on execute tier while keeping lan-gw in P1, then save via PUT /api/projects/p1.
  const officialGroup = within(matrix).getByRole('group', { name: '标准档 DSH · deepseek-official 优先级' });
  await user.click(within(officialGroup).getByRole('button', { name: '把 DSH · deepseek-official 设为 停' }));
  await user.click(within(article).getByRole('button', { name: '保存' }));

  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]).toEqual({
    path: '/api/projects/p1',
    method: 'PUT',
    body: {
      dispatch_slots: {
        light: { p1: ['a2'], p2: ['a1', 'executor:dsh:lan-gw', 'executor:dsh:deepseek-official'], off: [] },
        standard: { p1: ['a1', 'executor:dsh:lan-gw'], p2: ['a2'], off: ['executor:dsh:deepseek-official'] },

      },
    },
  });
  await waitFor(() => expect(within(article).queryByText('有改动还没保存')).toBeNull());

  // Reset back to global default via 恢复全局 and save { dispatch_slots: null }.
  await user.click(within(slotSection).getByRole('button', { name: '恢复全局' }));
  expect(within(slotSection).getByRole('radio', { name: '沿用全局默认策略' })).toBeChecked();
  await user.click(within(article).getByRole('button', { name: '保存' }));

  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toEqual({
    path: '/api/projects/p1',
    method: 'PUT',
    body: { dispatch_slots: null },
  });
});

// project-sessions §4: a project's own settings page carries the one control over what other
// projects may do here. The policy is one document for the whole host, so the page reads it,
// patches this project's entry and writes the whole thing back — never the project's own record.
test('project settings writes this project cross-project inbound policy into the host policy', async () => {
  const calls: Call[] = [];
  let policy: { enabled: boolean; maxHops: number; projects: Record<string, string> } = { enabled: true, maxHops: 3, projects: { p2: 'read_only' } };
  const projects = [{ id: 'p1', name: '试跑' }, { id: 'p2', name: '行情研究' }];
  const { user } = open('#/projects/p1/settings', (call) => {
    if (call.method === 'GET' && call.path === '/api/projects') return { projects: [PROJECT] };
    if (call.method === 'GET' && call.path === '/api/settings/project-messaging') return { policy, projects, hop_limit: 5 };
    if (call.method === 'GET' && call.path === '/api/accounts') return { accounts: [], executors: [], permission_modes: {} };
    if (call.method === 'GET' && call.path === '/api/machines') return { machines: [], invites: [] };
    if (call.method === 'GET' && call.path === '/api/projects/p1/groups') return { bindings: [], discovered: [] };
    if (call.method === 'PUT' && call.path === '/api/settings/project-messaging') {
      calls.push(call);
      policy = call.body as typeof policy;
      return { policy, projects, hop_limit: 5 };
    }
    return undefined;
  });

  const article = await screen.findByRole('article', { name: '项目 试跑' });
  await user.click(within(article).getByRole('tab', { name: '群聊与通知' }));
  const region = within(article).getByRole('region', { name: '本项目的跨项目入站策略' });
  const select = within(region).getByRole('combobox', { name: '本项目的跨项目入站策略' });
  // A project the policy does not list is open; another project's entry is not touched.
  expect(select).toHaveValue('open');
  await user.selectOptions(select, 'off');
  await waitFor(() => expect(calls).toEqual([{
    path: '/api/settings/project-messaging', method: 'PUT',
    body: { enabled: true, maxHops: 3, projects: { p2: 'read_only', p1: 'off' } },
  }]));
  expect(await within(region).findByRole('status')).toHaveTextContent('已保存');
  // Back to the default: the entry is dropped rather than written as `open`.
  await user.selectOptions(within(region).getByRole('combobox', { name: '本项目的跨项目入站策略' }), 'open');
  await waitFor(() => expect(calls.at(-1)).toEqual({
    path: '/api/settings/project-messaging', method: 'PUT',
    body: { enabled: true, maxHops: 3, projects: { p2: 'read_only' } },
  }));
  expect(policy.projects.p1).toBeUndefined();
});
