// Guards Desktop automatic binding, console-only default, in-place opt-in/approval/rejection/disable,
// old-Host 404 graceful degradation, composer origin hints, per-message verified source badges,
// and Settings -> Security desktop revocation without leaking raw internal IDs.
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open, refusal } from '@/test/harness';
import { DESKTOP_DEVICE_EVENT, resetDesktopBindAttemptForTests, safeName } from '@/lib/desktop-device';

test('hide host labels containing a UUID, internal ID or local path', () => {
  expect(safeName('ci-12345678-1234-4321-8abc-0123456789ab.local')).toBe('');
  expect(safeName('01M99MACH11111111111111111')).toBe('');
  expect(safeName('/home/example')).toBe('');
  expect(safeName('工作机-02')).toBe('工作机-02');
});

const AGENT_ID = '01M99AGENT1111111111111111';
const INSTALL_ID = '0123456789abcdef0123456789abcdef';
const MACHINE_UID = '01M99MACH11111111111111111';
const TICKET_ENABLE = 'a'.repeat(64);
const TICKET_BOOT = 'b'.repeat(64);
const TICKET_BIND = 'c'.repeat(64);

const makeAgent = () => ({
  id: AGENT_ID,
  name: '前端工作台',
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  moving: 0,
  waiting: 0,
});

function clearDesktopGlobals() {
  const w = window as unknown as Record<string, unknown>;
  delete w.__TYCHO_DESKTOP__;
  delete w.__TYCHO_DESKTOP_VERSION__;
  delete w.__TYCHO_DESKTOP_DEVICE_STATE__;
  delete w.__TYCHO_DESKTOP_BIND__;
  delete w.__TYCHO_DESKTOP_SCAN__;
  delete w.__TYCHO_DESKTOP_RESET_IDENTITY__;
  delete w.__TYCHO_DESKTOP_ENABLE_EXECUTION__;
  delete w.__TYCHO_DESKTOP_RETRY_EXECUTION__;
  delete w.__TYCHO_DESKTOP_DISABLE_EXECUTION__;
}

