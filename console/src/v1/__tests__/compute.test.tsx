// Guards Compute & Models (`#/v1/compute`) Batch 3 contracts:
// - Account edits must leave the save state on the write receipt even if machine reads stall.
// - Accounts & Quota: 5h/7d remaining % (`未读到` when absent), `gateway_unlimited`, 401 re-login,
//   and 429 distinguishing with vs without retry window.
// - Dispatch Slots: `standard`/`light` × `P1`/`P2`/`off` matrix (`PUT /api/dispatch/slots`),
//   `dispatch.presets` (`?include_internal=1`) & `prefer_executor` CRUD, and config proposals.
// - Machines & Pools: recovery verification states (Confirmed/Partial/Unknown), `bounded_output` +
//   unverified run disabling destructive actions with clickable blocking task links, truncated `external_id`,
//   `已退池 · 外部实例已保留` vs `已销毁`, and Retire native `<dialog>` passing `keep_external: true`.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { deferred, open, refusal, shellStream } from '@/test/harness';
// Load the lazy compute route during collection so cold module transforms don't consume findBy's DOM timeout.
import '../compute/index.tsx';

const LOGIN_1 = '01M99LOGIN1111111111111111';
const LOGIN_2 = '01M99LOGIN2222222222222222';
const LOGIN_3 = '01M99LOGIN3333333333333333';
const BLOCKING_TASK = '01M99BLOCK1111111111111111';

function accountsFixture() {
  return {
    dispatch_config_version: 'v-1',
    accounts: [
      {
        id: LOGIN_1,
        name: '主力 Codex',
        executor: 'codex',
        credential: 'set',
        can_route: true,
        tiers: { standard: { kind: 'inline', text: '' }, light: { kind: 'inline', text: '' } },
        permission_mode: null,
        timeout_ms: null,
        max_runs: 4,
        queued_tasks: 0,
        status: {
          active_runs: 1,
          max_runs: 4,
          rest: null,
          usage: [{ window: 'gateway_unlimited:team:$18.2', used: 0, at: '2026-12-08T00:00:00Z' }],
        },
      },
      {
        id: LOGIN_2,
        name: '失效 Claude',
        executor: 'claude',
        credential: 'rejected',
        can_route: true,
        tiers: { standard: { kind: 'inline', text: '' } },
        permission_mode: null,
        timeout_ms: null,
        max_runs: 2,
        queued_tasks: 0,
        status: { active_runs: 0, max_runs: 2, rest: null, rejected: true, usage: [] },
      },
      {
        id: LOGIN_3,
        name: '限流 Gemini',
        executor: 'gemini',
        credential: 'set',
        can_route: true,
        tiers: { standard: { kind: 'inline', text: '' } },
        permission_mode: null,
        timeout_ms: null,
        max_runs: 2,
        queued_tasks: 0,
        status: {
          active_runs: 0,
          max_runs: 2,
          rest: null,
          usage: [{ window: '5h', used: 0.35, at: '2026-12-08T00:00:00Z' }],
        },
      },
    ],
    executors: ['claude', 'codex', 'gemini', 'dsh'],
    permission_modes: {},
    tier_forms: {},
    credential_executors: ['claude', 'codex'],
    account_logins: { claude: [{ way: 'page', available: true }] },
    dispatch_slots: { standard: { p1: [LOGIN_1], p2: [LOGIN_3], off: [LOGIN_2] } },
  };
}

function machinesFixture() {
  return {
    machines: [
      {
        id: 'gpu-blocked',
        uid: 'm-blocked',
        host: 'gpu-blocked',
        note: null,
        active_runs: 0,
        unfinished_tasks: [{ task_id: BLOCKING_TASK, title: '长程训练任务', state: 'running' }],
        node: {
          node_id: 'n-b',
          platform: 'linux',
          joined_at: '2026-12-01T00:00:00Z',
          last_seen_at: '2026-12-08T01:00:00Z',
          connected: true,
          bounded_output: 1,
          output: {
            capacity: { limit_bytes: 1000, used_bytes: 400, reserved_bytes: 128, external_bytes: 0, free_bytes: 472, available_runs: 2,
              space: { at: Date.now(), per_run: 200, volumes: [{ roles: ['data', 'output'], available: 100, reserved: 16, inodes: 9 }] } },
            problems: ['low'], unknown_sources: 2,
          },
          reported_runs: 1,
          reported_unknown: 1,
          source: null,
          ephemeral: false,
          scope: null,
          ends: null,
          executors: null,
          release: null,
        },
      },
      {
        id: 'pool-node-live',
        uid: 'm-p1',
        host: 'pool-node-live',
        note: null,
        pool_id: 'pool-gpu',
        lifecycle: 'active',
        external_id: 'k8s-pod-cluster-gpu-worker-000123456789abcdef',
        node: {
          node_id: 'n-p1',
          platform: 'linux',
          joined_at: '2026-12-08T00:00:00Z',
          last_seen_at: '2026-12-08T01:00:00Z',
          connected: true,
          bounded_output: 1,
          output: { capacity: { limit_bytes: 1000, used_bytes: 0, reserved_bytes: 0, external_bytes: 0, free_bytes: 1000, available_runs: 4 }, unknown_sources: 0 },
          reported_runs: 0,
          reported_unknown: 0,
          source: null,
          ephemeral: true,
          scope: null,
          ends: null,
          executors: null,
          release: null,
        },
      },
      {
        id: 'pool-node-retained',
        uid: 'm-p2',
        host: 'pool-node-retained',
        note: null,
        pool_id: 'pool-gpu',
        lifecycle: 'retired',
        external_id: 'ecs-instance-retained-99887766554433221100',
        node: {
          node_id: 'n-p2',
          platform: 'linux',
          joined_at: '2026-12-07T00:00:00Z',
          last_seen_at: '2026-12-07T12:00:00Z',
          connected: false,
          reported_runs: 0,
          reported_unknown: 0,
          source: null,
          ephemeral: true,
          scope: null,
          ends: {
            material: { live: 0, live_until: null, ended_at: null, ended_why: null },
            drain_at: null,
            evidence_at: null,
            left_at: '2026-12-07T12:00:00Z',
            left_reason: 'leave',
            destroyed_at: null,
            destroyed_by: null,
            retained_at: '2026-12-07T12:01:00Z',
            retained_by: 'owner',
            lost_rounds: 0,
          },
          executors: null,
          release: null,
        },
      },
      {
        id: 'pool-node-destroyed',
        uid: 'm-p3',
        host: 'pool-node-destroyed',
        note: null,
        pool_id: 'pool-gpu',
        lifecycle: 'retired',
        external_id: 'ecs-instance-gone-1234',
        node: {
          node_id: 'n-p3',
          platform: 'linux',
          joined_at: '2026-12-06T00:00:00Z',
          last_seen_at: '2026-12-06T12:00:00Z',
          connected: false,
          reported_runs: 0,
          reported_unknown: 0,
          source: null,
          ephemeral: true,
          scope: null,
          ends: {
            material: { live: 0, live_until: null, ended_at: null, ended_why: null },
            drain_at: null,
            evidence_at: null,
            left_at: '2026-12-06T12:00:00Z',
            left_reason: 'destroyed',
            destroyed_at: '2026-12-06T12:02:00Z',
            destroyed_by: 'owner',
            lost_rounds: 0,
          },
          executors: null,
          release: null,
        },
      },
    ],
    pools: [{
      id: 'pool-gpu',
      name: 'GPU 弹性池',
      description: '训练算力池',
      project_ids: null,
      max_nodes: 8,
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
      idle_nodes: 1,
      busy_nodes: 0,
      queued_tasks: 0,
    }],
    invites: [],
  };
}

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('account details restore the opener or the account filters when the row disappears; tabs support arrow keys', async () => {
  const data = accountsFixture();
  const { user } = open('#/compute', call => {
    if (call.path === '/api/accounts') return data;
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    return undefined;
  });
  await screen.findByRole('button', { name: '主力 Codex' });
  for (const name of ['主力 Codex', '账号详情 · 主力 Codex']) {
    const trigger = screen.getByRole('button', { name });
    await user.click(trigger);
    expect(await screen.findByRole('dialog')).toBeVisible();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
  }
  const tabs = screen.getAllByRole('tab');
  tabs[0]!.focus();
  await user.keyboard('{ArrowRight}');
  expect(tabs[1]).toHaveFocus();
  expect(tabs.map(tab => tab.tabIndex)).toEqual([-1, 0, -1, -1]);
  await user.keyboard('{End}');
  expect(tabs[3]).toHaveFocus();
  await user.keyboard('{Home}');
  expect(tabs[0]).toHaveFocus();

  await user.click(await screen.findByRole('button', { name: '主力 Codex' }));
  await screen.findByRole('dialog');
  const original = data.accounts;
  data.accounts = data.accounts.filter(account => account.id !== LOGIN_1);
  act(() => shellStream().emit('changed', { domain: 'accounts' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '全部执行器' })).toHaveFocus());
  data.accounts = original;
  act(() => shellStream().emit('changed', { domain: 'accounts' }));
  await screen.findByText('主力 Codex', { selector: 'tr button' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a confirmed account save updates the drawer and survives reopening while fleet refresh is pending', async () => {
  const data = accountsFixture();
  const fleetRead = deferred();
  const original = { ...data.accounts[0]!, config_version: 'a'.repeat(64) };
  const saved = { ...original, name: '交付账号', config_version: 'b'.repeat(64) };
  data.accounts[0] = original;
  let wrote = false;
  const { user, calls, waiting } = open('#/compute', call => {
    if (call.path === '/api/accounts') return structuredClone(data);
    if (call.path === '/api/machines') return wrote ? fleetRead.promise : { machines: [], pools: [], invites: [] };
    if (call.path === `/api/accounts/${LOGIN_1}` && call.method === 'PUT') {
      wrote = true;
      data.accounts[0] = saved;
      return { account: saved, created: false };
    }
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: original.name }));
  const name = await screen.findByLabelText('名字');
  await user.clear(name);
  await user.type(name, saved.name);
  await user.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: '保存' }).at(-1)!);
  try {
    await waitFor(() => expect(waiting('/api/machines')).toBeGreaterThan(0));
    expect(await screen.findByText('已保存', { selector: '[role=status]' })).toBeVisible();
    expect(screen.queryByText('有改动还没保存')).toBeNull();
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1);
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: saved.name }));
    expect(await screen.findByLabelText('名字')).toHaveValue(saved.name);
  } finally {
    fleetRead.resolve({ machines: [], pools: [], invites: [] });
  }
});

