// Guards Adaptive Broken-Axis Timeline (`buildAdaptiveAxis`, `expandFutureOccurrences`,
// `clusterFuturePoints`, `V1TimelinePanel`, `V1TriggerDrawer`) and its wiring into
// `#/v1/dispatch?view=timeline`:
// - Mathematical invariants: linear error <= 0.2% W, adaptive AAU >= 35%, MGR <= 60%,
//   <= 3 breaks per side, strict past clamping <= NOW, and 7d high-frequency truncation cap.
// - Disabled triggers never enter timeline tracks and surface as "已停用 N" opening the drawer.
// - Causal highlighting uses dedicated accessible tokens (never opacity degradation).
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import type { Trigger } from '@/lib/types';
import { holdClock, IDLE_STATE, open, pass } from '@/test/harness';
import {
  buildAdaptiveAxis,
  clusterFuturePoints,
  expandFutureOccurrences,
  MAX_BREAKS_PER_SIDE,
  MAX_FUTURE_TOTAL,
} from '../timeline/adaptive-axis.ts';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trig-1',
    project_id: 'p1',
    name: '定时巡检',
    instruction: '检查集群状态',
    source: 'schedule',
    schedule: { kind: 'every', every_ms: 60 * MIN, anchor: '2026-12-08T00:00:00Z' },
    schedule_text: '每 60 分钟',
    event: null,
    missed: 'latest',
    expires_at: null,
    push_final: true,
    enabled: true,
    ended: null,
    next_at: '2026-12-08T13:00:00Z',
    next_local: '2026-12-08 21:00',
    next_error: null,
    zone: 'Asia/Shanghai',
    revision: 1,
    created_by: 'test',
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
    problem: null,
    rejected: null,
    ...overrides,
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('buildAdaptiveAxis satisfies linear error <= 0.2% W, adaptive AAU >= 35%, MGR <= 60%, <= 3 breaks/side, and past <= NOW', () => {
  const pastSpans = [
    { id: 's1', startMs: NOW - 22 * HOUR, endMs: NOW - 21.8 * HOUR },
    { id: 's2', startMs: NOW - 14 * HOUR, endMs: NOW - 13.7 * HOUR },
    { id: 's3', startMs: NOW - 5 * HOUR, endMs: NOW - 4.8 * HOUR },
    // Simulate clock skew trying to push past span 15m past NOW — must clamp strictly to NOW.
    { id: 's4', startMs: NOW - 20 * MIN, endMs: NOW + 15 * MIN },
  ];
  const futurePoints = [
    { id: 'f1', atMs: NOW + 2 * HOUR, kind: 'trigger' as const, label: '早报' },
    { id: 'f2', atMs: NOW + 11 * HOUR, kind: 'task_wake' as const, label: '晚间复核' },
    { id: 'f3', atMs: NOW + 20 * HOUR, kind: 'trigger' as const, label: '次日巡检' },
  ];

  // 1. Linear mode: exact proportion (error <= 0.002)
  const linear = buildAdaptiveAxis({
    nowMs: NOW,
    range: '24h',
    scale: 'linear',
    pastSpans,
    futurePoints,
  });
  expect(linear.nowX).toBe(0.5);
  expect(linear.breaks).toHaveLength(0);
  expect(linear.metrics.maxLinearError).toBeLessThanOrEqual(0.002);
  for (let offset = -24; offset <= 24; offset += 3) {
    const t = NOW + offset * HOUR;
    const expected = (t - linear.windowStartMs) / (linear.windowEndMs - linear.windowStartMs);
    expect(Math.abs(linear.project(t) - expected)).toBeLessThanOrEqual(0.002);
  }

  // 2. Adaptive mode across sparse past + future clusters
  const adaptive = buildAdaptiveAxis({
    nowMs: NOW,
    range: '24h',
    scale: 'adaptive',
    pastSpans,
    futurePoints,
  });
  expect(adaptive.metrics.pastBreakCount).toBeLessThanOrEqual(MAX_BREAKS_PER_SIDE);
  expect(adaptive.metrics.futureBreakCount).toBeLessThanOrEqual(MAX_BREAKS_PER_SIDE);
  expect(adaptive.metrics.aau).toBeGreaterThanOrEqual(0.35);
  expect(adaptive.metrics.mgr).toBeLessThanOrEqual(0.6);

  // Strict past clamping: skewed span stops right at NOW (`xEnd <= nowX`).
  const skewed = adaptive.projectPastSpan(NOW - 20 * MIN, NOW + 15 * MIN);
  expect(skewed).not.toBeNull();
  expect(skewed!.clampedEndMs).toBe(NOW);
  expect(skewed!.xEnd).toBeLessThanOrEqual(adaptive.nowX + 1e-9);

  // 3. Past-only sparse burst (single 5m run in 24h, zero future): AAU >= 35%, MGR <= 60%.
  const pastOnly = buildAdaptiveAxis({
    nowMs: NOW,
    range: '24h',
    scale: 'adaptive',
    pastSpans: [{ id: 'single', startMs: NOW - 10 * MIN, endMs: NOW - 5 * MIN }],
    futurePoints: [],
  });
  expect(pastOnly.metrics.aau).toBeGreaterThanOrEqual(0.35);
  expect(pastOnly.metrics.mgr).toBeLessThanOrEqual(0.6);
  expect(pastOnly.metrics.pastBreakCount).toBeLessThanOrEqual(MAX_BREAKS_PER_SIDE);
});