afterEach(() => {
  clearDesktopGlobals();
  resetDesktopBindAttemptForTests();
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('desktop auto-binds as console-only, runs in-place opt-in/approval/disable, and hides raw IDs', async () => {
  const triggered: Array<{ fn: string; args: unknown[] }> = [];
  const w = window as unknown as Record<string, unknown>;
  w.__TYCHO_DESKTOP__ = true;
  w.__TYCHO_DESKTOP_VERSION__ = '0.2.6';
  w.__TYCHO_DESKTOP_BIND__ = (ticket: string) => triggered.push({ fn: 'bind', args: [ticket] });
  w.__TYCHO_DESKTOP_ENABLE_EXECUTION__ = (ticket: string, mode: string, boot?: string) =>
    triggered.push({ fn: 'enable', args: [ticket, mode, boot] });
  w.__TYCHO_DESKTOP_DISABLE_EXECUTION__ = () => triggered.push({ fn: 'disable', args: [] });

  let boundDevice: Record<string, unknown> | null = null;
  const { user, calls } = open(`#/agents/${AGENT_ID}/chat`, (call) => {
    if (call.path === '/api/projects') return { projects: [makeAgent()] };
    if (call.path.startsWith('/api/desktop/device') && call.method === 'GET') {
      return { device: boundDevice };
    }
    if (call.path === '/api/desktop/bind/challenge' && call.method === 'POST') {
      return { ticket: TICKET_BIND, expires_at: '2099-01-01T00:00:00Z' };
    }
    if (call.path === '/api/desktop/device/action-ticket' && call.method === 'POST') {
      const action = (call.body as { action?: string })?.action;
      return { ticket: action === 'runtime_bootstrap' ? TICKET_BOOT : TICKET_ENABLE, expires_at: '2099-01-01T00:00:00Z', action };
    }
    if (call.path === '/api/admissions/approve' && call.method === 'POST') return { ok: true };
    if (call.path === '/api/desktop/device/disable' && call.method === 'POST') {
      boundDevice = {
        ...boundDevice,
        execution_opt_in: false,
        machine_uid: null,
        machine_id: null,
        machine_connected: false,
        execution_state: 'console_only',
        project_state: 'console_only',
      };
      return { device: boundDevice };
    }
  });

  // Auto-bind challenge fires once automatically on Desktop login.
  await waitFor(() => expect(triggered).toContainEqual({ fn: 'bind', args: [TICKET_BIND] }));

  // Native Desktop completes bind as console-only and notifies WebView.
  boundDevice = {
    install_id: INSTALL_ID,
    device_label: 'WIN-OFFICE-01',
    platform: 'win32',
    arch: 'x64',
    app_version: '0.2.6',
    execution_opt_in: false,
    machine_uid: null,
    machine_id: null,
    machine_connected: false,
    execution_state: 'console_only',
    project_state: 'console_only',
    created_at: '2026-12-14T10:00:00Z',
    last_seen_at: '2026-12-14T10:00:00Z',
    revoked_at: null,
    current: true,
  };
  act(() => {
    window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, {
      detail: {
        stage: 'console_only',
        bound: true,
        device_label: 'WIN-OFFICE-01',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
        existing_node_detected: true,
        join_code: null,
        join_machine_name: null,
        join_expires_at: null,
        machine_id: null,
        error: null,
        updated_at: 1,
      },
    }));
  });

  const trigger = await screen.findByRole('button', { name: /WIN-OFFICE-01/ });
  expect(trigger).toHaveAttribute('data-desktop-stage', 'console_only');
  // Raw install_id and machine_uid MUST NEVER appear in visible UI text.
  expect(document.body.textContent).not.toContain(INSTALL_ID);
  expect(document.body.textContent).not.toContain(MACHINE_UID);

  // Open in-place Desktop dialog -> shows reuse option when existing node detected.
  await user.click(trigger);
  const dialog = document.querySelector('dialog[data-slot="desktop-execution-dialog"][open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(within(dialog!).queryByRole('button', { name: /作为新节点加入|将这台电脑接入为节点/ })).toBeNull();
  const reuseBtn = within(dialog!).getByRole('button', { name: '用这个节点指代「本机」' });
  await user.click(reuseBtn);
  await waitFor(() =>
    expect(triggered).toContainEqual({ fn: 'enable', args: [TICKET_ENABLE, 'reuse', undefined] }),
  );

  // Simulate awaiting 6-digit confirmation -> approve in-place via existing /api/admissions/approve.
  act(() => {
    window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, {
      detail: {
        stage: 'awaiting_confirm',
        bound: true,
        device_label: 'WIN-OFFICE-01',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
        existing_node_detected: false,
        join_code: '654321',
        join_machine_name: 'WIN-OFFICE-01',
        join_expires_at: '2099-01-01T00:00:00Z',
        machine_id: null,
        error: null,
        updated_at: 2,
      },
    }));
  });
  expect(await within(dialog!).findByText('654321')).toBeInTheDocument();
  await user.click(within(dialog!).getByRole('button', { name: '确认允许本机加入' }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      path: '/api/admissions/approve',
      method: 'POST',
      body: { kind: 'machine', code: '654321' },
    }),
  );

  // Transition to ready -> click Disable -> V1ConfirmDialog focuses Cancel first, confirm calls disable.
  boundDevice = {
    ...boundDevice,
    execution_opt_in: true,
    machine_uid: MACHINE_UID,
    machine_id: 'win-office',
    machine_connected: true,
    execution_state: 'ready',
    project_state: 'ready',
  };
  act(() => {
    window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, {
      detail: {
        stage: 'ready',
        bound: true,
        device_label: 'WIN-OFFICE-01',
        platform: 'win32',
        arch: 'x64',
        app_version: '0.2.6',
        existing_node_detected: true,
        join_code: null,
        join_machine_name: null,
        join_expires_at: null,
        machine_id: 'win-office',
        error: null,
        updated_at: 3,
      },
    }));
  });
  await user.click(await within(dialog!).findByRole('button', { name: '解除本机关联' }));
  const confirmDialogs = Array.from(document.querySelectorAll('dialog.v1-dialog[open]')) as HTMLDialogElement[];
  const confirmDialog = confirmDialogs.find((el) => el !== dialog)!;
  expect(confirmDialog).toBeDefined();
  expect(document.activeElement).toBe(within(confirmDialog).getByRole('button', { name: '取消' }));
  await user.click(within(confirmDialog).getByRole('button', { name: '确认解除' }));
  await waitFor(() =>
    expect(calls).toContainEqual({ path: '/api/desktop/device/disable', method: 'POST', body: {} }),
  );
  expect(triggered).toContainEqual({ fn: 'disable', args: [] });
});

