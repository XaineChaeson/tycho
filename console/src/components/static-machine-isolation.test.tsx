// Permanent frontend contract & invariant guards:
//   1. Permanent vs elastic/ephemeral/retired machine isolation across every static config UI.
//   2. Domain Lead placement_machines uid resolution, #1/#2 priority badges, ↑/↓ reorder with
//      role="status" live announcement, unavailable default_pool_id warning, and error presence.
//   3. First-class pool_logins visibility across AccountQuotaPopover, DispatchSlotsPanel,
//      AccountsPage, and NodePoolsPanel (including empty project_ids block & pool-member sign-in
//      that calls POST /api/sign-ins WITHOUT creating a per-node PUT /api/machines/:uid/logins).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { AccountQuotaPopover } from '@/components/account-quota-popover';
import { buildLogicalAccountEntries, DispatchSlotsPanel, effectiveSlotsByTier } from '@/components/dispatch-slots-panel';
import { LeadPresenceStrip } from '@/components/lead-presence-strip';
import { signInMachines } from '@/components/machine-sign-in';
import { NodePoolsPanel } from '@/components/node-pools-panel';
import { ProjectLeadsPanel } from '@/components/project-leads-panel';
import type { AccountsAndMachines, Machine, NodePool, PoolLoginView, Project, ProjectLead } from '@/lib/types';
import { IDLE_STATE, open, serve, type Call, type Handler } from '@/test/harness';

const FUTURE_2H = new Date(Date.now() + 2 * 3_600_000).toISOString();
const FUTURE_4D = new Date(Date.now() + 4 * 86_400_000).toISOString();

function makeMachine(over: Partial<Machine> & { id: string; uid: string }): Machine {
  return {
    host: `${over.id}.local`,
    note: null,
    pool_id: null,
    node: {
      node_id: `nid-${over.id}`,
      platform: 'linux x64',
      joined_at: '2026-11-20T00:00:00Z',
      last_seen_at: '2026-12-01T12:00:00Z',
      connected: true,
      reported_runs: 0,
      reported_unknown: 0,
      source: null,
      ephemeral: false,
      scope: null,
      ends: null,
      executors: {
        at: '2026-12-01T12:00:00Z',
        executors: [
          { executor: 'gemini', installed: true, version: '0.5.0', logged_in: true },
          { executor: 'codex', installed: true, version: '0.162.0', logged_in: true },
        ],
      },
      release: null,
    },
    logins: [],
    ...over,
  };
}

const PERM_1 = makeMachine({ id: 'perm-1', uid: 'uid-perm-1' });
const PERM_2 = makeMachine({ id: 'perm-2', uid: 'uid-perm-2' });
const POOL_POD_1 = makeMachine({
  id: 'pool-pod-1',
  uid: 'uid-pool-pod-1',
  pool_id: 'cluster',
  node: {
    ...PERM_1.node,
    node_id: 'nid-pool-pod-1',
    ephemeral: true,
  },
});
const SPAWN_1 = makeMachine({
  id: 'spawn-1',
  uid: 'uid-spawn-1',
  node: {
    ...PERM_1.node,
    node_id: 'nid-spawn-1',
    ephemeral: true,
  },
});
const DEAD_1 = makeMachine({
  id: 'dead-1',
  uid: 'uid-dead-1',
  pool_id: 'cluster',
  node: {
    ...PERM_1.node,
    node_id: 'nid-dead-1',
    connected: false,
    ephemeral: true,
    ends: {
      drain_at: '2026-11-29T00:00:00Z',
      evidence_at: null,
      left_at: '2026-11-29T01:00:00Z',
      left_reason: 'leave',
      destroyed_at: null,
      destroyed_by: null,
      lost_rounds: 0,
      material: { live: 0, live_until: null, ended_at: '2026-11-29T01:00:00Z', ended_why: 'used' },
    },
  },
});

