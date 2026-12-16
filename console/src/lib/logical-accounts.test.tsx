// Cross-surface anti-regression invariants proving Account logic (billing identity, quota,
// dispatch slots) is strictly decoupled from Machine / NodePool compute surfaces across:
//   - resolveLogicalAccounts (`console/src/lib/logical-accounts.ts`)
//   - Scheduling policy
//   - AccountQuotaPopover (`console/src/components/account-quota-popover.tsx`)
//   - AccountsPage (`console/src/pages/accounts.tsx`)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, test } from 'vitest';
import { collectQuotaLogins } from '@/components/account-quota-popover';
import { ComputeSlotsTab } from '@/v1/compute/slots-tab';
import { accountMembers, effectiveSlots, slotOf, resolveLogicalAccounts, retainMemberSlots, unsignedPoolsForExecutor } from '@/lib/logical-accounts';
import type { AccountsAndMachines, Machine, MachineLogin, PoolLoginView } from '@/lib/types';
import { accountsOnlyQuery, accountsQuery } from '@/lib/queries';
import { IDLE_STATE, deferred, open, serve, type Call, type Handler } from '@/test/harness';

const FUTURE_7D = '2026-12-08T06:05:16.000Z';
const FUTURE_5H = '2026-12-02T17:05:16.000Z';

function makeMachineLogin(
  machine: string,
  partial: Partial<MachineLogin> & Pick<MachineLogin, 'id' | 'executor'>,
): MachineLogin {
  return {
    name: `${machine}/${partial.executor}`,
    can_route: false,
    router_reason: null,
    kind: 'machine',
    machine,
    configured: true,
    signed_in: true,
    usable_here: true,
    refused: false,
    permission_mode: null,
    timeout_ms: null,
    max_runs: null,
    queued_tasks: 0,
    tiers: {},
    status: { active_runs: 0, max_runs: null, rest: null, usage: [] },
    ...partial,
  };
}

function makePermMachine(id: string, connected: boolean, logins: MachineLogin[]): Machine {
  return {
    uid: `uid-${id}`,
    id,
    host: `${id}.local`,
    note: null,
    pool_id: null,
    node: {
      node_id: `nid-${id}`,
      platform: 'linux x64',
      joined_at: '2026-11-20T00:00:00Z',
      last_seen_at: '2026-12-02T12:00:00Z',
      connected,
      reported_runs: 0,
      reported_unknown: 0,
      source: null,
      ephemeral: false,
      scope: null,
      ends: null,
      executors: null,
      release: null,
    },
    logins,
  };
}

function makePoolNode(id: string, poolId: string, executors: string[], loggedIn = true): Machine {
  return {
    uid: `uid-${id}`,
    id,
    host: `${id}.local`,
    note: null,
    pool_id: poolId,
    node: {
      node_id: `nid-${id}`,
      platform: 'linux x64',
      joined_at: '2026-11-20T00:00:00Z',
      last_seen_at: '2026-12-02T12:00:00Z',
      connected: true,
      reported_runs: 0,
      reported_unknown: 0,
      source: null,
      ephemeral: true,
      scope: null,
      ends: null,
      executors: {
        at: '2026-12-02T12:00:00Z',
        executors: executors.map((executor) => ({
          executor,
          installed: true,
          version: executor === 'gemini' ? '1.5.21' : '1.0.0',
          // Mirror real production probes: gemini & dsh have no `loginStatus` command and report
          // `logged_in: null` even when authenticated (proving auth via identity/models/quota).
          logged_in: executor === 'codex' ? loggedIn : null,
          ...(loggedIn
            ? {
                identity: executor === 'dsh'
                  ? { routeLabel: 'lan-gw' }
                  : { accountLabel: 'user@g***.com', planLabel: executor === 'gemini' ? 'Google AI Ultra' : 'promax' },
              }
            : {}),
        })),
      },
      release: null,
    },
    logins: [],
  };
}

