// Guards Console v1 shell isolation, Personal Agent mental model, and IA v2.1 navigation contracts:
// - Entering `#/v1/*` sets `:root[data-ui="v1"]` and strips classic `data-skin`, while returning to `#/`
//   completely clears `data-ui` and restores the classic skin.
// - Global Command shows Dispatch and Inbox. The agent tree omits
//   nested task-list duplication and uses `#/v1/agents/:id/*` canonical routes.
// - Legacy `#/v1/projects/:id/*` routes transparently `<Navigate replace>` to `#/v1/agents/:id/*`
//   while preserving sub-tabs and query strings (`?file=`, `?lead=`).
// - Direct personal agents (`leads=[]`, `sources=[]`) vs orchestrated multi-lead agents adapt their
//   workspace context cleanly without leaking engineering/delegation chrome onto direct agents.
// - Three-state theme toggle updates `data-theme`, `<meta name="color-scheme">`, and localStorage.
import { MemoryRouter } from 'react-router';
import { useNavigationDrawer } from '../use-navigation-drawer';
import { act, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { open, shellStream, type Handler } from '@/test/harness';
import { smartLeadHref } from '../shell.tsx';

const agent = (id: string, name: string, more: object = {}) => ({
  id,
  name,
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  moving: 0,
  waiting: 0,
  ...more,
});

const baseHandler = (extra?: Handler): Handler => (call) => {
  const custom = extra?.(call);
  if (custom !== undefined) return custom;
  if (call.path === '/api/accounts') {
    return {
      accounts: [{
        id: 'acc-1',
        name: 'Primary Claude',
        executor: 'claude',
        credential: 'rejected',
        can_route: true,
        tiers: {},
        permission_mode: null,
        timeout_ms: null,
        max_runs: null,
        queued_tasks: 0,
        status: { active_runs: 0, max_runs: 2, rest: null, rejected: true, usage: [] },
      }],
      executors: ['claude'],
      permission_modes: {},
      tier_forms: {},
      credential_executors: ['claude'],
      account_logins: {},
    };
  }
  if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
  if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
  if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: { alive: true, error: null, restarting: false, turn: null } };
  if (call.path.startsWith('/api/projects/') && call.path.includes('/file-catalog')) {
    return { items: [], next_cursor: null };
  }
  return undefined;
};

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  document.documentElement.removeAttribute('data-skin');
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
});

test('default root `/` mounts V1Shell at `#/dispatch` with permanent data-ui="v1", strips legacy data-skin, and removes classic switcher buttons', async () => {
  document.documentElement.setAttribute('data-skin', 'linear');
  localStorage.setItem('tycho.skin', 'linear');

  open('#/', baseHandler());
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  await waitFor(() => expect(window.location.hash).toBe('#/dispatch'));
  expect(document.documentElement).toHaveAttribute('data-ui', 'v1');
  expect(document.documentElement).not.toHaveAttribute('data-skin');
  expect(screen.queryByRole('link', { name: /经典版/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /体验新版/ })).toBeNull();
});

test('v1 sidebar keeps frequent actions above categorized agents and management below and all active Agents under canonical top-level routes', async () => {
  open('#/dispatch', baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') {
      return {
        projects: [
          agent('a1', '核心平台', { moving: 2, waiting: 1 }),
          agent('a2', '养生小天才', { moving: 0, waiting: 0, category: '生活' }),
          agent('a3', '运维值守', { moving: 1, waiting: 0 }),
        ],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          { id: 't1', project_id: 'a1', title: '不应该出现在左栏的任务', state: 'running', summary: { dot: 'running', text: '', counts: {}, leaf: true } },
        ],
        children: [],
      };
    }
    if (call.path === '/api/doctor') {
      return { checks: [{ id: 'c1', level: 'warn', title: '提醒', text: '测试', fix: null }] };
    }
    return undefined;
  }));

  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  const globalNav = screen.getByRole('navigation', { name: '全局指挥' });
  const globalLinks = within(globalNav).getAllByRole('link');
  expect(globalLinks.map((a) => a.getAttribute('href'))).toEqual([
    '#/dispatch',
    '#/inbox',
    '#/schedule',
  ]);
  const management = screen.getByRole('navigation', { name: '管理' });
  expect(within(management).getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['#/compute', '#/wiki', '#/skills', '#/system']);
  expect(within(management).getByRole('link', { name: /^系统$/ })).toBeInTheDocument();

  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  expect(within(agentNav).getByText('生活')).toBeVisible();
  expect(within(agentNav).getByRole('button', { name: '新建智能体' })).toBeInTheDocument();
  const agentLinks = within(agentNav).getAllByRole('link');
  expect(agentLinks).toHaveLength(3);
  expect(agentLinks.map((a) => a.getAttribute('href'))).toEqual([
    '#/agents/a2/chat',
    '#/agents/a1/chat',
    '#/agents/a3/chat',
  ]);
  expect(within(agentNav).queryByText('不应该出现在左栏的任务')).toBeNull();
});

