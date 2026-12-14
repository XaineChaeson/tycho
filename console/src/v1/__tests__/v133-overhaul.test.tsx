// Guards Tycho v1.3.3 Wave 2 console overhaul contracts:
// - `stripMarkdownToPreview` removes Markdown syntax while preserving snake_case identifiers.
// - Agent identity auto colors propagate cleanly to Dispatch TaskList and WikiAccessPane (zero gray blocks)
//   and explicit slate choices persist without collapsing back to auto.
// - Agent Settings exposes first-class `执行与模型` (`?section=runtime`) with Wave 1 `effective_runtime`,
//   router account/tier overrides, dispatch slot bridge, and LeadEditor promotes harness controls.
// - System Settings renders `standard` items top-level and folds `advanced` items (auto-opening on search / deep-link).
// - Compute Pools fold `retained_at` + `superseded_at` + `destroyed_at` historical instances cleanly.
// - Inbox history tab paginates Wave 1 `/api/inbox/history?cursor=...` via `加载更多历史`.
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { deriveAgentColor } from '@shared/agent-identity.ts';
import { stripMarkdownToPreview } from '@/lib/markdown-preview';
import { open } from '@/test/harness';

beforeEach(() => sessionStorage.clear());

test('stripMarkdownToPreview strips markdown syntax without mangling snake_case identifiers', () => {
  const input = '## 回执\n**0 命中**（`dm_research_market.dmob_10`），详见 [报告](https://example.test/r) 与 _关键结论_';
  const result = stripMarkdownToPreview(input);
  expect(result).toContain('0 命中');
  expect(result).toContain('dm_research_market.dmob_10');
  expect(result).toContain('关键结论');
  expect(result).not.toContain('**');
  expect(result).not.toContain('`');
  expect(result).not.toContain('##');
});

test('Dispatch TaskList and WikiAccessPane preserve agent identity marks with zero gray fallback', async () => {
  const projects = [
    {
      id: 'proj-alpha',
      name: '量化研究',
      identity: { kind: 'abbr', value: '量', color: 'teal' },
      identity_auto: true,
      sources: [],
      logins: [],
      login_mode: 'all',
      machines: [],
      spawn_machines: false,
      moving: 1,
      waiting: 0,
    },
    {
      id: 'proj-beta',
      name: '基础设施',
      identity: { kind: 'icon', value: 'rocket', color: 'indigo' },
      identity_auto: false,
      sources: [],
      logins: [],
      login_mode: 'all',
      machines: [],
      spawn_machines: false,
      moving: 0,
      waiting: 0,
    },
  ];

  // 1. Dispatch TaskList renders the real project identity color (never default slate).
  const first = open('#/dispatch?view=list', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [{
          id: 't-1',
          project_id: 'proj-alpha',
          title: '核查研究样本',
          state: 'running',
          summary: { dot: 'running' },
          assignment: { executor: 'codex', machine_name: 'mac-mini' },
          updated_at: '2026-12-09T12:00:00Z',
        }],
        children: [],
      };
    }
    return undefined;
  });

  await screen.findByText('核查研究样本');
  const taskList = document.querySelector<HTMLElement>('[data-slot="v1-dispatch-list"]')!;
  const taskMark = taskList.querySelector<HTMLElement>('.project-mark')!;
  expect(taskMark).toHaveAttribute('data-agent-color', 'teal');
  first.unmount();

  // 2. WikiAccessPane preserves agent identity instead of stripping it when mapping projects.
  open('#/wiki?tab=access', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects };
    if (call.path === '/api/wiki') {
      return {
        vaults: [{
          id: 'v-main',
          name: '主知识库',
          is_default: true,
          default_access: 'all_projects',
          default_path_prefixes: [],
          published_commit: 'abc12345',
          page_count: 3,
          grants: [],
        }],
        projects,
      };
    }
    if (call.path.includes('/tree')) return { shared_tree: [], rooms: [] };
    return undefined;
  });

  const accessPane = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-wiki-access"]');
    expect(el).not.toBeNull();
    return el!;
  });
  const marks = await waitFor(() => {
    const found = accessPane.querySelectorAll<HTMLElement>('.project-mark');
    expect(found.length).toBe(2);
    return Array.from(found);
  });
  expect(marks[0]).toHaveAttribute('data-agent-color', 'teal');
  expect(marks[1]).toHaveAttribute('data-agent-color', 'indigo');
});