test('an unreadable save reply keeps the draft and a successful read confirms it without a second write', async () => {
  const data = accountsFixture();
  const saved = { ...data.accounts[0]!, max_runs: 3, config_version: 'b'.repeat(64) };
  const verifyRead = deferred();
  let wrote = false;
  let checks = 0;
  const { user, calls } = open('#/compute', call => {
    if (call.path === '/api/accounts') {
      if (!wrote) return data;
      if (++checks === 1) throw refusal('读不到账号', 503);
      return verifyRead.promise;
    }
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path === `/api/accounts/${LOGIN_1}` && call.method === 'PUT') {
      wrote = true;
      return {};
    }
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: saved.name }));
  const dialog = within(await screen.findByRole('dialog'));
  await user.click(dialog.getByRole('button', { name: '3 并行' }));
  await user.click(dialog.getAllByRole('button', { name: '保存' }).at(-1)!);
  expect(await dialog.findByText(/暂时无法确认是否保存/)).toBeVisible();
  expect(dialog.getByRole('button', { name: '3 并行' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(dialog.getByRole('button', { name: '核对保存结果' }));
  expect(await dialog.findByText(/暂时读不到主机上的账号设置/)).toBeVisible();
  expect(dialog.getByRole('button', { name: '3 并行' })).toHaveAttribute('aria-pressed', 'true');
  await user.click(dialog.getByRole('button', { name: '核对保存结果' }));
  const pending = await dialog.findByRole('button', { name: '核对中…' });
  expect(pending).toBeDisabled();
  verifyRead.resolve({ ...data, accounts: [saved, ...data.accounts.slice(1)] });
  expect(await dialog.findByText('已保存', { selector: '[role=status]' })).toBeVisible();
  expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1);
});

test('a refused write keeps the tier editor draft available to correct and save again', async () => {
  const data = accountsFixture();
  const original = data.accounts[0]!;
  const saved = { ...original, name: '修正后的账号' };
  let attempt = 0;
  const { user } = open('#/compute', call => {
    if (call.path === '/api/accounts') return data;
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path === `/api/accounts/${LOGIN_1}` && call.method === 'PUT') {
      if (++attempt === 1) throw refusal('账号名字已被使用');
      data.accounts[0] = saved;
      return { account: saved, created: false };
    }
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: original.name }));
  const dialog = within(await screen.findByRole('dialog'));
  const name = dialog.getByLabelText('名字');
  await user.clear(name);
  await user.type(name, '已存在的账号');
  const save = () => user.click(dialog.getAllByRole('button', { name: '保存' }).at(-1)!);
  await save();
  expect(await dialog.findByText('未保存。账号名字已被使用')).toBeVisible();
  expect(name).toHaveValue('已存在的账号');
  await user.clear(name);
  await user.type(name, saved.name);
  await save();
  expect(await dialog.findByText('已保存', { selector: '[role=status]' })).toBeVisible();
});