function makePoolLogin(
  poolId: string,
  poolName: string,
  executor: 'codex' | 'gemini' | 'dsh',
  opts: {
    signedIn: number;
    online: number;
    accountLabel?: string | null;
    planLabel?: string | null;
    routeLabel?: string | null;
    identityMixed?: boolean;
    usage?: NonNullable<PoolLoginView['status']>['usage'];
  },
): PoolLoginView {
  return {
    id: `pool:${poolId}:${executor}`,
    name: `${poolName}/${executor}`,
    pool_id: poolId,
    pool_name: poolName,
    executor,
    project_ids: null,
    member_count: opts.online,
    online_members: opts.online,
    signed_in_members: opts.signedIn,
    account_label: opts.accountLabel ?? null,
    plan_label: opts.planLabel ?? null,
    route_label: opts.routeLabel ?? null,
    identity_mixed: opts.identityMixed ?? false,
    tiers: {},
    permission_mode: null,
    timeout_ms: null,
    max_runs: null,
    can_route: false,
    queued_tasks: 0,
    status: {
      active_runs: 0,
      max_runs: null,
      rest: null,
      usage: opts.usage ?? [],
      rejected: false,
    },
  };
}

// Mirrors the real production topology that previously regressed into 10 bloated rows:
//   - 1 centralized Codex (`codex 账号`, user@g***.com promax, 7d 0% remaining)
//   - 5 permanent Gemini machines (same user@g***.com Google AI Ultra, 4/5 online)
//   - 1 permanent DSH machine on `lan-gw`
//   - 1 permanent DSH machine on `deepseek-official`
//   - 2 signed-in Compute Pools (`cluster` & `cluster-produce`) running the SAME Codex, Gemini, and DSH (`lan-gw`)
//   - 1 unsigned Compute Pool (`cluster-train`, 0/1 signed in)
function buildRealisticMultiPoolFixture(extraIdenticalPools = 0): AccountsAndMachines {
  const codexUsage = [{ window: 'seven_day', used: 1.0, resets_at: FUTURE_7D, at: '2026-12-02T12:20:00Z' }];
  const geminiUsage = [
    { window: 'seven_day', used: 0.23, resets_at: FUTURE_7D, at: '2026-12-02T12:20:00Z' },
    { window: 'five_hour', used: 0.35, resets_at: FUTURE_5H, at: '2026-12-02T12:20:00Z' },
  ];
  const dshUsage = [{ window: 'balance:CNY:39.84', used: 0, resets_at: null, at: '2026-12-02T12:20:00Z' }];

  const permMachines: Machine[] = [
    makePermMachine('workstation-1', true, [
      makeMachineLogin('workstation-1', { id: 'ml-gem-1', executor: 'gemini', account_label: 'user@g***.com', plan_label: 'Google AI Ultra', status: { active_runs: 0, max_runs: null, rest: null, usage: geminiUsage } }),
      makeMachineLogin('workstation-1', { id: 'ml-dsh-lan', executor: 'dsh', route_label: 'lan-gw', status: { active_runs: 0, max_runs: null, rest: null, usage: dshUsage } }),
    ]),
    makePermMachine('workstation-2', true, [
      makeMachineLogin('workstation-2', { id: 'ml-gem-2', executor: 'gemini', account_label: 'user@g***.com', plan_label: 'Google AI Ultra', status: { active_runs: 0, max_runs: null, rest: null, usage: geminiUsage } }),
    ]),
    makePermMachine('workstation-3', true, [
      makeMachineLogin('workstation-3', { id: 'ml-gem-3', executor: 'gemini', account_label: 'user@g***.com', plan_label: 'Google AI Ultra', status: { active_runs: 0, max_runs: null, rest: null, usage: geminiUsage } }),
    ]),
    makePermMachine('workstation-4', true, [
      makeMachineLogin('workstation-4', { id: 'ml-gem-4', executor: 'gemini', account_label: 'user@g***.com', plan_label: 'Google AI Ultra', status: { active_runs: 0, max_runs: null, rest: null, usage: geminiUsage } }),
    ]),
    makePermMachine('laptop-5', false, [
      makeMachineLogin('laptop-5', { id: 'ml-gem-5', executor: 'gemini', account_label: 'user@g***.com', plan_label: 'Google AI Ultra', status: { active_runs: 0, max_runs: null, rest: null, usage: geminiUsage } }),
      makeMachineLogin('laptop-5', { id: 'ml-dsh-official', executor: 'dsh', route_label: 'deepseek-official', status: { active_runs: 0, max_runs: null, rest: null, usage: dshUsage } }),
    ]),
  ];

  const poolNodes: Machine[] = [
    makePoolNode('cluster-dev', 'cluster', ['codex', 'gemini', 'dsh'], true),
    makePoolNode('cluster-research', 'cluster', ['codex', 'gemini', 'dsh'], true),
    makePoolNode('prod-pod-1', 'cluster-produce', ['codex', 'gemini', 'dsh'], true),
    makePoolNode('train-pod-1', 'cluster-train', ['codex', 'gemini'], false),
  ];

  const poolLogins: PoolLoginView[] = [
    makePoolLogin('cluster', '研究集群算力池', 'codex', { signedIn: 2, online: 2, accountLabel: 'user@g***.com', planLabel: 'promax', usage: codexUsage }),
    makePoolLogin('cluster', '研究集群算力池', 'gemini', { signedIn: 2, online: 2, accountLabel: 'user@g***.com', planLabel: 'Google AI Ultra', usage: geminiUsage }),
    makePoolLogin('cluster', '研究集群算力池', 'dsh', { signedIn: 2, online: 2, routeLabel: 'lan-gw' }),
    makePoolLogin('cluster-produce', '生产工作空间算力池', 'codex', { signedIn: 1, online: 1, accountLabel: 'user@g***.com', planLabel: 'promax', usage: codexUsage }),
    makePoolLogin('cluster-produce', '生产工作空间算力池', 'gemini', { signedIn: 1, online: 1, accountLabel: 'user@g***.com', planLabel: 'Google AI Ultra', usage: geminiUsage }),
    makePoolLogin('cluster-produce', '生产工作空间算力池', 'dsh', { signedIn: 1, online: 1, routeLabel: 'lan-gw' }),
    // Unsigned pool: MUST NOT spawn phantom account rows!
    makePoolLogin('cluster-train', '训练算力池', 'codex', { signedIn: 0, online: 1 }),
    makePoolLogin('cluster-train', '训练算力池', 'gemini', { signedIn: 0, online: 1 }),
  ];

  const codexGroup = ['acc-codex', 'pool:cluster:codex', 'pool:cluster-produce:codex'];
  const geminiGroup = ['ml-gem-1', 'ml-gem-2', 'ml-gem-3', 'ml-gem-4', 'ml-gem-5', 'pool:cluster:gemini', 'pool:cluster-produce:gemini'];
  const dshLanGroup = ['ml-dsh-lan', 'pool:cluster:dsh', 'pool:cluster-produce:dsh'];

  for (let i = 0; i < extraIdenticalPools; i++) {
    const pid = `extra-pool-${i}`;
    const pname = `扩展算力池 ${i + 1}`;
    poolNodes.push(makePoolNode(`${pid}-node-1`, pid, ['codex', 'gemini', 'dsh'], true));
    poolLogins.push(
      makePoolLogin(pid, pname, 'codex', { signedIn: 1, online: 1, accountLabel: 'user@g***.com', planLabel: 'promax', usage: codexUsage }),
      makePoolLogin(pid, pname, 'gemini', { signedIn: 1, online: 1, accountLabel: 'user@g***.com', planLabel: 'Google AI Ultra', usage: geminiUsage }),
      makePoolLogin(pid, pname, 'dsh', { signedIn: 1, online: 1, routeLabel: 'lan-gw' }),
    );
    codexGroup.push(`pool:${pid}:codex`);
    geminiGroup.push(`pool:${pid}:gemini`);
    dshLanGroup.push(`pool:${pid}:dsh`);
  }

  return {
    accounts: [
      {
        id: 'acc-codex',
        name: 'codex 账号',
        executor: 'codex',
        credential: 'set',
        signed_in: true,
        can_route: true,
        account_label: 'user@g***.com',
        plan_label: 'promax',
        permission_mode: null,
        timeout_ms: null,
        max_runs: null,
        tiers: {},
        queued_tasks: 0,
        status: { active_runs: 0, max_runs: null, rest: null, usage: codexUsage },
      },
    ],
    pool_logins: poolLogins,
    login_aliases: {},
    login_telemetry: {
      'acc-codex': { five_hour_tokens: 1_000, five_hour_runs: 1, day_tokens: 10_000, day_runs: 2, week_tokens: 20_000, week_runs: 4, total_tokens: 50_000, total_runs: 8, last_at: '2026-12-02T11:00:00Z' },
      'pool:cluster:codex': { five_hour_tokens: 500, five_hour_runs: 1, day_tokens: 5_000, day_runs: 1, week_tokens: 5_000, week_runs: 1, total_tokens: 5_000, total_runs: 1, last_at: '2026-12-02T12:10:00Z' },
      'pool:cluster-produce:codex': { five_hour_tokens: 200, five_hour_runs: 1, day_tokens: 2_000, day_runs: 1, week_tokens: 2_000, week_runs: 1, total_tokens: 2_000, total_runs: 1, last_at: '2026-12-02T12:15:00Z' },
      'ml-dsh-lan': { five_hour_tokens: 0, five_hour_runs: 0, day_tokens: 100_000, day_runs: 5, week_tokens: 100_000, week_runs: 5, total_tokens: 100_000, total_runs: 5, last_at: '2026-12-02T12:00:00Z' },
      'pool:cluster:dsh': { five_hour_tokens: 0, five_hour_runs: 0, day_tokens: 241_000_000, day_runs: 40, week_tokens: 241_000_000, week_runs: 40, total_tokens: 241_000_000, total_runs: 40, last_at: '2026-12-02T12:20:00Z' },
    },
    login_groups: [codexGroup, geminiGroup, dshLanGroup],
    dispatch_order: { light: [], standard: [] },
    dispatch_slots: {
      light: { p1: ['executor:dsh:lan-gw'], p2: ['acc-codex', 'executor:gemini', 'executor:dsh:deepseek-official'], off: [] },
      // Deliberately contains stale legacy `pool:*` keys to verify clean migration & scrubbing!
      standard: {
        p1: ['executor:gemini', 'acc-codex', 'executor:dsh:lan-gw', 'pool:cluster:gemini', 'pool:cluster-produce:gemini'],
        p2: ['executor:dsh:deepseek-official'],
        off: [],
      },
    },
    executors: ['codex', 'gemini', 'dsh'],
    permission_modes: {},
    tier_forms: {},
    provider_forms: {},
    credential_executors: ['codex'],
    account_logins: {},
    machines: [...permMachines, ...poolNodes],
    pools: [],
    invites: [],
  };
}

