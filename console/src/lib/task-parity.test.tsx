// Cross-View Frontend Task Parity Suite (Wave 2):
// Feeds identical canonical Task snapshots into Sidebar/Overview/Rail/DispatchGraph/
// LeadPresenceStrip/ProjectTriggers to guarantee "One Fact -> Multi-View Synchronization".
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { taskLine, WORK_GROUPS, workGroup } from '@shared/labels.ts';
import { TASK_STATES, isTaskDelegatedReady, isTaskReadyForOwner, taskBucketOf, taskNeedsOwnerAttention } from '@shared/task-semantics.ts';
import { LeadPresenceStrip } from '@/components/lead-presence-strip';
import { ProjectDispatchGraph } from '@/components/project-dispatch-graph';
import { ProjectTriggers } from '@/components/project-triggers';
import { ProjectWorkspaceRail } from '@/components/project-workspace-rail';
import { I18nProvider } from '@/lib/i18n';
import type { Project, ProjectLead, Task, TriggersPage } from '@/lib/types';
import { open } from '@/test/harness';

const NOW = Date.now();
const isoOffset = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();

const PROJECT: Project = {
  id: 'p-parity',
  name: 'Alpha Platform',
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  router: { account: 'gemini', tier: 'decide' },
  moving: 2,
  waiting: 1,
};

function makeTask(overrides: Partial<Task> & { id: string; title: string; state: string }): Task {
  return {
    project_id: PROJECT.id,
    parent_id: null,
    source: null,
    source_state: null,
    source_label: null,
    created_at: isoOffset(-30),
    updated_at: isoOffset(-2),
    summary: { dot: overrides.state, text: '', counts: {}, leaf: true },
    ...overrides,
  };
}