const POOL_CLUSTER: NodePool = {
  id: 'cluster',
  name: '研究集群算力池',
  description: '研究集群弹性节点池',
  project_ids: null,
  max_nodes: null,
  trust_local_executors: ['gemini', 'codex'],
  tier_defaults: null,
  token_prefix: 'typ_abc',
  token_expires_at: null,
  has_token: true,
  created_at: '2026-11-25T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  outdated_nodes: 0,
  unreported_nodes: 1,
  total_nodes: 2,
  online_nodes: 1,
  idle_nodes: 1,
  busy_nodes: 0,
  queued_tasks: 0,
};

const POOL_LOGIN_GEMINI: PoolLoginView = {
  id: 'pool:cluster:gemini',
  name: '研究集群算力池 (gemini)',
  pool_id: 'cluster',
  pool_name: '研究集群算力池',
  executor: 'gemini',
  project_ids: null,
  tiers: {
    operate: { kind: 'content', text: '' },
    execute: { kind: 'content', text: '' },
    decide: { kind: 'content', text: '' },
  },
  permission_mode: null,
  timeout_ms: null,
  max_runs: null,
  can_route: false,
  account_label: 'pool-gem@g***.com',
  plan_label: 'Google AI Ultra',
  route_label: null,
  identity_mixed: false,
  member_count: 1,
  online_members: 1,
  signed_in_members: 1,
  status: {
    active_runs: 0,
    max_runs: null,
    rest: null,
    usage: [
      { window: 'five_hour', used: 0.18, resets_at: FUTURE_2H, at: new Date().toISOString() },
      { window: 'seven_day', used: 0.12, resets_at: FUTURE_4D, at: new Date().toISOString() },
    ],
  },
  queued_tasks: 0,
};

const BASE_ACCOUNTS_PAGE: AccountsAndMachines = {
  accounts: [],
  pool_logins: [POOL_LOGIN_GEMINI],
  login_aliases: {},
  login_telemetry: {},
  login_groups: [],
  machines: [PERM_1, PERM_2, POOL_POD_1, SPAWN_1, DEAD_1],
  pools: [POOL_CLUSTER],
  invites: [],
  dispatch_order: {},
  dispatch_slots: null,
  executors: ['claude', 'codex', 'gemini'],
  permission_modes: {},
  tier_forms: {},
  credential_executors: [],
  account_logins: {
    gemini: [{ way: 'machine', available: true }],
    codex: [{ way: 'machine', available: true }],
  },
};

const SAMPLE_PROJECT: Project = {
  id: 'p1',
  name: 'TY-cluster',
  sources: [],
  logins: [],
  login_mode: 'all',
  pool: ['pool:cluster:gemini'],
  machines: [],
  machines_gone: 0,
  spawn_machines: false,
  paused_at: null,
  archived_at: null,
  grants: ['accept'],
  router: { account: null, tier: null },
  moving: 0,
  waiting: 0,
};

const SAMPLE_LEAD: ProjectLead = {
  id: 'lead-data',
  created_at: '2026-11-25T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  project_id: 'p1',
  name: '线上数据服务与任务',
  charter: '负责线上数据采集与对账',
  state: 'active',
  pinned: true,
  dormant_after_days: null,
  effective_dormant_days: 14,
  placement_mode: 'machine',
  // Deliberately stores machine UID (first) and ID (second) to verify both resolve cleanly.
  placement_machines: ['uid-perm-1', 'perm-2'],
  offline_policy: 'queue',
  local_access: 'readonly',
  default_source_id: null,
  default_machine_id: null,
  default_pool_id: 'revoked-pool',
  router_account: null,
  router_tier: null,
  grants_override: null,
  knowledge_prefixes: [],
  sort_order: 0,
  last_active_at: '2026-12-01T12:00:00Z',
  dormant_at: null,
  retired_at: null,
  retire_reason: null,
  active_tasks: 0,
  open_decisions: 0,
  pending_messages: 0,
  host_machine_uid: 'uid-perm-1',
  busy: null,
  offline_reason: null,
  error: null,
};

function renderWithProviders(ui: React.ReactElement, handler: Handler) {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...service, client, user, ...view };
}