function renderWithQuery(ui: React.ReactElement, handler: Handler) {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter([{path:'*', element:ui}])} />
    </QueryClientProvider>,
  );
  return { ...service, client, user, ...view };
}

test('Account logic is strictly decoupled from Machine/Pool surfaces: 4 real accounts stay 4 rows across ALL views (zero pool duplication, zero unsigned phantoms)', () => {
  const page = buildRealisticMultiPoolFixture(0);

  const logical = resolveLogicalAccounts(page);
  const popoverItems = collectQuotaLogins(page);

  // Hard Invariant: EVERY surface produces the EXACT SAME 4 canonical logical accounts!
  expect(logical).toHaveLength(4);
  expect(popoverItems).toHaveLength(4);

  // Canonical dispatch slot keys contain ZERO `pool:*` bloat!
  expect(logical.map((e) => e.slotKey)).toEqual([
    'acc-codex',
    'executor:gemini',
    'executor:dsh:lan-gw',
    'executor:dsh:deepseek-official',
  ]);

  // Verify coverage attachment and summed telemetry across centralized + permanent + pool surfaces.
  const codex = logical.find((a) => a.executor === 'codex')!;
  expect(codex.uiKind).toBe('central');
  expect(codex.pools.map((p) => p.pool_id)).toEqual(['cluster', 'cluster-produce']);
  expect(codex.coverageBadge).toBe('全机 + 2 池');
  expect(codex.telemetry?.day_tokens).toBe(17_000); // 10k central + 5k cluster + 2k produce!

  const gemini = logical.find((a) => a.executor === 'gemini')!;
  expect(gemini.uiKind).toBe('group');
  expect(gemini.machines).toHaveLength(5);
  expect(gemini.pools.map((p) => p.pool_id)).toEqual(['cluster', 'cluster-produce']);
  expect(gemini.coverageBadge).toBe('5 机 + 2 池');

  const dshLan = logical.find((a) => a.slotKey === 'executor:dsh:lan-gw')!;
  expect(dshLan.uiKind).toBe('group');
  expect(dshLan.machines).toHaveLength(1);
  expect(dshLan.pools.map((p) => p.pool_id)).toEqual(['cluster', 'cluster-produce']);
  expect(dshLan.coverageBadge).toBe('1 机 + 2 池');
  expect(dshLan.telemetry?.day_tokens).toBe(241_100_000);

  const dshOfficial = logical.find((a) => a.slotKey === 'executor:dsh:deepseek-official')!;
  expect(dshOfficial.uiKind).toBe('machine');
  expect(dshOfficial.pools).toHaveLength(0);

  // Unsigned pools are NOT phantom accounts, yet stay discoverable for inline provisioning!
  expect(unsignedPoolsForExecutor(page, 'codex').map((p) => p.pool_id)).toEqual(['cluster-train']);
  expect(unsignedPoolsForExecutor(page, 'gemini').map((p) => p.pool_id)).toEqual(['cluster-train']);
});