test('late local discovery requests a fresh proof, never a join or implicit consent', async () => {
  const w = window as unknown as Record<string, unknown>;
  const bound: string[] = [];
  w.__TYCHO_DESKTOP__ = true;
  w.__TYCHO_DESKTOP_SCAN__ = () => {};
  w.__TYCHO_DESKTOP_BIND__ = (ticket: string) => bound.push(ticket);
  const { user, calls } = open('#/inbox', (call) => {
    if (call.path === '/api/desktop/device') {
      return { device: { device_label: 'Office', execution_state: 'console_only', execution_opt_in: false } };
    }
    if (call.path === '/api/desktop/bind/challenge') return { ticket: bound.length ? TICKET_ENABLE : TICKET_BIND };
  });
  await waitFor(() => expect(bound).toEqual([TICKET_BIND]));
  const publish = (stage: string) => act(() => {
    window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, { detail: {
      stage, bound: true, existing_node_detected: stage === 'candidate',
    } }));
  });
  publish('console_only');
  act(() => { window.dispatchEvent(new Event('tycho-desktop-rescan')); });
  await waitFor(() => expect(bound).toEqual([TICKET_BIND, TICKET_ENABLE]));
  publish('ambiguous');
  await user.click(await screen.findByRole('button', { name: /Office/ }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByRole('button', { name: '重新检测' })).toBeEnabled();
  expect(dialog.queryByRole('button', { name: /接入为节点|用这个节点/ })).toBeNull();
  publish('candidate');
  expect(await dialog.findByRole('button', { name: /用这个节点/ })).toBeEnabled();
  await user.click(dialog.getByRole('button', { name: '只聊天和管理' }));
  expect(calls.filter(c => c.method === 'POST' && c.path.startsWith('/api/desktop/device/'))).toEqual([]);
});

test('browser session shows zero desktop chrome noise, warns calmly on "本机", and renders distinct per-message desktop badges', async () => {
  const { user } = open(`#/agents/${AGENT_ID}/chat`, (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: [makeAgent()] };
    if (call.path.startsWith(`/api/projects/${AGENT_ID}/conversation`)) {
      return {
        project: { id: AGENT_ID, name: '前端工作台' },
        segments: [{ id: 'seg-1', seq: 1, state: 'current', created_at: '2026-12-14T10:00:00Z', closed_at: null }],
        segment: 'seg-1',
        writable: true,
        contexts: [],
        legacy: 0,
        busy: null,
      };
    }
    if (call.path.startsWith('/api/messages')) {
      return {
        messages: [
          {
            id: '01M99MSG111111111111111111',
            direction: 'in',
            channel: 'console',
            external_id: 'ext-1',
            text: '先在本机跑 unit test',
            state: 'processed',
            project_id: AGENT_ID,
            created_at: '2026-12-14T10:01:00Z',
            sender_origin: {
              kind: 'desktop',
              channel: 'console',
              device_label: 'WIN-OFFICE',
              platform: 'win32',
              machine_id: 'win-office',
              state: 'ready',
              captured_at: '2026-12-14T10:01:00Z',
            },
          },
          {
            id: '01M99MSG222222222222222222',
            direction: 'in',
            channel: 'console',
            external_id: 'ext-2',
            text: '再在本机看一下构建',
            state: 'processed',
            project_id: AGENT_ID,
            created_at: '2026-12-14T10:02:00Z',
            sender_origin: {
              kind: 'desktop',
              channel: 'console',
              device_label: 'MAC-HOME',
              platform: 'darwin',
              machine_id: null,
              state: 'console_only',
              captured_at: '2026-12-14T10:02:00Z',
            },
          },
        ],
        changes: {},
      };
    }
  });

  // Two alternating desktop messages display their own distinct origin badges.
  expect(await screen.findByText('win-office')).toBeInTheDocument();
  expect(await screen.findByText('MAC-HOME · 仅控制台')).toBeInTheDocument();
  // Browser session has ZERO desktop sidebar trigger.
  expect(document.querySelector('[data-slot="desktop-device-trigger"]')).toBeNull();

  // Typing "本机" in browser session shows calm non-blocking local-device hint.
  const box = screen.getByRole('textbox');
  await user.type(box, '在本机检查一下日志');
  expect(await screen.findByText(/当前在浏览器中，系统不会猜测「本机」是哪台电脑/)).toBeInTheDocument();
});