test('legacy `#/v1/*` preview bookmarks and classic bookmarks redirect cleanly with query params preserved', async () => {
  const { user } = open('#/v1/projects/a1/files?lead=lead-9&file=f-1', baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') {
      return {
        projects: [
          agent('a1', '试跑甲'),
          agent('a2', '试跑乙'),
        ],
      };
    }
    return undefined;
  }));

  await waitFor(() => expect(window.location.hash).toBe('#/agents/a1/files?lead=lead-9&file=f-1'));
  await screen.findByRole('heading', { level: 1, name: '试跑甲' });

  // Verify streamlined 5 agent tabs without redundant "项目" prefix.
  const tabNav = screen.getByRole('navigation', { name: '智能体工作区导航' });
  expect(within(tabNav).getAllByRole('link').map((l) => l.textContent?.trim())).toEqual([
    '对话',
    '线程',
    '定时',
    '文件',
    '记忆',
    '设置',
  ]);

  // 1-click smart switch preserves active sub-tab and drops stale lead/file params.
  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  const second = within(agentNav).getByRole('link', { name: /试跑乙/ });
  expect(second).toHaveAttribute('href', '#/agents/a2/files');

  await user.click(second);
  await waitFor(() => expect(window.location.hash).toBe('#/agents/a2/files'));
  expect(await screen.findByRole('heading', { level: 1, name: '试跑乙' })).toBeInTheDocument();
});

test.each([
  ['#/v1', '#/dispatch'],
  ['#/v1/dispatch?status=running', '#/dispatch?status=running'],
  ['#/v1/compute?tab=machines', '#/compute?tab=machines'],
  ['#/v1/system/inbound', '#/system/channels?connection=inbound'],
  ['#/v1/agents/a1/work?lead=l1', '#/agents/a1/work?lead=l1'],
  ['#/projects/a1?lead=l2', '#/agents/a1/chat?lead=l2'],
  ['#/projects/a1/wiki', '#/agents/a1/wiki'],
  ['#/projects/a1/collaboration', '#/agents/a1/wiki'],
  ['#/agents/a1/settings?section=triggers', '#/agents/a1/schedule'],
  ['#/agents/a1/settings?skill=deploy', '#/skills?skill=deploy'],
  ['#/projects/a1/triggers', '#/agents/a1/schedule'],
  ['#/task/t-1?run=r-9', '#/dispatch?run=r-9&task=t-1'],
  ['#/work/t-2', '#/dispatch?task=t-2'],
  ['#/machines', '#/compute?tab=machines'],
  ['#/accounts', '#/compute'],
  ['#/accounts?login=pool%3Aoffice%3Acodex', '#/compute?tab=accounts&account=pool%3Aoffice%3Acodex'],
  ['#/machines?machine=M1', '#/compute?machine=M1&tab=machines'],
  ['#/machines?pool=P2', '#/compute?pool=P2&tab=pools'],
  ['#/compute/accounts', '#/compute'],
  ['#/compute/slots', '#/compute?tab=slots'],
  ['#/compute/machines', '#/compute?tab=machines'],
  ['#/compute/pools', '#/compute?tab=pools'],
  ['#/compute/usage', '#/compute?tab=usage'],
  ['#/work?show=ended&project=A', '#/dispatch?agent=A&history=1'],
  ['#/wiki?skill=deploy', '#/skills?skill=deploy'],
  ['#/decisions', '#/inbox'],
  ['#/usage', '#/compute?tab=usage'],
  ['#/inbound', '#/system/channels?connection=inbound'],
  ['#/skills?skill=review', '#/skills?skill=review'],
  ['#/decisions?id=d1&project=a1', '#/inbox?item=decision%3Ad1&agent=a1'],
  ['#/task/t1?run=r2&tab=diff', '#/dispatch?run=r2&tab=diff&task=t1'],
  ['#/roles', '#/compute?tab=slots'],
  ['#/system/inbound', '#/system/channels?connection=inbound'],
  ['#/settings/wecom?from=bookmark', '#/system/channels?from=bookmark&connection=wecom'],
  ['#/settings/weixin', '#/system/channels?connection=weixin'],
  ['#/settings/inbound', '#/system/channels?connection=inbound'],
  ['#/settings/dispatch', '#/compute?tab=slots'],
  ['#/settings/quota.warnPercent', '#/system/settings?setting=quota.warnPercent'],
  ['#/legacy', '#/legacy'],
] as const)('compatibility redirect %s -> %s', async (fromHash, expectedHash) => {
  open(fromHash, baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') return { projects: [agent('a1', '试跑甲')] };
    return undefined;
  }));
  await waitFor(() => expect(window.location.hash).toBe(expectedHash));
});

