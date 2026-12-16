// Guards the compact quota summary and the expanded readings across login sources.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { AccountQuotaPopover } from '@/components/account-quota-popover';
import { refusal, serve, type Handler } from '@/test/harness';

function renderPopover(handler: Handler) {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AccountQuotaPopover />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...service, client, user, ...view };
}

const FUTURE_2H = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
const FUTURE_3D = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

function makeAccountsResponse(accounts: object[], machines: object[] = []): Handler {
  return (call) => {
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return { accounts, executors: ['codex', 'claude'], permission_modes: {}, tier_forms: {}, credential_executors: [] };
    }
    if (call.method === 'GET' && call.path === '/api/machines') {
      return { machines, invites: [] };
    }
    return undefined;
  };
}

test('the permanent quota control reports a failed read inside its popover', async () => {
  const { user } = renderPopover((call) => {
    if (call.path === '/api/accounts') throw refusal('未实现', 404);
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: /账号额度/ }));
  expect(await screen.findByText('未实现')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('renders compact provider remaining summary, opens upward popover with 5h/7d bars, and refreshes on 1-click check', async () => {
  let codexUsed = 0.28;
  const baseHandler = makeAccountsResponse([
    {
      id: 'acc-codex',
      name: 'Codex 主力',
      executor: 'codex',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [
          { window: 'five_hour', used: codexUsed, resets_at: FUTURE_2H, at: new Date().toISOString() },
          { window: 'seven_day', used: 0.15, resets_at: FUTURE_3D, at: new Date().toISOString() },
        ],
      },
    },
    {
      id: 'acc-claude',
      name: 'Claude 备用',
      executor: 'claude',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.14, resets_at: FUTURE_2H, at: new Date().toISOString() },
        ],
      },
    },
  ]);

  const { user, calls } = renderPopover((call) => {
    if (call.method === 'POST' && call.path === '/api/quota/refresh') {
      codexUsed = 0.4;
      return { stale_ms: 600_000, logins: [] };
    }
    if (call.method === 'GET' && call.path === '/api/accounts') {
      const base = baseHandler(call) as { accounts: { id: string; status: { usage: { window: string; used: number }[] } }[] };
      base.accounts[0]!.status.usage[0]!.used = codexUsed;
      return base;
    }
    return baseHandler(call);
  });

  // Codex has 5h=72% (>20%) and 7d=85% -> Scheme A surfaces 7d 85%; Claude only has 5h=86% -> surfaces 5h 86%.
  const trigger = await screen.findByRole('button', { name: /账号额度：Codex 7d 85% · Claude 5h 86%/ });
  expect(trigger).toHaveTextContent('Codex 7d 85% · Claude 5h 86%');

  await user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(within(dialog).getByText('Codex 主力')).toBeInTheDocument();
  expect(within(dialog).getByText('Claude 备用')).toBeInTheDocument();
  // Healthy rows signal standing via green status dots rather than repetitive "可用" badges.
  expect(within(dialog).getAllByRole('img', { name: '可用' })).toHaveLength(2);
  expect(dialog).toHaveTextContent('剩 72%');
  expect(dialog).toHaveTextContent('剩 85%');
  expect(within(dialog).getByRole('link', { name: '管理账号 →' })).toHaveAttribute('href', '/compute?tab=accounts');

  await user.click(within(dialog).getByRole('button', { name: '刷新 Codex 主力 额度' }));
  await waitFor(() => expect(calls).toEqual([{ path: '/api/quota/refresh', method: 'POST', body: { login_id: 'acc-codex' } }]));
  await waitFor(() => expect(dialog).toHaveTextContent('剩 60%'));

  await user.click(within(dialog).getByRole('button', { name: '刷新全部' }));
  await waitFor(() => expect(calls.at(-1)).toEqual({ path: '/api/quota/refresh', method: 'POST', body: { all: true } }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '账号与额度' })).toBeNull());
});