test('Scale invariance: adding 10 more compute pools sharing the same subscriptions adds ZERO extra rows anywhere', () => {
  const baseline = buildRealisticMultiPoolFixture(0);
  const scaled = buildRealisticMultiPoolFixture(10);

  expect(resolveLogicalAccounts(scaled)).toHaveLength(resolveLogicalAccounts(baseline).length);
  expect(collectQuotaLogins(scaled)).toHaveLength(collectQuotaLogins(baseline).length);

  const codexScaled = resolveLogicalAccounts(scaled).find((a) => a.executor === 'codex')!;
  expect(codexScaled.pools).toHaveLength(12);
  expect(codexScaled.coverageBadge).toBe('全机 + 12 池');
});

test('Fail-closed separation: distinct pool subscription, mixed-identity pool, and unlabeled machines NEVER silently collapse', () => {
  const page = buildRealisticMultiPoolFixture(0);
  // 1. A 3rd pool signed into a DIFFERENT Gemini subscription -> MUST appear as its own distinct row!
  page.pool_logins!.push(
    makePoolLogin('gpu-team2', 'GPU 算力池', 'gemini', {
      signedIn: 1,
      online: 1,
      accountLabel: 'team2@corp.com',
      planLabel: 'Google AI Pro',
    }),
  );
  // 2. A pool with mixed identities across its pods -> MUST stay visible as its own warning row!
  page.pool_logins!.push(
    makePoolLogin('mixed-pool', '混登算力池', 'codex', {
      signedIn: 2,
      online: 2,
      identityMixed: true,
    }),
  );
  // 3. Two unlabeled route-less machine logins with no login_groups -> MUST stay 2 separate rows!
  page.machines.push(
    makePermMachine('mystery-a', true, [
      makeMachineLogin('mystery-a', { id: 'ml-claude-a', executor: 'claude' }),
    ]),
    makePermMachine('mystery-b', true, [
      makeMachineLogin('mystery-b', { id: 'ml-claude-b', executor: 'claude' }),
    ]),
  );

  const resolved = resolveLogicalAccounts(page);
  // 4 baseline + 1 distinct Gemini pool + 1 mixed Codex pool + 2 unlabeled Claude machines = 8
  expect(resolved).toHaveLength(8);
  expect(collectQuotaLogins(page)).toHaveLength(8);

  // Two distinct Gemini accounts must receive distinct non-colliding slot keys!
  const geminiAccounts = resolved.filter((a) => a.executor === 'gemini');
  expect(geminiAccounts).toHaveLength(2);
  expect(new Set(geminiAccounts.map((a) => a.slotKey)).size).toBe(2);
});