test('older Host returning 404 degrades gracefully without alerts, and Security tab revokes bound desktops', async () => {
  const w = window as unknown as Record<string, unknown>;
  w.__TYCHO_DESKTOP__ = true;
  w.__TYCHO_DESKTOP_VERSION__ = '0.2.6';

  let devices = [
    {
      install_id: INSTALL_ID,
      device_label: 'WIN-LAPTOP',
      platform: 'win32',
      arch: 'x64',
      app_version: '0.2.6',
      execution_opt_in: false,
      machine_uid: null,
      machine_id: null,
      machine_connected: false,
      execution_state: 'console_only',
      created_at: '2026-12-14T10:00:00Z',
      last_seen_at: '2026-12-14T10:00:00Z',
      revoked_at: null,
      current: true,
    },
  ];
  const { user, calls } = open('#/system/security', (call) => {
    if (call.path.startsWith('/api/desktop/device?') || call.path === '/api/desktop/device') {
      throw refusal('not found', 404);
    }
    if (call.path === '/api/desktop/devices' && call.method === 'GET') {
      return { devices: devices.map(d => ({ ...d, execution_state: 'offline', machine_id: MACHINE_UID })) };
    }
    if (call.path === `/api/desktop/devices/${INSTALL_ID}/revoke` && call.method === 'POST') {
      devices = [];
      return { device: { ...devices[0], revoked_at: '2026-12-14T10:05:00Z' } };
    }
  });

  // Trigger gracefully shows older-Host state instead of throwing error banner.
  const trigger = await screen.findByRole('button', { name: /主机版本较旧/ });
  expect(trigger).toHaveAttribute('data-desktop-stage', 'unsupported');

  // Security tab lists bound desktop installation and revokes behind native V1ConfirmDialog.
  expect(await screen.findByText('WIN-LAPTOP')).toBeInTheDocument();
  expect(document.body.textContent).not.toContain(MACHINE_UID);
  await user.click(screen.getByRole('button', { name: '撤销绑定' }));
  const confirm = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(confirm).not.toBeNull();
  await user.click(within(confirm!).getByRole('button', { name: '确认撤销' }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      path: `/api/desktop/devices/${INSTALL_ID}/revoke`,
      method: 'POST',
      body: {},
    }),
  );
});

test('revoked desktop shows one-way revocation alert and explicit reset-identity re-pair flow', async () => {
  const triggered: Array<{ fn: string; args: unknown[] }> = [];
  const w = window as unknown as Record<string, unknown>;
  w.__TYCHO_DESKTOP__ = true;
  w.__TYCHO_DESKTOP_VERSION__ = '0.2.6';
  w.__TYCHO_DESKTOP_BIND__ = (ticket: string) => triggered.push({ fn: 'bind', args: [ticket] });
  w.__TYCHO_DESKTOP_RESET_IDENTITY__ = (ticket: string) => triggered.push({ fn: 'reset', args: [ticket] });

  const revokedState = {
    stage: 'revoked',
    bound: false,
    device_label: 'WIN-STOLEN-01',
    platform: 'win32',
    arch: 'x64',
    app_version: '0.2.6',
    existing_node_detected: false,
    join_code: null,
    join_machine_name: null,
    join_expires_at: null,
    machine_id: null,
    error: '该桌面端登记已被撤销',
    updated_at: 10,
  };
  w.__TYCHO_DESKTOP_DEVICE_STATE__ = revokedState;

  const { user } = open(`#/agents/${AGENT_ID}/chat`, (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: [makeAgent()] };
    if (call.path.startsWith('/api/desktop/device') && call.method === 'GET') {
      return { device: null };
    }
    if (call.path === '/api/desktop/bind/challenge' && call.method === 'POST') {
      return { ticket: TICKET_BIND, expires_at: '2099-01-01T00:00:00Z' };
    }
  });

  act(() => {
    window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, { detail: revokedState }));
  });

  const trigger = await screen.findByRole('button', { name: /WIN-STOLEN-01/ });
  expect(trigger).toHaveAttribute('data-desktop-stage', 'revoked');
  expect(trigger).toHaveTextContent('设备已撤销');

  await user.click(trigger);
  const dialog = document.querySelector('dialog[data-slot="desktop-execution-dialog"][open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(within(dialog!).getByRole('alert')).toHaveTextContent('永久撤销');

  await user.click(within(dialog!).getByRole('button', { name: '重置本机身份并重新配对' }));
  await waitFor(() => expect(triggered).toContainEqual({ fn: 'reset', args: [TICKET_BIND] }));
});