test('signInMachines and ProjectSettings static machine list expose ONLY permanent active machines while surfacing Authorized Compute Pools', async () => {
  // 1. MachineSignInSteps picker strictly excludes pool pods, task-spawned nodes, and retired nodes.
  expect(signInMachines(BASE_ACCOUNTS_PAGE, 'gemini').map((m) => m.id)).toEqual(['perm-1', 'perm-2']);

  // 2. ProjectSettings Compute tab excludes pool-pod-1 / spawn-1 / dead-1 from machine checkboxes
  //    and shows Authorized Compute Pools read-only badges instead.
  const { user } = open('#/projects/p1/settings', (call: Call) => {
    const pathname = new URL(call.path, 'http://test.local').pathname;
    if (pathname === '/api/state') return IDLE_STATE;
    if (pathname === '/api/projects') return { projects: [SAMPLE_PROJECT] };
    if (pathname === '/api/accounts') return BASE_ACCOUNTS_PAGE;
    if (pathname === '/api/machines') return { machines: BASE_ACCOUNTS_PAGE.machines, pools: BASE_ACCOUNTS_PAGE.pools, invites: [] };
    if (pathname === '/api/projects/p1/leads') return { leads: [] };
    if (pathname === '/api/projects/p1/rules') return { rules: [] };
    if (pathname === '/api/projects/p1/groups') return { bindings: [], discovered: [] };
    return undefined;
  });

  await user.click(await screen.findByRole('tab', { name: /登录与机器/ }));
  const machinesList = await screen.findByRole('list', { name: '允许的机器' });
  expect(within(machinesList).getByText('perm-1')).toBeInTheDocument();
  expect(within(machinesList).getByText('perm-2')).toBeInTheDocument();
  expect(within(machinesList).queryByText('pool-pod-1')).toBeNull();
  expect(within(machinesList).queryByText('spawn-1')).toBeNull();
  expect(within(machinesList).queryByText('dead-1')).toBeNull();

  // Read-only Authorized Compute Pools section lists 研究集群算力池.
  const poolsList = screen.getByRole('list', { name: '已授权算力池' });
  expect(within(poolsList).getByText('研究集群算力池')).toBeInTheDocument();
});

test('ProjectLeadsPanel filters out pool/ephemeral/retired machines, resolves uid refs, shows #1/#2 priority badges, reorders with live status, and warns on revoked default_pool_id', async () => {
  const { user } = renderWithProviders(
    <ProjectLeadsPanel project={SAMPLE_PROJECT} options={BASE_ACCOUNTS_PAGE} />,
    (call: Call) => {
      const pathname = new URL(call.path, 'http://test.local').pathname;
      if (call.method === 'GET' && pathname === '/api/projects/p1/leads') return { leads: [SAMPLE_LEAD] };
      return undefined;
    },
  );

  // Card resolves uid-perm-1 -> perm-1!
  expect(await screen.findByText(/perm-1 → perm-2/)).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: '编辑' }));
  const sheet = await screen.findByRole('dialog', { name: '编辑分管负责人' });

  // Pool pods / ephemeral / retired nodes MUST NEVER appear in candidate host machines!
  expect(within(sheet).queryByText('pool-pod-1')).toBeNull();
  expect(within(sheet).queryByText('spawn-1')).toBeNull();
  expect(within(sheet).queryByText('dead-1')).toBeNull();

  // Priority ordered list displays #1 and #2 badges.
  const priorityList = within(sheet).getByRole('list', { name: '已选候选托管机器优先级列表' });
  const itemsBefore = within(priorityList).getAllByRole('listitem');
  expect(itemsBefore[0]).toHaveTextContent('#1');
  expect(itemsBefore[0]).toHaveTextContent('perm-1');
  expect(itemsBefore[1]).toHaveTextContent('#2');
  expect(itemsBefore[1]).toHaveTextContent('perm-2');

  // Reorder perm-2 up -> becomes #1 and announces via role="status"!
  await user.click(within(priorityList).getByRole('button', { name: '上移 perm-2 优先级' }));
  const itemsAfter = within(priorityList).getAllByRole('listitem');
  expect(itemsAfter[0]).toHaveTextContent('#1');
  expect(itemsAfter[0]).toHaveTextContent('perm-2');
  expect(within(sheet).getByRole('status')).toHaveTextContent('已将 perm-2 调整为第 1 优先级');

  // Revoked default_pool_id shows explicit warning option.
  expect(within(sheet).getByText(/revoked-pool（已删除或未授权）/)).toBeInTheDocument();
});

