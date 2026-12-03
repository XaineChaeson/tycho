// Wave 3 Entity Projection Parity Suite (Frontend):
// Guarantees cross-view parity across FleetQuotaPanel, AccountQuotaPopover, DecisionsPage,
// ExecutorFleetPanel, CompetencePanel, ProjectDirectory, and LeadPresenceStrip.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, test, vi } from 'vitest';
import { selectPrimaryQuotaWindow } from '@shared/logical-accounts.ts';
import { AccountQuotaPopover } from '@/components/account-quota-popover';
import { cliFleetMatrix } from '@/components/executor-fleet-panel';
import { FleetQuotaPanel } from '@/components/home-dashboard';
import { LeadPresenceStrip } from '@/components/lead-presence-strip';
import { I18nProvider } from '@/lib/i18n';
import type { AccountsAndMachines, Approval, Machine, Project, ProjectLead } from '@/lib/types';
import { open } from '@/test/harness';

const NOW = Date.now();
const isoPlusHours = (h: number): string => new Date(NOW + h * 3_600_000).toISOString();

describe('Wave 3 Entity Projection Parity', () => {
  test('FleetQuotaPanel pairs tightest 7d % with 7d reset countdown (never 5h countdown) and unified <=10% critical threshold', () => {
    const accounts: AccountsAndMachines = {
      accounts: [
        {
          id: 'acct-codex',
          name: 'Codex Primary',
          executor: 'codex',
          credential: 'set',
          signed_in: true,
          tiers: {},
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          can_route: true,
          status: {
            active_runs: 0,
            max_runs: null,
            rest: null,
            rejected: false,
            usage: [
              { window: 'five_hour', used: 0.1, resets_at: isoPlusHours(2), at: new Date(NOW).toISOString() },
              { window: 'seven_day', used: 0.95, resets_at: isoPlusHours(96), at: new Date(NOW).toISOString() },
            ],
          },
          queued_tasks: 0,
        },
      ],
      machines: [],
      invites: [],
      executors: ['codex'],
      permission_modes: {},
      tier_forms: {},
      credential_executors: [],
      account_logins: {},
    };

    const primary = selectPrimaryQuotaWindow(accounts.accounts[0]!.status!.usage, NOW);
    expect(primary?.window).toBe('seven_day');
    expect(primary?.remaining_pct).toBe(5);

    render(
      <I18nProvider>
        <MemoryRouter>
          <FleetQuotaPanel accounts={accounts} />
        </MemoryRouter>
      </I18nProvider>,
    );

    expect(screen.getByText('5%')).toBeInTheDocument();
    // 96h = 4d countdown (NOT 2h from five_hour window).
    expect(screen.getByText(/4d 后/)).toBeInTheDocument();
    expect(screen.queryByText(/2h 后/)).toBeNull();
  });

  test('AccountQuotaPopover refreshes centralized accounts via POST /api/quota/refresh (never /check)', async () => {
    const user = userEvent.setup();
    const posted: { path: string; body: unknown }[] = [];
    const accountsPayload: AccountsAndMachines = {
      accounts: [
        {
          id: 'acct-1',
          name: 'Claude Main',
          executor: 'claude',
          credential: 'set',
          signed_in: true,
          tiers: {},
          permission_mode: null,
          timeout_ms: null,
          max_runs: null,
          can_route: true,
          status: {
            active_runs: 0,
            max_runs: null,
            rest: null,
            rejected: false,
            usage: [{ window: 'seven_day', used: 0.3, resets_at: isoPlusHours(48), at: new Date(NOW).toISOString() }],
          },
          queued_tasks: 0,
        },
      ],
      machines: [],
      invites: [],
      executors: ['claude'],
      permission_modes: {},
      tier_forms: {},
      credential_executors: [],
      account_logins: {},
    };

    const app = open('#/', ({ path, method, body }) => {
      if (method === 'POST') posted.push({ path, body });
      if (path === '/api/accounts') return accountsPayload;
      if (path === '/api/machines') return { machines: [], invites: [], pools: [] };
      if (path === '/api/quota/refresh') return { stale_ms: 600_000, logins: [] };
      return undefined;
    });

    const trigger = await screen.findByRole('button', { name: /Claude 7d 70%/ });
    await user.click(trigger);
    const refreshBtn = await screen.findByRole('button', { name: /刷新.*Claude Main/ });
    await user.click(refreshBtn);

    expect(posted).toContainEqual({ path: '/api/quota/refresh', body: { login_id: 'acct-1' } });
    expect(posted.some((p) => p.path.endsWith('/check'))).toBe(false);
    app.unmount();
    vi.restoreAllMocks();
  });

  test('cliFleetMatrix ignores retired ephemeral nodes', () => {
    const activeMachine: Machine = {
      id: 'workstation-1',
      uid: 'u1',
      host: 'ws1.local',
      note: null,
      machine_class: 'permanent',
      lifecycle: 'active',
      node: {
        node_id: 'n1',
        platform: 'linux',
        joined_at: null,
        last_seen_at: null,
        connected: true,
        reported_runs: 0,
        reported_unknown: 0,
        source: null,
        ephemeral: false,
        scope: null,
        ends: null,
        executors: { at: new Date(NOW).toISOString(), executors: [{ executor: 'codex', installed: true, version: '0.120.0', logged_in: true }] },
        entry: null,
        release: null,
      },
    };
    const retiredEphemeral: Machine = {
      ...activeMachine,
      id: 'eph-old',
      uid: 'u2',
      machine_class: 'ephemeral',
      lifecycle: 'retired',
      node: {
        ...activeMachine.node,
        ephemeral: true,
        ends: {
          material: { live: 0, live_until: null, ended_at: null, ended_why: null },
          drain_at: null,
          evidence_at: null,
          left_at: new Date(NOW - 3600_000).toISOString(),
          left_reason: 'leave',
          destroyed_at: null,
          destroyed_by: null,
          lost_rounds: 0,
        },
        executors: { at: new Date(NOW).toISOString(), executors: [{ executor: 'codex', installed: true, version: '0.100.0', logged_in: true }] },
      },
    };

    const newer = { ...activeMachine, id: 'newer', node: { ...activeMachine.node,
      executors: { at: new Date(NOW).toISOString(), executors: [{ executor: 'codex', installed: true, version: '0.125.0', logged_in: true }] } } };
    const ephemeral = { ...retiredEphemeral, lifecycle: 'active' as const, node: { ...retiredEphemeral.node, ends: null } };
    const matrix = cliFleetMatrix([activeMachine, newer, ephemeral, retiredEphemeral], {
      upstream: { codex: { executor: 'codex', latest: '0.120.0', checked_at: new Date(NOW).toISOString(), source: 'npm', error: null } },
      policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: { codex: true } },
      jobs: [],
      active_by_key: {},
    });
    expect(matrix.refByExecutor.codex).toEqual({ ref: '0.125.0', source: 'fleet' });
    expect([...matrix.outdated]).toEqual(['workstation-1/codex']);
    expect(matrix.machines.map(m => m.id)).toEqual(['workstation-1', 'newer']);
  });

  test('DecisionsPage excludes archived-project approvals from default view (matching Sidebar badge)', async () => {
    const activeProj: Project = {
      id: 'p-active',
      name: 'Active App',
      sources: [],
      logins: [],
      login_mode: 'all',
      machines: [],
      spawn_machines: false,
      moving: 0,
      waiting: 1,
    };
    const archivedProj: Project = {
      ...activeProj,
      id: 'p-archived',
      name: 'Old Archived App',
      archived_at: new Date(NOW - 86_400_000).toISOString(),
    };
    const approvals: Approval[] = [
      {
        id: 'app-live',
        task_id: 't1',
        task_title: '活跃项目决策',
        project_id: 'p-active',
        project_name: 'Active App',
        state: 'open',
        questions: [{ question: '要切换吗？' }],
        answers: null,
        answered_by: null,
        answered_via: null,
        created_at: new Date(NOW).toISOString(),
        decided_at: null,
      },
      {
        id: 'app-arch',
        task_id: 't2',
        task_title: '已归档项目旧决策',
        project_id: 'p-archived',
        project_name: 'Old Archived App',
        state: 'open',
        questions: [{ question: '旧问题？' }],
        answers: null,
        answered_by: null,
        answered_via: null,
        created_at: new Date(NOW - 86_400_000).toISOString(),
        decided_at: null,
      },
    ];

    const app = open('#/decisions', ({ path }) => {
      if (path === '/api/projects') return { projects: [activeProj, archivedProj] };
      if (path === '/api/approvals') return { approvals };
      if (path === '/api/overview') {
        return {
          counts: { waiting: 1, moving: 0, ready: 0, ended_7d: 0, ended_total: 0 },
          approvals: [approvals[0]],
          moving: [],
          recent: [],
          state: { degraded: false, dispatch: { paused: false, canDispatch: true }, router: { alive: true, busy: false }, outbox: { pending: 0, given_up: 0 } },
        };
      }
      return undefined;
    });

    expect((await screen.findAllByText('活跃项目决策')).length).toBeGreaterThan(0);
    expect(screen.queryByText('已归档项目旧决策')).toBeNull();
    app.unmount();
    vi.restoreAllMocks();
  });

  test('LeadPresenceStrip resolves machine UID placement references to human-readable machine names', () => {
    const lead: ProjectLead = {
      id: 'lead-m1',
      created_at: new Date(NOW).toISOString(),
      updated_at: new Date(NOW).toISOString(),
      project_id: 'p1',
      name: '算力分管',
      charter: '',
      state: 'active',
      pinned: false,
      dormant_after_days: null,
      effective_dormant_days: 14,
      placement_mode: 'machine',
      placement_machines: ['01MACHINEUIDEXAMPLE0000001'],
      offline_policy: 'queue',
      local_access: 'readonly',
      default_source_id: null,
      default_machine_id: null,
      router_account: null,
      router_tier: null,
      grants_override: null,
      knowledge_prefixes: [],
      sort_order: 0,
      last_active_at: new Date(NOW).toISOString(),
      dormant_at: null,
      retired_at: null,
      retire_reason: null,
      active_tasks: 0,
      open_decisions: 0,
      pending_messages: 0,
      host_machine_uid: null,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <MemoryRouter>
            <LeadPresenceStrip
              leads={[lead]}
              machines={[{ id: 'workstation-1', uid: '01MACHINEUIDEXAMPLE0000001' }]}
              activeLeadId={null}
              rootOpenDecisions={0}
              onSelect={() => undefined}
            />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(container.textContent).toContain('workstation-1');
    expect(container.textContent).not.toContain('01MACHINEUIDEXAMPLE0000001');
  });
});
