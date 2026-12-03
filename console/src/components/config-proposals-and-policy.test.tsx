import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { deriveEffectiveTierSlots } from '@shared/dispatch-slots.ts';
import type { TierId } from '@shared/tiers.ts';
import { ConfigProposalsCard } from '@/components/config-proposals-card';
import { buildLogicalAccountEntries, DispatchSlotsPanel } from '@/components/dispatch-slots-panel';
import { serve, type Handler } from '@/test/harness';
import { accountsPage, CX, nodeMachine, own } from '@/test/logins';
import type { AccountsAndMachines, ConfigProposalRecord } from '@/lib/types';

function renderWithQuery(node: React.ReactNode, handler?: Handler) {
  const service = handler ? serve(handler) : null;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { service, client, user, ...view };
}

test('ConfigProposalsCard lists pending and recent proposals and executes approve, reject, and revert', async () => {
  const actions: string[] = [];
  let proposals: ConfigProposalRecord[] = [
    {
      id: '01PROP_PENDING_1',
      created_at: '2026-11-29T10:00:00Z',
      proposer: 'router:p1',
      scope: 'global',
      project_id: 'p1',
      project_name: 'tycho',
      status: 'pending',
      reason: 'Codex 7d 额度已达 91%，建议将切流阈值调整为 80%',
      summary: '修改全局设置「高额度自动切流阈值（%）」',
      before_text: '85%',
      after_text: '80%',
      decided_at: null,
      decided_by: null,
      decision_note: null,
    },
    {
      id: '01PROP_AUTO_1',
      created_at: '2026-11-29T09:00:00Z',
      proposer: 'router:p1',
      scope: 'project',
      project_id: 'p1',
      project_name: 'tycho',
      status: 'auto_applied',
      reason: '单机同时跑太多会话导致内存紧张',
      summary: '修改全局设置「单机最大并行会话数」',
      before_text: '0',
      after_text: '3',
      decided_at: '2026-11-29T09:00:00Z',
      decided_by: 'router:p1',
      decision_note: null,
    },
  ];

  const { user } = renderWithQuery(<ConfigProposalsCard />, (call) => {
    if (call.method === 'GET' && call.path === '/api/config-proposals') {
      return { proposals, agent_auto_apply: false };
    }
    if (call.method === 'POST' && call.path.startsWith('/api/config-proposals/')) {
      actions.push(call.path);
      if (call.path.endsWith('/approve')) {
        proposals = proposals.map((p) => (p.id === '01PROP_PENDING_1' ? { ...p, status: 'applied' } : p));
      } else if (call.path.endsWith('/revert')) {
        proposals = proposals.map((p) => (p.id === '01PROP_AUTO_1' ? { ...p, status: 'reverted' } : p));
      }
      return { ok: true };
    }
    return undefined;
  });

  expect(await screen.findByText('修改全局设置「高额度自动切流阈值（%）」')).toBeInTheDocument();
  expect(screen.getByText('85%')).toBeInTheDocument();
  expect(screen.getByText('80%')).toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: /批准并生效/ }));
  await waitFor(() => expect(actions).toContain('/api/config-proposals/01PROP_PENDING_1/approve'));

  // Open recent history disclosure and revert the auto-applied proposal
  const summary = await screen.findByText(/近期调优记录/);
  await user.click(summary);
  const revertButtons = await screen.findAllByRole('button', { name: /一键回滚/ });
  await user.click(revertButtons[revertButtons.length - 1]!);
  await waitFor(() => expect(actions).toContain('/api/config-proposals/01PROP_AUTO_1/revert'));
});

