import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { HostUpdateCard } from '@/components/host-update-card';
import { serve, type Handler } from '@/test/harness';
import type { HostUpdateStatus } from '@/lib/types';

function renderCard(handler: Handler) {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <HostUpdateCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...service, client, user, ...view };
}

function baseStatus(overrides: Partial<HostUpdateStatus> = {}): HostUpdateStatus {
  return {
    current_version: '0.2.23',
    current_ledger: 52,
    installed: true,
    autostart_managed: true,
    autostart_reason: null,
    update_available: true,
    checking: false,
    last_checked_at: '2026-11-29T12:00:00Z',
    check_error: null,
    latest: {
      version: '0.2.24',
      tag: 'v0.2.24',
      published_at: '2026-11-29T12:00:00Z',
      url: 'https://github.com/XaineChaeson/tycho/releases/tag/v0.2.24',
      notes: 'Added safe Host one-click upgrade',
      asset_name: 'tycho.tar.gz',
      bytes: 1234567,
      sha256: 'a'.repeat(64),
    },
    upgrading: false,
    last_result: null,
    intent: null,
    ...overrides,
  };
}

test('HostUpdateCard handles normal confirm -> ledger migration second confirm -> apply with allow_ledger_migration', async () => {
  const applyBodies: unknown[] = [];
  let upgrading = false;
  const { user } = renderCard((call) => {
    if (call.method === 'GET' && call.path === '/api/host/update') {
      return baseStatus({ upgrading });
    }
    if (call.method === 'POST' && call.path === '/api/host/update/apply?confirm=1') {
      applyBodies.push(call.body);
      const allow = (call.body as { allow_ledger_migration?: boolean })?.allow_ledger_migration === true;
      if (!allow) {
        return {
          started: false,
          requires_migration_confirm: true,
          version: '0.2.24',
          current_ledger: 52,
          target_ledger: 53,
          basis: 'project 加 sort_order',
          sha256: 'a'.repeat(64),
          bytes: 1234567,
        };
      }
      upgrading = true;
      return {
        started: true,
        version: '0.2.24',
        sha256: 'a'.repeat(64),
        bytes: 1234567,
        backup_path: '/tmp/pre-upgrade.db',
      };
    }
    return undefined;
  });

  expect(await screen.findByText(/发现新版本 v0\.2\.24/)).toBeTruthy();

  await user.click(screen.getByRole('button', { name: /安全一键升级到 v0\.2\.24/ }));
  expect(await screen.findByText(/确认安全升级主机到 v0\.2\.24/)).toBeTruthy();

  await user.click(screen.getByRole('button', { name: /确认备份并升级/ }));
  expect(await screen.findByText(/需要二次确认：账本结构将升级/)).toBeTruthy();
  expect(screen.getByText(/Schema v52 → v53/)).toBeTruthy();

  await user.click(screen.getByRole('button', { name: /已知晓风险，立即备份并升级/ }));

  await waitFor(() => {
    expect(applyBodies).toEqual([
      { version: '0.2.24', allow_ledger_migration: false },
      { version: '0.2.24', allow_ledger_migration: true },
    ]);
  });
  expect(await screen.findByText(/正在升级主机/)).toBeTruthy();
});

test('HostUpdateCard disables one-click upgrade when running from source checkout', async () => {
  renderCard((call) => {
    if (call.method === 'GET' && call.path === '/api/host/update') {
      return baseStatus({ installed: false, autostart_managed: false, autostart_reason: '源码目录运行' });
    }
    return undefined;
  });

  const btn = await screen.findByRole('button', { name: /安全一键升级到 v0\.2\.24/ });
  expect((btn as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/源码目录中/)).toBeTruthy();
});