test('Agent Settings exposes Execution & Models with effective_runtime and LeadEditor promotes router controls', async () => {
  const { user, calls } = open('#/agents/a1/settings?section=runtime', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') {
      return {
        projects: [{
          id: 'a1',
          name: '数据工程',
          identity: { kind: 'abbr', value: '数', color: deriveAgentColor('a1', '数据工程') },
          identity_auto: true,
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          router: { account: 'acc-1', account_name: '主控 Claude', tier: 'standard' },
          effective_runtime: {
            account_id: 'acc-1',
            account_name: '主控 Claude',
            executor: 'claude',
            tier: 'standard',
            source: 'project',
            cwd_mode: 'host_folder',
            cwd_path: '/Users/alice/workspace/data-eng',
            cwd_fallback_reason: null,
            tool_count: 14,
          },
          moving: 0,
          waiting: 0,
        }],
      };
    }
    if (call.path === '/api/accounts') {
      return {
        accounts: [
          { id: 'acc-1', name: '主控 Claude', executor: 'claude', can_route: true, tiers: {}, status: { active_runs: 0, usage: [] } },
          { id: 'acc-2', name: '主控 Codex', executor: 'codex', can_route: true, tiers: {}, status: { active_runs: 0, usage: [] } },
        ],
        dispatch_slots: { standard: { p1: ['acc-1'], p2: [], off: [] } },
      };
    }
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path.includes('/leads')) {
      return {
        leads: [{
          id: 'lead-1',
          name: 'ETL 分管',
          charter: '维护数据管道',
          state: 'active',
          wiki_prefixes: [],
          placement_mode: 'host',
          placement_machines: [],
          offline_policy: 'queue',
          grants_override: null,
          active_tasks: 0,
        }],
      };
    }
    if (call.path === '/api/projects/a1' && call.method === 'PUT') return { ok: true };
    return undefined;
  });

  // Effective runtime card shows driver, tier, host_folder path, and tool count.
  const runtimeCard = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-agent-effective-runtime"]');
    expect(el).not.toBeNull();
    return el!;
  });
  expect(within(runtimeCard).getByText('主控 Claude')).toBeVisible();
  expect(within(runtimeCard).getByText('项目指定')).toBeVisible();
  expect(within(runtimeCard).getByText('主机目录')).toBeVisible();
  await user.click(within(runtimeCard).getByText('data-eng'));
  expect(within(runtimeCard).getByText('/Users/alice/workspace/data-eng')).toBeVisible();
  expect(within(runtimeCard).getByText('14 项工具')).toBeVisible();

  // Switching router tier marks `runtime` section dirty and persists cleanly.
  await user.selectOptions(screen.getByLabelText('总控算力档位'), 'light');
  const nav = screen.getByRole('navigation', { name: '智能体设置分区' });
  expect(within(nav).getByRole('link', { name: /执行与模型/ })).toHaveAttribute('data-dirty', 'true');
  await user.click(screen.getByRole('button', { name: '应用 1 项更改' }));
  await waitFor(() => expect(calls).toContainEqual({
    method: 'PUT',
    path: '/api/projects/a1',
    body: { router: { account: 'acc-1', tier: 'light' } },
  }));

  // LeadEditor shows router account & tier controls directly at top level (not hidden inside <details>).
  await user.click(within(nav).getByRole('link', { name: /分管与协作/ }));
  await user.click(await screen.findByRole('button', { name: '编辑ETL 分管' }));
  const sheet = await screen.findByRole('dialog', { name: '编辑分管负责人' });
  const closedDetails = sheet.querySelector('details')!;
  expect(closedDetails.open).toBe(false);
  expect(within(sheet).getByLabelText('负责人登录')).toBeVisible();
  expect(within(sheet).getByLabelText('负责人档位')).toBeVisible();
});

test('System Settings renders standard items top-level and folds advanced items until opened or searched', async () => {
  const { user } = open('#/system/settings', (call) => {
    if (call.path === '/api/settings') {
      return {
        settings: [
          { key: 'router.account', group: '负责人', title: '负责人账号', help: '默认账号', type: 'text', value: '', default: '', restart: true, visibility: 'standard', advanced: false, stored: false, overridden: false, updated_at: null, updated_by: null },
          { key: 'router.tier', group: '负责人', title: '负责人档位', help: '默认档位', type: 'text', value: 'standard', default: '', restart: true, visibility: 'standard', advanced: false, stored: true, overridden: false, updated_at: null, updated_by: null },
          { key: 'node.pollHoldMs', group: '机器', title: '节点长轮询挂起时长', help: '轮询挂起', type: 'duration', unit: 'seconds', value: 25000, default: 25000, restart: false, visibility: 'advanced', advanced: true, stored: false, overridden: false, updated_at: null, updated_by: null },
        ],
      };
    }
    if (call.path === '/api/accounts') return {
      accounts: [{ id:'pinned', name:'本机指定', executor:'codex', can_route:true }],
      router_subscriptions: [{ id:'group', name:'account', executor:'codex', member_ids:['pinned'] }],
      logical_accounts: [], tier_forms: {},
    };
    if (call.path === '/api/machines') return { machines: [] };
    return undefined;
  });

  await screen.findByText('3 项参数');
  const standardBlock = document.querySelector<HTMLElement>('[data-slot="v1-system-standard-settings"]')!;
  const advancedBlock = document.querySelector<HTMLDetailsElement>('[data-slot="v1-system-advanced-settings"]')!;
  expect(within(standardBlock).getByText('负责人账号')).toBeVisible();
  expect(within(standardBlock).getByText('标准档')).toBeVisible();
  expect(advancedBlock.open).toBe(false);
  expect(within(advancedBlock).getByText('高级底层参数（1）')).toBeVisible();

  await user.click(within(standardBlock).getByText('负责人账号'));
  const account = await screen.findByRole('combobox', {name:'负责人账号'});
  await within(account).findByRole('option', {name:/跟随订阅.*account/});
  expect(account).toHaveAttribute('data-slot', 'select');
  expect(within(account).queryByRole('option', {name:/本机指定/})).toBeNull();
  await user.click(screen.getByRole('button', {name:'指定一份登录'}));
  await user.selectOptions(account, 'pinned');
  expect(account).toHaveValue('pinned');

  // Searching an advanced key automatically expands the advanced disclosure.
  const search = screen.getByRole('searchbox');
  await user.type(search, 'node.pollHoldMs');
  await waitFor(() => expect(advancedBlock.open).toBe(true));
  expect(within(advancedBlock).getByText('节点长轮询挂起时长')).toBeVisible();
});

