import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ProjectDispatchGraph } from '@/components/project-dispatch-graph';
import type { Project, Task } from '@/lib/types';
import { open } from '@/test/harness';

const project: Project = {
  id: 'p1',
  name: 'TY-cluster-alert-fix',
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  router: { account: 'gemini', tier: 'decide' },
  moving: 1,
  waiting: 1,
};

const now = Date.now();
const isoAgo = (minutes: number): string => new Date(now - minutes * 60_000).toISOString();

const makeTask = (overrides: Partial<Task> & { id: string; title: string; state: string }): Task => ({
  project_id: 'p1',
  parent_id: null,
  source: null,
  source_state: null,
  source_label: null,
  created_at: isoAgo(15),
  updated_at: isoAgo(1),
  summary: { dot: overrides.state, text: '', counts: {}, leaf: true },
  ...overrides,
});

const sampleWorks: Task[] = [
  makeTask({
    id: 'w-upgrade',
    title: 'md-gateway TickType=7 升级',
    state: 'running',
    created_at: isoAgo(12),
    assignment: {
      role_id: 'r1',
      role_name: '协调者',
      tier: 'decide',
      tier_source: 'role',
      login_name: 'gemini',
      executor: 'gemini',
      machine_name: 'DP-DM',
      placed_by: 'order',
      is_live: true,
    },
  }),
  makeTask({
    id: 'w-old',
    title: '上周历史巡检任务',
    state: 'done',
    created_at: new Date(now - 72 * 3600_000).toISOString(),
    finished_at: new Date(now - 48 * 3600_000).toISOString(),
    updated_at: new Date(now - 48 * 3600_000).toISOString(),
  }),
];

const sampleChildren: Task[] = [
  makeTask({
    id: 'c-impl',
    parent_id: 'w-upgrade',
    title: 'merger.rs 兼容 ORDER_STATUS',
    state: 'running',
    created_at: isoAgo(6),
    assignment: {
      role_id: 'r2',
      role_name: '实施',
      tier: 'execute',
      tier_source: 'role',
      login_name: 'codex',
      executor: 'codex',
      machine_name: 'kr',
      placed_by: 'order',
      is_live: true,
    },
  }),
  makeTask({
    id: 'c-rev',
    parent_id: 'w-upgrade',
    title: '独立审阅：合并端兼容风险',
    state: 'ready',
    created_at: isoAgo(3),
    finished_at: isoAgo(1),
    assignment: {
      role_id: 'r3',
      role_name: '审阅',
      tier: 'decide',
      tier_source: 'role',
      login_name: 'gemini',
      executor: 'gemini',
      machine_name: 'kr',
      placed_by: 'spread',
      is_live: false,
    },
  }),
  makeTask({
    id: 'c-cluster',
    parent_id: 'w-upgrade',
    title: '集群 dev 17:30 盘后回归',
    state: 'held',
    created_at: isoAgo(2),
  }),
];

