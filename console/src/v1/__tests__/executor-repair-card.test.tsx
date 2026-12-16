// Prevents layered diagnostics conflation and guards the unified ExecutorRepairCard,
// probe status labels, local minimal bootstrap guide, and 409 ATTEMPT_IN_PROGRESS handling.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { MachineExecutors } from '../compute/machine-executors';
import type { Machine } from '@/lib/types';
import { missingExecutorLabel } from '../compute/executor-repair-card';
import { TaskDiagnosticsPane } from '../work/task-diagnostics-pane';
import type { DispatchDiagnosticsResponse } from '../types';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function renderDiag(diag: DispatchDiagnosticsResponse, taskId = 'task-1', taskRevision = 2) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="zh-CN">
        <TaskDiagnosticsPane
          isPending={false}
          error={null}
          diag={diag}
          resolveLoginLabel={(id) => id ?? '—'}
          taskId={taskId}
          taskRevision={taskRevision}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const BASE_DIAG: DispatchDiagnosticsResponse = {
  as_of: '2026-12-14T00:00:00.000Z',
  revision: 2,
  tier: 'standard',
  policy_source: 'dispatch_slots',
  candidates: [],
  blocked_by: 'no_candidate',
  prediction: null,
  registered_runs: [],
};

test('missingExecutorLabel separates runtime, denied, timeout, launch, version, and desktop-only from missing', () => {
  const t = (key: string) => key;
  expect(missingExecutorLabel({ installed: false, worker_issue: 'runtime', probe_failure: 'launch' }, t)).toBe('mach.probe.runtimeMissing');
  expect(missingExecutorLabel({ installed: false, worker_issue: 'denied', probe_failure: 'launch' }, t)).toBe('mach.probe.denied');
  expect(missingExecutorLabel({ installed: false, probe_failure: 'timeout' }, t)).toBe('mach.probe.timeout');
  expect(missingExecutorLabel({ installed: false, probe_failure: 'launch' }, t)).toBe('mach.probe.launchFailed');
  expect(missingExecutorLabel({ installed: false, probe_failure: 'version' }, t)).toBe('mach.probe.versionFailed');
  expect(missingExecutorLabel({ installed: false, worker_issue: 'gui' }, t)).toBe('mach.probe.desktopOnly');
  expect(missingExecutorLabel({ installed: false, desktop_present: true, probe_failure: 'missing' }, t)).toBe('mach.probe.desktopOnly');
  expect(missingExecutorLabel({ installed: false, probe_failure: 'missing' }, t)).toBe('mach.exec.notInstalled');
});

test('TaskDiagnosticsPane enforces 4-layer separation: source_error, paused, and auth_error never render ExecutorRepairCard', () => {
  const suggestion = {
    project_id: 'p1',
    machine_id: 'win-desk',
    machine_uid: 'uid-win-1',
    platform: 'win32',
    connected: true,
    executor: 'codex',
    action: 'install' as const,
    channel: 'direct' as const,
    reason: '机器 win-desk 未检测到 codex',
    plan_key: 'a'.repeat(64),
    probe_failure: 'missing' as const,
    worker_issue: null,
    desktop_present: false,
    login_required_after_install: true,
    can_auto_recover: true,
  };

  const legacy = renderDiag({ ...BASE_DIAG, blocking_layer: 'executor_env_error', repair_targets: [suggestion] });
  expect(screen.queryByRole('button', { name: '安装执行器' })).toBeNull();
  expect(screen.getByText('未核实，请检查节点版本并重新核对')).toBeVisible();
  legacy.unmount();

  // 1. source_error: shows source alert, NEVER ExecutorRepairCard
  const r1 = renderDiag({
    ...BASE_DIAG,
    blocking_layer: 'source_error',
    wait_category: 'technical_blocked',
    source_error: '没能把仓库克隆到任务目录里（阶段 clone，分类 launch，错误码 ENOENT）',
    repair_targets: [suggestion],
  });
  expect(screen.getByText('代码来源准备失败')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '执行器环境修复' })).toBeNull();
  r1.unmount();

  // 2. policy_or_dispatch_error (paused): shows paused alert, NEVER ExecutorRepairCard
  const r2 = renderDiag({
    ...BASE_DIAG,
    blocked_by: 'paused',
    blocking_layer: 'policy_or_dispatch_error',
    wait_category: 'owner_paused',
    repair_targets: [suggestion],
  });
  expect(screen.getByText('作用域已暂停')).toBeInTheDocument();
  expect(screen.getByText('主人主动暂停')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '执行器环境修复' })).toBeNull();
  r2.unmount();

  // 3. auth_error: shows auth alert (sign in, not reinstall), NEVER ExecutorRepairCard
  const r3 = renderDiag({
    ...BASE_DIAG,
    blocking_layer: 'auth_error',
    wait_category: 'technical_blocked',
    repair_targets: [{ ...suggestion, action: 'sign_in' }],
  });
  expect(screen.getByText('执行器需要登录认证')).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '执行器环境修复' })).toBeNull();
  r3.unmount();
});

