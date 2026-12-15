// Guards Global Dispatch Command Center (`#/v1/dispatch`) Batch 1.5 contracts:
// - Compact <= 80px header architecture: Quota Slot Matrix starts COLLAPSED as a 32px single-row
//   summary ribbon and expands cleanly on click; Filter bar toggles on demand with Agent wording.
// - Right Inspector starts CLOSED until a task is explicitly selected (never slices 1440px by default),
//   consumes `GET /api/tasks/:id/dispatch-diagnostics`, hides bare 26-char ULIDs, and dismisses cleanly.
// - Trigger.dev non-jumping live refresh updates seen rows in place and buffers new arrivals into a pill.
// - Destructive/stateful quick actions go through native `<dialog>` confirmation with Cancel focused first.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { IDLE_STATE, open, shellStream } from '@/test/harness';

const ULID_TASK = '01M98V18XR91F17M8NTRYQVMK0';
const ULID_RUN = '01M98V1939Z2SFN8YBVDJV0785';
const ULID_LOGIN = '01M98LOGIN1111111111111111';

const agent = (id: string, name: string) => ({
  id,
  name,
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  moving: 1,
  waiting: 0,
});

function makeTask(id: string, title: string, state: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    project_id: 'p1',
    title,
    state,
    tier: 'standard',
    revision: 2,
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:05:00Z',
    summary: { dot: state, text: '', counts: {}, leaf: true },
    assignment: {
      tier: 'standard',
      login_name: '主力 Codex',
      executor: 'codex',
      machine_name: 'kr-gpu-01',
      placed_by: 'order',
      is_live: state === 'running',
    },
    ...extra,
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('quota matrix starts collapsed as a single-row ribbon, inspector starts closed, and live refresh never jumps rows', async () => {
  let tasks = [
    makeTask('t-1', '重构派发主界面', 'running'),
    makeTask('t-2', '核对文件分页接口', 'queued'),
  ];

  const { user, reads } = open('#/v1/dispatch?view=list', (call) => {
    if (call.path === '/api/projects') return { projects: [agent('p1', '控制台升级')] };
    if (call.path === '/api/tasks?top=1') return { tasks, children: [] };
    if (call.path === '/api/accounts') {
      return {
        accounts: [
          {
            id: ULID_LOGIN,
            name: '主力 Codex',
            executor: 'codex',
            credential: 'set',
            can_route: true,
            tiers: {},
            permission_mode: null,
            timeout_ms: null,
            max_runs: 4,
            queued_tasks: 0,
            status: {
              active_runs: 1,
              max_runs: 4,
              rest: null,
              usage: [{ window: 'gateway_unlimited:team:$12.4', used: 0, at: '2026-12-08T00:00:00Z' }],
            },
          },
        ],
        executors: ['codex'],
        permission_modes: {},
        tier_forms: {},
        credential_executors: ['codex'],
        account_logins: {},
        dispatch_slots: { standard: { p1: [ULID_LOGIN], p2: [], off: [] } },
      };
    }
    if (call.path === '/api/machines') {
      return {
        machines: [{
          id: 'kr-gpu-01',
          uid: 'm-1',
          host: 'kr-gpu-01',
          note: null,
          node: { node_id: 'n1', platform: 'linux', joined_at: null, last_seen_at: null, connected: true, reported_runs: 1, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
        }],
        invites: [],
        pools: [],
      };
    }
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [{ key: 'quota.warnPercent', value: 85 }], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('重构派发主界面')).toBeInTheDocument();
  expect(screen.getByText('核对文件分页接口')).toBeInTheDocument();

  // Right Inspector is NOT mounted when no task is selected.
  expect(document.querySelector('[data-slot="v1-dispatch-inspector"]')).toBeNull();

  // Quota slot matrix starts collapsed (`data-open="false"`), showing inline unlimited summary.
  const quotaSection = document.querySelector('[data-slot="v1-quota-heatmap"]');
  expect(quotaSection).toHaveAttribute('data-open', 'false');
  const tierButton = within(quotaSection as HTMLElement).getByRole('button', { name: '标准档' });
  await user.click(tierButton);
  expect(tierButton).toHaveAccessibleName('轻量档');
  await user.click(tierButton);
  expect(document.querySelector('[data-slot="v1-quota-matrix"]')).toBeNull();
  expect(await screen.findByText('无限')).toBeInTheDocument();

  expect(reads).not.toContain('/api/settings');

  // Clicking "展开槽位矩阵" reveals the full P1/P2 matrix cleanly.
  await user.click(within(quotaSection as HTMLElement).getByRole('button', { name: '展开槽位矩阵' }));
  expect(document.querySelector('[data-slot="v1-quota-matrix"]')).not.toBeNull();
  expect(quotaSection).toHaveAttribute('data-open', 'true');
  await waitFor(() => expect(reads).toContain('/api/settings'));

  // Filter bar starts collapsed and uses Agent wording ("全部智能体") when toggled open.
  expect(document.querySelector('[data-slot="v1-dispatch-filters"]')).toBeNull();
  await user.click(screen.getByRole('button', { name: '展开或收起筛选栏' }));
  expect(screen.getByRole('combobox', { name: '全部智能体' })).toBeInTheDocument();

  await user.keyboard('{Escape}');

  // Simulate SSE `changed`: existing task t-2 transitions to running, and a brand-new task t-3 arrives.
  tasks = [
    makeTask('t-3', '刚到达的紧急巡检', 'running'),
    makeTask('t-1', '重构派发主界面', 'running'),
    makeTask('t-2', '核对文件分页接口', 'running'),
  ];
  await act(async () => {
    shellStream().emit('changed', {});
  });

  // Brand-new task MUST NOT jump into the list immediately; it surfaces the top merge pill.
  const mergePill = await screen.findByRole('button', { name: '新增 1 条任务 · 并入列表' });
  expect(screen.queryByText('刚到达的紧急巡检')).toBeNull();

  // Clicking the pill merges the new arrival into the list.
  await user.click(mergePill);
  expect(await screen.findByText('刚到达的紧急巡检')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /新增 .* 条任务/ })).toBeNull();
});

test('selecting a task opens on-demand inspector with dispatch-diagnostics, hides ULIDs, and gates actions behind native <dialog>', async () => {
  const { user, calls, reads } = open('#/v1/dispatch?view=list', (call) => {
    if (call.path === '/api/projects') return { projects: [agent('p1', '控制台升级')] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [makeTask(ULID_TASK, '执行真实诊断测试', 'running', { latest_run: { id: ULID_RUN, task_id: ULID_TASK, task_revision: 2, login_id: ULID_LOGIN, login_name: '主力 Codex', host: 'kr-gpu-01', session_ref: null, state: 'running', exit_kind: null, executor: 'codex', receipt: null, error: null, created_at: '2026-12-08T00:00:00Z', started_at: '2026-12-08T00:00:02Z', ended_at: null } })],
        children: [],
      };
    }
    if (call.path === `/api/tasks/${ULID_TASK}`) {
      return {
        task: { ...makeTask(ULID_TASK, '执行真实诊断测试', 'running'), goal: '目标' },
        work: makeTask(ULID_TASK, '执行真实诊断测试', 'running'),
        children: [],
        runs: [{
          id: ULID_RUN,
          task_id: ULID_TASK,
          task_revision: 2,
          prefer_executor: 'claude',
          placed_by: 'order',
          login_id: ULID_LOGIN,
          login_name: '主力 Codex',
          machine_id: 'kr-gpu-01',
          host: 'kr-gpu-01',
          session_ref: null,
          state: 'running',
          exit_kind: null,
          executor: 'codex',
          receipt: null,
          error: null,
          created_at: '2026-12-08T00:00:00Z',
          started_at: '2026-12-08T00:00:02Z',
          ended_at: null,
        }],
        inputs: [],
        approvals: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === `/api/tasks/${ULID_TASK}/dispatch-diagnostics`) {
      return {
        as_of: '2026-12-08T00:05:00Z',
        revision: 2,
        tier: 'standard',
        policy_source: 'global_slots',
        blocked_by: null,
        prediction: {
          login_id: ULID_LOGIN,
          placed_by: 'prefer',
          affinity: true,
          prefer_executor: 'codex',
          preference: 'matched',
        },
        registered_runs: [{
          id: ULID_RUN,
          task_revision: 2,
          login_id: ULID_LOGIN,
          machine_id: 'kr-gpu-01',
          state: 'running',
        }],
        candidates: [
          {
            id: ULID_LOGIN,
            name: '主力 Codex',
            executor: 'codex',
            slot: 'p1',
            matched_key: ULID_LOGIN,
            slot_reason: 'configured',
            eligible: true,
            blocked_by: null,
            active_runs_global: 1,
            active_runs_project: 1,
            max_runs: 4,
            rest_until: null,
            quota_kind: 'subscription',
            peak_used_pct: 32,
            quota_windows: [],
            burn_pressure: 0.12,
            quota_band: 'fresh',
          },
          {
            id: '01M98LOGIN2222222222222222',
            name: '备用 Claude',
            executor: 'claude',
            slot: 'p2',
            matched_key: null,
            slot_reason: 'default_p2',
            eligible: false,
            blocked_by: 'resting',
            active_runs_global: 0,
            active_runs_project: 0,
            max_runs: 2,
            rest_until: '2026-12-08T01:00:00Z',
            quota_kind: 'subscription',
            peak_used_pct: 96,
            quota_windows: [],
            burn_pressure: 0.9,
            quota_band: 'near_limit',
          },
        ],
      };
    }
    if (call.path === `/api/runs/${ULID_RUN}/events`) return { events: [] };
    if (call.path === `/api/runs/${ULID_RUN}/snapshot`) return { snapshot: {} };
    if (call.path === `/api/tasks/${ULID_TASK}/interrupt` && call.method === 'POST') return { ok: true };
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex', 'claude'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  // Inspector stays closed until clicked.
  expect(screen.queryByRole('complementary', { name: '派发诊断' })).toBeNull();

  const taskRowBtn = await screen.findByRole('button', { name: /执行真实诊断测试/ });
  await user.click(taskRowBtn);

  await user.click(await screen.findByRole('tab', { name: '派发诊断' }));
  await waitFor(() => expect(reads).toContain(`/api/tasks/${ULID_TASK}/dispatch-diagnostics`));
  expect(window.location.hash).toContain(`task=${ULID_TASK}`);

  const inspector = await screen.findByRole('complementary', { name: '派发诊断' });
  expect(await within(inspector).findByText('命中偏好执行器')).toBeInTheDocument();
  const recorded = inspector.querySelector('[data-slot="round-placement"]');
  expect(recorded).toHaveTextContent('当时偏好 claude');
  expect(recorded).toHaveTextContent('实际执行器 codex');
  expect(recorded).toHaveTextContent('改选原因未记录');
  expect(within(inspector).getByText('已配置槽位')).toBeInTheDocument();
  expect(within(inspector).getByText('账号冷却中')).toBeInTheDocument();
  expect(within(inspector).getByText('32%')).toBeInTheDocument();
  // Attribution links cleanly to `/agents/:id/chat`.
  expect(within(inspector).getByRole('link', { name: /控制台升级/ })).toHaveAttribute('href', '#/agents/p1/chat');

  // Strictly zero bare 26-char ULIDs anywhere in visible DOM text.
  expect(inspector.textContent).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);

  // Interrupt button opens native `<dialog>` confirmation and puts focus on Cancel first.
  const interruptBtn = within(inspector).getByRole('button', { name: '中断' });
  await user.click(interruptBtn);

  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  const cancelBtn = within(dialog!).getByRole('button', { name: '取消' });
  expect(document.activeElement).toBe(cancelBtn);
  expect(calls).toEqual([]);

  await user.click(within(dialog!).getByRole('button', { name: '确认中断' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: `/api/tasks/${ULID_TASK}/interrupt`,
    method: 'POST',
    body: {},
  }));

  // Closing the inspector unmounts it cleanly and restores full-width list.
  await user.click(within(inspector).getByRole('button', { name: '关闭检视器' }));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: '派发诊断' })).toBeNull());
});