test('accounts tab shows remaining %, unread, gateway_unlimited, 401 relogin, and 429 without retry window; slots tab omits dispatch.presets UI', async () => {
  const { user } = open('#/v1/compute', (call) => {
    if (call.path === '/api/accounts') {
      const data = accountsFixture();
      return { ...data, accounts: data.accounts.map(acc => acc.id === LOGIN_1 ? {
        ...acc, status: { ...acc.status, rest: { until: '2027-01-01T04:00:00Z', reason: 'quota' } },
      } : acc) };
    }
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path === '/api/quota') {
      return {
        stale_ms: 60_000,
        logins: [{
          login_id: LOGIN_3,
          name: '限流 Gemini',
          machine: null,
          executor: 'gemini',
          status: { active_runs: 0, max_runs: 2, rest: null, usage: [{ window: '5h', used: 0.35, at: '2026-12-08T00:00:00Z' }] },
          read: { available: true, reading: false, tried_at: '2026-12-08T00:00:00Z', failure: null, limited: '限流，无重试窗口', retry_at: null },
        }],
      };
    }
    if (call.path === '/api/settings?include_internal=1') {
      return {
        settings: [
          { key: 'quota.warnPercent', group: 'accounts', title: '', help: '', type: 'number', default: 85, value: 85, restart: false, stored: false, overridden: false, updated_at: null, updated_by: null },
          { key: 'dispatch.maxRunsPerMachine', group: 'dispatch', title: '', help: '', type: 'number', default: 0, value: 0, restart: false, stored: false, overridden: false, updated_at: null, updated_by: null },
          { key: 'dispatch.presets', group: 'dispatch', title: '', help: '', type: 'presets', default: {}, value: {}, restart: false, stored: false, overridden: false, updated_at: null, updated_by: null },
        ],
        deployment: [],
        wecom: { secret_set: false },
        router: { state: 'idle' },
      };
    }
    if (call.path === '/api/config-proposals') return { proposals: [], agent_auto_apply: false };
    if (call.path === '/api/settings/dispatch.presets' && call.method === 'PUT') return { ok: true };
    if (call.path === '/api/dispatch/slots' && call.method === 'PUT') return { ok: true };
    return undefined;
  });

  // 1. Accounts & Quota tab assertions:
  expect(await screen.findByText('无限额 · 已用 $18.2', undefined, { timeout: 3000 })).toBeInTheDocument();
  const cooling = screen.getByRole('row', { name: /主力 Codex/ });
  // Compact read-only slot capsule replaces duplicate inline P1/P2/off radio matrix.
  expect(within(cooling).queryAllByRole('radio')).toHaveLength(0);
  const capsule = within(cooling).getByRole('link', { name: /标 P1/ });
  expect(capsule).toHaveAttribute('href', '#/compute?edit=slots');
  expect(within(cooling).getByText(/歇到/)).toBeInTheDocument();
  expect(within(cooling).queryByText(/429/)).toBeNull();
  expect(screen.getByText('401 需重登')).toBeInTheDocument();
  expect(within(screen.getByRole('row', {name:/限流 Gemini/})).getByText('65%')).toBeInTheDocument(); // 100 - 35 = 65% remaining!
  expect(screen.getAllByText('未读到').length).toBeGreaterThan(0);
  expect(await screen.findByText('429 限流 · 未返回重试窗口（保留旧读数）')).toBeInTheDocument();

  // 2. Switch to Dispatch Slots tab & verify dispatch.presets UI is removed while slot controls stay editable:
  expect(screen.getAllByRole('tab').map(tab => tab.getAttribute('aria-label'))).toEqual([
    '账号',
    '机器节点',
    '算力池',
    '用量与性能',
  ]);
  await user.click(screen.getByRole('link', { name: '编辑调度槽位' }));
  expect(await screen.findByRole('heading', { name: '配置调优提案' })).toBeInTheDocument();
  expect(screen.queryByText('派发预设')).toBeNull();
  expect(screen.queryByLabelText('预设标识')).toBeNull();
});

test('machine link confirms the exact client and retries only on the supported row', async () => {
  const data = machinesFixture();
  const machine = data.machines[0]!;
  const route = '/api/machines/gpu-blocked/follow-release';
  const release = { version:'1.7.0', at:'2026-12-01T12:00:00Z',
    upgrade:{ state:'failed', target:'1.7.1', detail:'磁盘不足' } };
  const { user, calls } = open('#/compute?tab=machines&machine=gpu-blocked', call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return { ...data, host_version:'1.7.1', machines:[
      {...machine, node:{...machine.node, reported_unknown:0, release, auto_update:true, release_check:'fresh'}},
      {...machine, uid:'other', id:'old', host:'旧设备', node:{...machine.node, reported_unknown:0, release, auto_update:true}},
    ] };
    if (call.path === route) return { state:'waiting', target:'1.7.1' };
    if (call.path === '/api/node/joins') return { joins: [] };
    return undefined;
  });
  const button = await screen.findByRole('button',{name:'重试升级'});
  expect(screen.getByText(/旧客户端未提供/)).toBeVisible();
  await user.click(button);
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('button',{name:'取消'})).toHaveFocus();
  expect(dialog.getByText(/1\.7\.0.*1\.7\.1/)).toBeVisible();
  expect(calls.some(call => call.path === route)).toBe(false);
  await user.click(dialog.getByRole('button',{name:'重试升级'}));
  await waitFor(() => expect(calls.filter(call => call.path === route)).toEqual([expect.objectContaining({
    body:{confirm:true,uid:'m-blocked',ticket:'fresh',version:'1.7.0',target:'1.7.1'},
  })]));
  expect(await screen.findByText(/等待客户端重新报版/)).toBeVisible();
});

test('machines tab enforces bounded_output & unverified blocking gates, distinguishes retained vs destroyed, and passes keep_external on retire', async () => {
  const { user, calls } = open('#/v1/compute?tab=machines', (call) => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return machinesFixture();
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
    if (call.path === '/api/machines/pool-node-live/retire' && call.method === 'POST') {
      return { ok: true, machine_id: 'pool-node-live', external_id: 'k8s', retire_sent: true };
    }
    return undefined;
  });

  // Recovery verification detects reported_unknown === 1 -> `部分已知` & locks destructive actions!
  expect(await screen.findByText('部分已知')).toBeInTheDocument();
  expect(screen.getByText(/接入审批和移除机器暂不可用/)).toBeInTheDocument();

  const blockedRow = within(document.querySelector<HTMLElement>('[data-machine-id="gpu-blocked"]')!);
  expect(blockedRow.getByText(/输出盘余量不足一轮预留/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: /查看首台/ }));
  expect(blockedRow.getByText(/输出盘可用 100/)).toHaveFocus();
  await user.click(blockedRow.getByText(/输出盘可用 100/));
  expect(blockedRow.getByText(/每轮预留 200/)).toBeVisible();
  expect(blockedRow.getByText(/可用 inode 9/)).toBeVisible();
  expect(blockedRow.getByText('待传输出有 2 个未知来源')).toBeVisible();
  expect(blockedRow.getByText('1 运行')).toBeVisible();
  expect(blockedRow.queryByRole('link', { name: '查看任务' })).toBeNull();
  expect(blockedRow.queryByRole('link', { name: /长程训练任务/ })).toBeNull();
  await user.click(blockedRow.getByRole('button', { name: /待传输出有 2 个未知来源/ }));
  expect(blockedRow.getByText(/核对.*节点/)).toBeVisible();
  await user.click(blockedRow.getByRole('button', { name: /移除机器/ }));
  const reason = screen.getByRole('dialog', { name: /移除机器/ });
  expect(within(reason).getByRole('link', { name: /长程训练任务/ })).toHaveAttribute('href', `#/dispatch?task=${BLOCKING_TASK}`);
  expect(within(reason).queryByRole('button', { name: '确认移除' })).toBeNull();
  await user.keyboard('{Escape}');

  // Switch to dedicated Pools tab: folds retained AND destroyed historical instances by default,
  // keeping primary pool card focused on active/retiring nodes only.
  await user.click(screen.getByRole('tab', { name: '算力池' }));
  const historyDisclosure = await waitFor(() => {
    const el = document.querySelector<HTMLDetailsElement>('[data-slot="pool-destroyed-history"]');
    expect(el).not.toBeNull();
    return el!;
  });
  expect(historyDisclosure.open).toBe(false);
  expect(within(historyDisclosure).getByText(/历史实例（2）/)).toBeInTheDocument();
  await user.click(within(historyDisclosure).getByText(/历史实例（2）/));
  expect(historyDisclosure.open).toBe(true);
  expect(within(historyDisclosure).getByText('已退池 · 外部实例已保留')).toBeInTheDocument();
  expect(within(historyDisclosure).getByText('已销毁')).toBeInTheDocument();
  const livePoolRow = document.querySelector<HTMLElement>('[data-pool-node="pool-node-live"]')!;
  await user.click(within(livePoolRow).getByText('实例标识'));
  expect(within(livePoolRow).getByText('k8s-pod-cluster-gpu-worker-000123456789abcdef')).toBeVisible();
  expect(calls).toEqual([]);
});