test('LeadPresenceStrip surfaces error state when Domain Lead reports remote host error', () => {
  render(
    <MemoryRouter>
      <LeadPresenceStrip
        leads={[{ ...SAMPLE_LEAD, error: 'perm-1/codex 额度耗尽' }]}
        activeLeadId={null}
        rootOpenDecisions={0}
        onSelect={() => {}}
      />
    </MemoryRouter>,
  );
  const tab = screen.getByRole('tab', { name: /线上数据服务与任务/ });
  expect(tab).toHaveAttribute('data-presence', 'error');
  expect(tab).toHaveTextContent('托管异常');
});

test('AccountQuotaPopover and DispatchSlotsPanel surface pool_logins as first-class entries and exclude retired nodes from simulator', async () => {
  // 1. AccountQuotaPopover shows pool_login with identity, readiness chip, and 1-click refresh.
  const { user, calls } = renderWithProviders(
    <AccountQuotaPopover />,
    (call: Call) => {
      if (call.method === 'GET' && call.path === '/api/accounts') return BASE_ACCOUNTS_PAGE;
      if (call.method === 'GET' && call.path === '/api/machines') return { machines: BASE_ACCOUNTS_PAGE.machines, pools: BASE_ACCOUNTS_PAGE.pools, invites: [] };
      if (call.method === 'POST' && call.path === '/api/quota/refresh') return { stale_ms: 60_000, logins: [] };
      return undefined;
    },
  );

  const trigger = await screen.findByRole('button', { name: /Gemini 7d 88%/ });
  await user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(within(dialog).getByText('研究集群算力池 · pool-gem@g***.com')).toBeInTheDocument();
  expect(within(dialog).getByText('池 1/1')).toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: /刷新 研究集群算力池/ }));
  await waitFor(() => expect(calls.some((c) => c.path === '/api/quota/refresh' && (c.body as { login_id?: string }).login_id === 'pool:cluster:gemini')).toBe(true));

  // 2. DispatchSlotsPanel maps pool-only logins to their decoupled canonical slot key (`executor:gemini`)
  //    while inheriting legacy `pool:cluster:gemini` slots and excluding dead-1 from the simulator.
  const entries = buildLogicalAccountEntries(BASE_ACCOUNTS_PAGE);
  expect(entries.some((e) => e.key === 'executor:gemini' && e.isPool === true && e.loginIds.includes('pool:cluster:gemini'))).toBe(true);
  const slots = effectiveSlotsByTier(BASE_ACCOUNTS_PAGE, entries);
  const saved: { tier: string; p1: string[] }[] = [];
  render(
    <DispatchSlotsPanel
      page={BASE_ACCOUNTS_PAGE}
      entries={entries}
      slotsByTier={slots}
      busy={false}
      onSaveTier={(tier, next) => saved.push({ tier, p1: next.p1 })}
    />,
  );
  await user.click(screen.getByRole('button', { name: /测试派发模拟/ }));
  const simSelect = screen.getByRole('combobox', { name: '模拟目标机器' });
  expect(within(simSelect).queryByRole('option', { name: /dead-1/ })).toBeNull();
  expect(within(simSelect).getByRole('option', { name: /pool-pod-1/ })).toBeInTheDocument();
});