test('manage_console_sessions action card lists bound desktop installations and submits one-way revoke_desktop', async () => {
  const CARD_ID = '01M99CARD11111111111111111';
  let status: 'open' | 'in_progress' | 'completed' = 'open';
  const card = () => ({
    id: CARD_ID,
    card_kind: 'manage_console_sessions',
    scope: 'global',
    status,
    title: '管理控制台已登录会话',
    reason: '撤销已遗失的桌面端绑定',
    params: { desktop_install_id: INSTALL_ID },
    project_id: AGENT_ID,
    lead_id: null,
    segment_id: null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 600_000).toISOString(),
    completed_at: status === 'completed' ? '2026-12-14T10:05:00Z' : null,
    receipt_summary: status === 'completed' ? '主人已完成控制台登录会话管理' : null,
  });

  const { user, calls } = open('#/inbox?tab=pending', (call) => {
    if (call.path === '/api/projects' || call.path === '/api/projects?view=sidebar') return { projects: [makeAgent()] };
    if (call.path.startsWith('/api/action-cards') && call.method === 'GET') return { cards: [card()] };
    if (call.path === `/api/action-cards/${CARD_ID}/begin` && call.method === 'POST') {
      status = 'in_progress';
      return { card: card(), ticket: 'd'.repeat(64), ticket_expires_at: new Date(Date.now() + 300_000).toISOString() };
    }
    if (call.path === `/api/action-cards/${CARD_ID}/submit` && call.method === 'POST') {
      status = 'completed';
      return { card: card() };
    }
    if (call.path === '/api/console-sessions' && call.method === 'GET') {
      return { sessions: [], session_days: 30, temporary_ms: 3600_000 };
    }
    if (call.path === '/api/desktop/devices' && call.method === 'GET') {
      return {
        devices: [
          {
            install_id: INSTALL_ID,
            device_label: 'WIN-LOST-PC',
            platform: 'win32',
            arch: 'x64',
            app_version: '0.2.6',
            execution_opt_in: true,
            machine_uid: MACHINE_UID,
            machine_id: '/private/example',
            machine_connected: false,
            execution_state: 'offline',
            created_at: '2026-12-14T10:00:00Z',
            last_seen_at: '2026-12-14T10:01:00Z',
            revoked_at: null,
          },
        ],
      };
    }
  });

  await user.click(await screen.findByRole('button', { name: /管理控制台已登录会话/ }));
  const beginBtn = await screen.findByRole('button', { name: '开始办理' });
  await user.click(beginBtn);

  const select = await screen.findByLabelText('登录会话');
  expect(select).toHaveTextContent(/桌面端 · WIN-LOST-PC · Windows/);
  expect(select.textContent).not.toContain(INSTALL_ID);
  expect(screen.getByRole('note')).toHaveTextContent(/单向生效/);
  expect(screen.getByRole('note')).toHaveTextContent(/已核实的独立命令行节点/);
  expect(screen.getByText(/已关联本机节点/)).toBeVisible();
  expect(document.body.textContent).not.toContain('/private/example');

  await user.click(screen.getByRole('button', { name: '撤销桌面端绑定' }));
  await waitFor(() =>
    expect(calls).toContainEqual({
      path: `/api/action-cards/${CARD_ID}/submit`,
      method: 'POST',
      body: { op: 'revoke_desktop', desktop_install_id: INSTALL_ID },
    }),
  );
});