test('Saving scheduling policy scrubs legacy absorbed pool:* keys when saving canonical account priority', async () => {
  const page = buildRealisticMultiPoolFixture(0);
  const saved: { tier: string; p1: string[]; p2: string[]; off: string[] }[] = [];
  const { user } = renderWithQuery(<ComputeSlotsTab accountsPage={page} />, call => {
    if (call.path === '/api/dispatch/slots' && call.method === 'PUT') { saved.push(call.body as typeof saved[number]); return {}; }
    if (call.path === '/api/accounts') return page;
    if (call.path === '/api/machines') return { machines: page.machines, pools: page.pools, invites: [] };
    return undefined;
  });
  const group = screen.getAllByRole('radiogroup').find(el => el.closest('tr[data-account-key]')?.textContent?.includes('Gemini'))!;
  await user.click(within(group).getByRole('radio', { name: '后备' }));
  await user.click(screen.getByRole('button', { name: '应用 1 项更改' }));
  expect(saved).toHaveLength(1);
  expect(saved[0]!.tier).toBe('standard');
  expect(saved[0]!.p2).toContain('executor:gemini');
  // Legacy absorbed pool keys MUST be scrubbed so backend slot resolution follows `executor:gemini` cleanly!
  expect(saved[0]!.p1).not.toContain('pool:cluster:gemini');
  expect(saved[0]!.p1).not.toContain('pool:cluster-produce:gemini');
  expect(saved[0]!.p2).not.toContain('pool:cluster:gemini');
  // This stub accepted the write but returned the old order on the following GET.
  expect(await screen.findByRole('alert')).toHaveTextContent('未能核实已写入的成员设置');
});