test('NodePoolsPanel blocks empty project_ids, displays pool login readiness/quota, and runs pool-member sign-in without PUT /api/machines/:uid/logins', async () => {
  const signInView = {
    id: 'si-pool-1',
    machine: 'pool-pod-1',
    executor: 'gemini',
    state: 'done' as const,
    url: null,
    code: null,
    reason: null,
    signed_in: true,
  };
  const { user, calls } = renderWithProviders(
    <NodePoolsPanel
      pools={[POOL_CLUSTER]}
      hostVersion="0.2.62"
      machines={BASE_ACCOUNTS_PAGE.machines}
      executors={BASE_ACCOUNTS_PAGE.executors}
      isWide
    />,
    (call: Call) => {
      if (call.method === 'GET' && call.path === '/api/projects') return { projects: [SAMPLE_PROJECT] };
      if (call.method === 'GET' && call.path === '/api/accounts') return BASE_ACCOUNTS_PAGE;
      if (call.method === 'GET' && call.path === '/api/machines') return { machines: BASE_ACCOUNTS_PAGE.machines, pools: BASE_ACCOUNTS_PAGE.pools, invites: [] };
      if (call.method === 'POST' && call.path === '/api/sign-ins') return { sign_in: signInView };
      if (call.method === 'GET' && call.path === '/api/sign-ins/si-pool-1') return { sign_in: signInView };
      return undefined;
    },
  );

  // 1. Pool executor readiness & quota strip renders aggregated identity & quota.
  const loginsSection = await screen.findByRole('region', { name: '池内逻辑登录与额度' });
  expect(within(loginsSection).getByText('pool-gem@g***.com · Google AI Ultra')).toBeInTheDocument();
  expect(within(loginsSection).getByText('1/1 已登录')).toBeInTheDocument();

  // 2. Pool-member sign-in starts POST /api/sign-ins and completes with "完成" WITHOUT calling PUT /api/machines/:uid/logins/:exec!
  await user.click(screen.getByRole('button', { name: '登录订阅' }));
  await user.click(await screen.findByRole('menuitem', { name: '在节点上登录 gemini' }));
  const signInDialog = await screen.findByRole('dialog', { name: '在池节点 pool-pod-1 上登录 gemini' });
  await user.click(within(signInDialog).getByRole('button', { name: '开始登录' }));
  const doneBtn = await within(signInDialog).findByRole('button', { name: '完成' });
  await user.click(doneBtn);
  expect(calls.some((c) => c.method === 'POST' && c.path === '/api/sign-ins')).toBe(true);
  expect(calls.some((c) => c.method === 'PUT' && c.path.includes('/logins/'))).toBe(false);

  // 3. Editing pool with "仅限选定项目" and 0 projects checked blocks submission with inline role="alert".
  await user.click(screen.getByRole('button', { name: '修改' }));
  const editSheet = await screen.findByRole('dialog', { name: /编辑算力池/ });
  await user.click(within(editSheet).getByRole('radio', { name: '仅限选定项目' }));
  expect(within(editSheet).getByRole('alert')).toHaveTextContent('至少需勾选 1 个项目');
  expect(within(editSheet).getByRole('button', { name: '保存' })).toBeDisabled();
});

test('AccountsPage lists pool_logins as first-class selectable rows with detail, quota refresh, and member sign-in', async () => {
  const { user, calls } = open('#/accounts', (call: Call) => {
    const pathname = new URL(call.path, 'http://test.local').pathname;
    if (pathname === '/api/state') return IDLE_STATE;
    if (pathname === '/api/projects') return { projects: [SAMPLE_PROJECT] };
    if (pathname === '/api/accounts') return BASE_ACCOUNTS_PAGE;
    if (pathname === '/api/machines') return { machines: BASE_ACCOUNTS_PAGE.machines, pools: BASE_ACCOUNTS_PAGE.pools, invites: [] };
    if (pathname === '/api/settings') return { settings: [], deployment: [], wecom: { secret_set: false }, router: {} };
    if (pathname === '/api/quota/refresh') return { stale_ms: 60_000, logins: [] };
    return undefined;
  });

  const poolRow = await screen.findByRole('button', { name: /查看算力池登录 研究集群算力池 · Gemini/ });
  expect(poolRow).toBeInTheDocument();
  await user.click(poolRow);

  const detail = await screen.findByRole('region', { name: '研究集群算力池 · Gemini' });
  expect(within(detail).getByText('pool-gem@g***.com · Google AI Ultra')).toBeInTheDocument();
  expect(within(detail).getByText('1 已登录 / 1 在线（共 1 活跃节点）')).toBeInTheDocument();
  expect(within(detail).getByText('pool-pod-1')).toBeInTheDocument();

  await user.click(within(detail).getByRole('button', { name: '刷新额度' }));
  await waitFor(() => expect(calls.some((c) => c.path === '/api/quota/refresh' && (c.body as { login_id?: string }).login_id === 'pool:cluster:gemini')).toBe(true));
});