test('Compute Pools fold superseded historical instances alongside retained and destroyed ones', async () => {
  const { user } = open('#/compute?tab=pools', (call) => {
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') {
      return {
        pools: [{ id: 'pool-a', name: '弹性算力池', online_nodes: 1, total_nodes: 1, max_nodes: 4 }],
        invites: [],
        machines: [
          { uid: 'u-live', id: 'ecs-live', pool_id: 'pool-a', host: 'ecs-live', lifecycle: 'active', node: { connected: true, ephemeral: false, ends: null, reported_runs: 0, reported_unknown: 0 }, logins: [] },
          { uid: 'u-ret', id: 'ecs-old-1', pool_id: 'pool-a', host: 'ecs-old-1', lifecycle: 'retired', node: { connected: false, ephemeral: false, ends: { retained_at: '2026-12-08T08:00:00Z' }, reported_runs: 0, reported_unknown: 0 }, logins: [] },
          { uid: 'u-sup', id: 'ecs-old-2', pool_id: 'pool-a', host: 'ecs-old-2', lifecycle: 'retired', node: { connected: false, ephemeral: false, ends: { superseded_at: '2026-12-08T09:00:00Z', superseded_by_id: 'ecs-live' }, reported_runs: 0, reported_unknown: 0 }, logins: [] },
        ],
      };
    }
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false }, upstream: {}, jobs: [], active_by_key: {} };
    return undefined;
  });

  await screen.findByText('ecs-live');
  const disclosure = document.querySelector<HTMLDetailsElement>('[data-slot="pool-destroyed-history"]')!;
  expect(disclosure.open).toBe(false);
  expect(within(disclosure).getByText('历史实例（2）')).toBeInTheDocument();
  await user.click(within(disclosure).getByText('历史实例（2）'));
  expect(disclosure.open).toBe(true);
  expect(within(disclosure).getByText('已退池 · 外部实例已保留')).toBeVisible();
  expect(within(disclosure).getByText('已替代')).toBeVisible();
});

test('Inbox history track loads additional pages via cursor pagination button', async () => {
  const { user, reads } = open('#/inbox?filter=history', (call) => {
    if (call.path === '/api/inbox/history') {
      return {
        outbox: [],
        incidents: [{
          id: 'inc-1',
          kind: 'device_approved',
          title: '首屏放行记录',
          body: '设备 A 已放行',
          created_at: '2026-12-09T10:00:00Z',
          resolved_at: '2026-12-09T10:00:00Z',
        }],
        has_more: true,
        next_cursor: '|inc-1',
      };
    }
    if (call.path === '/api/inbox/history?cursor=%7Cinc-1') {
      return {
        outbox: [],
        incidents: [{
          id: 'inc-2',
          kind: 'device_approved',
          title: '第二页历史记录',
          body: '设备 B 已放行',
          created_at: '2026-12-08T10:00:00Z',
          resolved_at: '2026-12-08T10:00:00Z',
        }],
        has_more: false,
        next_cursor: null,
      };
    }
    return undefined;
  });

  const queue = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-inbox-queue"]');
    expect(el).not.toBeNull();
    return el!;
  });
  expect(await within(queue).findByText('首屏放行记录')).toBeVisible();
  const loadMore = await within(queue).findByRole('button', { name: '加载更多历史' });
  await user.click(loadMore);

  expect(await within(queue).findByText('第二页历史记录')).toBeVisible();
  expect(reads).toContain('/api/inbox/history?cursor=%7Cinc-1');
  await waitFor(() => expect(within(queue).queryByRole('button', { name: '加载更多历史' })).toBeNull());
});
