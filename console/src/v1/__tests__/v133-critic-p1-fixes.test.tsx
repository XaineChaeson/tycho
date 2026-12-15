// Guards v1.3.3 independent visual critic P1 + touch-target fixes:
// - P1-1: Long multi-line router-stopped diagnostics in Agent Chat stack vertically on narrow viewports,
//   fold behind `<details>` with a 1-2 line summary by default, preserve transcript minimum height so
//   cross-agent receipts stay readable/expandable, and keep recovery controls touch-accessible.
// - P1-2: Selected main-agent and sub-lead capsules render pending count badges with inverted high-contrast
//   CTA tokens (`bg-[var(--cta-fg)] text-[var(--cta-bg)]`) instead of low-contrast waiting tint on indigo.
// - P2: Agent Settings -> Execution & Models global router/tier links expose >= 40px mobile/coarse-pointer
//   touch targets with generous spacing.
import { waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { PROJECT_MESSAGE_CHANNEL, projectMessageText } from '@shared/triggers.ts';
import { IDLE_STATE, open } from '@/test/harness';
import '../chat/index.tsx';

const NOW_ISO = '2026-12-10T10:00:00Z';
const LONG_ROUTER_ERROR = [
  '负责人起不来：执行器没有初始化就退出了（ob:561:25)',
  'at async node:internal/modules/esm/loader:647:26',
  'at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5) { code: \'ERR_INVALID_ARG_TYPE\' } Node.js v24.22.3）。',
  '常见的原因是它太老、不认负责人的启动参数，或者登录失效；按它的原话处理后，到“设置 › 负责人”点“重启负责人”。',
].join('\n');

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

test('P1-1: long router halted diagnostic folds behind <details>, stacks cleanly on narrow screens, and keeps transcript protected', async () => {
  const crossAgentRaw = projectMessageText(
    {
      delivery_id: 'del-p1-1',
      from_project_id: 'p-arch',
      from_project_name: '架构研究',
      from_lead_id: null,
      origin: 'internal',
      thread_id: 'th-p1-1',
      correlation_id: 'cor-p1-1',
      summary: '夜间调度与 slot_state 核验完成',
      verified_decision_id: null,
      read_only: false,
    },
    '已核对夜间调度窗口与 slot_state 读数，未发现额外冲突。',
    null,
  );

  const { user } = open('#/agents/p-duty/chat', (call) => {
    if (call.path === '/api/state') {
      return {
        ...IDLE_STATE,
        router: {
          ...IDLE_STATE.router,
          alive: false,
          error: LONG_ROUTER_ERROR,
          projects: [{ project_id: 'p-duty', lead_id: null, alive: false, error: LONG_ROUTER_ERROR }],
        },
      };
    }
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') {
      return {
        projects: [{
          id: 'p-duty',
          name: '发布值班',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 0,
          waiting: 1,
        }],
      };
    }
    if (call.path === '/api/projects/p-duty/leads') {
      return { leads: [], root: null };
    }
    if (call.path.startsWith('/api/projects/p-duty/conversation')) {
      return {
        project: { id: 'p-duty', name: '发布值班', archived_at: null },
        segment: 'seg-1',
        writable: true,
        segments: [{ id: 'seg-1', state: 'current', started_at: NOW_ISO, ended_at: null }],
        legacy: 0,
      };
    }
    if (call.path.startsWith('/api/messages?')) {
      return {
        messages: [{
          id: 'm-cross-1',
          direction: 'in',
          channel: PROJECT_MESSAGE_CHANNEL,
          external_id: 'pm-cross-1',
          text: crossAgentRaw,
          state: 'processed',
          project_id: 'p-duty',
          segment_id: 'seg-1',
          created_at: NOW_ISO,
        }],
        changes: {},
      };
    }
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path === '/api/approvals') return { approvals: [] };
    if (call.path.startsWith('/api/projects/p-duty/file-catalog')) return { items: [], next_cursor: null };
    if (call.path === '/api/projects/p-duty/files') return { files: [] };
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  const haltedCard = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-chat-router-stopped"]');
    expect(el).not.toBeNull();
    return el!;
  });

  // 1. Narrow layout stacks diagnostic and recovery actions vertically (`flex-col sm:flex-row`).
  const alertBox = within(haltedCard).getByRole('alert');
  expect(alertBox.className).toContain('flex-col');
  expect(alertBox.className).toContain('sm:flex-row');

  // 2. Long multi-line diagnostic folds behind closed `<details>` by default and reveals full trace on demand.
  const details = haltedCard.querySelector<HTMLDetailsElement>('[data-slot="v1-chat-router-error-details"]');
  expect(details).not.toBeNull();
  expect(details!.open).toBe(false);
  const summary = details!.querySelector('summary')!;
  expect(summary).toHaveTextContent('智能体驱动已停摆');
  expect(summary).toHaveTextContent('查看详情');
  await user.click(summary);
  expect(details!.open).toBe(true);
  expect(details!).toHaveTextContent('ERR_INVALID_ARG_TYPE');

  // 3. Recovery actions expose >= 40px touch target hooks.
  const restartBtn = within(haltedCard).getByRole('button', { name: '重启驱动' });
  const settingsLink = within(haltedCard).getByRole('link', { name: '检查设置' });
  expect(restartBtn.className).toContain('min-h-[40px]');
  expect(settingsLink.className).toContain('min-h-[40px]');

  // 4. Transcript wrapper guarantees minimum height so chat scroller cannot collapse to 0px.
  const transcriptWrapper = document.querySelector<HTMLElement>('[data-slot="v1-chat-transcript-frame"]');
  expect(transcriptWrapper).not.toBeNull();
  expect(transcriptWrapper!.className).toContain('min-h-[min(220px,45dvh)]');

  // 5. Cross-agent receipt in transcript can be read, expanded, and collapsed.
  const receipt = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-chat-cross-agent"]');
    expect(el).not.toBeNull();
    return el!;
  });
  await user.click(within(receipt).getByText('展开正文'));
  expect(receipt).toHaveTextContent('未发现额外冲突');
  await user.click(within(receipt).getByText('收起正文'));
});

