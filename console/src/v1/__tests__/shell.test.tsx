// Guards Console v1 (`#/v1/*`) shell isolation, IA v2.1 navigation structure, full project list
// rendering without truncation, smart 1-click project switching, tri-state theme switching,
// native `<dialog>` confirmation focus safety, and nonexistent project 404 handling.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { IDLE_STATE, open, type Handler } from '@/test/harness';
import { V1ConfirmDialog } from '@/v1/primitives';

const makeProject = (id: string, name: string, more: object = {}) => ({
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

const side = (): HTMLElement => document.getElementById('v1-side')!;

test('v1 shell isolates data-ui="v1" and data-theme on mount and cleanly restores classic / on unmount', async () => {
  expect(document.documentElement.hasAttribute('data-ui')).toBe(false);

  const { user } = open('#/v1/dispatch');
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  expect(document.documentElement).toHaveAttribute('data-ui', 'v1');
  expect(document.documentElement).toHaveAttribute('data-theme', 'system');

  // Return to classic `/` via the sidebar footer button: data-ui and transient system data-theme are cleaned up.
  await user.click(within(side()).getByRole('link', { name: '切回经典版' }));
  await screen.findByRole('heading', { level: 1, name: '总览' });
  expect(window.location.hash).toBe('#/');
  expect(document.documentElement.hasAttribute('data-ui')).toBe(false);
  expect(document.documentElement.hasAttribute('data-theme')).toBe(false);

  // Classic sidebar footer offers the restrained entry back to `#/v1/dispatch`.
  await user.click(screen.getByRole('link', { name: /体验新版/ }));
  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  expect(window.location.hash).toBe('#/v1/dispatch');
  expect(document.documentElement).toHaveAttribute('data-ui', 'v1');
});

test('global command strictly renders 5 cross-system entries with live badges and renders all >10 active projects with zero truncation', async () => {
  const activeList = Array.from({ length: 14 }, (_, idx) => (
    makeProject(`p${idx + 1}`, `项目 ${idx + 1}`, {
      moving: idx === 0 ? 3 : 0,
      waiting: idx === 1 ? 2 : 0,
    })
  ));
  const archivedOne = makeProject('p-arch', '已归档项目', { archived_at: '2026-12-01T00:00:00Z' });

  const handler: Handler = (call) => {
    if (call.path === '/api/projects') return { projects: [...activeList, archivedOne] };
    if (call.path === '/api/overview') {
      return {
        counts: {
          moving: 4,
          waiting: 2,
          ready: 1,
          scheduled: 1,
          pending_joins: 1,
          pool_outdated_nodes: 1,
        },
        approvals: [],
        moving: [],
        recent: [],
        state: IDLE_STATE,
      };
    }
    if (call.path === '/api/messages/unassigned') {
      return { messages: [{ id: 'm1', direction: 'in', external_id: 'e1', text: '未归属', state: 'received' }] };
    }
    if (call.path === '/api/accounts') {
      return {
        accounts: [],
        logical_accounts: [
          {
            key: 'codex:main',
            slot_key: 'a1',
            fallback_slot_keys: [],
            member_login_ids: ['a1'],
            executor: 'codex',
            name: '主力 Codex',
            account_label: null,
            plan_label: null,
            route: null,
            identity_mixed: false,
            has_central_account: true,
            covered_machines: [],
            covered_pools: [],
            standing: 'needs_relogin',
            can_route: true,
            needs_relogin: true,
            resting: false,
            rest_until: null,
            primary_quota_window: null,
            usage: [],
            telemetry: null,
            refresh_login_id: 'a1',
          },
        ],
        executors: ['codex'],
        permission_modes: {},
        tier_forms: {},
        credential_executors: [],
      };
    }
    if (call.path === '/api/doctor') {
      return { checks: [{ id: 'c1', level: 'warn', title: '提醒', text: '待检查', fix: null }] };
    }
    return undefined;
  };

  open('#/v1/dispatch', handler);
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  // Upper section: strictly 5 global entries.
  const globalNav = within(side()).getByRole('navigation', { name: '全局指挥' });
  const globalLinks = within(globalNav).getAllByRole('link');
  expect(globalLinks).toHaveLength(5);
  expect(globalLinks.map((link) => link.getAttribute('href'))).toEqual([
    '#/v1/dispatch',
    '#/v1/inbox',
    '#/v1/wiki',
    '#/v1/compute',
    '#/v1/system',
  ]);

  // Real live badges: running=4, inbox=waiting(2)+ready(1)+unassigned(1)=4, compute=relogin(1)+pendingJoins(1)+outdated(1)=3, system=doctorWarn(1)=1.
  expect(await within(globalNav).findByLabelText('4 项运行中')).toHaveTextContent('4');
  expect(await within(globalNav).findByLabelText('4 项待处理')).toHaveTextContent('4');
  expect(await within(globalNav).findByLabelText('3 项算力与账号提醒')).toHaveTextContent('3');
  expect(await within(globalNav).findByLabelText('1 项系统与升级提醒')).toHaveTextContent('1');

  // Lower section: all 14 active projects rendered (zero MAX_PULSE_PROJECTS truncation); archived hidden.
  const projectNav = within(side()).getByRole('navigation', { name: '项目' });
  const projectLinks = within(projectNav).getAllByRole('link');
  expect(projectLinks).toHaveLength(14);
  expect(projectLinks[0]).toHaveTextContent('项目 1');
  expect(projectLinks[13]).toHaveTextContent('项目 14');
  expect(within(projectNav).queryByText('已归档项目')).toBeNull();
  expect(within(projectNav).getByText('另有 1 个已归档项目')).toBeInTheDocument();
});

test('smart 1-click project switching preserves current project sub-tab while clearing lead query, and defaults to chat from global views', async () => {
  const handler: Handler = (call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [
          makeProject('p1', '核心平台', { moving: 1 }),
          makeProject('p2', '量化研究', { waiting: 1 }),
        ],
      };
    }
    if (call.path === '/api/projects/p1/files' || call.path === '/api/projects/p2/files') {
      return { files: [] };
    }
    if (call.path === '/api/wiki') {
      return { vaults: [], projects: [] };
    }
    return undefined;
  };

  const { user } = open('#/v1/projects/p1/files?lead=l1', handler);

  // Project workspace header renders project name and strictly 5 project tabs with Files active.
  expect(await screen.findByRole('heading', { level: 1, name: '核心平台' })).toBeInTheDocument();
  const tabNav = screen.getByRole('navigation', { name: '项目工作区标签' });
  const tabs = within(tabNav).getAllByRole('link');
  expect(tabs.map((tab) => [tab.textContent, tab.getAttribute('href'), tab.getAttribute('aria-current')])).toEqual([
    ['对话', '#/v1/projects/p1/chat', null],
    ['工作线', '#/v1/projects/p1/work', null],
    ['文件与产物', '#/v1/projects/p1/files', 'page'],
    ['记忆房间', '#/v1/projects/p1/wiki', null],
    ['项目设置', '#/v1/projects/p1/settings', null],
  ]);

  // Clicking p2 while on p1/files?lead=l1 lands on p2/files and clears `?lead=l1`.
  const projectNav = within(side()).getByRole('navigation', { name: '项目' });
  await user.click(within(projectNav).getByRole('link', { name: /量化研究/ }));
  expect(await screen.findByRole('heading', { level: 1, name: '量化研究' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/v1/projects/p2/files');

  // Verify project Memory Room passes projectId to V1WikiPage.
  await user.click(within(screen.getByRole('navigation', { name: '项目工作区标签' })).getByRole('link', { name: '记忆房间' }));
  expect(await screen.findByRole('heading', { level: 2, name: '量化研究 · 记忆房间' })).toBeInTheDocument();

  // Navigate to a global page, then click p2 -> lands directly on p2/chat.
  const globalNav = within(side()).getByRole('navigation', { name: '全局指挥' });
  await user.click(within(globalNav).getByRole('link', { name: /派发态势/ }));
  await screen.findByRole('heading', { level: 1, name: '派发态势' });
  expect(window.location.hash).toBe('#/v1/dispatch');

  await user.click(within(projectNav).getByRole('link', { name: /量化研究/ }));
  expect(await screen.findByRole('heading', { level: 1, name: '量化研究' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/v1/projects/p2/chat');
});

test('tri-state theme switcher updates data-theme and persists choice, and native <dialog> write-gate places initial focus on Cancel', async () => {
  const { user, unmount } = open('#/v1/dispatch');
  await screen.findByRole('heading', { level: 1, name: '派发态势' });

  const themeGroup = within(side()).getByRole('radiogroup', { name: '深浅色' });
  expect(within(themeGroup).getByRole('radio', { name: '跟随系统' })).toBeChecked();
  expect(document.documentElement).toHaveAttribute('data-theme', 'system');

  await user.click(within(themeGroup).getByRole('radio', { name: '深色' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  expect(localStorage.getItem('tycho.theme')).toBe('dark');

  await user.click(within(themeGroup).getByRole('radio', { name: '浅色' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'light');
  expect(localStorage.getItem('tycho.theme')).toBe('light');

  await user.click(within(themeGroup).getByRole('radio', { name: '跟随系统' }));
  expect(document.documentElement).toHaveAttribute('data-theme', 'system');
  expect(localStorage.getItem('tycho.theme')).toBeNull();

  // Unmount V1Shell to verify cleanup before standalone primitive test.
  unmount();
  expect(document.documentElement.hasAttribute('data-ui')).toBe(false);

  // Standalone native `<dialog>` write-gate check: initial focus lands on the safe Cancel button,
  // with no redundant role="dialog" / aria-modal attributes.
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const dialogUser = userEvent.setup();

  render(
    <I18nProvider initialLocale="zh-CN">
      <V1ConfirmDialog
        open
        title="确认执行高后果操作"
        description="此操作将锁定当前轮次并不可撤销。"
        confirmLabel="确认执行"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </I18nProvider>,
  );

  const dialog = document.querySelector('dialog[data-slot="v1-confirm-dialog"]') as HTMLDialogElement;
  expect(dialog).not.toBeNull();
  expect(dialog.open).toBe(true);
  expect(dialog.getAttribute('role')).toBeNull();
  expect(dialog.getAttribute('aria-modal')).toBeNull();

  const cancelBtn = within(dialog).getByRole('button', { name: '取消' });
  const confirmBtn = within(dialog).getByRole('button', { name: '确认执行' });
  await waitFor(() => expect(cancelBtn).toHaveFocus());

  await dialogUser.click(cancelBtn);
  expect(onCancel).toHaveBeenCalledTimes(1);

  await dialogUser.click(confirmBtn);
  expect(onConfirm).toHaveBeenCalledTimes(1);

  // Native cancel event (Esc) also routes through onCancel cleanly.
  fireEvent(dialog, new Event('cancel', { cancelable: true }));
  expect(onCancel).toHaveBeenCalledTimes(2);
});

test('nonexistent project shows a clear 404 state with a working link back to Dispatch', async () => {
  const { user } = open('#/v1/projects/nonexistent-project-id/chat', (call) => {
    if (call.path === '/api/projects') {
      return { projects: [makeProject('p1', '现有项目')] };
    }
    return undefined;
  });

  expect(await screen.findByRole('heading', { level: 1, name: '找不到该项目' })).toBeInTheDocument();
  expect(screen.queryByRole('navigation', { name: '项目工作区标签' })).toBeNull();

  const backLink = screen.getByRole('link', { name: '返回派发态势' });
  expect(backLink).toHaveAttribute('href', '#/v1/dispatch');
  await user.click(backLink);
  expect(await screen.findByRole('heading', { level: 1, name: '派发态势' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/v1/dispatch');
});