test('pool node retire dialog passes keep_external=true when recovery is confirmed', async () => {
  const cleanMachines = machinesFixture();
  // Remove the unverified machine so recovery state is `已确认`.
  cleanMachines.machines = cleanMachines.machines.filter((m) => m.id !== 'gpu-blocked');

  const { user, calls } = open('#/v1/compute?tab=pools', (call) => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return cleanMachines;
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
    if (call.path === '/api/machines/pool-node-live/retire' && call.method === 'POST') {
      return { ok: true, machine_id: 'pool-node-live', external_id: 'k8s', retire_sent: true };
    }
    return undefined;
  });

  expect(await screen.findByText('pool-node-live')).toBeInTheDocument();
  expect(screen.queryByText('恢复待核实状态')).toBeNull();
  const liveNode = document.querySelector('[data-pool-node="pool-node-live"]') as HTMLElement;
  await user.click(within(liveNode).getByRole('button', { name: '退池' }));

  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));
  await user.click(within(dialog!).getByRole('radio', { name: /保留/ }));
  await user.click(within(dialog!).getByRole('button', { name: '确认退池' }));

  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/machines/pool-node-live/retire',
    method: 'POST',
    body: { keep_external: true },
  }));
});

test('machines tab surfaces v7 isolation capability and Host trust state and saves/revokes external_isolation_trust via PUT /api/machines/:id', async () => {
  const isoMachines = {
    machines: [
      {
        id: 'iso-trusted',
        uid: 'm-iso-1',
        host: 'iso-trusted',
        note: null,
        active_runs: 0,
        node: {
          node_id: 'node-iso-1',
          platform: 'linux',
          joined_at: '2026-12-08T00:00:00Z',
          last_seen_at: '2026-12-08T01:00:00Z',
          connected: true,
          reported_runs: 0,
          reported_unknown: 0,
          source: null,
          ephemeral: false,
          scope: null,
          ends: null,
          executors: null,
          release: null,
          isolation: {
            nodeId: 'node-iso-1',
            supported: true,
            mechanisms: ['linux_namespace', 'container'],
            modelTransportEndpoint: 'http://127.0.0.1:9999',
            isolatedTempDir: '/tmp/tycho-iso',
            filteredReadonlyMounts: true,
            emptyHome: true,
            envAllowlist: true,
            isolatedNetwork: true,
            inheritToChildren: true,
            separateModelTransport: true,
            noSharedNativeSession: true,
            noPlugins: true,
            noHostCredentials: true,
            startupProbe: {
              bootId: 'boot-gen-2026-01',
              probedAt: '2026-12-08T00:55:00Z',
              passed: true,
              mechanism: 'linux_namespace',
              checks: { emptyHome: true },
            },
          },
          isolation_trust: {
            nodeId: 'node-iso-1',
            trustedForExternalIsolation: true,
            allowedMechanisms: ['linux_namespace'],
            expectedBootId: 'boot-gen-2026-01',
          },
        },
      },
      {
        id: 'iso-stale',
        uid: 'm-iso-2',
        host: 'iso-stale',
        note: null,
        active_runs: 0,
        node: {
          node_id: 'node-iso-2',
          platform: 'linux',
          joined_at: '2026-12-08T00:00:00Z',
          last_seen_at: '2026-12-08T01:00:00Z',
          connected: true,
          reported_runs: 0,
          reported_unknown: 0,
          source: null,
          ephemeral: false,
          scope: null,
          ends: null,
          executors: null,
          release: null,
          isolation: {
            nodeId: 'node-iso-2',
            supported: true,
            mechanisms: ['container'],
            modelTransportEndpoint: 'http://127.0.0.1:9999',
            isolatedTempDir: '/tmp/tycho-iso',
            filteredReadonlyMounts: true,
            emptyHome: true,
            envAllowlist: true,
            isolatedNetwork: true,
            inheritToChildren: true,
            separateModelTransport: true,
            noSharedNativeSession: true,
            noPlugins: true,
            noHostCredentials: true,
            startupProbe: {
              bootId: 'boot-gen-new',
              probedAt: '2026-12-08T00:55:00Z',
              passed: true,
              mechanism: 'container',
              checks: { emptyHome: true },
            },
          },
          isolation_trust: {
            nodeId: 'node-iso-2',
            trustedForExternalIsolation: true,
            allowedMechanisms: ['container'],
            expectedBootId: 'boot-gen-old',
          },
        },
      },
    ],
    pools: [],
    invites: [],
  };

  const { user, calls } = open('#/v1/compute?tab=machines', (call) => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return isoMachines;
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
    if (call.path.startsWith('/api/machines/') && call.method === 'PUT') return { machine: isoMachines.machines[1] };
    return undefined;
  });

  await screen.findByRole('rowheader', { name: /iso-stale/ });
  expect(screen.queryByText('信任待核验')).toBeNull();

  // Open isolation config dialog on stale machine, adopt current boot ID, and save.
  const staleRow = document.querySelector('[data-machine-id="iso-stale"]') as HTMLElement;
  await user.click(within(staleRow).getByText('机器管理'));
  await user.click(within(staleRow).getByRole('button', { name: '隔离信任' }));

  const dialog = screen.getByRole('dialog');
  expect(dialog).not.toBeNull();
  expect(within(dialog!).getByText('信任待核验')).toBeVisible();
  expect(within(dialog!).getByText(/与主机授信记录不一致/)).toBeInTheDocument();
  await user.click(within(dialog!).getByRole('button', { name: '保存信任配置' }));

  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/machines/iso-stale',
    method: 'PUT',
    body: {
      external_isolation_trust: {
        nodeId: 'node-iso-2',
        trustedForExternalIsolation: true,
        allowedMechanisms: ['container'],
        expectedBootId: 'boot-gen-new',
      },
    },
  }));

  // Revoke trust on trusted machine sends `external_isolation_trust: null`.
  const trustedRow = document.querySelector('[data-machine-id="iso-trusted"]') as HTMLElement;
  await user.click(within(trustedRow).getByText('机器管理'));
  await user.click(within(trustedRow).getByRole('button', { name: '隔离信任' }));
  const revokeDialog = screen.getByRole('dialog');
  expect(revokeDialog).not.toBeNull();
  expect(within(revokeDialog!).getByText('隔离受信任 · Linux 命名空间')).toBeVisible();
  await user.click(within(revokeDialog).getByRole('button', { name: '撤销信任' }));
  const confirmRevoke = within(revokeDialog).getByRole('dialog', { name: '撤销信任' });
  await user.click(within(confirmRevoke).getByRole('button', { name: '撤销信任' }));

  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/machines/iso-trusted',
    method: 'PUT',
    body: { external_isolation_trust: null },
  }));
});