test('agent workspace distinguishes direct personal agents from orchestrated multi-lead team agents', async () => {
  const { user } = open('#/v1/agents/direct-1/files', baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') {
      return {
        projects: [
          agent('direct-1', '养生小天才', { sources: [], leads: [], active_leads: 0 }),
          agent('team-1', 'ty', {
            sources: [{ id: 'src-1', kind: 'git', url: 'git@github.com:org/ty.git' }],
            active_leads: 2,
            leads: [
              { id: 'l1', name: '前端架构', state: 'active', active_tasks: 1, open_decisions: 0 },
              { id: 'l2', name: '引擎核心', state: 'active', active_tasks: 0, open_decisions: 0 },
            ],
          }),
        ],
      };
    }
    return undefined;
  }));

  await screen.findByRole('heading', { level: 1, name: '养生小天才' });
  const directWs = document.querySelector('[data-slot="v1-agent-workspace"]');
  expect(directWs).toHaveAttribute('data-agent-mode', 'direct');
  expect(directWs).toHaveAttribute('data-has-leads', 'false');
  expect(directWs).toHaveAttribute('data-has-sources', 'false');
  expect(screen.queryByText(/位分管/)).toBeNull();

  // Switch to orchestrated multi-lead agent.
  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  await user.click(within(agentNav).getByRole('link', { name: /ty/ }));
  await screen.findByRole('heading', { level: 1, name: 'ty' });

  const teamWs = document.querySelector('[data-slot="v1-agent-workspace"]');
  expect(teamWs).toHaveAttribute('data-agent-mode', 'orchestrated');
  expect(teamWs).toHaveAttribute('data-has-leads', 'true');
  expect(teamWs).toHaveAttribute('data-has-sources', 'true');
  expect(screen.getByText('2 位分管')).toBeInTheDocument();
});