test('P1-2: selected main-agent and sub-lead capsule pending badges switch to high-contrast inverted CTA tokens', async () => {
  const { user } = open('#/agents/p-team/chat', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') {
      return {
        projects: [{
          id: 'p-team',
          name: '发布值班',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 0,
          waiting: 3,
        }],
      };
    }
    if (call.path === '/api/projects/p-team/leads') {
      return {
        leads: [{
          id: 'lead-ops',
          project_id: 'p-team',
          name: '发布总控分管',
          charter: '守护发布窗口',
          state: 'active',
          placement_mode: 'host',
          placement_machines: [],
          offline_policy: 'queue',
          dormant_after_days: null,
          pinned: true,
          wiki_prefixes: [],
          default_pool_id: null,
          router_account: null,
          router_tier: null,
          pending_messages: 1,
          running_tasks: 0,
          queued_tasks: 0,
          waiting_tasks: 1,
          ready_tasks: 0,
          held_tasks: 0,
          busy: false,
          error: null,
          offline_reason: null,
          paused_at: null,
        }],
        root: {
          active_tasks: 0,
          running_tasks: 0,
          queued_tasks: 0,
          ready_tasks: 0,
          waiting_tasks: 2,
          running_titles: [],
          open_decisions: 2,
          pending_messages: 0,
          busy: null,
          busy_since: null,
          effective_grants: [],
        },
      };
    }
    if (call.path.startsWith('/api/projects/p-team/conversation')) {
      return {
        project: { id: 'p-team', name: '发布值班', archived_at: null },
        segment: 'seg-1',
        writable: true,
        segments: [{ id: 'seg-1', state: 'current', started_at: NOW_ISO, ended_at: null }],
        legacy: 0,
      };
    }
    if (call.path.startsWith('/api/messages?')) return { messages: [], changes: {} };
    if (call.path === '/api/tasks?top=1') return { tasks: [], children: [] };
    if (call.path.startsWith('/api/approvals?') || call.path === '/api/overview') {
      return { has_more: false, next_cursor: null, counts: { waiting: 3 },
        approvals: [
          { id: 'ap-root-1', project_id: 'p-team', lead_id: null, task_id: 't-1', task_title: '窗口确认 1', task_state: 'waiting_person', state: 'open', mode: 'owner_only', questions: [] },
          { id: 'ap-root-2', project_id: 'p-team', lead_id: null, task_id: 't-2', task_title: '窗口确认 2', task_state: 'waiting_person', state: 'open', mode: 'owner_only', questions: [] },
          { id: 'ap-lead-1', project_id: 'p-team', lead_id: 'lead-ops', task_id: 't-3', task_title: '分管确认 1', task_state: 'waiting_person', state: 'open', mode: 'owner_only', questions: [] },
        ],
      };
    }
    if (call.path.startsWith('/api/projects/p-team/file-catalog')) return { items: [], next_cursor: null };
    if (call.path === '/api/projects/p-team/files') return { files: [] };
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  const bar = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-lead-capsule-bar"]');
    expect(el).not.toBeNull();
    return el!;
  });

  const mainTab = within(bar).getByRole('tab', { name: /主智能体/ });
  const leadTab = within(bar).getByRole('tab', { name: /发布总控分管/ });
  await waitFor(() => expect(mainTab.querySelector('[data-slot="v1-lead-pending-badge"]')).toHaveTextContent('2'));
  const mainBadge = mainTab.querySelector<HTMLElement>('[data-slot="v1-lead-pending-badge"]')!;
  const leadBadge = leadTab.querySelector<HTMLElement>('[data-slot="v1-lead-pending-badge"]')!;
  expect(mainBadge).toHaveTextContent('2');
  expect(leadBadge).toHaveTextContent('2');

  // Selected main-agent capsule uses high-contrast inverted CTA badge; unselected sub-lead uses waiting pill.
  expect(mainTab).toHaveAttribute('aria-selected', 'true');
  expect(mainBadge.className).toContain('bg-[var(--cta-fg)]');
  expect(mainBadge.className).toContain('text-[var(--cta-bg)]');
  expect(mainBadge.className).not.toContain('bg-[var(--state-waiting-soft)]');
  expect(leadBadge.className).toContain('bg-[var(--state-waiting-soft)]');

  // Switching selection to the sub-lead flips the inverted high-contrast badge to the sub-lead capsule.
  await user.click(leadTab);
  await waitFor(() => expect(leadTab).toHaveAttribute('aria-selected', 'true'));
  expect(leadBadge.className).toContain('bg-[var(--cta-fg)]');
  expect(leadBadge.className).toContain('text-[var(--cta-bg)]');
  expect(leadBadge.className).not.toContain('bg-[var(--state-waiting-soft)]');
  expect(mainBadge.className).toContain('bg-[var(--state-waiting-soft)]');
});

