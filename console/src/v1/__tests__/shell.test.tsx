// Guards Console v1 shell isolation and IA v2.1 navigation contracts:
// - Entering `#/v1/*` sets `:root[data-ui="v1"]` and strips classic `data-skin`, while returning to `#/`
//   completely clears `data-ui` and restores the classic skin.
// - Global Command renders strictly 5 links with real badges; Projects lists all active projects without
//   nested task-list duplication.
// - 1-click smart project switch preserves the active project sub-tab (`chat|work|files|wiki|settings`)
//   and strips stale `?lead=`/`?file=` query params; from global views it lands on `chat`.
// - Three-state theme toggle updates `data-theme`, `<meta name="color-scheme">`, and localStorage.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open, type Handler } from '@/test/harness';

const project = (id: string, name: string, more: object = {}) => ({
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

test('v1 sidebar renders strictly 5 Global Command links with live badges and all active projects without nested tasks', async () => {
  open('#/v1/dispatch', baseHandler((call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [
          project('p1', '核心平台', { moving: 2, waiting: 1 }),
          project('p2', '量化研究', { moving: 0, waiting: 0 }),
          project('p3', '运维值守', { moving: 1, waiting: 0 }),
        ],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [
          { id: 't1', project_id: 'p1', title: '不应该出现在左栏的任务', state: 'running', summary: { dot: 'running', text: '', counts: {}, leaf: true } },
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

  // Compute badge reflects rejected account; System badge reflects doctor warning.
  expect(within(globalNav).getByTitle('1 项算力异常')).toHaveTextContent('1');
  expect(within(globalNav).getByTitle('1 项系统检查告警')).toHaveTextContent('1');

  const projectNav = screen.getByRole('navigation', { name: '项目' });
  const projectLinks = within(projectNav).getAllByRole('link');
  expect(projectLinks).toHaveLength(3);
  expect(projectLinks.map((a) => a.getAttribute('href'))).toEqual([
    '#/v1/projects/p1/chat',
    '#/v1/projects/p2/chat',
    '#/v1/projects/p3/chat',
  ]);
  // Zero nested task duplication in left sidebar.
  expect(within(projectNav).queryByText('不应该出现在左栏的任务')).toBeNull();
});

test('1-click smart project switch preserves active project sub-tab and clears stale lead/file params', async () => {
  const { user } = open('#/v1/projects/p1/files?lead=lead-9&file=f-1', baseHandler((call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [
          project('p1', '试跑甲'),
          project('p2', '试跑乙'),
        ],
      };
    }
    return undefined;
  }));

  await screen.findByRole('heading', { level: 1, name: '试跑甲' });
  const projectNav = screen.getByRole('navigation', { name: '项目' });
  const second = within(projectNav).getByRole('link', { name: /试跑乙/ });
  expect(second).toHaveAttribute('href', '#/v1/projects/p2/files');

  await user.click(second);
  await waitFor(() => expect(window.location.hash).toBe('#/v1/projects/p2/files'));
  expect(await screen.findByRole('heading', { level: 1, name: '试跑乙' })).toBeInTheDocument();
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
