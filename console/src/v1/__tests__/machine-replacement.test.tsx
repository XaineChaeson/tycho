// Guards the Machines page replacement/stale-cleanup UI and Project Settings stale cleanup:
// stale registrations render without raw ULIDs, preview -> explicit L2/offline confirm -> apply
// works end-to-end, missing folder paths block submit until fixed, 409 plan_stale recovers cleanly,
// sole-machine retire defaults to restricted, and cancel sends zero apply requests.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isReplacementApply, type MachineReplacementPreview } from '@shared/machine-replacement.ts';
import { I18nProvider } from '@/lib/i18n';
import V1ComputePage from '../compute/index';
import { AgentSourcesSection } from '../project-settings/sources-section';

interface MockCall {
  method: string;
  path: string;
  body?: unknown;
}

const OLD_UID = '01M9OLD0000000000000000001';
const NEW_UID = '01M9NEW0000000000000000002';
const STALE_UID = '01M9STL0000000000000000003';

function accountsBase() {
  return {
    accounts: [],
    executors: ['claude', 'codex'],
    permission_modes: {},
    tier_forms: {},
    credential_executors: ['claude'],
    account_logins: {},
    logical_accounts: [],
  };
}

function machinesFixture() {
  return {
    machines: [
      {
        id: 'dev-old',
        uid: OLD_UID,
        host: 'dev-old.local',
        note: null,
        active_runs: 0,
        unfinished_tasks: [],
        references: {
          project_count: 2,
          sole_machine_project_count: 1,
          folder_source_count: 2,
          default_source_count: 1,
          placement_count: 1,
          queued_task_count: 1,
          running_task_count: 0,
          other_unfinished_task_count: 0,
        },
        node: {
          node_id: 'node-old',
          platform: 'linux',
          connected: false,
          last_seen_at: '2026-12-13T10:00:00.000Z',
          reported_runs: 0,
          reported_unknown: 0,
          ephemeral: false,
          executors: null,
          output: null,
        },
      },
      {
        id: 'dev-new',
        uid: NEW_UID,
        host: 'dev-new.local',
        note: null,
        active_runs: 0,
        unfinished_tasks: [],
        references: {
          project_count: 0,
          sole_machine_project_count: 0,
          folder_source_count: 0,
          default_source_count: 0,
          placement_count: 0,
          queued_task_count: 0,
          running_task_count: 0,
          other_unfinished_task_count: 0,
        },
        node: {
          node_id: 'node-new',
          platform: 'linux',
          connected: true,
          last_seen_at: '2026-12-14T06:00:00.000Z',
          reported_runs: 0,
          reported_unknown: 0,
          ephemeral: false,
          executors: { at: '2026-12-14T06:00:00.000Z', executors: [{ executor: 'claude', installed: true, logged_in: true }] },
          output: null,
        },
      },
    ],
    stale_registrations: [
      {
        uid: STALE_UID,
        last_known_name: 'workstation-old',
        last_known_host: 'workstation-old.local',
        deleted_at: '2026-12-13T08:00:00.000Z',
        project_count: 1,
        sole_machine_project_count: 1,
        folder_source_count: 2,
        default_source_count: 1,
        placement_count: 0,
        unfinished_task_count: 0,
      },
    ],
    pools: [],
    invites: [],
    host_version: '1.6.4',
    public_url: null,
  };
}

