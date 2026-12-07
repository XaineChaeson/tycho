// Guards Console v1 shell isolation, Personal Agent mental model, and IA v2.1 navigation contracts:
// - Entering `#/v1/*` sets `:root[data-ui="v1"]` and strips classic `data-skin`, while returning to `#/`
//   completely clears `data-ui` and restores the classic skin.
// - Global Command renders strictly 5 links with real badges; Agents lists all active agents without
//   nested task-list duplication and uses `#/v1/agents/:id/*` canonical routes.
// - Legacy `#/v1/projects/:id/*` routes transparently `<Navigate replace>` to `#/v1/agents/:id/*`
//   while preserving sub-tabs and query strings (`?file=`, `?lead=`).
// - Direct personal agents (`leads=[]`, `sources=[]`) vs orchestrated multi-lead agents adapt their
//   workspace context cleanly without leaking engineering/delegation chrome onto direct agents.
// - Three-state theme toggle updates `data-theme`, `<meta name="color-scheme">`, and localStorage.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open, type Handler } from '@/test/harness';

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

test('entering v1 sets data-ui="v1" without classic skin bleed and switching back to classic clears data-ui completely', async () => {
  document.documentElement.setAttribute('data-skin', 'linear');
  localStorage.setItem('tycho.skin', 'linear');

  const { user } = open('#/v1/dispatch', baseHandler());
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  expect(document.documentElement).toHaveAttribute('data-ui', 'v1');
  expect(document.documentElement).not.toHaveAttribute('data-skin');

  const backLink = screen.getByRole('link', { name: /经典版/ });
  await user.click(backLink);

  await screen.findByRole('heading', { level: 1, name: '总览' });
  expect(document.documentElement.hasAttribute('data-ui')).toBe(false);
  expect(document.documentElement).toHaveAttribute('data-skin', 'linear');

  // Classic footer exposes the restrained opt-in link back into v1.
  const tryNew = screen.getByRole('link', { name: '体验新版' });
  expect(tryNew).toHaveAttribute('href', '#/v1/dispatch');
});

test('v1 sidebar renders strictly 5 Global Command links and all active Agents under canonical /v1/agents routes', async () => {
  open('#/v1/dispatch', baseHandler((call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [
          agent('a1', '核心平台', { moving: 2, waiting: 1 }),
          agent('a2', '养生小天才', { moving: 0, waiting: 0 }),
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
    '#/v1/dispatch',
    '#/v1/inbox',
    '#/v1/wiki',
    '#/v1/compute',
    '#/v1/system',
  ]);

  expect(within(globalNav).getByTitle('1 项算力异常')).toHaveTextContent('1');
  expect(within(globalNav).getByTitle('1 项系统检查告警')).toHaveTextContent('1');

  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  expect(within(agentNav).getByRole('button', { name: '新建智能体' })).toBeInTheDocument();
  const agentLinks = within(agentNav).getAllByRole('link');
  expect(agentLinks).toHaveLength(3);
  expect(agentLinks.map((a) => a.getAttribute('href'))).toEqual([
    '#/v1/agents/a1/chat',
    '#/v1/agents/a2/chat',
    '#/v1/agents/a3/chat',
  ]);
  expect(within(agentNav).queryByText('不应该出现在左栏的任务')).toBeNull();
});

test('legacy /v1/projects/:id/* routes redirect transparently to /v1/agents/:id/* preserving sub-tab and query params', async () => {
  const { user } = open('#/v1/projects/a1/files?lead=lead-9&file=f-1', baseHandler((call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [
          agent('a1', '试跑甲'),
          agent('a2', '试跑乙'),
        ],
      };
    }
    return undefined;
  }));

  await waitFor(() => expect(window.location.hash).toBe('#/v1/agents/a1/files?lead=lead-9&file=f-1'));
  await screen.findByRole('heading', { level: 1, name: '试跑甲' });

  // Verify streamlined 5 agent tabs without redundant "项目" prefix.
  const tabNav = screen.getByRole('navigation', { name: '智能体工作区导航' });
  expect(within(tabNav).getAllByRole('link').map((l) => l.textContent?.trim())).toEqual([
    '对话',
    '工作线',
    '文件与产物',
    '记忆',
    '设置',
  ]);

  // 1-click smart switch preserves active sub-tab and drops stale lead/file params.
  const agentNav = screen.getByRole('navigation', { name: '智能体' });
  const second = within(agentNav).getByRole('link', { name: /试跑乙/ });
  expect(second).toHaveAttribute('href', '#/v1/agents/a2/files');

  await user.click(second);
  await waitFor(() => expect(window.location.hash).toBe('#/v1/agents/a2/files'));
  expect(await screen.findByRole('heading', { level: 1, name: '试跑乙' })).toBeInTheDocument();
});

test('agent workspace distinguishes direct personal agents from orchestrated multi-lead team agents', async () => {
  const { user } = open('#/v1/agents/direct-1/files', baseHandler((call) => {
    if (call.path === '/api/projects') {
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