test('Wave 3B compute-pool panel renders redacted provider, dual-gate park blocks, native <dialog> cancel focus, and park/wake/reconcile calls without bare ULIDs', async () => {
  const ULID_RES_PARKED = '01M99RESPK2222222222222222';
  const ULID_OP = '01M99OP0013333333333333333';
  const machinesData = {
    ...machinesFixture(),
    pools: [
      {
        id: 'pool-gpu',
        name: 'GPU 算力池',
        description: '弹性休眠演示池',
        project_ids: null,
        max_nodes: 4,
        trust_local_executors: [],
        tier_defaults: null,
        token_prefix: 'tp',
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
        provider: {
          status: 'ready',
          configured: true,
          supported: true,
          kind: 'cluster-api',
          has_secret: true,
          config_keys: ['endpoint', 'namespace'],
          capabilities: { wake: true, sleep: true, destroy: false, idempotentOps: true, authoritativeStatus: true },
          reason: null,
        },
        compute: {
          instances: 3,
          active: 1,
          parked: 1,
          destroyed: 0,
          unknown: 1,
          needs_verification: 1,
          open_operations: 1,
        },
      },
    ],
  };

  const poolComputePayload = {
    pool_id: 'pool-gpu',
    provider: machinesData.pools[0]!.provider,
    instances: [
      {
        pool_id: 'pool-gpu',
        resource_uid: 'inst-gpu-01',
        machine_uid: 'm-p1',
        state: 'active',
        revision: 5,
        last_idle_at: '2026-12-08T01:00:00Z',
        observed_at: '2026-12-08T01:05:00Z',
        needs_verification: false,
        verification_reason: null,
        provider_configured: true,
        open_operation: null,
        park_eligibility: {
          eligible: false,
          blocks: ['active_runs', 'idle_too_short'],
          idle_ms: 240_000,
          required_idle_ms: 900_000,
        },
      },
      {
        pool_id: 'pool-gpu',
        resource_uid: ULID_RES_PARKED,
        machine_uid: null,
        state: 'parked',
        revision: 3,
        last_idle_at: '2026-12-08T00:10:00Z',
        observed_at: '2026-12-08T01:00:00Z',
        needs_verification: false,
        verification_reason: null,
        provider_configured: true,
        open_operation: null,
        park_eligibility: {
          eligible: false,
          blocks: ['state_not_active'],
          idle_ms: null,
          required_idle_ms: 900_000,
        },
      },
      {
        pool_id: 'pool-gpu',
        resource_uid: 'inst-gpu-03',
        machine_uid: null,
        state: 'unknown',
        revision: 7,
        last_idle_at: null,
        observed_at: '2026-12-08T01:02:00Z',
        needs_verification: true,
        verification_reason: 'provider timeout unconfirmed',
        provider_configured: true,
        open_operation: {
          id: ULID_OP,
          pool_id: 'pool-gpu',
          resource_uid: 'inst-gpu-03',
          expected_revision: 7,
          action: 'wake',
          state: 'unknown',
          intent_hash: 'h-1',
          provider_op_ref: null,
          reason: 'timeout',
          next_at: '2026-12-08T01:10:00Z',
          created_at: '2026-12-08T01:00:00Z',
          updated_at: '2026-12-08T01:02:00Z',
        },
        park_eligibility: null,
      },
    ],
    open_operations: [
      {
        id: ULID_OP,
        pool_id: 'pool-gpu',
        resource_uid: 'inst-gpu-03',
        expected_revision: 7,
        action: 'wake',
        state: 'unknown',
        intent_hash: 'h-1',
        provider_op_ref: null,
        reason: 'timeout',
        next_at: '2026-12-08T01:10:00Z',
        created_at: '2026-12-08T01:00:00Z',
        updated_at: '2026-12-08T01:02:00Z',
      },
    ],
    operations: [],
  };

  const { user, calls } = open('#/compute?tab=pools', (call) => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return machinesData;
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') {
      return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
    }
    if (call.path === '/api/pools/pool-gpu/compute?include_park_eligibility=1') {
      return poolComputePayload;
    }
    if (call.path === '/api/pools/pool-gpu/compute/park' && call.method === 'POST') {
      throw refusal('park blocked by active_runs, pending_outputs', 409, {
        code: 'PARK_BLOCKED',
        detail: { blocks: ['active_runs', 'pending_outputs', 'scheduled_wake'] },
      });
    }
    if (call.path === '/api/pools/pool-gpu/compute/wake' && call.method === 'POST') {
      return { ok: true, operation: poolComputePayload.open_operations[0], instance: poolComputePayload.instances[1], replayed: false, merged: false };
    }
    if (call.path === '/api/pools/pool-gpu/compute/reconcile' && call.method === 'POST') {
      return { ok: true, pool_id: 'pool-gpu', outcomes: [{ operation_id: ULID_OP, resource_uid: 'inst-gpu-03', state: 'confirmed', settled: true }] };
    }
    return undefined;
  });

  // Redacted provider summary rendered cleanly.
  const panel = await waitFor(() => {
    const el = document.querySelector('[data-pool-compute="pool-gpu"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(await within(panel).findByText('cluster-api')).toBeInTheDocument();
  expect(within(panel).getByText('已就绪')).toBeInTheDocument();
  expect(within(panel).getByText('凭据已引用')).toBeInTheDocument();
  expect(within(panel).getByText('配置项：endpoint, namespace')).toBeInTheDocument();

  expect(within(panel).getByText('受管实例 #2')).toBeInTheDocument();
  expect(document.body.textContent ?? '').not.toContain(ULID_RES_PARKED);
  expect(document.body.textContent ?? '').not.toContain(ULID_OP);

  const activeRow = within(panel.querySelector<HTMLElement>('[data-compute-instance="inst-gpu-01"]')!);
  expect(activeRow.queryByText('存在在途运行')).toBeNull();
  await user.click(activeRow.getByRole('button', { name: /休眠/ }));
  const blocked = within(screen.getByRole('dialog', { name: /休眠/ }));
  expect(blocked.getByText('存在在途运行')).toBeVisible();
  expect(blocked.getByText('空闲时长不足（已空闲 4 分钟，需满 15 分钟）')).toBeVisible();
  expect(blocked.getByText('还差约 11 分钟可休眠')).toBeVisible();
  await user.click(blocked.getByRole('button', { name: '重新核实' }));
  expect(calls.some(call => call.path.endsWith('/park') && call.method === 'POST')).toBe(false);
  await user.keyboard('{Escape}');

  // Wake opens native `<dialog>` (Cancel focused first) and submits exact payload.
  const parkedRow = panel.querySelector(`[data-compute-instance="${ULID_RES_PARKED}"]`) as HTMLElement;
  await user.click(within(parkedRow).getByRole('button', { name: '唤醒' }));
  const wakeDialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(wakeDialog).not.toBeNull();
  expect(document.activeElement).toBe(within(wakeDialog!).getByRole('button', { name: '取消' }));
  await user.click(within(wakeDialog!).getByRole('button', { name: '确认唤醒' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/pools/pool-gpu/compute/wake',
    method: 'POST',
    body: { resource_uid: ULID_RES_PARKED, expected_revision: 3 },
  }));

  // Reconcile on unknown instance sends exact operation_id payload.
  const unknownRow = panel.querySelector('[data-compute-instance="inst-gpu-03"]') as HTMLElement;
  await user.click(within(unknownRow).getByRole('button', { name: '核实状态' }));
  const recDialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(recDialog).not.toBeNull();
  await user.click(within(recDialog!).getByRole('button', { name: '立即核实' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/pools/pool-gpu/compute/reconcile',
    method: 'POST',
    body: { operation_id: ULID_OP },
  }));
});

test.each([
  [`tab=accounts&account=${LOGIN_2}`, 'data-account-key', LOGIN_2],
  ['tab=machines&machine=gpu-blocked', 'data-machine-id', 'gpu-blocked'],
  ['tab=machines&machine=pool-node-live', 'data-pool-node', 'pool-node-live'],
  ['tab=machines&pool=pool-gpu', 'data-pool-id', 'pool-gpu'],
])('object deep link %s focuses the corresponding row', async (query, attribute, value) => {
  open('#/compute?' + query, call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return machinesFixture();
    if (call.path === '/api/quota') return { logins: [] };
    return undefined;
  });
  await waitFor(() => expect(document.activeElement).toHaveAttribute(attribute, value));
});