describe('ProjectDispatchGraph', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('renders HUD blueprint with telemetry codes, collapses >24h completed works, and routes clicks', async () => {
    const user = userEvent.setup();
    const onSelectTask = vi.fn();
    const onOpenConversation = vi.fn();

    render(
      <ProjectDispatchGraph
        project={project}
        works={sampleWorks}
        children={sampleChildren}
        mode="hud"
        onSelectTask={onSelectTask}
        onOpenConversation={onOpenConversation}
      />,
    );

    const region = screen.getByRole('region', { name: '派发关系图' });
    expect(within(region).getByText('SYS.00')).toBeInTheDocument();
    expect(within(region).getByText('WRK.01')).toBeInTheDocument();
    expect(within(region).getByText('SUB.011')).toBeInTheDocument();
    expect(within(region).getByText('REV.012')).toBeInTheDocument();
    expect(within(region).getByText('CLU.013')).toBeInTheDocument();
    expect(within(region).getByText('协调者 // gemini@DP-DM')).toBeInTheDocument();
    expect(within(region).queryByText('上周历史巡检任务')).toBeNull();

    // Expand completed works >24h old
    await user.click(within(region).getByRole('button', { name: '含已完成 (+1)' }));
    expect(within(region).getByText('上周历史巡检任务')).toBeInTheDocument();

    // Click child chip & router chip
    await user.click(within(region).getByRole('button', { name: /merger\.rs 兼容 ORDER_STATUS/ }));
    expect(onSelectTask).toHaveBeenCalledWith('c-impl');

    await user.click(within(region).getByRole('button', { name: /SYS\.00/ }));
    expect(onOpenConversation).toHaveBeenCalledTimes(1);
  });

  test('renders chronological Gantt lanes with dispatch order, wait/run segments, parent envelope bracket, and canvas tone toggle', async () => {
    const user = userEvent.setup();
    const onSelectTask = vi.fn();

    // Pass a newer work FIRST in the array to verify Gantt sorts siblings chronologically.
    const worksOutOfOrder: Task[] = [
      makeTask({
        id: 'w-later',
        title: '后启动的监控巡检',
        state: 'running',
        created_at: isoAgo(5),
        latest_run: {
          id: 'run-later',
          task_id: 'w-later',
          task_revision: 1,
          login_id: null,
          host: 'kr',
          session_ref: null,
          state: 'running',
          exit_kind: null,
          executor: 'codex',
          receipt: null,
          error: null,
          created_at: isoAgo(5),
          started_at: isoAgo(3),
          ended_at: null,
        },
      }),
      ...sampleWorks,
    ];

    render(
      <ProjectDispatchGraph
        project={project}
        works={worksOutOfOrder}
        children={sampleChildren}
        mode="trace"
        onSelectTask={onSelectTask}
      />,
    );

    const region = screen.getByRole('region', { name: '执行时间轴' });
    expect(within(region).getByText('执行时间轴')).toBeInTheDocument();
    expect(within(region).getByLabelText('执行时间轴')).toBeInTheDocument();
    expect(within(region).getByText('merger.rs 兼容 ORDER_STATUS')).toBeInTheDocument();
    expect(within(region).getByText('待介入')).toBeInTheDocument();

    // Verify chronological ordering: w-upgrade (12m ago) appears before w-later (5m ago),
    // and global sequence indices reflect exact dispatch order across all rows.
    const nodeButtons = Array.from(region.querySelectorAll<HTMLElement>('[data-dispatch-node]'));
    const nodeIds = nodeButtons.map((el) => el.getAttribute('data-dispatch-node'));
    expect(nodeIds).toEqual(['__router__', 'w-upgrade', 'c-impl', 'c-rev', 'c-cluster', 'w-later']);
    expect(nodeButtons.find((el) => el.getAttribute('data-dispatch-node') === 'w-upgrade')).toHaveAttribute('data-gantt-seq', '1');
    expect(nodeButtons.find((el) => el.getAttribute('data-dispatch-node') === 'c-impl')).toHaveAttribute('data-gantt-seq', '2');
    expect(nodeButtons.find((el) => el.getAttribute('data-dispatch-node') === 'w-later')).toHaveAttribute('data-gantt-seq', '3');
    expect(nodeButtons.find((el) => el.getAttribute('data-dispatch-node') === 'c-rev')).toHaveAttribute('data-gantt-seq', '4');
    expect(nodeButtons.find((el) => el.getAttribute('data-dispatch-node') === 'c-cluster')).toHaveAttribute('data-gantt-seq', '5');

    // Parent summary bracket and queued wait segment are rendered.
    expect(region.querySelector('[data-gantt-bracket="w-upgrade"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-wait="w-later"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-bar="w-later"]')).not.toBeNull();

    // Switch canvas tone from adaptive (default) to deep space
    await user.click(within(region).getByRole('button', { name: '切换为深色画布' }));
    expect(localStorage.getItem('tycho.dispatchGraphTone')).toBe('deep');
    expect(within(region).getByRole('button', { name: '切换为跟随系统主题画布' })).toBeInTheDocument();

    await user.click(within(region).getByRole('button', { name: /集群 dev 17:30 盘后回归/ }));
    expect(onSelectTask).toHaveBeenCalledWith('c-cluster');
  });

  test('Project Work tab defaults to 蓝图 with order 蓝图 → 泳道 → 列表 and switches cleanly', async () => {
    const app = open('#/projects/p1/work', (call) => {
      if (call.path === '/api/tasks?top=1') {
        return { tasks: [sampleWorks[0]], children: sampleChildren };
      }
      return undefined;
    });

    expect(await screen.findByText('md-gateway TickType=7 升级')).toBeInTheDocument();
    const switcher = screen.getByRole('tablist', { name: '工作视图' });
    const tabs = within(switcher).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['派发图', '时间轴', '列表']);

    // Default active tab is 蓝图 (HUD blueprint)
    expect(within(switcher).getByRole('tab', { name: '派发图' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: '派发关系图' })).toBeInTheDocument();

    // Switch to 泳道 (Gantt)
    await app.user.click(within(switcher).getByRole('tab', { name: '时间轴' }));
    expect(screen.getByRole('region', { name: '执行时间轴' })).toBeInTheDocument();
    expect(localStorage.getItem('tycho.projectWorkView')).toBe('trace');

    // Switch to 列表 (List)
    await app.user.click(within(switcher).getByRole('tab', { name: '列表' }));
    expect(screen.queryByRole('region', { name: '执行时间轴' })).toBeNull();
    expect(screen.getByRole('region', { name: '在推进' })).toBeInTheDocument();
    expect(localStorage.getItem('tycho.projectWorkView')).toBe('list');
  });

  test('Gantt renders multi-round run_spans, router milestones without raw ULID, real active duration, and time-range zoom', async () => {
    const user = userEvent.setup();
    const ulidProject: Project = {
      ...project,
      router: { account: '01M7YCRB7KSBECBCJXHM0Q6SZH', account_name: 'gemini-main', tier: 'decide' },
    };
    const multiRoundWorks: Task[] = [
      makeTask({
        id: 'w-multi',
        title: '多轮回归与修复',
        state: 'done',
        created_at: isoAgo(50),
        closed_at: isoAgo(10),
        updated_at: isoAgo(10),
        run_spans: [
          {
            id: 'r-1',
            created_at: isoAgo(50),
            started_at: isoAgo(48),
            ended_at: isoAgo(42),
            state: 'ended',
            exit_kind: 'completed',
            login_name: 'codex',
            host: 'kr',
          },
          {
            id: 'r-2',
            created_at: isoAgo(18),
            started_at: isoAgo(17),
            ended_at: isoAgo(10),
            state: 'ended',
            exit_kind: 'completed',
            login_name: 'codex',
            host: 'kr',
          },
        ],
      }),
      makeTask({
        id: 'w-older',
        title: '更早完成的构建',
        state: 'done',
        created_at: isoAgo(180),
        closed_at: isoAgo(170),
        updated_at: isoAgo(170),
        run_spans: [
          {
            id: 'r-old',
            created_at: isoAgo(180),
            started_at: isoAgo(180),
            ended_at: isoAgo(170),
            state: 'ended',
            exit_kind: 'completed',
            login_name: 'gemini',
            host: 'kr',
          },
        ],
      }),
    ];

    render(
      <ProjectDispatchGraph
        project={ulidProject}
        works={multiRoundWorks}
        children={[]}
        mode="trace"
        onSelectTask={() => {}}
      />,
    );

    const region = screen.getByRole('region', { name: '执行时间轴' });
    // Router shows human account_name, never raw ULID
    expect(within(region).getByText('负责人 · gemini-main')).toBeInTheDocument();
    expect(within(region).queryByText(/01M7YCRB7KSBECBCJXHM0Q6SZH/)).toBeNull();

    // Multi-round task displays lifecycle rail, 2 discrete run bars, wait segment, round count, and true active sum (6m + 7m = 13m)
    expect(region.querySelector('[data-gantt-lifecycle="w-multi"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-run="r-1"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-run="r-2"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-wait="w-multi"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-milestone="w-multi"]')).not.toBeNull();
    expect(within(region).getByText('2 轮')).toBeInTheDocument();
    expect(within(region).getByText('13m')).toBeInTheDocument();

    // Switching zoom to 近 1h marks 3h-old task cleanly as earlier than window instead of squashing recent tasks
    const zoomGroup = within(region).getByRole('group', { name: '时间范围' });
    await user.click(within(zoomGroup).getByRole('button', { name: '近 1h' }));
    expect(region.querySelector('[data-gantt-offwindow="w-older"]')).not.toBeNull();
    expect(region.querySelector('[data-gantt-run="r-1"]')).not.toBeNull();
  });

  test('inserts LEAD intermediate tier in HUD and Gantt swimlanes and routes lead/task clicks accurately', async () => {
    const user = userEvent.setup();
    const onSelectTask = vi.fn();
    const onSelectLead = vi.fn();
    const leads = [
      {
        id: 'lead-ops',
        created_at: isoAgo(100),
        updated_at: isoAgo(10),
        project_id: 'p-1',
        name: '集群平台与运维',
        charter: '集群运维保障',
        state: 'active' as const,
        pinned: false,
        dormant_after_days: null,
        effective_dormant_days: 14,
        placement_mode: 'machine' as const,
        placement_machines: ['win-box'],
        offline_policy: 'queue' as const,
        local_access: 'readonly' as const,
        default_source_id: null,
        default_machine_id: null,
        router_account: null,
        router_tier: null,
        grants_override: null,
        knowledge_prefixes: [],
        sort_order: 0,
        last_active_at: isoAgo(2),
        dormant_at: null,
        retired_at: null,
        retire_reason: null,
        active_tasks: 1,
        open_decisions: 0,
        pending_messages: 0,
        host_machine_uid: 'win-box',
      },
    ];
    const leadWorks: Task[] = [
      makeTask({ id: 'w-direct', title: '总控直派任务', state: 'running', created_at: isoAgo(20) }),
      makeTask({ id: 'w-ops', lead_id: 'lead-ops', lead_name: '集群平台与运维', title: '排查节点告警', state: 'running', created_at: isoAgo(15) }),
    ];

    const { rerender } = render(
      <ProjectDispatchGraph
        project={project}
        works={leadWorks}
        children={[]}
        leads={leads}
        mode="hud"
        onSelectTask={onSelectTask}
        onSelectLead={onSelectLead}
      />,
    );

    const hudRegion = screen.getByRole('region', { name: '派发关系图' });
    expect(within(hudRegion).getByText('LEAD.01')).toBeInTheDocument();
    expect(within(hudRegion).getByText('集群平台与运维')).toBeInTheDocument();
    expect(within(hudRegion).getByText('SYS · LEAD · WRK · SUB · REV · CLU')).toBeInTheDocument();

    await user.click(within(hudRegion).getByRole('button', { name: /LEAD\.01/ }));
    expect(onSelectLead).toHaveBeenCalledWith('lead-ops');

    await user.click(within(hudRegion).getByRole('button', { name: /排查节点告警/ }));
    expect(onSelectTask).toHaveBeenCalledWith('w-ops', 'lead-ops');

    // Gantt view also groups lead works under the LEAD.01 swimlane without giving LEAD a task sequence number.
    rerender(
      <ProjectDispatchGraph
        project={project}
        works={leadWorks}
        children={[]}
        leads={leads}
        mode="trace"
        onSelectTask={onSelectTask}
        onSelectLead={onSelectLead}
      />,
    );
    const traceRegion = screen.getByRole('region', { name: '执行时间轴' });
    const leadRow = traceRegion.querySelector('[data-dispatch-node="__lead:lead-ops"]')!;
    expect(leadRow).not.toBeNull();
    expect(leadRow.getAttribute('data-gantt-seq')).toBeNull();
    expect(traceRegion.querySelector('[data-dispatch-node="w-ops"]')?.getAttribute('data-gantt-seq')).not.toBeNull();
  });
});
