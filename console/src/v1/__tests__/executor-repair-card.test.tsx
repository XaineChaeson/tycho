// Prevents layered diagnostics conflation and guards the unified ExecutorRepairCard,
// probe status labels, local minimal bootstrap guide, and 409 ATTEMPT_IN_PROGRESS handling.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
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

test('TaskDiagnosticsPane renders unified ExecutorRepairCard on executor_env_error, handles 409 conflict, and shows local bootstrap guide', async () => {
  const user = userEvent.setup();
  const requests: { url: string; body: unknown }[] = [];
  let returnConflict = true;

  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, body });
    if (url.endsWith('/api/executors/updates/run') && returnConflict) {
      return new Response(JSON.stringify({ error: 'already running', code: 'ATTEMPT_IN_PROGRESS' }), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true, queued: [] }), {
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
        can_auto_recover: true,
      },
    ],
  });

  // Both direct repair and local minimal bootstrap render cleanly.
  expect(screen.getByText('执行器环境修复')).toBeInTheDocument();
  expect(screen.getByText('环境等待中')).toBeInTheDocument();
  expect(screen.getByText('本机最小引导（不执行远程 shell，不启动系统服务）')).toBeInTheDocument();
  expect(screen.getByText('curl -fsSL https://example.invalid/install.sh | sh')).toBeInTheDocument();

  // Click "修复执行器" -> opens confirmation modal -> click "确认执行" -> hits 409 ATTEMPT_IN_PROGRESS.
  await user.click(screen.getByRole('button', { name: '修复执行器' }));
  await user.click(screen.getByRole('button', { name: '确认执行' }));

  await waitFor(() => {
    expect(screen.getByRole('alert')).toHaveTextContent('已有进行中的安装或修复尝试');
  });
  expect(requests[0]?.url).toContain('/api/executors/updates/run');
  expect((requests[0]?.body as { repair?: { mode?: string; task_id?: string } })?.repair?.mode).toBe('repair');
  expect((requests[0]?.body as { repair?: { task_id?: string } })?.repair?.task_id).toBe('task-1');

  // Click "重新核对" on win-desk -> posts /api/machines/win-desk/check.
  returnConflict = false;
  const recheckButtons = screen.getAllByRole('button', { name: '重新核对' });
  await user.click(recheckButtons[0]!);
  await waitFor(() => {
    expect(requests.some((r) => r.url.endsWith('/api/machines/win-desk/check'))).toBe(true);
  });
});