test.each([[0], [0, 3]])('concurrency targets only the selected member IDs %j with priority in the same pending draft', async (...indices: number[]) => {
  const machines = Array.from({ length: 7 }, (_, i) => ({
    id: 'h' + i, uid: 'uid' + i, host: 'h' + i, node: { connected: i > 0 },
    logins: [{ id: 'login' + i, name: 'h' + i + '/codex', configured: true, signed_in: true,
      executor: 'codex', account_label: 'team@test', max_runs: i === 0 ? 1 : 2,
      status: { active_runs: 0, rest: null, usage: [] } }],
  }));
  const { user, calls } = open('#/compute', call => {
    if (call.path === '/api/accounts') return { ...accountsFixture(), accounts: [], login_groups: [machines.flatMap(m => m.logins.map(l => l.id))], dispatch_slots: { standard: { p1: [], p2: [], off: [] } } };
    if (call.path === '/api/machines') return { machines, pools: [], invites: [] };
    if (call.path === '/api/quota') return { logins: [] };
    if (call.path === '/api/dispatch/slots' && call.method === 'PUT') return { ok: true };
    if (call.path.endsWith('/max-runs') && call.method === 'PUT') {
      const id = call.path.split('/')[3]!;
      const login = machines.flatMap(m => m.logins).find(l => l.id === id)!;
      login.max_runs = (call.body as { max_runs: number }).max_runs;
      return { login_id: id, max_runs: login.max_runs };
    }
    return undefined;
  });
  await user.click(await screen.findByRole('link', { name: '编辑调度槽位' }));
  await user.click(await screen.findByRole('radio', { name: /首选/ }));
  await user.click(screen.getByText(/混合值.*7/));
  for (const i of indices) await user.click(screen.getByRole('checkbox', { name: 'h' + i }));
  await user.selectOptions(screen.getByLabelText('选中成员的并发上限'), '6');
  expect(calls.some(c => c.method === 'PUT')).toBe(false);
  await user.click(screen.getByRole('button', { name: `应用 ${indices.length + 1} 项更改` }));
  await waitFor(() => expect(calls.filter(c => c.path.endsWith('/max-runs')).map(c => c.path)).toEqual(indices.map(i => `/api/logins/login${i}/max-runs`)));
  expect(calls.some(c => c.path === '/api/dispatch/slots' && c.method === 'PUT')).toBe(true);
});

test('slots tab folds decided config proposals by default while keeping pending proposals expanded', async () => {
  const { user, calls } = open('#/compute?tab=slots', call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path === '/api/settings') return { settings: [] };
    if (call.path === '/api/config-proposals') {
      return {
        agent_auto_apply: false,
        proposals: [
          { id: 'prop-pending', created_at: '2026-12-09T10:00:00Z', scope: 'global', project_id: null, project_name: null, proposer: 'ty', reason: '提升标准档首选稳定性', status: 'pending', summary: '调整标准档 P1 顺序', before_text: 'p1: a', after_text: 'p1: b', decided_at: null, decided_by: null, decision_note: null },
          { id: 'prop-applied', created_at: '2026-12-08T10:00:00Z', scope: 'global', project_id: null, project_name: null, proposer: 'ty', reason: '历史已应用调优', status: 'applied', summary: '历史调优记录', before_text: 'old', after_text: 'new', decided_at: '2026-12-08T11:00:00Z', decided_by: 'owner', decision_note: null },
        ],
      };
    }
    if (call.path === '/api/config-proposals/prop-pending/approve' && call.method === 'POST') return { ok: true };
    return undefined;
  });

  expect(await screen.findByText('调整标准档 P1 顺序')).toBeVisible();
  const decidedDisclosure = document.querySelector<HTMLDetailsElement>('[data-slot="v1-compute-decided-proposals"]');
  expect(decidedDisclosure).not.toBeNull();
  expect(decidedDisclosure!.open).toBe(false);
  expect(within(decidedDisclosure!).getByText('已处理提案（1）')).toBeInTheDocument();
  await user.click(within(decidedDisclosure!).getByText('已处理提案（1）'));
  expect(decidedDisclosure!.open).toBe(true);
  expect(within(decidedDisclosure!).getByText('历史调优记录')).toBeVisible();

  await user.click(screen.getByRole('button', { name: '批准并生效' }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/api/config-proposals/prop-pending/approve', body: {} }));
});

test('pool edit preserves the actual allowed agents and addresses only that pool when rotating a token', async () => {
  const pool = { ...machinesFixture().pools[0]!, project_ids: ['agent-blue'], max_nodes: 7 };
  const { user, calls } = open('#/compute?pool=pool-gpu', call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return { ...machinesFixture(), pools: [pool] };
    if (call.path === '/api/projects') return { projects: [{ id: 'agent-blue', name: '蓝组' }, { id: 'agent-gray', name: '灰组' }] };
    if (call.path === '/api/pools/pool-gpu' && call.method === 'PUT') return { pool };
    if (call.path === '/api/pools/pool-gpu/token/rotate') return { token: 'example-new-token' };
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: '管理算力池' }));
  const dialog = screen.getByRole('dialog', { name: '管理算力池' });
  expect(await within(dialog).findByRole('checkbox', { name: '蓝组' })).toBeChecked();
  expect(within(dialog).getByRole('checkbox', { name: '灰组' })).not.toBeChecked();
  await user.click(within(dialog).getByRole('checkbox', { name: '灰组' }));
  await user.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'PUT', path: '/api/pools/pool-gpu', body: {
    name: pool.name, description: pool.description, max_nodes: 7, project_ids: ['agent-blue', 'agent-gray'],
  } }));
  await user.click(await screen.findByRole('button', { name: '管理算力池' }));
  await user.click(screen.getByRole('button', { name: '轮换加入令牌' }));
  const confirmation = await screen.findByRole('dialog', { name: '轮换加入令牌' });
  await user.click(within(confirmation).getByRole('button', { name: '轮换加入令牌' }));
  expect(await screen.findByText('example-new-token')).toBeInTheDocument();
});