test('applies coral red tint when remaining < 20% and amber tint for 20-40% without grayscale desaturation', async () => {
  const { user } = renderPopover(makeAccountsResponse([
    {
      id: 'acc-low',
      name: '危急低额号',
      executor: 'codex',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [{ window: 'five_hour', used: 0.85, resets_at: FUTURE_2H, at: new Date().toISOString() }],
      },
    },
    {
      id: 'acc-warn',
      name: '预警额度号',
      executor: 'claude',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [{ window: 'five_hour', used: 0.7, resets_at: FUTURE_2H, at: new Date().toISOString() }],
      },
    },
  ]));

  const lowTrigger = await screen.findByRole('button', { name: /Codex 5h 15%/ });
  expect(lowTrigger.className).not.toContain('grayscale');
  expect(lowTrigger.querySelector('[data-tone="failed"]')).not.toBeNull();
  expect(lowTrigger.className).toContain('bg-failed-soft');

  await user.click(lowTrigger);
  const dialog = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(dialog.className).not.toContain('grayscale');
  expect(dialog).toHaveTextContent('剩 15%');
  expect(dialog).toHaveTextContent('剩 30%');
});

test('applies amber tint when remaining is in the 20-40% warning band', async () => {
  renderPopover(makeAccountsResponse([
    {
      id: 'acc-warn-only',
      name: '预警额度号',
      executor: 'claude',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [{ window: 'five_hour', used: 0.7, resets_at: FUTURE_2H, at: new Date().toISOString() }],
      },
    },
  ]));

  const warnTrigger = await screen.findByRole('button', { name: /Claude 5h 30%/ });
  expect(warnTrigger.className).not.toContain('grayscale');
  expect(warnTrigger.querySelector('[data-tone="waiting"]')).not.toBeNull();
  expect(warnTrigger.className).toContain('bg-waiting-soft');
});

test('prefers 7d weekly headroom by default and only escalates to 5h when 5h <= 20% and tighter than 7d', async () => {
  renderPopover(makeAccountsResponse([
    {
      id: 'acc-gemini-calm',
      name: 'Gemini 主力',
      executor: 'gemini',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.35, resets_at: FUTURE_2H, at: new Date().toISOString() },
          { window: 'seven_day', used: 0.11, resets_at: FUTURE_3D, at: new Date().toISOString() },
        ],
      },
    },
    {
      id: 'acc-codex-5h-tight',
      name: 'Codex 短窗告警',
      executor: 'codex',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: null,
        usage: [
          { window: 'five_hour', used: 0.88, resets_at: FUTURE_2H, at: new Date().toISOString() },
          { window: 'seven_day', used: 0.2, resets_at: FUTURE_3D, at: new Date().toISOString() },
        ],
      },
    },
  ]));

  const trigger = await screen.findByRole('button', { name: /Gemini 7d 89% · Codex 5h 12%/ });
  expect(trigger).toHaveTextContent('Gemini 7d 89% · Codex 5h 12%');
  expect(trigger.querySelector('[data-tone="failed"]')).not.toBeNull();
});

test('shows red dot and 限流冷却 / 需重登 badges when accounts are resting or rejected', async () => {
  const { user } = renderPopover(makeAccountsResponse([
    {
      id: 'acc-rest',
      name: '休眠号',
      executor: 'codex',
      credential: 'set',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: {
        active_runs: 0,
        max_runs: 2,
        rest: { until: FUTURE_2H, reason: 'rate limit' },
        usage: [{ window: 'five_hour', used: 1, resets_at: FUTURE_2H, at: new Date().toISOString() }],
      },
    },
    {
      id: 'acc-bad',
      name: '失效号',
      executor: 'claude',
      credential: 'rejected',
      can_route: true,
      tiers: {},
      permission_mode: null,
      timeout_ms: null,
      max_runs: null,
      queued_tasks: 0,
      status: { active_runs: 0, max_runs: 2, rest: null, usage: [], rejected: true },
    },
  ]));

  const trigger = await screen.findByRole('button', { name: /Codex 5h 0%/ });
  expect(trigger.querySelector('[data-tone="failed"]')).not.toBeNull();

  await user.click(trigger);
  const popover = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(within(popover).getByText('冷却中')).toBeInTheDocument();
  expect(within(popover).getByText('需重登')).toBeInTheDocument();
});