test('Compute Accounts tab renders 4 unified logical accounts with zero pool duplication or unsigned phantoms', async () => {
  const page = buildRealisticMultiPoolFixture(0);
  open('#/accounts?login=pool:cluster:gemini', (call: Call) => {
    const pathname = new URL(call.path, 'http://test.local').pathname;
    if (pathname === '/api/state') return IDLE_STATE;
    if (pathname === '/api/accounts') return page;
    if (pathname === '/api/machines') return { machines: page.machines, pools: page.pools, invites: [] };
    if (pathname === '/api/quota') return { stale_ms: 60_000, logins: [] };
    if (pathname === '/api/settings') return { settings: [] };
    return undefined;
  });

  await screen.findByRole('heading', { level: 1, name: '账号与机器' });
  const rows = await waitFor(() => {
    const found = document.querySelectorAll('tr[data-account-key]');
    expect(found).toHaveLength(4);
    return Array.from(found);
  });
  const text = rows.map((r) => r.textContent ?? '').join('\n');
  expect(text).toContain('codex 账号');
  expect(text).not.toContain('研究集群算力池');
  expect(text).not.toContain('训练算力池');
});

test('dsh uses confirmed groups across route aliases and keeps unrelated logins on the same route separate', () => {
  const page = buildRealisticMultiPoolFixture(0);
  const base = page.accounts[0]!;
  page.accounts = [{ ...base, id: 'managed', name: 'Gateway', executor: 'dsh', account_label: null,
    tiers: { standard: { kind: 'content', text: 'provider: tycho' } }, status: { ...base.status!, usage: [] } }];
  page.pool_logins = [];
  page.machines = ['office', 'tycho', 'tycho'].map((route, i) => makePermMachine('worker-' + i, true, [
    makeMachineLogin('worker-' + i, { executor: 'dsh', route_label: route, id: 'machine-' + i,
      status: { active_runs: 0, max_runs: null, rest: null, usage: i ? [] : [
        { window: 'gateway_budget:office:$75/$100', used: .25, resets_at: null, at: new Date().toISOString() },
      ] } }),
  ]));
  page.login_groups = [['managed', 'machine-0']];
  const rows = resolveLogicalAccounts(page);
  expect(rows.map(r => r.memberLoginIds)).toEqual([['managed', 'machine-0'], ['machine-1'], ['machine-2']]);
  expect(rows[0]?.usage.map(w => w.used)).toEqual([.25]);
});