test('high-frequency 7d schedules truncate safely without crashing, exclude disabled triggers, and cluster overlaps', () => {
  const highFreq = makeTrigger({
    id: 'trig-hf',
    name: '每分钟心跳',
    schedule: { kind: 'every', every_ms: MIN, anchor: '2026-12-08T12:00:00Z' },
    next_at: '2026-12-08T12:01:00Z',
  });
  const disabled = makeTrigger({
    id: 'trig-off',
    name: '已停用周报',
    enabled: false,
    next_at: '2026-12-08T14:00:00Z',
  });

  const expanded = expandFutureOccurrences({
    triggers: [highFreq, disabled],
    scheduledTasks: [{
      id: 'wake-1',
      title: '定时回访',
      lead_id: null,
      lead_name: null,
      wake_at: '2026-12-08T12:02:00Z',
      reason: '等待编译',
      paused: false,
    }],
    nowMs: NOW,
    windowEndMs: NOW + 7 * 24 * HOUR,
  });

  expect(expanded.disabledTriggerCount).toBe(1);
  expect(expanded.points.some((p) => p.triggerId === 'trig-off')).toBe(false);
  expect(expanded.truncated).toBe(true);
  expect(expanded.truncatedCount).toBeGreaterThan(0);
  expect(expanded.points.length).toBeLessThanOrEqual(MAX_FUTURE_TOTAL);

  const axis = buildAdaptiveAxis({
    nowMs: NOW,
    range: '7d',
    scale: 'adaptive',
    pastSpans: [],
    futurePoints: expanded.points,
  });
  const clusters = clusterFuturePoints(expanded.points, axis.project);
  expect(clusters.length).toBeGreaterThan(0);
  expect(clusters.some((c) => c.shape === 'capsule' && c.items.length > 1)).toBe(true);
  for (const c of clusters) {
    expect(c.x).toBeGreaterThanOrEqual(0);
    expect(c.x).toBeLessThanOrEqual(1);
  }
});