test('aggregates multi-machine local authorizations into one logical entry and renders ledger telemetry & gateway budgets', async () => {
  const { user } = renderPopover((call) => {
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return {
        accounts: [
          {
            id: 'acc-dsh',
            name: '天眼网关 DSH',
            executor: 'dsh',
            credential: 'set',
            can_route: false,
            tiers: {},
            permission_mode: null,
            timeout_ms: null,
            max_runs: null,
            queued_tasks: 0,
            status: {
              active_runs: 0,
              max_runs: 2,
              rest: null,
              usage: [{ window: 'gateway_budget:$75.00/$100', used: 0.25, resets_at: null, at: new Date().toISOString() }],
            },
          },
        ],
        login_groups: [['ml-kr-gem', 'ml-win-gem']],
        login_telemetry: {
          'ml-kr-gem': { five_hour_tokens: 45_000, five_hour_runs: 2, day_tokens: 120_000, day_runs: 5, last_at: new Date().toISOString() },
          'ml-win-gem': { five_hour_tokens: 15_000, five_hour_runs: 1, day_tokens: 30_000, day_runs: 2, last_at: new Date().toISOString() },
        },
        executors: ['dsh', 'gemini'],
        permission_modes: {},
        tier_forms: {},
        credential_executors: [],
      };
    }
    if (call.method === 'GET' && call.path === '/api/machines') {
      return {
        machines: [
          {
            id: 'kr',
            uid: 'u-kr',
            host: 'kr',
            note: null,
            node: { connected: true, node_id: 'n-kr', platform: 'linux', joined_at: null, last_seen_at: null, reported_runs: 0, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
            logins: [{ id: 'ml-kr-gem', name: 'kr/gemini', kind: 'machine', machine: 'kr', executor: 'gemini', account_label: 'team@gmail.com', configured: true, signed_in: true, can_route: true, router_reason: null, tiers: {}, permission_mode: null, timeout_ms: null, max_runs: null, status: { active_runs: 0, max_runs: 2, rest: null, usage: [] }, queued_tasks: 0, refused: false, usable_here: true }],
          },
          {
            id: 'DP-DM',
            uid: 'u-win',
            host: 'DP-DM',
            note: null,
            node: { connected: true, node_id: 'n-win', platform: 'win32', joined_at: null, last_seen_at: null, reported_runs: 0, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
            logins: [{ id: 'ml-win-gem', name: 'DP-DM/gemini', kind: 'machine', machine: 'DP-DM', executor: 'gemini', account_label: 'team@gmail.com', configured: true, signed_in: true, can_route: true, router_reason: null, tiers: {}, permission_mode: null, timeout_ms: null, max_runs: null, status: { active_runs: 0, max_runs: 2, rest: null, usage: [] }, queued_tasks: 0, refused: false, usable_here: true }],
          },
        ],
        invites: [],
      };
    }
    return undefined;
  });

  const trigger = await screen.findByRole('button', { name: /DSH 75%/ });
  await user.click(trigger);
  const popover = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(within(popover).getByText('网关额度')).toBeInTheDocument();
  expect(popover).toHaveTextContent('$75.00/$100');
  expect(within(popover).getByText('team@gmail.com')).toBeInTheDocument();
  expect(within(popover).getByText('Gemini')).toBeInTheDocument();
  expect(within(popover).getByText('2 机')).toBeInTheDocument();
  expect(popover).toHaveTextContent('24h 150.0k · 7 轮');
});

test('keeps multiple unverified or distinct agy (gemini) accounts separate in popover with independent balances', async () => {
  const now = new Date().toISOString();
  const { user } = renderPopover((call) => {
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return { accounts: [], executors: ['gemini'], permission_modes: {}, tier_forms: {}, credential_executors: [] };
    }
    if (call.method === 'GET' && call.path === '/api/machines') {
      return {
        machines: [
          {
            id: 'node-a', uid: 'u-a', host: 'node-a', note: null,
            node: { connected: true, node_id: 'n-a', platform: 'linux', joined_at: null, last_seen_at: null, reported_runs: 0, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
            logins: [{ id: 'ml-a', name: 'node-a/gemini', kind: 'machine', machine: 'node-a', executor: 'gemini', account_label: null, configured: true, signed_in: true, can_route: true, router_reason: null, tiers: {}, permission_mode: null, timeout_ms: null, max_runs: null, status: { active_runs: 0, max_runs: 2, rest: null, usage: [{ window: 'five_hour', used: 0.1, resets_at: null, at: now }] }, queued_tasks: 0, refused: false, usable_here: true }],
          },
          {
            id: 'node-b', uid: 'u-b', host: 'node-b', note: null,
            node: { connected: true, node_id: 'n-b', platform: 'linux', joined_at: null, last_seen_at: null, reported_runs: 0, reported_unknown: 0, source: null, ephemeral: false, scope: null, ends: null, executors: null, release: null },
            logins: [{ id: 'ml-b', name: 'node-b/gemini', kind: 'machine', machine: 'node-b', executor: 'gemini', account_label: null, configured: true, signed_in: true, can_route: true, router_reason: null, tiers: {}, permission_mode: null, timeout_ms: null, max_runs: null, status: { active_runs: 0, max_runs: 2, rest: null, usage: [{ window: 'five_hour', used: 0.7, resets_at: null, at: now }] }, queued_tasks: 0, refused: false, usable_here: true }],
          },
        ],
        invites: [],
      };
    }
    return undefined;
  });

  const trigger = await screen.findByRole('button', { name: /Gemini\(2\) 5h 30%/ });
  await user.click(trigger);
  const popover = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(popover).toHaveTextContent('剩 90%');
  expect(popover).toHaveTextContent('剩 30%');
});

test('closed popover stays active for SSE invalidateQueries so sidebar quota updates without reopening', async () => {
  let codexUsed = 0.2;
  const { client } = renderPopover((call) => {
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return {
        accounts: [{
          id: 'acc-codex-live',
          name: 'Codex',
          executor: 'codex',
          credential: 'set',
          can_route: true,
          tiers: {},
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          queued_tasks: 0,
          status: {
            active_runs: 0,
            max_runs: 2,
            rest: null,
            usage: [{ window: 'seven_day', used: codexUsed, resets_at: FUTURE_3D, at: new Date().toISOString() }],
          },
        }],
        executors: ['codex'],
        permission_modes: {},
        tier_forms: {},
        credential_executors: ['codex'],
      };
    }
    if (call.method === 'GET' && call.path === '/api/machines') {
      return { machines: [], invites: [] };
    }
    return undefined;
  });

  // Popover remains CLOSED while displaying initial 80%.
  expect(await screen.findByRole('button', { name: /Codex 7d 80%/ })).toBeInTheDocument();

  // Backend quota drops to 0% and SSE broadcasts `changed` -> client.invalidateQueries().
  codexUsed = 1.0;
  await client.invalidateQueries();

  // Closed popover observer MUST refetch and update the sidebar pill immediately!
  expect(await screen.findByRole('button', { name: /Codex 7d 0%/ })).toBeInTheDocument();
});