test('the account editor cannot undo a server separation just because masked labels are identical', () => {
  const page = buildRealisticMultiPoolFixture(0);
  page.login_groups = [];
  page.pool_logins = [];
  page.machines = ['one','two'].map(id => makePermMachine(id, true, [
    makeMachineLogin(id,{id,executor:'codex',account_label:page.accounts[0]!.account_label}),
  ]));
  expect(resolveLogicalAccounts(page).map(a=>a.memberLoginIds)).toEqual([['acc-codex'],['one'],['two']]);
});

test('two verified managed logins share one row with both caps and remain independently selectable', () => {
  const page = buildRealisticMultiPoolFixture();
  const primary = page.accounts[0]!;
  page.accounts.push({ ...primary, name: 'Alternate', id: 'second', max_runs: 4 });
  page.login_groups![0]!.push('second');
  const rows = resolveLogicalAccounts(page).filter(r => r.executor === 'codex');
  expect(rows).toHaveLength(1);
  expect(accountMembers(rows[0]!).map(m => [m.id, m.cap]).slice(0, 2)).toEqual([['acc-codex', null], ['second', 4]]);
  const restricted = resolveLogicalAccounts(page, { allowedLoginIds: new Set(['second', 'pool:cluster:codex']) });
  expect(restricted.map(r => r.memberLoginIds)).toEqual([['second', 'pool:cluster:codex']]);
  const slots = { p1: ['acc-codex'], p2: [], off: ['second'] };
  expect(retainMemberSlots(rows, slots, { p1: ['acc-codex'], p2: [], off: [] }, new Set(['another'])).off).toEqual(['second']);
  page.login_groups = undefined;
  expect(resolveLogicalAccounts(page).filter(a => a.executor === 'gemini')).toHaveLength(7);
});

test('an offline sibling cannot mask revoked managed access or supply role eligibility', () => {
  const page = buildRealisticMultiPoolFixture(0);
  page.accounts = [{ ...page.accounts[0]!, can_route: true, credential: 'rejected' }];
  page.pool_logins = [];
  const login = makeMachineLogin('office', { id: 'local', executor: 'codex', can_route: true });
  page.machines = [makePermMachine('office', false, [login])];
  page.login_groups = [['acc-codex', 'local']];
  expect(resolveLogicalAccounts(page)[0]).toMatchObject({ canRoute: false, needsRelogin: true, onlineMachines: [] });
  page.machines = [makePermMachine('office', true, [login])];
  expect(resolveLogicalAccounts(page)[0]).toMatchObject({ canRoute: true, needsRelogin: false, onlineMachines: ['office'], refreshLoginId: 'local' });
});