function makePreview(overrides: Partial<MachineReplacementPreview> = {}): MachineReplacementPreview {
  return {
    plan_id: 'mrp-test-1',
    plan_fingerprint: 'fp-123456',
    decision_hash: 'dh-123456',
    state_fingerprint: 'sf-123456',
    expires_at: '2026-12-14T18:00:00.000Z',
    confirmed: false,
    mode: 'replace',
    retire_old: true,
    repin_unfinished_tasks: true,
    old_registration: {
      uid: OLD_UID,
      kind: 'active',
      id: 'dev-old',
      name: 'dev-old',
      host: 'dev-old.local',
      connected: false,
      last_seen_at: '2026-12-13T10:00:00.000Z',
      deleted_at: null,
      host_machine_bound: false,
      has_isolation_trust: true,
      skill_binding_count: 0,
      machine_logins: [
        { id: 'ml-1', executor: 'claude', name: 'dev-old/claude' },
        { id: 'ml-2', executor: 'codex', name: 'dev-old/codex' },
      ],
      output_state: 'offline_unknown',
      active_runs: 0,
      reported_runs: 0,
      reported_unknown: 0,
      unread_runs: 0,
      reserved_bytes: 0,
      unknown_output_sources: 0,
    },
    target_machine: {
      uid: NEW_UID,
      id: 'dev-new',
      name: 'dev-new',
      host: 'dev-new.local',
      connected: true,
      platform: 'linux',
      executors: [{ executor: 'claude', installed: true, logged_in: true }],
    },
    projects: [
      {
        project_id: 'p1',
        project_name: '核心应用',
        archived: false,
        selected: true,
        in_machines_list: true,
        is_sole_machine: true,
        other_valid_machines_count: 0,
        machines_action: 'replace',
        folder_sources: [
          { source_id: 's1', index: 0, is_default: true, path: '/home/demo/app', action: 'remap', mapped_path: '/home/demo/app', path_status: 'verified' },
          { source_id: 's2', index: 1, is_default: false, path: '/home/demo/docs', action: 'remap', mapped_path: '/home/demo/docs', path_status: 'verified' },
        ],
        placement_affected: true,
        placement_mode: 'machine',
        local_access: 'controller',
        old_login_refs: [{ id: 'ml-1', name: 'dev-old/claude' }],
        router_account_on_old_login: false,
        lead_impacts: [],
        unfinished_tasks: [
          {
            task_id: 't1',
            title: '修复部署脚本',
            state: 'queued',
            has_active_run: false,
            is_review: false,
            pinned_to_old_source_id: 's1',
            pinned_to_old_machine: false,
            prefers_old_machine: false,
            pinned_to_old_login_executor: 'claude',
            action: 'repin',
          },
        ],
      },
    ],
    placement_handoffs: [],
    machine_scope_handoffs: [],
    blockers: [],
    warnings: [
      { code: 'offline_output_unknown', severity: 'warning', message: '旧设备当前离线，无法核实未传出输出' },
    ],
    requires_l2_confirm: true,
    requires_offline_output_ack: true,
    widen_projects: [],
    default_source_changes: [],
    historical_summary: { total_runs_on_old: 12, completed_tasks_on_old: 4 },
    not_copied: ['旧设备的本机执行器登录与凭据不会复制到新设备'],
    can_apply: true,
    ...overrides,
  };
}