test('uses backend SSOT logical_accounts from /api/accounts without polling /api/machines', async () => {
  let machineGets = 0;
  const { user, calls } = renderPopover((call) => {
    if (call.path === '/api/quota') return { logins: [{
      login_id: 'ml-gemini-kr', aliases: [{ login_id: 'ml-gemini-dev' }, { login_id: 'pool:cluster:gemini' }],
      status: { active_runs: 4 },
    }] };
    if (call.method === 'GET' && call.path === '/api/machines') {
      machineGets += 1;
      return { machines: [], invites: [] };
    }
    if (call.method === 'GET' && call.path === '/api/accounts') {
      return {
        accounts: [],
        pool_logins: [{
          id: 'pool:cluster:gemini',
          name: '研究集群算力池 · Gemini',
          pool_id: 'cluster',
          pool_name: '研究集群算力池',
          executor: 'gemini',
          project_ids: null,
          tiers: {},
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          can_route: false,
          account_label: 'xaine@example.com',
          plan_label: 'Google AI Ultra',
          route_label: null,
          identity_mixed: false,
          member_count: 2,
          online_members: 2,
          signed_in_members: 2,
          status: {
            active_runs: 0,
            max_runs: null,
            rest: null,
            usage: [{ window: 'seven_day', used: 0.25, resets_at: FUTURE_3D, at: new Date().toISOString() }],
          },
          queued_tasks: 0,
        }],
        logical_accounts: [
          {
            key: 'ml-gemini-kr',
            slot_key: 'executor:gemini',
            fallback_slot_keys: [],
            member_login_ids: ['ml-gemini-kr', 'ml-gemini-dev', 'pool:cluster:gemini'],
            executor: 'gemini',
            name: 'xaine@example.com',
            account_label: 'xaine@example.com',
            plan_label: 'Google AI Ultra',
            route: null,
            identity_mixed: false,
            has_central_account: false,
            covered_machines: ['kr', 'dev-1'],
            covered_pools: ['cluster'],
            standing: 'usable',
            can_route: true,
            needs_relogin: false,
            resting: false,
            rest_until: null,
            primary_quota_window: { window: 'seven_day', used: 0.25, remaining_pct: 75, resets_at: FUTURE_3D, at: new Date().toISOString() },
            usage: [{ window: 'seven_day', used: 0.25, resets_at: FUTURE_3D, at: new Date().toISOString() }],
            telemetry: { five_hour_tokens: 1000, five_hour_runs: 1, day_tokens: 5000, day_runs: 3, week_tokens: 10000, week_runs: 5, total_tokens: 20000, total_runs: 10, last_at: new Date().toISOString() },
            refresh_login_id: 'ml-gemini-kr',
          },
        ],
        login_groups: [['ml-gemini-kr', 'ml-gemini-dev', 'pool:cluster:gemini']],
        login_aliases: {},
        login_telemetry: {},
        executors: ['gemini'],
        permission_modes: {},
        tier_forms: {},
        credential_executors: [],
      };
    }
    if (call.method === 'POST' && call.path === '/api/quota/refresh') {
      return { stale_ms: 600_000, logins: [] };
    }
    return undefined;
  });

  const trigger = await screen.findByRole('button', { name: /Gemini 7d 75%/ });
  expect(trigger).toHaveTextContent('Gemini 7d 75%');
  expect(machineGets).toBe(0);

  await user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '账号与额度' });
  await waitFor(() => expect(dialog).toHaveTextContent('在跑 4 轮'));
  expect(within(dialog).getByText('xaine@example.com')).toBeInTheDocument();
  expect(dialog).toHaveTextContent('剩 75%');

  await user.click(within(dialog).getByRole('button', { name: '刷新 xaine@example.com 额度' }));
  await waitFor(() => expect(calls).toEqual([{ path: '/api/quota/refresh', method: 'POST', body: { login_id: 'ml-gemini-kr' } }]));
  expect(machineGets).toBe(0);
});