test('the list expands a parent in place to reveal its children', async () => {
  const { user } = open('#/v1/dispatch?view=list', (call) => {
    if (call.path === '/api/projects') return { projects: [agent('p1', '控制台升级')] };
    if (call.path === '/api/tasks?top=1') {
      return {
        tasks: [makeTask('w-1', '主工作流', 'running')],
        children: [makeTask('c-1', '子任务拆解', 'queued', { parent_id: 'w-1' })],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: [], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  await screen.findByText('主工作流');
  expect(screen.queryByRole('tab', { name: '委派树' })).toBeNull();
  expect(screen.queryByText('子任务拆解')).toBeNull();
  await user.click(screen.getByRole('button', { name: '展开子任务 · 主工作流' }));
  expect(screen.getByText('子任务拆解')).toBeInTheDocument();
});

test('dispatch surfaces Wave 2E breaker_open diagnostics callout, paused agent badge, and outbox unknown anomaly link', async () => {
  const { user } = open('#/v1/dispatch?view=list', (call) => {
    if (call.path === '/api/projects') {
      return { projects: [{ ...agent('p1', '告警值守团队'), paused_at: '2026-12-08T00:00:00Z' }] };
    }
    if (call.path === '/api/tasks?top=1') {
      return { tasks: [makeTask('t-brk', '熔断拦截中的队列任务', 'queued')], children: [] };
    }
    if (call.path === '/api/overview') {
      return {
        counts: { waiting: 0, moving: 0, ready: 0 },
        approvals: [],
        moving: [],
        recent: [],
        outbox: {
          pending: 0,
          given_up: 1,
          failures: [{
            id: 'ob-u1',
            kind: 'breaker_open',
            channel: 'wecom',
            payload_json: JSON.stringify({ title: '熔断通知未确认' }),
            error: 'send outcome indeterminate',
            created_at: '2026-12-08T00:05:00Z',
          }],
        },
        state: IDLE_STATE,
      };
    }
    if (call.path === '/api/tasks/t-brk') {
      return {
        task: { ...makeTask('t-brk', '熔断拦截中的队列任务', 'queued'), goal: '目标' },
        work: makeTask('t-brk', '熔断拦截中的队列任务', 'queued'),
        children: [],
        runs: [],
        inputs: [],
        approvals: [],
        releases: { version: '0.2', last: null, intent: null, attempting: false, fetch: null, packages: [] },
      };
    }
    if (call.path === '/api/tasks/t-brk/dispatch-diagnostics') {
      return {
        as_of: '2026-12-08T00:05:00Z',
        revision: 1,
        tier: 'standard',
        policy_source: 'global_slots',
        blocked_by: 'breaker_open',
        prediction: null,
        registered_runs: [],
        candidates: [],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  // Top bar surfaces the Wave 2E-8 unconfirmed outbox anomaly linking to `#/inbox?filter=outbox`.
  const outboxPill = await screen.findByRole('link', { name: '1 通知未确认' });
  expect(outboxPill).toHaveAttribute('href', '#/inbox?filter=outbox');

  // Queued row under a paused agent shows restrained `已暂停` badge.
  expect(await screen.findByText('已暂停')).toBeInTheDocument();

  // Selecting the task renders the Wave 2E circuit breaker diagnostics callout without raw `breaker_open`.
  await user.click(screen.getByRole('button', { name: /熔断拦截中的队列任务/ }));
  const inspector = await screen.findByRole('complementary', { name: '派发诊断' });
  expect(await within(inspector).findByText('熔断保护已触发')).toBeInTheDocument();
  expect(within(inspector).getByText(/熔断已打开，冷却或复位后恢复派发/)).toBeInTheDocument();
  expect(inspector.textContent).not.toContain('breaker_open');
});

test('global dispatch shows restrained Wave 3B pool sleep/verify hints when pools are managed and zero noise when absent', async () => {
  open('#/dispatch', (call) => {
    if (call.path === '/api/projects') return { projects: [agent('p1', '控制台升级')] };
    if (call.path === '/api/tasks?top=1') return { tasks: [makeTask('t-1', '池状态观察任务', 'running')], children: [] };
    if (call.path === '/api/accounts') {
      return { accounts: [], executors: ['codex'], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    }
    if (call.path === '/api/machines') {
      return {
        machines: [{
          id: 'kr-gpu-01',
          uid: 'm-1',
          host: 'kr-gpu-01',
          note: null,
          node: { node_id: 'n1', platform: 'linux', joined_at: null, last_seen_at: null, connected: true, reported_runs: 1, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
        }],
        invites: [],
        pools: [{
          id: 'pool-gpu',
          name: 'GPU 池',
          description: null,
          project_ids: null,
          max_nodes: 4,
          trust_local_executors: [],
          tier_defaults: null,
          token_prefix: null,
          token_expires_at: null,
          has_token: true,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-08T00:00:00Z',
          outdated_nodes: 0,
          unreported_nodes: 0,
          total_nodes: 3,
          online_nodes: 1,
          idle_nodes: 0,
          busy_nodes: 1,
          queued_tasks: 0,
          compute: {
            instances: 3,
            active: 1,
            parked: 1,
            destroyed: 0,
            unknown: 1,
            needs_verification: 1,
            open_operations: 1,
          },
        }],
      };
    }
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (call.path === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: IDLE_STATE.router };
    return undefined;
  });

  expect(await screen.findByText('池状态观察任务')).toBeInTheDocument();
  const poolHint = document.querySelector('[data-dispatch-metric="pool-state"]') as HTMLElement | null;
  expect(poolHint).not.toBeNull();
  expect(poolHint).toHaveTextContent('1 休眠');
  expect(poolHint).toHaveTextContent('1 唤醒/变更');
  expect(poolHint).toHaveTextContent('1 待核实');

  const verifyAnomaly = await screen.findByRole('link', { name: '1 台算力池实例待核实' });
  expect(verifyAnomaly).toHaveAttribute('href', '#/compute?tab=pools');
});

test('past date window is shared by list and timeline and global pause keeps running work', async () => {
  let paused = false;
  const { user, calls } = open('#/dispatch?view=list&from=2020-05-01&to=2020-05-12', call => {
    if (call.path === '/api/state') return { ...IDLE_STATE, dispatch: {...IDLE_STATE.dispatch, paused} };
    if (call.path === '/api/pause') { paused = !!(call.body as {paused:boolean}).paused; return {}; }
    if (call.path === '/api/projects') return { projects: [agent('p1','研究')] };
    if (call.path === '/api/tasks?top=1') return { tasks:[makeTask('new','本周任务','running')], children:[] };
    if (call.path.startsWith('/api/tasks/ended?')) return { works:[makeTask('old','历史核查','done',{created_at:'2020-05-03',updated_at:'2020-05-04',run_spans:[{id:'old-run',state:'ended',started_at:'2020-05-03',ended_at:'2020-05-04'}]})], children:[], next:null,total:1 };
  });
  await user.click(await screen.findByRole('button',{name:'展开或收起筛选栏'}));
  expect(await screen.findByDisplayValue('2020-05-01')).toBeVisible();
  await user.keyboard('{Escape}');
  expect(await screen.findByText('历史核查')).toBeVisible();
  expect(screen.queryByText('本周任务')).toBeNull();
  await user.click(screen.getByRole('tab',{name:'泳道时间线'}));
  expect(await screen.findByText('历史核查')).toBeVisible();
  await user.click(screen.getByRole('button',{name:'暂停全站派发'}));
  expect(calls).toContainEqual({ path:'/api/pause',method:'POST',body:{paused:true} });
  await user.click(await screen.findByRole('button',{name:'恢复全站派发'}));
  expect(calls).toContainEqual({ path:'/api/pause',method:'POST',body:{paused:false} });
});

test('opening a dated bookmark in an already-mounted dispatch page reveals the selected dates', async () => {
  const {user} = open('#/dispatch');
  await screen.findByRole('heading', {name:'派发态势'});
  await act(async () => { window.location.hash = '#/dispatch?from=2020-05-01&to=2020-05-12'; });
  await user.click(await screen.findByRole('button',{name:'展开或收起筛选栏'}));
  expect(await screen.findByDisplayValue('2020-05-01')).toBeVisible();
  await user.keyboard('{Escape}');
});

test('dispatch keyword follows editable bookmarks and can be cleared', async () => {
  const {user} = open('#/dispatch?q=初稿');
  await user.click(await screen.findByRole('button',{name:'展开或收起筛选栏'}));
  const search = await screen.findByDisplayValue('初稿');
  await user.clear(search);
  await user.type(search,'all');
  expect(new URLSearchParams(window.location.hash.split('?')[1]).get('q')).toBe('all');
  await act(async () => { window.history.back(); });
  expect(await screen.findByDisplayValue('初稿')).toBeVisible();
  await act(async () => { window.location.hash='#/dispatch?q=核查'; });
  expect(await screen.findByDisplayValue('核查')).toBeVisible();
  await user.clear(search);
  expect(new URLSearchParams(window.location.hash.split('?')[1]).has('q')).toBe(false);
});