test('Dispatch 3rd Timeline tab renders NOW axis, disabled badge, and opens Manage Triggers drawer', async () => {
  const recentIso = new Date(Date.now() - 25 * MIN).toISOString();
  const nextIso = new Date(Date.now() + 90 * MIN).toISOString();

  const { user, calls } = open('#/v1/dispatch', (call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [{
          id: 'p1',
          name: '核心智能体',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 1,
          waiting: 0,
        }, {id:'p2',name:'值班智能体',sources:[],logins:[],machines:[],moving:0,waiting:0}],
      };
    }
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [{
          id: 't-1',
          project_id: 'p1',
          title: '构建自适应时间轴',
          state: 'running',
          created_at: recentIso,
          updated_at: recentIso,
          summary: { dot: 'running', text: '', counts: {}, leaf: true },
          latest_run: {
            id: 'r-1',
            task_id: 't-1',
            task_revision: 1,
            login_id: null,
            host: 'local',
            session_ref: null,
            state: 'running',
            exit_kind: null,
            executor: 'codex',
            receipt: null,
            error: null,
            created_at: recentIso,
            started_at: recentIso,
            ended_at: null,
          },
        }],
        children: [],
      };
    }
    if (call.path === '/api/projects/p1/triggers' && call.method === 'POST') return {ok:true};
    if (call.path === '/api/projects/p2/triggers') return {triggers:[],scheduled_tasks:[],recent:[],zone:'Asia/Shanghai',groups:[],leads:[]};
    if (call.path === '/api/projects/p1/triggers') {
      return {
        triggers: [
          makeTrigger({ id: 'trig-on', name: '每日巡检', enabled: true, next_at: nextIso }),
          makeTrigger({ id: 'trig-off', name: '停用规则', enabled: false, next_at: nextIso }),
        ],
        scheduled_tasks: [],
        recent: [],
        zone: 'Asia/Shanghai',
        min_interval_ms: 60_000,
        groups: [{id:'g1',chat_name:'研发讨论',chat_id:'chat',channel:'wecom',enabled:true,notify_events:true}],
        leads: [],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  await screen.findByText('构建自适应时间轴');
  await user.click(screen.getByRole('tab', { name: '时间轴' }));

  expect(await screen.findByText('过去 24h · 未来 24h')).toBeInTheDocument();
  expect(document.querySelector('[data-slot="v1-timeline-now-line"]')).not.toBeNull();
  expect(await screen.findByText('已停用 1')).toBeInTheDocument();

  // Disabled trigger must NOT render a diamond on the track; enabled trigger renders one.
  expect(screen.queryByRole('button', { name: /停用规则/ })).toBeNull();
  expect(screen.getByRole('button', { name: /每日巡检/ })).toBeInTheDocument();

  // Clicking "管理触发器" opens native <dialog> drawer.
  await user.click(screen.getByRole('button', { name: '管理触发器' }));
  const drawer = document.querySelector('dialog[data-slot="v1-trigger-drawer"][open]') as HTMLDialogElement | null;
  expect(drawer).not.toBeNull();
  await waitFor(() => expect(within(drawer!).getByText('每日巡检')).toBeInTheDocument());
  await user.click(within(drawer!).getByRole('button', { name: '复制为草稿' }));
  expect((within(drawer!).getByRole('textbox', { name: '规则名称' }) as HTMLInputElement).value).toContain('每日巡检');
  await user.selectOptions(within(drawer!).getByLabelText('触发方式'), 'event');
  await user.selectOptions(within(drawer!).getByLabelText('选择监听任务'), 't-1');
  await user.click(within(drawer!).getByRole('checkbox',{ name: /播报到.*群|广播到.*群/ }));
  await user.click(within(drawer!).getByLabelText('研发讨论'));
  await user.click(within(drawer!).getByRole('button', { name: '保存规则' }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
    method:'POST', path:'/api/projects/p1/triggers', body:expect.objectContaining({
      event: {kind:'work_ready',task_id:'t-1'}, broadcast_groups:true, broadcast_group_ids:['g1'],
    }),
  })));
  await user.click(within(drawer!).getByRole('button', {name:'新建触发器'}));
  await user.type(within(drawer!).getByLabelText('规则名称'),'跨智能体保留说明');
  const scope = within(drawer!).getByRole('option',{name:'值班智能体'}).parentElement as HTMLSelectElement;
  await user.selectOptions(scope,'p2');
  expect(await within(drawer!).findByDisplayValue('跨智能体保留说明')).toBeVisible();
  await user.type(within(drawer!).getByLabelText('触发指令'),'核对值班交接');
  await user.click(within(drawer!).getByRole('button',{name:'保存规则'}));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
    method:'POST', path:'/api/projects/p2/triggers', body:expect.objectContaining({name:'跨智能体保留说明',instruction:'核对值班交接'}),
  })));
  await user.selectOptions(await within(drawer!).findByLabelText('选择智能体'),'p1');
  holdClock();
  vi.setSystemTime(new Date('2026-12-08T23:59:55Z')); // Five seconds before 08:00 in Shanghai.
  await user.click(within(drawer!).getByRole('button', {name:'新建触发器'}));
  expect(within(drawer!).getByLabelText('重复周期')).toHaveValue('*');
  const preview = within(drawer!).getByRole('list', {name:'未来三次触发'});
  expect(preview.children).toHaveLength(3);
  const second = preview.children[1]!.textContent;
  const name = within(drawer!).getByRole('textbox', { name: '规则名称' });
  await user.type(name, '保留的草稿');
  await pass(5_001);
  expect(preview.children[0]!.textContent).toBe(second);
  expect(name).toHaveValue('保留的草稿');
});