describe('Wave 2 Cross-View Task Semantics Parity', () => {
  test('exhaustive 11-state taskBucketOf, workGroup, and owner-attention invariants', () => {
    for (const state of TASK_STATES) {
      expect(taskBucketOf({ state })).toBeTruthy();
      expect(Object.values(WORK_GROUPS)).toContain(workGroup({ state }));
    }

    const delegatedReady = makeTask({
      id: 't-delegated',
      title: '分管自动验收中的任务',
      state: 'ready',
      attention_owner: 'lead',
      acceptance_handoff: 'router_processing',
      summary: { dot: 'running', text: '', counts: { router_ready: 1 }, leaf: true },
    });
    expect(isTaskDelegatedReady(delegatedReady)).toBe(true);
    expect(isTaskReadyForOwner(delegatedReady)).toBe(false);
    expect(taskNeedsOwnerAttention(delegatedReady)).toBe(false);
    expect(workGroup(delegatedReady)).toBe(WORK_GROUPS.moving);

    const waitingTimer = makeTask({
      id: 't-timer',
      title: '盘后切换定时任务',
      state: 'waiting_timer',
      wake_at: isoOffset(90),
      reason: '等待盘后窗口',
    });
    expect(taskBucketOf(waitingTimer)).toBe('scheduled');
    expect(taskNeedsOwnerAttention(waitingTimer)).toBe(false);
    expect(taskLine(waitingTimer)).toContain('等待盘后窗口');
  });

  test('ProjectWorkspaceRail keeps delegated ready in 进行中 (not 待你处理) and labels waiting_timer / needs_verification accurately', async () => {
    const delegated = makeTask({
      id: 't-del',
      title: '自动验收交付物',
      state: 'ready',
      attention_owner: 'router',
      acceptance_handoff: 'router_processing',
      summary: { dot: 'running', text: '', counts: { router_ready: 1 }, leaf: true },
    });
    const scheduled = makeTask({
      id: 't-sched',
      title: '预约唤醒任务',
      state: 'waiting_timer',
      wake_at: isoOffset(120),
      reason: '等待维护窗口',
    });
    const verifying = makeTask({
      id: 't-verify',
      title: '失联核实任务',
      state: 'needs_verification',
    });
    const ownerReady = makeTask({
      id: 't-owner-ready',
      title: '需要你验收的任务',
      state: 'ready',
      attention_owner: 'owner',
      acceptance_handoff: 'owner',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['tasks'], { tasks: [delegated, scheduled, verifying, ownerReady], children: [] });
    qc.setQueryData(['project-files', PROJECT.id], { files: [] });
    qc.setQueryData(['knowledge'], { entries: [] });

    render(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <MemoryRouter>
            <ProjectWorkspaceRail
              projectId={PROJECT.id}
              activeTab="threads"
              onTabChange={() => undefined}
              onSelectThread={() => undefined}
            />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );

    const waitingSection = screen.getByRole('region', { name: '待你处理' });
    expect(within(waitingSection).getByText('需要你验收的任务')).toBeInTheDocument();
    expect(within(waitingSection).queryByText('自动验收交付物')).toBeNull();

    const runningSection = screen.getByRole('region', { name: '进行中' });
    expect(within(runningSection).getByText('自动验收交付物')).toBeInTheDocument();
    expect(within(runningSection).getByText('预约唤醒任务')).toBeInTheDocument();
    expect(within(runningSection).getByText('已预约')).toBeInTheDocument();
    expect(within(runningSection).getByText('失联核实任务')).toBeInTheDocument();
    expect(within(runningSection).getByText('失联核实')).toBeInTheDocument();
  });

  test('ProjectDispatchGraph renders 5th 预约 legend and does NOT mark Lead/Router running for waiting_timer-only branches', () => {
    const lead: ProjectLead = {
      id: 'lead-1',
      created_at: isoOffset(-60),
      updated_at: isoOffset(-5),
      project_id: PROJECT.id,
      name: '线上数据服务与任务',
      charter: '数据流水线',
      state: 'active',
      pinned: false,
      dormant_after_days: null,
      effective_dormant_days: 14,
      placement_mode: 'host',
      placement_machines: [],
      offline_policy: 'queue',
      local_access: 'readonly',
      default_source_id: null,
      default_machine_id: null,
      router_account: null,
      router_tier: null,
      grants_override: null,
      knowledge_prefixes: [],
      sort_order: 0,
      last_active_at: isoOffset(-5),
      dormant_at: null,
      retired_at: null,
      retire_reason: null,
      active_tasks: 0,
      scheduled_tasks: 1,
      open_decisions: 0,
      pending_messages: 0,
      host_machine_uid: null,
    };
    const timerTask = makeTask({
      id: 't-timer-only',
      title: '切换生产定时任务',
      state: 'waiting_timer',
      lead_id: lead.id,
      lead_name: lead.name,
      wake_at: isoOffset(180),
      reason: '等待盘后窗口',
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <MemoryRouter>
            <ProjectDispatchGraph
              mode="hud"
              project={PROJECT}
              works={[timerTask]}
              children={[]}
              leads={[lead]}
              onSelectTask={() => undefined}
            />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );

    // 5th legend item "预约" exists.
    expect(screen.getAllByText('预约').length).toBeGreaterThan(0);
    // Parent Lead and Router must NOT display "分管推进中" / "调度中" when only waiting_timer exists.
    expect(screen.queryByText('分管推进中')).toBeNull();
    expect(screen.queryByText('调度中')).toBeNull();
  });

  test('LeadPresenceStrip surfaces heldTasks as attention and scheduledTasks without misleading running count', () => {
    const leads: ProjectLead[] = [
      {
        id: 'lead-held',
        created_at: isoOffset(-60),
        updated_at: isoOffset(-5),
        project_id: PROJECT.id,
        name: '停住分管',
        charter: '',
        state: 'active',
        pinned: false,
        dormant_after_days: null,
        effective_dormant_days: 14,
        placement_mode: 'host',
        placement_machines: [],
        offline_policy: 'queue',
        local_access: 'readonly',
        default_source_id: null,
        default_machine_id: null,
        router_account: null,
        router_tier: null,
        grants_override: null,
        knowledge_prefixes: [],
        sort_order: 0,
        last_active_at: isoOffset(-5),
        dormant_at: null,
        retired_at: null,
        retire_reason: null,
        active_tasks: 0,
        running_tasks: 0,
        queued_tasks: 0,
        scheduled_tasks: 0,
        held_tasks: 1,
        ready_tasks: 0,
        waiting_tasks: 0,
        open_decisions: 0,
        pending_messages: 0,
        host_machine_uid: null,
      },
      {
        id: 'lead-sched',
        created_at: isoOffset(-60),
        updated_at: isoOffset(-5),
        project_id: PROJECT.id,
        name: '预约分管',
        charter: '',
        state: 'active',
        pinned: false,
        dormant_after_days: null,
        effective_dormant_days: 14,
        placement_mode: 'host',
        placement_machines: [],
        offline_policy: 'queue',
        local_access: 'readonly',
        default_source_id: null,
        default_machine_id: null,
        router_account: null,
        router_tier: null,
        grants_override: null,
        knowledge_prefixes: [],
        sort_order: 1,
        last_active_at: isoOffset(-5),
        dormant_at: null,
        retired_at: null,
        retire_reason: null,
        active_tasks: 0,
        running_tasks: 0,
        queued_tasks: 0,
        scheduled_tasks: 2,
        held_tasks: 0,
        ready_tasks: 0,
        waiting_tasks: 0,
        open_decisions: 0,
        pending_messages: 0,
        host_machine_uid: null,
      },
    ];

    render(
      <I18nProvider>
        <MemoryRouter>
          <LeadPresenceStrip
            leads={leads}
            activeLeadId={null}
            rootOpenDecisions={0}
            onSelect={() => undefined}
          />
        </MemoryRouter>
      </I18nProvider>,
    );

    const heldTab = screen.getByRole('tab', { name: /停住分管/ });
    expect(heldTab).toHaveAttribute('data-presence', 'attention');
    expect(within(heldTab).getByText('1 已停住')).toBeInTheDocument();

    const schedTab = screen.getByRole('tab', { name: /预约分管/ });
    expect(within(schedTab).getByText('2 已预约')).toBeInTheDocument();
    expect(within(schedTab).queryByText(/在跑/)).toBeNull();
  });

  test('ProjectTriggers renders waiting_timer scheduled_tasks section with wake-now control', () => {
    const triggersPage: TriggersPage = {
      triggers: [],
      leads: [],
      scheduled_tasks: [
        {
          id: 't-wake-1',
          title: '盘后切换任务',
          lead_id: 'lead-1',
          lead_name: '线上数据服务与任务',
          wake_at: isoOffset(60),
          reason: '等待盘后窗口',
          paused: false,
        },
      ],
      recent: [],
      zone: 'Asia/Shanghai',
      min_interval_ms: 60_000,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['page', 'triggers', PROJECT.id], triggersPage);
    qc.setQueryData(['tasks'], { tasks: [], children: [] });

    render(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <MemoryRouter>
            <ProjectTriggers projectId={PROJECT.id} projectName={PROJECT.name} />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );

    const section = screen.getByRole('region', { name: '预约唤醒中的任务' });
    expect(within(section).getByText('盘后切换任务')).toBeInTheDocument();
    expect(within(section).getByText(/等待盘后窗口/)).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: '立即唤醒' })).toBeInTheDocument();
  });

  test('Overview and Sidebar agree on zero owner attention for delegated ready tasks and surface scheduled tasks', async () => {
    const delegated = makeTask({
      id: 't-del-ov',
      title: '分管自动验收的任务',
      state: 'ready',
      attention_owner: 'lead',
      acceptance_handoff: 'router_processing',
      summary: { dot: 'running', text: '', counts: { router_ready: 1 }, leaf: true },
    });
    const scheduled = makeTask({
      id: 't-sched-ov',
      title: '盘后预约切换任务',
      state: 'waiting_timer',
      wake_at: isoOffset(60),
      reason: '等待盘后窗口',
    });

    const routes: Record<string, unknown> = {
      '/api/projects': { projects: [{ ...PROJECT, waiting: 0, moving: 1 }] },
      '/api/tasks?top=1': { tasks: [delegated, scheduled], children: [] },
      '/api/overview': {
        counts: { waiting: 0, moving: 1, ready: 0, scheduled: 1, ended_7d: 0, ended_total: 0 },
        approvals: [],
        moving: [delegated],
        scheduled: [scheduled],
        recent: [],
        held: [],
        state: {
          degraded: false,
          dispatch: { paused: false, canDispatch: true },
          router: { alive: true, busy: false },
          outbox: { pending: 0, given_up: 0 },
        },
      },
      '/api/messages/unassigned': { messages: [] },
      '/api/config-proposals?status=pending': { proposals: [] },
    };
    const app = open('#/', ({ path }) => routes[path]);

    // Overview renders scheduled section and shows "暂无需要你处理的事项", zero AcceptNow cards.
    expect(await screen.findByText('预约等待')).toBeInTheDocument();
    expect(screen.getByText('盘后预约切换任务')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '验收通过' })).toBeNull();
    // Sidebar "总览" link has NO unread badge count.
    const nav = screen.getByRole('navigation', { name: '视图' });
    const overviewLink = within(nav).getByRole('link', { name: /总览/ });
    expect(within(overviewLink).queryByText('1')).toBeNull();
    app.unmount();
    vi.restoreAllMocks();
  });
});