test.each([
  { used: null, label: 'Codex 限流冷却', detail: '冷却中' },
  { used: 1, label: 'Codex 5h 0%', detail: '剩 0%' },
  { used: 0.4, label: 'Codex 5h 60%', detail: '剩 60%' },
])('the quota trigger and detail agree for $label', async ({ used, label, detail }) => {
  const { user } = renderPopover(makeAccountsResponse([{
    id: 'primary', name: '主账号', executor: 'codex', credential: 'set',
    status: { active_runs: 0, max_runs: 2,
      rest: used === null ? { until: FUTURE_2H, reason: 'rate limit' } : null,
      usage: used === null ? [] : [{ window: 'five_hour', used, resets_at: FUTURE_2H, at: new Date().toISOString() }],
    },
  }]));
  await user.click(await screen.findByRole('button', { name: `账号额度：${label}` }));
  const dialog = await screen.findByRole('dialog', { name: '账号与额度' });
  expect(dialog).toHaveTextContent(detail);
  if (used === null) expect(dialog).not.toHaveTextContent('0%');
});

test('keeps executor tags beside names and uses effective tier slots and live runs', async () => {
  const accounts = ['Codex', 'Gemini', 'DSH', 'Claude'].map((name, i) => ({
    id: name, name: name + ' 账号', executor: name.toLowerCase(), tiers: {}, credential: 'set',
    status: { active_runs: i === 0 ? 3 : 0, usage: [], rest: null },
  }));
  const { user } = renderPopover(call => {
    if (call.path === '/api/accounts') return { accounts, dispatch_slots: {
      standard: { p1: ['Codex', 'Claude'], p2: ['Gemini', 'DSH'], off: [] },
      light: { p1: ['Codex'], p2: ['Gemini', 'DSH'], off: ['Claude'] },
    } };
    if (call.path === '/api/machines') return { machines: [] };
  });
  await user.click(await screen.findByRole('button', { name: /账号额度/ }));
  const dialog = within(screen.getByRole('dialog'));
  for (const account of accounts) {
    expect(dialog.getByText(account.id, { exact: true })).toBeVisible();
    expect(dialog.getByRole('link', { name: account.name })).not.toHaveAttribute('title');
  }
  expect(screen.getByRole('dialog')).toHaveTextContent('在跑 3 轮');
  expect(screen.getByRole('dialog')).not.toHaveTextContent('在跑 0 轮');
  expect(dialog.getByText('P1', { exact: true })).toBeVisible();
  expect(dialog.getAllByText('P2', { exact: true })).toHaveLength(2);
  expect(dialog.getByText('标准 P1')).toBeVisible();
  expect(dialog.getByText('轻量 停用')).toBeVisible();
  expect(dialog.getByRole('link', { name: '调槽位' })).toHaveAttribute('href', '/compute?edit=slots');
});