test('logical_accounts takes precedence and a restricted selector cannot import another member’s quota or slot', () => {
  const page = buildRealisticMultiPoolFixture(0);
  const first = page.accounts[0]!;
  const usage = [{ window: 'Current week (all models)', used: .78, resets_at: null, at: new Date().toISOString() }];
  page.accounts = [{ ...first, id: 'a', status: { ...first.status!, usage: [] } }];
  page.machines = ['b', 'c'].map(id => makePermMachine(id, true, [
    makeMachineLogin(id, { id, executor: first.executor, route_label: 'office' }),
  ]));
  page.pool_logins = [];
  page.login_groups = [['a','b','c']];
  page.logical_accounts = ['a','b','c'].map(id => ({
    key: id, slot_key: id, fallback_slot_keys: [], member_login_ids: [id], name: id,
    executor: first.executor, account_label: null, plan_label: null, route: id === 'a' ? null : 'office',
    identity_mixed: false, identity_verified: false, has_central_account: id === 'a',
    covered_machines: id === 'a' ? [] : [id], covered_pools: [], standing: 'usable', can_route: true,
    needs_relogin: false, resting: false, rest_until: null, primary_quota_window: null,
    usage, telemetry: null, refresh_login_id: id,
  }));
  page.dispatch_slots = { standard: { p1: [], p2: [], off: ['a', 'c'] } };
  const all = resolveLogicalAccounts(page);
  const chip = collectQuotaLogins(page);
  const allowed = resolveLogicalAccounts(page, { allowedLoginIds: new Set(['b']) });
  for (const rows of [all, chip, allowed]) {
    const slots = effectiveSlots(rows, page, 'standard');
    expect(rows.map(row => [row.memberLoginIds, slotOf(slots, row.slotKey), row.usage[0]?.used]))
      .toEqual(rows === allowed ? [[['b'], 'p2', .78]] : [[['a'], 'off', .78], [['b'], 'p2', .78], [['c'], 'off', .78]]);
  }
  expect(chip[1]?.sevenDay?.used).toBe(.78);
  const stale = [{ ...usage[0]!, used: 1, window: 'five_hour', at: new Date(Date.now() + 1000).toISOString() }];
  const reread = resolveLogicalAccounts(page, { usageByAccount: new Map([['a', stale]]) });
  expect(reread[0]?.usage).toEqual(chip[0]?.usage);
  expect(reread[0]?.resting).toBe(false);
  expect(allowed[0]?.identityVerified).toBe(false);
  page.logical_accounts = [{ ...page.logical_accounts[0]!, member_login_ids: ['a', 'b'], identity_verified: true }];
  const partial = resolveLogicalAccounts(page, {
    allowedLoginIds: new Set(['b']), usageByAccount: new Map([['b', usage]]),
  });
  expect(partial[0]).toMatchObject({ memberLoginIds: ['b'], usage: [], refreshLoginId: 'b' });
});

test('a late machines response cannot put the previous login back into a reconnected popover', async () => {
  const client = new QueryClient();
  const machines = deferred();
  const started = deferred();
  let reads = 0;
  serve(call => {
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts: [], dispatch_config_version: String(++reads) };
    if (call.path === '/api/machines') { started.resolve(null); return machines.promise; }
  });
  const full = client.fetchQuery(accountsQuery);
  await started.promise;
  const fresh = await client.fetchQuery(accountsOnlyQuery);
  expect(fresh.dispatch_config_version).toBe('2');
  machines.resolve({ machines: [], pools: [], invites: [] });
  await full;
  expect(client.getQueryData(accountsOnlyQuery.queryKey)).toEqual(fresh);
  client.clear();
});