test('three-state theme switch updates data-theme, color-scheme meta, and localStorage', async () => {
  const { user } = open('#/v1/dispatch', baseHandler());
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  const group = screen.getByRole('radiogroup', { name: '主题模式' });
  await user.click(within(group).getByRole('radio', { name: '深色' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('dark');
  expect(localStorage.getItem('tycho.theme')).toBe('dark');

  await user.click(within(group).getByRole('radio', { name: '浅色' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'light');
  expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('light');

  await user.click(within(group).getByRole('radio', { name: '跟随系统' }));
  expect(document.documentElement).not.toHaveAttribute('data-theme');
  expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('light dark');
});

test('adaptive 1-2 level sidebar tree renders 0-lead direct agents flat and multi-lead teams collapsible with 1-click lead navigation, exact highlight, dormant disclosure, persistence, and zero N+1 requests', async () => {
  const { user, reads } = open('#/v1/dispatch', baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') {
      return {
        projects: [
          agent('direct-1', '养生小天才', { leads: [], active_leads: 0, moving: 0, waiting: 0 }),
          agent('team-ty', 'ty', {
            moving: 2,
            waiting: 1,
            active_leads: 2,
            leads: [
              { id: 'l-fe', name: '前端架构', state: 'active', placement_mode: 'host', active_tasks: 2 },
              { id: 'l-core', name: '引擎核心', state: 'active', placement_mode: 'host', active_tasks: 1 },
              { id: 'l-rel', name: '发布归档', state: 'dormant', placement_mode: 'host', active_tasks: 0 },
            ],
          }),
          agent('team-idle', '空闲团队', {
            moving: 0,
            waiting: 0,
            active_leads: 1,
            leads: [
              { id: 'l-idle', name: '备份值守', state: 'active', placement_mode: 'host', active_tasks: 0 },
            ],
          }),
        ],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          {
            id: 't-fe-run',
            project_id: 'team-ty',
            lead_id: 'l-fe',
            title: '侧栏树实现',
            state: 'running',
            summary: { dot: 'running', text: '', counts: {}, leaf: true },
          },
          {
            id: 't-fe-ready',
            project_id: 'team-ty',
            lead_id: 'l-fe',
            title: '暗浅对比度验收',
            state: 'ready',
            attention_owner: 'owner',
            summary: { dot: 'ready', text: '', counts: {}, leaf: true },
          },
          {
            id: 't-core-run',
            project_id: 'team-ty',
            lead_id: 'l-core',
            title: '执行隔离探针',
            state: 'running',
            summary: { dot: 'running', text: '', counts: {}, leaf: true },
          },
        ],
        children: [],
      };
    }
    if (call.path === '/api/projects/team-ty/leads') {
      return { leads: [], root: null };
    }
    if (call.path.startsWith('/api/projects/team-ty/conversation')) {
      return { project: { id: 'team-ty', name: 'ty', archived_at: null }, segment: 'seg-1', writable: true, segments: [], legacy: 0 };
    }
    if (call.path.startsWith('/api/messages?')) return { messages: [], changes: {} };
    if (call.path === '/api/projects/team-ty/files') return { files: [] };
    return undefined;
  }));

  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  const agentNav = screen.getByRole('navigation', { name: '智能体' });

  // Zero N+1: sidebar must NEVER call `/api/projects/:id/leads` for listed agents while on Dispatch.
  expect(reads.filter((r) => r.includes('/leads'))).toEqual([]);

  // 1. Direct agent (`养生小天才`) is flat: zero chevron toggle, zero indent.
  const directLink = within(agentNav).getByRole('link', { name: /养生小天才/ });
  expect(directLink).toHaveAttribute('data-agent-tree', 'flat');
  expect(agentNav.querySelector('[data-v1-tree-toggle="direct-1"]')).toBeNull();

  // 2. Active multi-lead team (`ty`) auto-expands, shows active leads with running/waiting counts,
  //    and folds dormant leads behind `已休眠 1`; idle multi-lead team starts collapsed.
  const feLeadLink = await within(agentNav).findByRole('link', { name: /前端架构/ });
  const tyGroup = agentNav.querySelector('[data-v1-agent-group="team-ty"]') as HTMLElement;
  expect(tyGroup).toHaveAttribute('data-expanded', 'true');
  expect(feLeadLink).toHaveAttribute('href', '#/agents/team-ty/chat?lead=l-fe');
  expect(within(feLeadLink).getByTitle('1 项运行中')).toHaveTextContent('1');
  expect(within(feLeadLink).getByTitle('1 项待拍板')).toHaveTextContent('1');
  expect(within(tyGroup).queryByRole('link', { name: /发布归档/ })).toBeNull();

  // Dormant leads reveal cleanly when clicking the tail counter.
  const dormantToggle = within(tyGroup).getByRole('button', { name: '展开或收起已休眠分管' });
  expect(dormantToggle).toHaveTextContent('已休眠 1');
  await user.click(dormantToggle);
  expect(within(tyGroup).getByRole('link', { name: /发布归档/ })).toHaveAttribute('href', '#/agents/team-ty/chat?lead=l-rel');

  // Idle team starts collapsed and persists expand toggle to localStorage.
  const idleGroup = agentNav.querySelector('[data-v1-agent-group="team-idle"]') as HTMLElement;
  expect(idleGroup).toHaveAttribute('data-expanded', 'false');
  await user.click(within(idleGroup).getByRole('button', { name: '展开「空闲团队」的分管' }));
  expect(idleGroup).toHaveAttribute('data-expanded', 'true');
  expect(JSON.parse(localStorage.getItem('tycho.v1.expandedAgents') ?? '{}')).toMatchObject({ 'team-idle': true });

  // 3. 1-click sub-lead navigation from Dispatch lands in `chat?lead=l-fe` and highlights ONLY the sub-lead row.
  await user.click(feLeadLink);
  await waitFor(() => expect(window.location.hash).toBe('#/agents/team-ty/chat?lead=l-fe'));
  await waitFor(() => expect(within(tyGroup).getByRole('link', { name: /前端架构/ })).toHaveAttribute('aria-current', 'page'));
  expect(within(tyGroup).getByRole('link', { name: /^ty$/ })).not.toHaveAttribute('aria-current', 'page');

  // 4. Switch to `work` tab; clicking sibling lead keeps `work` tab (`?lead=l-core`),
  //    and clicking parent `ty` preserves `work` tab while clearing `?lead=`.
  await user.click(
    within(screen.getByRole('navigation', { name: '智能体工作区导航' })).getByRole('link', { name: /^线程/ }),
  );
  await waitFor(() => expect(window.location.hash).toBe('#/agents/team-ty/work?lead=l-fe'));
  const coreLeadLink = within(tyGroup).getByRole('link', { name: /引擎核心/ });
  // The URL changes before React commits the sidebar links for the new workspace.
  await waitFor(() => expect(coreLeadLink).toHaveAttribute('href', '#/agents/team-ty/work?lead=l-core'));
  await user.click(coreLeadLink);
  await waitFor(() => expect(window.location.hash).toBe('#/agents/team-ty/work?lead=l-core'));
  await waitFor(() => expect(within(tyGroup).getByRole('link', { name: /引擎核心/ })).toHaveAttribute('aria-current', 'page'));

  await user.click(within(tyGroup).getByRole('link', { name: /^ty$/ }));
  await waitFor(() => expect(window.location.hash).toBe('#/agents/team-ty/work'));
  await waitFor(() => expect(within(tyGroup).getByRole('link', { name: /^ty$/ })).toHaveAttribute('aria-current', 'page'));
  expect(within(tyGroup).getByRole('link', { name: /引擎核心/ })).not.toHaveAttribute('aria-current', 'page');

  // Verify smartLeadHref directly across tabs.
  expect(smartLeadHref('/dispatch', 'ty', 'l1')).toBe('/agents/ty/chat?lead=l1');
  expect(smartLeadHref('/agents/ty/files', 'ty', 'l1')).toBe('/agents/ty/chat?lead=l1');
  expect(smartLeadHref('/agents/ty/work', 'ty', 'l1')).toBe('/agents/ty/work?lead=l1');
});

test('SSE changed.domain invalidates only matching domain queries without unnecessary full refetch', async () => {
  const { reads } = open('#/v1/dispatch', baseHandler((call) => {
    if (call.path.startsWith('/api/projects?view=sidebar') || call.path === '/api/projects') return { projects: [agent('a1', '养生小天才')] };
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    return undefined;
  }));

  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  await waitFor(() => expect(reads).toContain('/api/machines'));
  // Wait for the initial SSE connect's 250ms `snapshot(mine, true)` full-invalidation burst to settle.
  await new Promise((resolve) => setTimeout(resolve, 350));

  const before = reads.length;
  await act(async () => {
    shellStream().emit('changed', { domain: 'machines' });
  });
  await waitFor(() => expect(reads.slice(before)).toContain('/api/machines'));
  const machineBurst = reads.slice(before);
  expect(machineBurst).not.toContain('/api/tasks?top=1');
  expect(machineBurst).not.toContain('/api/projects');

  const beforeTasks = reads.length;
  await act(async () => {
    shellStream().emit('changed', { domain: 'tasks' });
  });
  await waitFor(() => expect(reads.slice(beforeTasks)).toContain('/api/tasks?top=1'));
  const tasksBurst = reads.slice(beforeTasks);
  expect(tasksBurst).not.toContain('/api/machines');
  expect(tasksBurst).not.toContain('/api/projects');
});

test('quota opens in place, restores focus, and links to a specific account while the title tracks navigation', async () => {
  const { user } = open('#/dispatch', baseHandler());
  await screen.findByRole('heading', { name: '派发态势' });
  const quota = await within(document.querySelector<HTMLElement>('[data-slot="v1-sidebar"]')!).findByRole('button', { name: /账号额度/ });
  await user.click(quota);
  expect(await screen.findByRole('link', { name: 'Primary Claude' })).toHaveAttribute('href', '#/compute?tab=accounts&account=acc-1');
  expect(screen.getByRole('button', { name: '刷新全部' })).toBeEnabled();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(quota).toHaveFocus());
  expect(window.location.hash).toBe('#/dispatch');
  expect(document.title).toContain('派发');
  await user.click(screen.getByRole('link', { name: /收件箱/ }));
  await waitFor(() => expect(document.title).toContain('收件箱'));
});

// CSS can cross the breakpoint before the browser delivers the media change event.
test('dismissal reads the current sidebar mode before a pending media notification', () => {
  const media = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const match = vi.spyOn(window, 'matchMedia').mockReturnValue(media as unknown as MediaQueryList);
  try {
    const hook = renderHook((editing: boolean) => useNavigationDrawer(editing), {
      wrapper: MemoryRouter, initialProps: true,
    });
    expect(hook.result.current.inDrawer).toBe(false);
    media.matches = true;
    hook.rerender(false);
    expect(hook.result.current.inDrawer).toBe(true);
    hook.unmount();
  } finally {
    match.mockRestore();
  }
});