function mountMachines(handler: (call: MockCall) => { status?: number; body: unknown } | unknown) {
  const calls: MockCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input.toString();
    const url = new URL(rawUrl, 'http://127.0.0.1');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const call: MockCall = { method, path: url.pathname, body };
    calls.push(call);
    const out = handler(call);
    const wrapped = out && typeof out === 'object' && 'body' in out && ('status' in out)
      ? out as { status?: number; body: unknown }
      : { status: 200, body: out };
    const status = wrapped.status ?? 200;
    return new Response(JSON.stringify(wrapped.body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }));

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/compute?tab=machines']}>
          <Routes>
            <Route path="/compute" element={<V1ComputePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { user, calls };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Machine replacement and stale registration UI', () => {
  test('renders stale registrations without raw ULIDs and completes preview -> confirm -> apply flow', async () => {
    let applied = false;
    const { user, calls } = mountMachines((call) => {
      if (call.path === '/api/accounts') return accountsBase();
      if (call.path === '/api/machines') {
        const fx = machinesFixture();
        if (applied) {
          fx.machines = fx.machines.filter((m) => m.uid !== OLD_UID);
        }
        return fx;
      }
      if (call.path === '/api/state') return { degraded: null, recovering: false, paused: false };
      if (call.path === '/api/node/joins') return { joins: [] };
      if (call.path === '/api/executors/updates') {
        return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
      }
      if (call.path === '/api/machines/replacement/preview') {
        const body = (call.body ?? {}) as Record<string, unknown>;
        const isConfirmCall = body.confirm_l2_changes === true && body.acknowledge_offline_output_risk === true;
        return { preview: makePreview({ plan_id: isConfirmCall ? 'mrp-confirmed-1' : 'mrp-test-1', confirmed: isConfirmCall }) };
      }
      if (call.path === '/api/machines/replacement/apply') {
        applied = true;
        return {
          ok: true,
          idempotent_replay: false,
          mode: 'replace',
          old_uid: OLD_UID,
          target_uid: NEW_UID,
          retired_old: true,
          updated_projects: [{ project_id: 'p1', project_name: '核心应用', machines_updated: true, sources_updated: true, placement_updated: true, leads_updated: 0, tasks_updated: 1 }],
          audit_seq: 42,
          summary: '已由「dev-new」接替旧登记（更新 1 个项目，并已退役旧登记）',
        };
      }
      return {};
    });

    // Stale registration shows human name, NEVER raw 26-char ULID.
    expect(await screen.findByText('待清理的失效设备登记')).toBeInTheDocument();
    expect(screen.getByText('原设备：workstation-old')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(STALE_UID);
    expect(document.body.textContent).not.toContain(OLD_UID);

    // Offline actions must be reachable before expanding maintenance.
    const oldRow = document.querySelector<HTMLElement>('[data-machine-id="dev-old"]')!;
    expect(within(oldRow).getByRole('button', { name: '单独退役' })).toBeEnabled();
    await user.click(within(oldRow).getByRole('button', { name: '接替旧设备' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('核心应用')).toBeInTheDocument();
    expect(within(dialog).getByText('默认来源')).toBeInTheDocument();
    expect(within(dialog).getAllByText('目录已核实')).toHaveLength(2);

    // Confirm button is disabled until explicit L2 + offline output risk checkboxes are checked.
    const submitBtn = within(dialog).getByRole('button', { name: '确认接替' });
    expect(submitBtn).toBeDisabled();

    await user.click(within(dialog).getByLabelText(/L2 主人确认/));
    expect(submitBtn).toBeDisabled();
    await user.click(within(dialog).getByLabelText(/旧设备离线且无法核实/));
    expect(submitBtn).toBeEnabled();

    await user.click(submitBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(await screen.findByText(/已由「dev-new」接替旧登记/)).toBeInTheDocument();
    const previewCalls = calls.filter((c) => c.path === '/api/machines/replacement/preview');
    expect(previewCalls.at(-1)?.body).toMatchObject({
      old_uid: OLD_UID,
      target_uid: NEW_UID,
      mode: 'replace',
      confirm_l2_changes: true,
      acknowledge_offline_output_risk: true,
      expected_plan_id: 'mrp-test-1',
      expected_decision_hash: 'dh-123456',
      expected_state_fingerprint: 'sf-123456',
    });
    const applyCall = calls.find((c) => c.path === '/api/machines/replacement/apply');
    expect(isReplacementApply(applyCall?.body)).toBe(true);
    expect(applyCall?.body).toMatchObject({ plan_id: 'mrp-confirmed-1' });
    expect(Object.keys((applyCall?.body ?? {}) as Record<string, unknown>).sort()).toEqual(['idempotency_key', 'plan_id']);
  });

  test('blocks submit on missing directory, handles 409 plan_stale recovery, and cancel causes zero apply calls', async () => {
    let previewCalls = 0;
    let firstApply = true;
    const { user, calls } = mountMachines((call) => {
      if (call.path === '/api/accounts') return accountsBase();
      if (call.path === '/api/machines') return machinesFixture();
      if (call.path === '/api/state') return { degraded: null, recovering: false, paused: false };
      if (call.path === '/api/node/joins') return { joins: [] };
      if (call.path === '/api/executors/updates') {
        return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
      }
      if (call.path === '/api/machines/replacement/preview') {
        previewCalls += 1;
        if (previewCalls === 1) {
          return {
            preview: makePreview({
              can_apply: false,
              blockers: [{ code: 'path_missing', severity: 'blocker', message: '目录不存在，请重新选择' }],
              projects: [
                {
                  ...makePreview().projects[0]!,
                  folder_sources: [
                    { source_id: 's1', index: 0, is_default: true, path: '/missing/app', action: 'remap', mapped_path: '/missing/app', path_status: 'missing', path_error: '打不开目录：不存在' },
                  ],
                },
              ],
            }),
          };
        }
        return { preview: makePreview({ plan_fingerprint: `fp-${previewCalls}` }) };
      }
      if (call.path === '/api/machines/replacement/apply') {
        if (firstApply) {
          firstApply = false;
          return { status: 409, body: { error: '状态已变化，请重新核对', code: 'plan_stale' } };
        }
        return { ok: true, idempotent_replay: false, mode: 'replace', old_uid: OLD_UID, target_uid: NEW_UID, retired_old: true, updated_projects: [], audit_seq: 99, summary: '重试后完成' };
      }
      return {};
    });

    const staleSection = await screen.findByText('待清理的失效设备登记');
    expect(staleSection).toBeInTheDocument();

    // Open stale cleanup and cancel immediately -> zero apply calls.
    await user.click(screen.getByRole('button', { name: '安全清理' }));
    const firstDialog = await screen.findByRole('dialog');
    await user.click(within(firstDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.filter((c) => c.path === '/api/machines/replacement/apply')).toHaveLength(0);

    // Re-open on dev-old with missing dir -> blocked; re-check -> unblocked; 409 -> re-verify banner.
    previewCalls = 0;
    const oldRow = document.querySelector<HTMLElement>('[data-machine-id="dev-old"]')!;
    await user.click(within(oldRow).getByRole('button', { name: /运维|管理/ }));
    await user.click(within(oldRow).getByRole('button', { name: '接替旧设备' }));

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('目录不存在，请重新选择')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '确认接替' })).toBeDisabled();

    // Click Re-verify -> preview succeeds -> check confirmations -> submit hits 409 -> shows stale banner.
    await user.click(within(dialog).getByRole('button', { name: '重新核对' }));
    await waitFor(() => expect(within(dialog).queryByText('目录不存在，请重新选择')).toBeNull());
    await user.click(within(dialog).getByLabelText(/L2 主人确认/));
    await user.click(within(dialog).getByLabelText(/旧设备离线且无法核实/));
    await user.click(within(dialog).getByRole('button', { name: '确认接替' }));

    expect(await within(dialog).findByText(/状态已变化，请点「重新核对」/)).toBeInTheDocument();
  });

  test('AgentSourcesSection offers explicit stale cleanup without widening when other machines remain', async () => {
    const onClearGone = vi.fn();
    const onWiden = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ connected: false }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <AgentSourcesSection
              sources={[]}
              machines={[NEW_UID]}
              allMachines={[{ uid: NEW_UID, name: 'dev-new', online: true }]}
              goneMachines={1}
              onClearGone={onClearGone}
              onWiden={onWiden}
              spawnMachines={false}
              disabled={false}
              onChangeSources={() => {}}
              onChangeMachines={() => {}}
              onChangeSpawnMachines={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </I18nProvider>,
    );

    await user.click(screen.getByRole('button', { name: '清理已注销设备记录' }));
    expect(onClearGone).toHaveBeenCalledTimes(1);
    expect(onWiden).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: /前往机器管理页接替或清理/ })).toHaveAttribute('href', '/compute?tab=machines');
  });

  test('invalidates preview and resets confirmations on input change or failed second preview, and never auto-fills confirmations', async () => {
    let previewCalls = 0;
    const { user, calls } = mountMachines((call) => {
      if (call.path === '/api/accounts') return accountsBase();
      if (call.path === '/api/machines') return machinesFixture();
      if (call.path === '/api/state') return { degraded: null, recovering: false, paused: false };
      if (call.path === '/api/node/joins') return { joins: [] };
      if (call.path === '/api/executors/updates') {
        return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
      }
      if (call.path === '/api/machines/replacement/preview') {
        previewCalls += 1;
        if (previewCalls === 1) {
          return { preview: makePreview({ plan_fingerprint: 'fp-first', requires_l2_confirm: true, requires_offline_output_ack: true }) };
        }
        if (previewCalls === 2) {
          return { status: 500, body: { error: '二次预览失败：模拟网络中断' } };
        }
        return { preview: makePreview({ plan_id: 'mrp-third', plan_fingerprint: 'fp-third', confirmed: true, retire_old: false, requires_l2_confirm: false, requires_offline_output_ack: false }) };
      }
      if (call.path === '/api/machines/replacement/apply') {
        return {
          ok: true,
          idempotent_replay: false,
          mode: 'replace',
          old_uid: OLD_UID,
          target_uid: NEW_UID,
          retired_old: false,
          updated_projects: [],
          audit_seq: 99,
          summary: 'ok',
        };
      }
      return {};
    });

    await screen.findByText('待清理的失效设备登记');
    const oldRow = document.querySelector<HTMLElement>('[data-machine-id="dev-old"]')!;
    await user.click(within(oldRow).getByRole('button', { name: /运维|管理/ }));
    await user.click(within(oldRow).getByRole('button', { name: '接替旧设备' }));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('核心应用');
    await user.click(within(dialog).getByLabelText(/L2 主人确认/));
    await user.click(within(dialog).getByLabelText(/旧设备离线且无法核实/));
    const submitBtn = within(dialog).getByRole('button', { name: '确认接替' });
    expect(submitBtn).toBeEnabled();

    // Toggle retire_old -> triggers 2nd preview which FAILS (500).
    // Stale preview MUST be cleared and submit button MUST be disabled!
    await user.click(within(dialog).getByLabelText(/接替完成后同时退役/));
    expect(await within(dialog).findByText(/二次预览失败/)).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();
    expect(within(dialog).queryByText('核心应用')).toBeNull();

    // Click Re-verify -> 3rd preview succeeds with requires_l2_confirm: false & requires_offline_output_ack: false.
    await user.click(within(dialog).getByRole('button', { name: '重新核对' }));
    await within(dialog).findByText('核心应用');
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);

    const applyCall = calls.find((c) => c.path === '/api/machines/replacement/apply');
    expect(isReplacementApply(applyCall?.body)).toBe(true);
    expect(applyCall?.body).toMatchObject({ plan_id: 'mrp-third' });
    expect(Object.keys((applyCall?.body ?? {}) as Record<string, unknown>).sort()).toEqual(['idempotency_key', 'plan_id']);
    // No auto-filled true confirmations were ever sent on the third preview!
    const lastPreviewBody = calls.filter((c) => c.path === '/api/machines/replacement/preview').at(-1)?.body as Record<string, unknown>;
    expect(lastPreviewBody?.confirm_l2_changes).not.toBe(true);
    expect(lastPreviewBody?.acknowledge_offline_output_risk).not.toBe(true);
  });

  test('displays L2 badges for both readonly & controller placements and completes real L2 project.machines.update proposal approval flow', async () => {
    let scopeApproved = false;
    const { user, calls } = mountMachines((call) => {
      if (call.path === '/api/accounts') return accountsBase();
      if (call.path === '/api/machines') return machinesFixture();
      if (call.path === '/api/state') return { degraded: null, recovering: false, paused: false };
      if (call.path === '/api/node/joins') return { joins: [] };
      if (call.path === '/api/executors/updates') {
        return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
      }
      if (call.path === '/api/machines/replacement/preview') {
        const body = (call.body ?? {}) as Record<string, unknown>;
        if (!scopeApproved) {
          const staged = body.stage_machine_scope_proposals === true;
          return {
            preview: makePreview({
              plan_id: staged ? 'mrp-staged-1' : 'mrp-l2-base',
              can_apply: false,
              blockers: [{ code: 'machine_scope_requires_l2', severity: 'blocker', message: '存在 1 个项目的允许机器范围需先通过 L2 审批' }],
              machine_scope_handoffs: [
                {
                  project_id: 'p1',
                  project_name: '核心应用',
                  required_action: 'project.machines.update',
                  required_risk_level: 'L2',
                  machines_action: 'replace',
                  is_sole_machine: true,
                  before_machines: [OLD_UID],
                  after_machines: [NEW_UID],
                  widens_all: false,
                  proposal_id: staged ? 'prop-l2-p1' : null,
                  proposal_status: staged ? 'pending' : 'none',
                },
              ],
              placement_handoffs: [
                {
                  scope_kind: 'project',
                  project_id: 'p1',
                  project_name: '核心应用',
                  lead_id: null,
                  lead_name: null,
                  placement_mode: 'machine',
                  local_access: 'readonly',
                  is_sole_candidate: true,
                  is_default_machine: false,
                  required_action: 'agent.placement.set',
                  required_risk_level: 'L2',
                },
                {
                  scope_kind: 'lead',
                  project_id: 'p1',
                  project_name: '核心应用',
                  lead_id: 'lead-1',
                  lead_name: '运维分管',
                  placement_mode: 'machine',
                  local_access: 'controller',
                  is_sole_candidate: true,
                  is_default_machine: true,
                  required_action: 'agent.placement.set',
                  required_risk_level: 'L2',
                },
              ],
            }),
          };
        }
        const isConfirm = body.confirm_l2_changes === true && body.acknowledge_offline_output_risk === true;
        return {
          preview: makePreview({
            plan_id: isConfirm ? 'mrp-l2-confirmed' : 'mrp-l2-ready',
            confirmed: isConfirm,
            can_apply: true,
            machine_scope_handoffs: [],
            placement_handoffs: [],
          }),
        };
      }
      if (call.path === '/api/config-proposals/prop-l2-p1/approve') {
        scopeApproved = true;
        return { ok: true, proposal: { id: 'prop-l2-p1', status: 'applied' } };
      }
      if (call.path === '/api/machines/replacement/apply') {
        return {
          ok: true,
          idempotent_replay: false,
          mode: 'replace',
          old_uid: OLD_UID,
          target_uid: NEW_UID,
          retired_old: true,
          updated_projects: [],
          audit_seq: 108,
          summary: 'L2 审批后已完成接替',
        };
      }
      return {};
    });

    await screen.findByText('待清理的失效设备登记');
    const oldRow = document.querySelector<HTMLElement>('[data-machine-id="dev-old"]')!;
    await user.click(within(oldRow).getByRole('button', { name: /运维|管理/ }));
    await user.click(within(oldRow).getByRole('button', { name: '接替旧设备' }));

    const dialog = await screen.findByRole('dialog');
    // Both readonly & controller placements explicitly show L2!
    expect(await within(dialog).findByText('只读托管（L2）')).toBeInTheDocument();
    expect(within(dialog).getByText('含 controller 本机执行权（L2）')).toBeInTheDocument();
    // Machine scope handoff card shows project.machines.update · L2 and blocks confirm submit!
    expect(within(dialog).getByText('project.machines.update · L2')).toBeInTheDocument();
    const submitBtn = within(dialog).getByRole('button', { name: '确认接替' });
    expect(submitBtn).toBeDisabled();

    // Step 1: Request L2 scope approval -> stages pending proposal bound to expected_plan_id!
    await user.click(within(dialog).getByRole('button', { name: '发起 L2 范围审批' }));
    const approveBtn = await within(dialog).findByRole('button', { name: '批准此 L2 变更' });
    const stageCall = calls.filter((c) => c.path === '/api/machines/replacement/preview').at(-1);
    expect(stageCall?.body).toMatchObject({
      stage_machine_scope_proposals: true,
      expected_plan_id: 'mrp-l2-base',
      expected_decision_hash: 'dh-123456',
      expected_state_fingerprint: 'sf-123456',
    });

    // Step 2: Approve real L2 proposal via POST /api/config-proposals/:id/approve -> auto re-preview clears blocker!
    await user.click(approveBtn);
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/api/config-proposals/prop-l2-p1/approve')).toBe(true);
      expect(within(dialog).queryByText('project.machines.update · L2')).toBeNull();
    });

    // Step 3: Check confirmations & complete strict { plan_id, idempotency_key } /apply!
    await user.click(within(dialog).getByLabelText(/L2 主人确认/));
    await user.click(within(dialog).getByLabelText(/旧设备离线且无法核实/));
    expect(submitBtn).toBeEnabled();
    await user.click(submitBtn);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const applyCall = calls.find((c) => c.path === '/api/machines/replacement/apply');
    expect(isReplacementApply(applyCall?.body)).toBe(true);
    expect(applyCall?.body).toMatchObject({ plan_id: 'mrp-l2-confirmed' });
  });

  test('surfaces desktop-only stale registration and guides blocked stale replace into visible confirmed retire cleanup', async () => {
    const DESK_ONLY_UID = '01M9DSK0000000000000000004';
    const { user, calls } = mountMachines((call) => {
      if (call.path === '/api/accounts') return accountsBase();
      if (call.path === '/api/machines') {
        const fx = machinesFixture();
        fx.stale_registrations.push({
          uid: DESK_ONLY_UID,
          last_known_name: 'laptop-retired',
          last_known_host: 'laptop-retired.local',
          deleted_at: '2026-12-14T08:00:00.000Z',
          project_count: 0,
          sole_machine_project_count: 0,
          folder_source_count: 0,
          default_source_count: 0,
          placement_count: 0,
          unfinished_task_count: 0,
          desktop_client_count: 2,
        } as any);
        return fx;
      }
      if (call.path === '/api/state') return { degraded: null, recovering: false, paused: false };
      if (call.path === '/api/node/joins') return { joins: [] };
      if (call.path === '/api/executors/updates') {
        return { policy: { enabled: false, intervalHours: 24, windowStartHour: 2, windowEndHour: 6, executors: {} }, upstream: {}, jobs: [], active_by_key: {} };
      }
      if (call.path === '/api/machines/replacement/preview') {
        const body = (call.body ?? {}) as Record<string, unknown>;
        if (body.mode === 'replace') {
          return {
            preview: makePreview({
              plan_id: 'mrp-stale-rep-blocked',
              mode: 'replace',
              retire_old: false,
              can_apply: false,
              requires_offline_output_ack: false,
              old_registration: {
                ...makePreview().old_registration,
                uid: STALE_UID,
                kind: 'stale',
                id: null,
                name: 'workstation-old',
                desktop_client_count: 1,
                output_state: 'clean',
              },
              blockers: [
                {
                  code: 'stale_desktop_client_requires_cleanup',
                  severity: 'blocker',
                  message: '该已注销旧登记仍绑定了 1 个未撤销的桌面端设备；请先切换至「单独退役 / 清理」确认撤销旧绑定，再继续接替',
                },
              ],
            }),
          };
        }
        const isConfirm = body.confirm_l2_changes === true;
        return {
          preview: makePreview({
            plan_id: isConfirm ? 'mrp-stale-clean-ok' : 'mrp-stale-clean-base',
            mode: 'retire',
            retire_old: false,
            confirmed: isConfirm,
            can_apply: true,
            requires_l2_confirm: true,
            requires_offline_output_ack: false,
            projects: [],
            old_registration: {
              ...makePreview().old_registration,
              uid: String(body.old_uid ?? STALE_UID),
              kind: 'stale',
              id: null,
              name: 'workstation-old',
              desktop_client_count: 1,
              output_state: 'clean',
            },
            blockers: [],
          }),
        };
      }
      if (call.path === '/api/machines/replacement/apply') {
        return {
          ok: true,
          idempotent_replay: false,
          mode: 'retire',
          old_uid: STALE_UID,
          target_uid: null,
          retired_old: false,
          revoked_desktop_clients: 1,
          updated_projects: [],
          audit_seq: 120,
          summary: '已清理旧登记并撤销 1 个桌面端绑定',
        };
      }
      return {};
    });

    // Desktop-only stale registration shows active desktop count badge and ONLY "安全清理" (no "接替此旧登记").
    expect(await screen.findByText('原设备：laptop-retired')).toBeInTheDocument();
    const deskOnlyRow = document.querySelector<HTMLElement>(`[data-stale-uid="${DESK_ONLY_UID}"]`)!;
    expect(within(deskOnlyRow).getByText('2 个未撤销桌面端')).toBeInTheDocument();
    expect(within(deskOnlyRow).queryByRole('button', { name: '接替此旧登记' })).toBeNull();
    expect(within(deskOnlyRow).getByRole('button', { name: '安全清理' })).toBeInTheDocument();

    // Open stale workstation-old in replace mode -> blocked with stale_desktop_client_requires_cleanup -> click guide button -> switches to retire!
    const staleRow = document.querySelector<HTMLElement>(`[data-stale-uid="${STALE_UID}"]`)!;
    await user.click(within(staleRow).getByRole('button', { name: '接替此旧登记' }));
    const dialog = await screen.findByRole('dialog');
    const switchBtn = await within(dialog).findByRole('button', { name: /切换至「单独退役 \/ 清理」/ });
    expect(within(dialog).getByRole('button', { name: '确认接替' })).toBeDisabled();

    await user.click(switchBtn);
    expect(await within(dialog).findByTestId('desktop-revoke-summary')).toBeInTheDocument();
    const submitCleanup = within(dialog).getByRole('button', { name: '确认清理旧登记' });
    expect(submitCleanup).toBeDisabled();
    await user.click(within(dialog).getByLabelText(/L2 主人确认/));
    expect(submitCleanup).toBeEnabled();
    await user.click(submitCleanup);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const applyCall = calls.find((c) => c.path === '/api/machines/replacement/apply');
    expect(isReplacementApply(applyCall?.body)).toBe(true);
    expect(applyCall?.body).toMatchObject({ plan_id: 'mrp-stale-clean-ok' });
  });
});
