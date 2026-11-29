import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { VersionUpdateDialog } from '@/components/version-update-dialog';
import { serve, type Handler } from '@/test/harness';
import { nodeMachine } from '@/test/logins';
import type { HostUpdateStatus } from '@/lib/types';

function renderDialog(handler: Handler, onOpenChange = vi.fn()) {
  serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <VersionUpdateDialog open onOpenChange={onOpenChange} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, user, onOpenChange, ...view };
}

function mockStatus(overrides: Partial<HostUpdateStatus> = {}): HostUpdateStatus {
  return {
    current_version: '0.2.29',
    current_ledger: 53,
    installed: true,
    autostart_managed: true,
    autostart_reason: null,
    update_available: false,
    checking: false,
    last_checked_at: '2026-11-30T00:30:00Z',
    check_error: null,
    latest: {
      version: '0.2.29',
      tag: 'v0.2.29',
      published_at: '2026-11-30T00:20:00Z',
      url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.29',
      notes: 'Unified release notes',
      asset_name: 'tycho.tar.gz',
      bytes: 9_700_000,
      sha256: 'a'.repeat(64),
    },
    desktop: {
      shell_version: '0.2.4',
      release_tag: 'v0.2.29',
      release_url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.29',
      published_at: '2026-11-30T00:20:00Z',
      assets: {
        windows_portable: { name: 'Tycho-0.2.4-windows-x64-portable.exe', url: 'https://gh/win-p.exe', bytes: 5_000_000 },
        macos_dmg: { name: 'Tycho-0.2.4-macos-universal.dmg', url: 'https://gh/mac.dmg', bytes: 6_000_000 },
        linux_appimage: { name: 'Tycho-0.2.4-linux-x86_64.AppImage', url: 'https://gh/lin.AppImage', bytes: 7_000_000 },
      },
    },
    upgrading: false,
    last_result: null,
    intent: null,
    ...overrides,
  };
}

afterEach(() => {
  const win = window as unknown as Record<string, unknown>;
  delete win.__TYCHO_DESKTOP__;
  delete win.__TYCHO_DESKTOP_VERSION__;
  delete win.__TYCHO_DESKTOP_UPDATE_STATE__;
  delete win.__TYCHO_DESKTOP_CHECK_UPDATE__;
  delete win.__TYCHO_DESKTOP_INSTALL_UPDATE__;
});

test('VersionUpdateDialog renders native top-layer dialog with Host, Nodes sync summary, and unified Browser desktop downloads', async () => {
  const { container } = renderDialog((call) => {
    if (call.method === 'GET' && call.path === '/api/host/update') return mockStatus();
    if (call.method === 'GET' && call.path === '/api/machines') {
      return {
        machines: [
          { ...nodeMachine('kr', { connected: true, release: { version: '0.2.29', at: '2026-11-30T00:25:00Z', upgrade: null } }) },
          { ...nodeMachine('workstation', { connected: true, release: { version: '0.2.28', at: '2026-11-30T00:25:00Z', upgrade: { state: 'waiting', target: '0.2.29', detail: 'draining' } } }) },
        ],
      };
    }
    return undefined;
  });

  const dialogEl = container.querySelector('dialog');
  expect(dialogEl).toBeTruthy();
  expect(dialogEl?.getAttribute('closedby')).toBe('any');
  expect(dialogEl?.getAttribute('role')).toBeNull();
  expect(dialogEl?.getAttribute('aria-modal')).toBeNull();

  expect(await screen.findByText('版本与更新中心')).toBeInTheDocument();
  const nodesRegion = await screen.findByRole('region', { name: '执行节点（Nodes）' });
  expect(within(nodesRegion).getByText('kr')).toBeInTheDocument();
  expect(within(nodesRegion).getByText('已同步')).toBeInTheDocument();
  expect(within(nodesRegion).getByText('workstation')).toBeInTheDocument();
  expect(within(nodesRegion).getByText('等待自动同步至 v0.2.29')).toBeInTheDocument();

  const desktopRegion = screen.getByRole('region', { name: '桌面客户端（薄壳外壳）' });
  expect(within(desktopRegion).getByRole('link', { name: 'Windows 便携版' })).toHaveAttribute('href', 'https://gh/win-p.exe');
  expect(within(desktopRegion).getByRole('link', { name: 'macOS Universal' })).toHaveAttribute('href', 'https://gh/mac.dmg');
  expect(within(desktopRegion).getByRole('link', { name: 'Linux AppImage' })).toHaveAttribute('href', 'https://gh/lin.AppImage');
});

test('VersionUpdateDialog surfaces Desktop thin-shell upgrade action when running older desktop shell and stays calm when up to date', async () => {
  const win = window as unknown as Record<string, unknown>;
  const installSpy = vi.fn();
  const checkSpy = vi.fn();
  win.__TYCHO_DESKTOP__ = true;
  win.__TYCHO_DESKTOP_VERSION__ = '0.2.3';
  win.__TYCHO_DESKTOP_INSTALL_UPDATE__ = installSpy;
  win.__TYCHO_DESKTOP_CHECK_UPDATE__ = checkSpy;

  const { user, unmount } = renderDialog((call) => {
    if (call.method === 'GET' && call.path === '/api/host/update') return mockStatus();
    if (call.method === 'GET' && call.path === '/api/machines') return { machines: [] };
    return undefined;
  });

  expect(await screen.findByText('有新版外壳 v0.2.4')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /一键更新桌面外壳/ }));
  expect(installSpy).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole('button', { name: /检查外壳/ }));
  expect(checkSpy).toHaveBeenCalledTimes(1);
  unmount();

  // When desktop shell already matches 0.2.4, stay calm with zero upgrade nag
  win.__TYCHO_DESKTOP_VERSION__ = '0.2.4';
  renderDialog((call) => {
    if (call.method === 'GET' && call.path === '/api/host/update') return mockStatus();
    if (call.method === 'GET' && call.path === '/api/machines') return { machines: [] };
    return undefined;
  });
  expect(await screen.findByText('桌面外壳已是最新')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /一键更新桌面外壳/ })).toBeNull();
});