test('a local-only version does not claim to be the upstream stable release', async () => {
  const data = machinesFixture();
  open('#/compute?tab=machines', call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return { ...data, machines: [{
      ...data.machines[0], node: { ...data.machines[0]!.node, executors: { executors: [
        { executor: 'codex', installed: true, version: 'codex-cli 0.172.0' },
      ] } },
    }] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false }, upstream: {}, jobs: [], active_by_key: {} };
  });
  const fleet = (await screen.findByRole('heading', { name: '机器与执行器版本' })).closest('section')!;
  expect(await within(fleet).findByText('机群最高版本 · 0.172.0')).toBeVisible();
  expect(within(fleet).queryByText('已是最新稳定版')).toBeNull();
});

test('executor upgrade controls follow the Host gate and keep eligible machines actionable during local uncertainty', async () => {
  const data = machinesFixture();
  const template = data.machines[0]!;
  let hostBlock: 'recovering' | null = 'recovering';
  let readFailed = false;
  const { user, calls } = open('#/compute?tab=machines', call => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return { ...data, machines: ['待核实机', '空闲机', '另一台空闲机', '离线机'].map((host, i) => ({
      ...template, id: 'machine-' + i, uid: 'uid-' + i, host, note: host,
      node: { ...template.node, connected: i < 3, reported_unknown: i === 0 ? 1 : 0,
        executors: { executors: [{ executor: 'codex', installed: true, version: '0.173.0', update_supported: true }] } },
    })) };
    if (call.path === '/api/executors/updates') {
      if (readFailed) throw refusal('暂时不可用', 503);
      return {
        admission: { host_block: hostBlock, unverified_by_machine: { 'machine-0': 1 } },
        policy: { enabled: false }, upstream: { codex: { latest: '0.177.3' } }, jobs: [], active_by_key: {},
      };
    }
    if (call.path === '/api/executors/updates/run') return { queued: [{}] };
  });
  const fleet = within((await screen.findByRole('heading', { name: '机器与执行器版本' })).closest('section')!);
  const single = await fleet.findByRole('button', { name: '发起升级 空闲机 · Codex' });
  expect(single).toBeDisabled();
  expect(fleet.getByText('主机正在恢复清点，请稍后再升级。')).toBeVisible();

  hostBlock = null;
  act(() => shellStream().emit('changed', { domain: 'machines' }));
  await waitFor(() => expect(single).toBeEnabled());
  const blocked = fleet.getByRole('row', { name: /待核实机/ });
  expect(within(blocked).getByText('1 个轮次待核实')).toBeVisible();
  expect(within(blocked).getByRole('button', { name: '发起升级 待核实机 · Codex' })).toHaveAccessibleDescription('1 个轮次待核实');
  expect(within(blocked).getByRole('button', { name: '发起升级 待核实机 · Codex' })).toBeDisabled();
  expect(fleet.queryByRole('button', { name: '发起升级 离线机 · Codex' })).toBeNull();

  await user.click(single);
  let dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('将为 空闲机 升级到 0.177.3。安装位置有人使用时会自动排队。')).toBeVisible();
  await user.click(within(dialog).getByRole('button', { name: '确认升级' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(calls).toContainEqual({ method: 'POST', path: '/api/executors/updates/run',
    body: { executor: 'codex', machine_ids: ['machine-1'], outdated_only: true, target_version: '0.177.3', approvals: [['uid-1', '0.173.0', null]] } });

  const batch = fleet.getByRole('button', { name: '升级落后节点（2）' });
  await waitFor(() => expect(batch).toBeEnabled());
  await user.click(batch);
  dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('将为 空闲机, 另一台空闲机 升级到 0.177.3。安装位置有人使用时会自动排队。')).toBeVisible();
  readFailed = true;
  act(() => shellStream().emit('changed', { domain: 'machines' }));
  await waitFor(() => expect(within(dialog).getByRole('button', { name: '确认升级' })).toBeDisabled());
  expect(calls.filter(call => call.path === '/api/executors/updates/run')).toHaveLength(1);
  readFailed = false;
  act(() => shellStream().emit('changed', { domain: 'machines' }));
  const confirm = within(dialog).getByRole('button', { name: '确认升级' });
  await waitFor(() => expect(confirm).toBeEnabled());
  await user.click(confirm);
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/api/executors/updates/run',
    body: { executor: 'codex', machine_ids: ['machine-1', 'machine-2'], outdated_only: true, target_version: '0.177.3', approvals: [['uid-1', '0.173.0', null], ['uid-2', '0.173.0', null]] } }));
});

test('a reported zero list price stays distinct from missing pricing in the total and chart', async () => {
  const dimensions = { day: '2026-12-09', source: 'run', project_id: null, project_dropped: false,
    role_id: null, tier: null, login_id: null, executor: 'claude', units: 1 };
  const { user } = open('#/compute?tab=usage', call => {
    if (call.path.startsWith('/api/usage?')) return {
      units: [{ ...dimensions, without_usage: 0, duration_ms: 10 }],
      usage: [{ ...dimensions, model: null, model_basis: null, input: 10, output: 1,
        cache_read: 0, cache_write: 0, list_cost_usd: 0, unpriced: 0 }],
      top_tasks: [], names: { projects: {}, roles: {}, logins: {} },
    };
  });
  const metric = await screen.findByRole('radio', { name: '标价折算' });
  await user.click(metric);
  expect(screen.queryByText(/暂无法绘制费用柱状图/)).toBeNull();
  expect(screen.getAllByText('$0').length).toBeGreaterThan(1);
});

test('inline slots refresh a conflicting version, keep unrelated disabled accounts and retry from the confirmed policy', async () => {
  const data = accountsFixture();
  data.dispatch_slots.standard.off.push('offline-account');
  const { user, calls } = open('#/compute', call => {
    if (call.path === '/api/accounts') return data;
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path === '/api/dispatch/slots' && call.method === 'PUT') {
      const body = call.body as { config_version: string; p1: string[]; p2: string[]; off: string[] };
      if (body.config_version === 'v-1') {
        data.dispatch_config_version = 'v-2';
        throw refusal('配置已更新', 409);
      }
      data.dispatch_slots.standard = { p1: body.p1, p2: body.p2, off: body.off };
      return { dispatch_config_version: 'v-3' };
    }
  });
  const row = within(await screen.findByRole('row', {name:/主力 Codex/}));
  await user.click(row.getByRole('button', { name: '主力 Codex' }));
  const drawer = within(await screen.findByRole('dialog', { name: '主力 Codex' }));
  const group = within(drawer.getAllByRole('radiogroup')[0]!);
  await user.click(group.getByRole('radio', {name:'p2'}));
  expect(await drawer.findByRole('alert')).toHaveTextContent('配置已更新');
  await waitFor(() => expect(group.getByRole('radio', {name:'p1'})).toBeChecked());
  await user.click(group.getByRole('radio', {name:'p2'}));
  await waitFor(() => expect(group.getByRole('radio', {name:'p2'})).toBeEnabled());
  expect(calls.filter(c => c.path === '/api/dispatch/slots').at(-1)?.body).toMatchObject({
    config_version:'v-2', tier:'standard', off:[LOGIN_2,'offline-account'], p2:[LOGIN_3,LOGIN_1],
  });
});