test('P2: Agent Settings Execution & Models global jump links expose >= 40px mobile/coarse-pointer touch height', async () => {
  open('#/agents/a-rt/settings?section=runtime', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') {
      return {
        projects: [{
          id: 'a-rt',
          name: '发布值班',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          router: { account: null, tier: null },
          effective_runtime: {
            account_id: null,
            account_name: null,
            executor: 'codex',
            tier: 'standard',
            source: 'global',
            cwd_mode: 'empty',
            cwd_path: null,
            cwd_fallback_reason: 'no_sources',
            tool_count: 14,
          },
          moving: 0,
          waiting: 0,
        }],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], dispatch_slots: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/projects/a-rt/leads') return { leads: [], root: null };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  const routerCard = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-slot="v1-agent-router-config"]');
    expect(el).not.toBeNull();
    return el!;
  });

  const globalLinksWrap = routerCard.querySelector<HTMLElement>('[data-slot="v1-runtime-global-links"]');
  expect(globalLinksWrap).not.toBeNull();
  const links = within(globalLinksWrap!).getAllByRole('link');
  expect(links).toHaveLength(2);
  for (const link of links) {
    // A breakpoint override used to shrink these links on wide screens.
    const heights = [...link.classList].filter(token => /(^|:)min-h-/.test(token));
    expect(heights).toEqual(['min-h-[40px]']);
  }
});