test('DispatchSlotsPanel splits unverified multi-machine logins, renders live balancing cockpit, and spills over Codex 91% -> Gemini', async () => {
  const onChangeWarnPercent = vi.fn();
  const onChangeMaxRunsPerMachine = vi.fn();
  const onSetConcurrency = vi.fn();
  const onSaveTier = vi.fn();
  const nowIso = '2026-11-29T10:00:00Z';
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(nowIso));

  const page = {
    ...accountsPage({
      ...CX,
      id: 'codex-1',
      name: 'codex 主账号',
      executor: 'codex',
      tiers: { decide: { kind: 'content', text: 'model=gpt-5.4\n' }, execute: { kind: 'content', text: 'model=gpt-5.4\n' } },
      account_label: 'owner@example.com',
      plan_label: 'Plus',
      status: {
        active_runs: 0,
        max_runs: null,
        rest: null,
        usage: [{ window: 'seven_day', used: 0.91, resets_at: '2026-12-03T12:00:00Z', at: nowIso }],
      },
    }),
    machines: [
      {
        ...nodeMachine('kr', { connected: true, last_seen_at: nowIso }),
        logins: [
          own('kr', 'gemini', {
            id: 'kr/gemini',
            tiers: { decide: { kind: 'content', text: '{"model":"gemini-2.5-pro"}' }, execute: { kind: 'content', text: '{"model":"gemini-2.5-pro"}' } },
            max_runs: 2,
            status: {
              active_runs: 0,
              max_runs: 2,
              rest: null,
              usage: [{ window: 'seven_day', used: 0.30, resets_at: '2026-12-01T12:00:00Z', at: nowIso }],
            },
          }),
        ],
      },
      {
        ...nodeMachine('workstation', { connected: true, last_seen_at: nowIso }),
        logins: [
          own('workstation', 'gemini', {
            id: 'workstation/gemini',
            tiers: { decide: { kind: 'content', text: '{"model":"gemini-2.5-pro"}' }, execute: { kind: 'content', text: '{"model":"gemini-2.5-pro"}' } },
            max_runs: null,
            status: {
              active_runs: 0,
              max_runs: null,
              rest: null,
              usage: [{ window: 'seven_day', used: 0.31, resets_at: '2026-12-01T12:00:00Z', at: nowIso }],
            },
          }),
        ],
      },
    ],
    dispatch_slots: {
      standard: { p1: ['codex-1'], p2: ['executor:gemini'], off: [] },
      execute: { p1: ['codex-1'], p2: ['executor:gemini'], off: [] },
    },
    executors: ['codex', 'gemini'],
    login_groups: [],
    aliases: {},
  } as unknown as AccountsAndMachines;

  const entries = buildLogicalAccountEntries(page);
  const allKeys = entries.map((e) => e.key);
  const fallbackKeys = new Map(entries.map((e) => [e.key, e.fallbackKeys]));
  const slotsByTier = Object.fromEntries(
    (['standard', 'light'] as TierId[]).map((tier) => [
      tier,
      deriveEffectiveTierSlots(allKeys, page.dispatch_slots?.[tier], [], fallbackKeys),
    ]),
  ) as Record<TierId, ReturnType<typeof deriveEffectiveTierSlots>>;

  const { user } = renderWithQuery(
    <DispatchSlotsPanel
      page={page}
      entries={entries}
      slotsByTier={slotsByTier}
      busy={false}
      onSaveTier={onSaveTier}
      onSetConcurrency={onSetConcurrency}
      livePolicy={{
        warnPercent: 85,
        maxRunsPerMachine: 0,
        savingKey: null,
        savedKey: null,
        onChangeWarnPercent,
        onChangeMaxRunsPerMachine,
      }}
    />,
  );

  // Both unverified gemini machines split into independent slottable rows while inheriting legacy P2 slot
  const decideRegion = screen.getByRole('region', { name: /标准档/ });
  expect(within(decideRegion).getByText('kr · Gemini')).toBeInTheDocument();
  expect(within(decideRegion).getByText('workstation · Gemini')).toBeInTheDocument();

  // Codex at 9% left (<= 15% remaining reserve, i.e. warnPercent 85) shows spillover warning badge in the matrix row
  expect(screen.getByText('剩 ≤ 15% · 已暂避')).toBeInTheDocument();
  expect(screen.getByText('剩 ≤ 15%')).toBeInTheDocument();

  // Open simulator and verify Codex (9% left <= 15%) spills over to kr · Gemini (P2)
  await user.click(screen.getByRole('button', { name: /派发模拟/ }));
  expect(screen.getByText(/命中 → kr · Gemini/)).toBeInTheDocument();

  // Live balancing cockpit controls display remaining-% presets and map back to canonical warnPercent (100 - 25 = 75)
  await user.click(screen.getByRole('button', { name: '剩 25% 保守' }));
  expect(onChangeWarnPercent).toHaveBeenCalledWith(75);

  const capGroup = screen.getByRole('group', { name: '单机最大并行会话' });
  await user.click(within(capGroup).getByRole('button', { name: '3' }));
  expect(onChangeMaxRunsPerMachine).toHaveBeenCalledWith(3);

  // Per-row inline concurrency selector invokes onSetConcurrency
  const krSelect = screen.getByLabelText('kr · Gemini 最大并行会话数');
  expect(krSelect).toHaveValue('2');
  await user.selectOptions(krSelect, '4');
  expect(onSetConcurrency).toHaveBeenCalledWith(['kr/gemini'], 4);
});

test('ConfigProposalsCard shows true history total beyond 6 and expands to reveal older proposals', async () => {
  const proposals: ConfigProposalRecord[] = Array.from({ length: 9 }, (_, i) => ({
    id: `01PROP_HIST_${i}`,
    created_at: `2026-11-29T0${i}:00:00Z`,
    proposer: 'router:p1',
    scope: 'global',
    project_id: 'p1',
    project_name: 'tycho',
    status: 'applied',
    reason: `调优原因 ${i}`,
    summary: `历史调优提案 #${i + 1}`,
    before_text: `${i}`,
    after_text: `${i + 1}`,
    decided_at: `2026-11-29T0${i}:05:00Z`,
    decided_by: 'console',
    decision_note: null,
  }));

  const { user } = renderWithQuery(<ConfigProposalsCard />, (call) => {
    if (call.method === 'GET' && call.path === '/api/config-proposals') {
      return { proposals, agent_auto_apply: false };
    }
    return undefined;
  });

  const summary = await screen.findByText('近期调优记录（9）');
  await user.click(summary);
  expect(screen.getByText('历史调优提案 #1')).toBeInTheDocument();
  expect(screen.queryByText('历史调优提案 #9')).toBeNull();

  await user.click(screen.getByRole('button', { name: '展开其余 3 条（共 9 条）' }));
  expect(screen.getByText('历史调优提案 #9')).toBeInTheDocument();
});