test('multi-member account expands a full-width colSpan sub-row grid with unbroken hostnames and working stepper', async () => {
  const hosts = ['WS-OFFICE-ALPHA', 'devubuntu-box', 'VM-0-6-debian', 'WorkstationPro', 'StudioMBPM5.local', '研究集群算力池', '生产工作空间算力池'];
  const machines = hosts.map((host, i) => ({
    id: `m-${i}`,
    uid: `uid-${i}`,
    host,
    node: { connected: i < 5 },
    logins: [{
      id: `login-gem-${i}`,
      name: `${host}/gemini`,
      configured: true,
      signed_in: true,
      executor: 'gemini',
      account_label: 'operator@example.com',
      max_runs: i === 1 ? 2 : 3,
      status: {
        active_runs: i === 0 ? 1 : 0,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.03, at: '2026-12-08T00:00:00Z' },
          { window: 'seven_day', used: 0.87, at: '2026-12-08T00:00:00Z' },
        ],
      },
    }],
  }));
  const { user, calls } = open('#/compute?tab=accounts', (call) => {
    if (call.path === '/api/accounts') {
      return {
        ...accountsFixture(),
        accounts: [],
        login_groups: [machines.flatMap(m => m.logins.map(login => login.id))],
        dispatch_slots: { standard: { p1: [], p2: [], off: [] }, light: { p1: [], p2: [], off: [] } },
      };
    }
    if (call.path === '/api/machines') return { machines, pools: [], invites: [] };
    if (call.path === '/api/quota') return { logins: [] };
    if (call.path.endsWith('/max-runs') && call.method === 'PUT') {
      const id = call.path.split('/')[3]!;
      const login = machines.flatMap(m => m.logins).find(l => l.id === id)!;
      login.max_runs = (call.body as { max_runs: number }).max_runs;
      return { login_id: id, max_runs: login.max_runs };
    }
    return undefined;
  });

  // Semantic quota tones: 5h=97% (success/emerald), 7d=13% (failed/coral red).
  const row = await screen.findByRole('row', { name: /operator@example\.com/ });
  const meters = row.querySelectorAll<HTMLElement>('[data-quota-meter="true"]');
  expect(Array.from(meters).map(el => el.dataset.quotaTone)).toEqual(['success', 'failed']);

  // Expand full-width colSpan sub-row with all 7 endpoints intact.
  const toggleBtn = row.querySelector<HTMLButtonElement>('[data-members-toggle]')!;
  expect(toggleBtn).toHaveTextContent('成员与机器 · 7');
  await user.click(toggleBtn);
  const subrow = document.querySelector<HTMLTableRowElement>('tr.compute-members-subrow');
  expect(subrow).not.toBeNull();
  const td = subrow!.querySelector('td');
  expect(td?.getAttribute('colspan')).toBe('8');
  for (const host of hosts) {
    expect(within(subrow!).getByText(host)).toBeVisible();
  }

  // Increment concurrency for devubuntu-box via compact stepper.
  const card = subrow!.querySelector<HTMLElement>('[data-member-card="login-gem-1"]')!;
  await user.click(within(card).getByRole('button', { name: '增加 devubuntu-box 并发上限' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/logins/login-gem-1/max-runs',
    method: 'PUT',
    body: { max_runs: 3 },
  }));
});

test('online denominator excludes destroyed pool tombstones and collapses 25 destroyed instances by default', async () => {
  const base = machinesFixture();
  const member = base.machines.find(m => m.id === 'pool-node-live')!;
  const draining = { ...member, id: 'pool-drain', uid: 'uid-drain', lifecycle: 'draining', node: { ...member.node, connected: true } };
  const tombstones = Array.from({ length: 25 }, (_, i) => ({
    id: `tombstone-${i}`,
    uid: `m-tomb-${i}`,
    host: `pool-node-gone-${i}`,
    note: null,
    pool_id: 'pool-gpu',
    lifecycle: 'retired',
    external_id: `ecs-dead-uuid-${i}-00112233445566778899`,
    node: {
      node_id: `n-tomb-${i}`,
      platform: 'linux',
      joined_at: '2026-12-01T00:00:00Z',
      last_seen_at: '2026-12-02T00:00:00Z',
      connected: false,
      reported_runs: 0,
      reported_unknown: 0,
      source: null,
      ephemeral: true,
      scope: null,
      ends: {
        material: { live: 0, live_until: null, ended_at: null, ended_why: null },
        drain_at: null,
        evidence_at: null,
        left_at: '2026-12-02T00:00:00Z',
        left_reason: 'destroyed',
        destroyed_at: '2026-12-02T00:05:00Z',
        destroyed_by: 'owner',
        lost_rounds: 0,
      },
      executors: null,
      release: null,
    },
  }));
  const offlinePermanent = {
    id: 'workstation-offline',
    uid: 'm-off-1',
    host: 'workstation-offline',
    note: null,
    active_runs: 0,
    node: {
      node_id: 'n-off-1',
      platform: 'linux',
      joined_at: '2026-12-01T00:00:00Z',
      last_seen_at: '2026-12-07T00:00:00Z',
      connected: false,
      reported_runs: 0,
      reported_unknown: 0,
      source: null,
      ephemeral: false,
      scope: null,
      ends: null,
      executors: null,
      release: null,
    },
  };
  const data = {
    ...base,
    machines: [...base.machines, offlinePermanent, draining, ...tombstones],
  };
  // A connected but draining member stays in the pool denominator only.
  // Retired/retained (pool-node-retained) + 26 destroyed tombstones are excluded from the denominator.
  const { user } = open('#/compute?tab=accounts', (call) => {
    if (call.path === '/api/accounts') return accountsFixture();
    if (call.path === '/api/machines') return data;
    if (call.path === '/api/quota') return { logins: [] };
    if (call.path === '/api/node/joins') return { joins: [] };
    if (call.path === '/api/executors/updates') return { policy: { enabled: false }, upstream: {}, jobs: [], active_by_key: {} };
    return undefined;
  });

  await waitFor(() => {
    const onlineSummary = document.querySelector('[data-summary-online]');
    expect(onlineSummary).not.toBeNull();
    expect(onlineSummary).toHaveTextContent('常驻机在线 1/2');
    expect(onlineSummary).toHaveTextContent('池节点在线 1/2');
  });

  await user.click(screen.getByRole('tab', { name: '算力池' }));
  const disclosure = await waitFor(() => {
    const el = document.querySelector<HTMLDetailsElement>('[data-slot="pool-destroyed-history"]');
    expect(el).not.toBeNull();
    return el!;
  });
  expect(disclosure.open).toBe(false);
  expect(document.querySelector('[data-pools-online-summary]')).toHaveTextContent('1/2');
  expect(document.querySelector('[data-pool-online-ratio]')).toHaveTextContent('1/2');
  expect(within(disclosure).getByText('历史实例（27）')).toBeInTheDocument();
  expect(screen.queryByText(/ecs-dead-uuid-/)).toBeNull();
});