test('TaskDiagnosticsPane renders unified ExecutorRepairCard with explicit default-OFF auto-recover opt-in, forwards real before_version, handles 409/stale/empty-queue errors without faking submitted, and shows local bootstrap guide', async () => {
  const user = userEvent.setup();
  const requests: { url: string; body: unknown }[] = [];
  let mode: 'conflict' | 'stale' | 'empty' | 'ok' = 'conflict';

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, body });
    if (url.endsWith('/api/executors/updates/run')) {
      if (mode === 'conflict') {
        return new Response(JSON.stringify({ error: 'already running', code: 'ATTEMPT_IN_PROGRESS' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (mode === 'stale') {
        return new Response(JSON.stringify({ error: 'plan changed', code: 'PLAN_STALE_OR_NOT_ELIGIBLE' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (mode === 'empty') {
        return new Response(JSON.stringify({ queued: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ queued: [{ id: 'job-1', machine_id: 'win-desk', executor: 'codex' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  renderDiag({
    ...BASE_DIAG,
    blocking_layer: 'executor_env_error',
    wait_category: 'env_waiting',
    repair_targets: [
      {
        project_id: 'p1',
        machine_id: 'win-desk',
        machine_uid: 'uid-win-1',
        platform: 'win32',
        connected: true,
        executor: 'codex',
        action: 'repair',
        channel: 'direct',
        reason: '机器 win-desk 上的 codex 不可用（版本核对失败）',
        plan_key: 'a'.repeat(64),
        scope_digest: 'b'.repeat(64),
        before_version: '0.150.0',
        report_at: '2026-12-14T00:00:00.000Z',
        blocked_epoch: 3,
        probe_failure: 'version',
        worker_issue: 'exit',
        desktop_present: false,
        login_required_after_install: true,
        can_auto_recover: true,
      },
      {
        project_id: 'p1',
        machine_id: 'offline-lab',
        machine_uid: 'uid-off-1',
        platform: 'linux',
        connected: false,
        executor: 'gemini',
        action: 'local_bootstrap',
        channel: 'local_minimal_bootstrap',
        reason: '机器 offline-lab 当前离线',
        plan_key: null,
        probe_failure: null,
        worker_issue: null,
        desktop_present: false,
        local_bootstrap_steps: ['curl -fsSL https://example.invalid/install.sh | sh'],
        login_required_after_install: true,
        can_auto_recover: false,
      },
    ],
  });

  // Both direct repair and local minimal bootstrap render cleanly.
  expect(screen.getByText('执行器环境修复')).toBeInTheDocument();
  expect(screen.getByText('环境等待中')).toBeInTheDocument();
  expect(screen.getByText('本机最小引导（不执行远程 shell，不启动系统服务）')).toBeInTheDocument();
  expect(screen.getByText('curl -fsSL https://example.invalid/install.sh | sh')).toBeInTheDocument();

  // 1. Open modal -> explicit auto_recover checkbox MUST be unchecked by default!
  //    Submit without checking -> sends auto_recover_on_recheck: false & real before_version/report_at/blocked_epoch -> hits 409 ATTEMPT_IN_PROGRESS.
  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  const toggle1 = screen.getByRole('checkbox', { name: /重检通过后自动恢复当前任务/ });
  expect(toggle1).not.toBeChecked();
  await user.click(screen.getByRole('button', { name: '确认执行' }));

  await waitFor(() => {
    expect(screen.getByRole('alert')).toHaveTextContent('未提交修复：该机器此执行器已有进行中的安装或修复尝试');
  });
  expect(screen.queryByText(/已提交至/)).toBeNull();
  const firstRepair = (requests[0]?.body as { repair?: Record<string, unknown> })?.repair;
  expect(firstRepair?.mode).toBe('repair');
  expect(firstRepair?.task_id).toBe('task-1');
  expect(firstRepair?.before_version).toBe('0.150.0');
  expect(firstRepair?.scope_digest).toBe('b'.repeat(64));
  expect(firstRepair?.report_at).toBe('2026-12-14T00:00:00.000Z');
  expect(firstRepair?.blocked_epoch).toBe(3);
  expect(firstRepair?.auto_recover_on_recheck).toBe(false);

  // 2. 409 PLAN_STALE_OR_NOT_ELIGIBLE shows explicit stale-plan error, never "已提交".
  mode = 'stale';
  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  await user.click(screen.getByRole('button', { name: '确认执行' }));
  await waitFor(() => {
    expect(screen.getByRole('alert')).toHaveTextContent('未提交修复：目标机器的执行器方案、版本或在线状态已变化');
  });
  expect(screen.queryByText(/已提交至/)).toBeNull();

  // 3. Defensive empty queued: [] response shows explicit not-submitted alert, never "已提交".
  mode = 'empty';
  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  await user.click(screen.getByRole('button', { name: '确认执行' }));
  await waitFor(() => {
    expect(screen.getByRole('alert')).toHaveTextContent('未提交修复：目标机器当前没有可执行的安装或修复方案');
  });
  expect(screen.queryByText(/已提交至/)).toBeNull();

  // 4. Explicit opt-in checked -> sends auto_recover_on_recheck: true, shows submittedWithRecover on non-empty queued,
  //    and re-opening resets checkbox back to default-OFF!
  mode = 'ok';
  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  const toggleOptIn = screen.getByRole('checkbox', { name: /重检通过后自动恢复当前任务/ });
  expect(toggleOptIn).not.toBeChecked();
  await user.click(toggleOptIn);
  expect(toggleOptIn).toBeChecked();
  await user.click(screen.getByRole('button', { name: '确认执行' }));

  await waitFor(() => {
    expect(screen.getByRole('status')).toHaveTextContent('已提交至 win-desk，等待节点回报；重检通过后将按原任务条件最多恢复一次');
  });
  const optInRepair = (requests[3]?.body as { repair?: Record<string, unknown> })?.repair;
  expect(optInRepair?.auto_recover_on_recheck).toBe(true);

  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  expect(screen.getByRole('checkbox', { name: /重检通过后自动恢复当前任务/ })).not.toBeChecked();
  await user.click(screen.getByRole('button', { name: '取消' }));

  // 5. Click "重新核对" on win-desk -> posts /api/machines/win-desk/check.
  const recheckButtons = screen.getAllByRole('button', { name: '重新核对' });
  await user.click(recheckButtons[0]!);
  await waitFor(() => {
    expect(requests.some((r) => r.url.endsWith('/api/machines/win-desk/check'))).toBe(true);
  });
});

test('Windows machine install needs a project and explicit consent, unreachable recheck never reports success', async () => {
  const user = userEvent.setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const requests: unknown[] = [];
  globalThis.fetch = vi.fn(async (url, init) => {
    if (String(url).endsWith('/api/projects')) return Response.json({ projects: [
      { id: 'allowed', name: '合成项目', machines: [{ uid: 'u' }] },
      { id: 'other', name: '其他项目', machines: [{ uid: 'other' }] },
    ] });
    if (String(url).endsWith('/check')) return Response.json({ reachable: false, error: 'private-path' });
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1) throw new TypeError('lost receipt');
    return Response.json({ queued: [{}] });
  }) as typeof fetch;
  const machine = { id: 'win', uid: 'u', node: { connected: true, platform: 'win32', executors: {
    fresh: true, at: '2026-12-14T00:00:00Z', executors: [
      { executor: 'codex', installed: false, command_missing: true, probe_failure: 'missing', desktop_present: true,
        version: null, logged_in: null, update_supported: true, update_plan: { key: 'a'.repeat(64), method: 'codex-install', resources: null } },
      { executor: 'gemini', installed: false, probe_failure: 'timeout', version: null, logged_in: null },
    ] } } } as Machine;
  render(<QueryClientProvider client={client}><I18nProvider initialLocale="zh-CN">
    <MachineExecutors machine={machine} logins={{}} busy={false} manage onSignIn={() => expect.fail('unexpected sign-in')} />
  </I18nProvider></QueryClientProvider>);
  await user.click(screen.getByRole('button', { name: /安装执行器/ }));
  await user.selectOptions(await screen.findByRole('combobox'), 'allowed');
  expect(screen.queryByText('其他项目')).toBeNull();
  expect(screen.getByText(/这里只安装或修复执行器，不会自动恢复任务/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: '重新核对' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('无法核对');
  expect(screen.queryByText(/private-path/)).toBeNull();
  await user.click(screen.getByRole('button', { name: '安装执行器' }));
  await user.keyboard('{Escape}');
  expect(requests).toHaveLength(0);
  await user.click(screen.getByRole('button', { name: '安装执行器' }));
  await user.click(screen.getByRole('button', { name: '确认执行' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('暂不确定');
  await user.click(screen.getByRole('button', { name: '安装执行器' }));
  await user.click(screen.getByRole('button', { name: '确认执行' }));
  await waitFor(() => expect(requests).toHaveLength(2));
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[0]).toMatchObject({ repair: { mode: 'install', project_id: 'allowed', machine_uid: 'u',
    executor: 'codex', auto_recover_on_recheck: false } });
});