test('shared readings count once while disabled and offline logins keep their own runs', async () => {
  const gets: string[] = [];
  const slots = { p1: [], p2: ['b'], off: ['a'] };
  const usage = [{ window: 'five_hour', used: .37, resets_at: FUTURE_2H }];
  const logical_accounts = ['a','b'].map((key, i) => ({
    key, name: '登录' + key, executor: 'claude', slot_key: key, fallback_slot_keys: [],
    member_login_ids: [key], has_central_account: !i, covered_pools: [], covered_machines: i ? ['乙机'] : [],
    identity_verified: false, quota_group: 0, usage, active_runs: i, standing: i ? 'unavailable' : 'usable',
    refresh_login_id: key, resting: false, needs_relogin: false,
  }));
  const { user } = renderPopover(call => {
    gets.push(call.path);
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts, dispatch_slots: { standard: slots, light: slots } };
    if (call.path === '/api/quota') return { logins: logical_accounts.map(a => ({ login_id: a.key, status: { active_runs: a.active_runs } })) };
  });
  const trigger = await screen.findByRole('button', { name: /Claude/ });
  await user.click(trigger);
  const dialog = screen.getByRole('dialog');
  await waitFor(() => expect(dialog).toHaveTextContent('在跑 1 轮'));
  expect.soft(gets).toEqual(['/api/accounts']);
  expect.soft(trigger).toHaveAccessibleName('账号额度：Claude 5h 63%');
  expect(dialog).toHaveTextContent('自动派发已停用');
  expect(within(dialog).queryByRole('img', { name: '可用' })).toBeNull();
  expect(within(dialog).getAllByText('共享额度')).toHaveLength(2);
});
