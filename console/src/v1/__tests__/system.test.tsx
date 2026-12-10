// Guards Global System (`#/v1/system/:tab?`) and Adaptive Agent Settings (`#/v1/agents/:id/settings`) Batch 3 contracts:
// - System Health: `/api/doctor` checks + two-step host upgrade precheck exposing Schema delta before migration.
// - System Channels: Inbound Webhook shows secret ONCE on issue and clears it on dismiss;
//   `formatLinkDisconnectStatus` prints `已断开 · 上次收到〈时间〉` and only appends next attempt with explicit backoff.
// - Adaptive Agent Settings: collapses `进阶协作与代码工程` for direct personal agents (`leads=0, sources=0`)
//   and expands it automatically for orchestrated / engineering agents, with zero `项目` leaks.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open } from '@/test/harness';
import { formatLinkDisconnectStatus } from '../system/channels-tab.tsx';

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('system health executes two-step host upgrade precheck with schema delta confirmation', async () => {
  const { user, calls } = open('#/v1/system', (call) => {
    if (call.path === '/api/doctor') {
      return { checks: [{ id: 'c1', level: 'ok', title: '账本校验', text: 'SQLite WAL 正常', fix: null }] };
    }
    if (call.path === '/api/host/update') {
      return {
        current_version: '0.2.69',
        current_ledger: 65,
        installed: true,
        autostart_managed: true,
        autostart_reason: null,
        update_available: true,
        checking: false,
        last_checked_at: '2026-12-08T00:00:00Z',
        check_error: null,
        latest: { version: '0.2.70', tag: 'v0.2.70', published_at: '2026-12-08T00:00:00Z', url: null, notes: '', asset_name: 'tycho.tgz', bytes: 1024, sha256: 'abc123456' },
        upgrading: false,
        last_result: null,
        intent: null,
      };
    }
    if (call.path === '/api/host/update/apply?confirm=1' && call.method === 'POST') {
      const body = call.body as { allow_ledger_migration: boolean };
      if (!body.allow_ledger_migration) {
        return {
          started: false,
          requires_migration_confirm: true,
          version: '0.2.70',
          current_ledger: 65,
          target_ledger: 66,
          basis: '账本 65 -> 66 单轨直写迁移',
          sha256: 'abc123456',
          bytes: 1024,
        };
      }
      return { started: true, version: '0.2.70', sha256: 'abc123456', bytes: 1024, backup_path: '/bak' };
    }
    return undefined;
  });

  await user.click(await screen.findByText('完整自检',{selector:'summary'}));
  expect(await screen.findByText('账本校验')).toBeInTheDocument();
  await user.click(screen.getByRole('link', { name: '更新与备份' }));
  await user.click(await screen.findByRole('button', { name: '备份并升级至 0.2.70' }));

  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));

  // Step 1 submits allow_ledger_migration: false -> transitions to Step 2 with Schema v65 -> v66!
  await user.click(within(dialog!).getByRole('button', { name: '继续预检并执行' }));
  expect(await within(dialog!).findByText(/Schema v65 → v66/)).toBeInTheDocument();
  expect(within(dialog!).getByText('账本 65 -> 66 单轨直写迁移')).toBeInTheDocument();

  // Step 2 submits allow_ledger_migration: true.
  await user.click(within(dialog!).getByRole('button', { name: '确认备份并迁移升级' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/host/update/apply?confirm=1',
    method: 'POST',
    body: { version: '0.2.70', allow_ledger_migration: true },
  }));
});

test('system channels shows inbound signing secret once only and formats disconnect status strictly', async () => {
  const { user } = open('#/v1/system/channels', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: 'a-1', name: '研究总控', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 0, waiting: 0 }] };
    if (call.path === '/api/inbound') {
      return {
        sources: [{
          id: 'src-1',
          name: 'CI 告警源',
          kind: 'tycho-v1',
          kind_label: 'tycho-v1',
          project_ids: ['a-1'],
          note: '',
          push_final: false,
          enabled: true,
          created_by: 'owner',
          created_at: '2026-12-08T00:00:00Z',
          updated_at: '2026-12-08T00:00:00Z',
          rejected: null,
          problem: null,
          path: '/inbound/src-1',
          ready: false,
          keys: [],
        }],
        recent: [],
        projects: [{ id: 'a-1', name: '研究总控', repos: [] }],
        kinds: [{ kind: 'tycho-v1', label: 'tycho-v1', about: '' }],
        reach: { reach: 'public', reach_text: '', public_url: 'https://tycho.test' },
      };
    }
    if (call.path === '/api/inbound/src-1/key' && call.method === 'POST') {
      return { key_id: 'k-1', secret: 'whsec_one_time_only_secret_999', source: {} };
    }
    if (call.path === '/api/im/groups') return { bindings: [], discovered: [], projects: [] };
    if (call.path === '/api/weixin') return { state: 'disconnected' };
    return undefined;
  });

  await user.click(await screen.findByRole('link', { name: /签名来源/ }));
  await user.click(await screen.findByRole('button', { name: '签发密钥' }));
  expect(await screen.findByText('whsec_one_time_only_secret_999')).toBeInTheDocument();

  // Dismissing clears the one-time secret immediately.
  await user.click(screen.getByRole('button', { name: '我已妥善保存，关闭' }));
  expect(screen.queryByText('whsec_one_time_only_secret_999')).toBeNull();

  // Pure disconnect copy contract: no next retry appended when nextRetryAt is null!
  const mockT = (k: string, p?: Record<string, string | number>) => {
    if (k === 'v1b3.system.linkDisconnected') return `已断开 · 上次收到 ${p?.at}`;
    if (k === 'v1b3.system.linkNextRetry') return ` · 下次尝试 ${p?.at}`;
    return k;
  };
  const withoutBackoff = formatLinkDisconnectStatus(false, '2026-12-08T01:00:00Z', null, mockT);
  expect(withoutBackoff).toContain('已断开 · 上次收到');
  expect(withoutBackoff).not.toContain('下次尝试');

  const withBackoff = formatLinkDisconnectStatus(false, '2026-12-08T01:00:00Z', '2026-12-08T01:05:00Z', mockT);
  expect(withBackoff).toContain('下次尝试');
});

test('agent settings collapses advanced engineering for direct personal agent and expands for orchestrated agent', async () => {
  const directAgent = {
    id: 'agent-direct',
    name: '养生小天才',
    sources: [],
    logins: [],
    login_mode: 'all',
    machines: [],
    spawn_machines: false,
    grants: ['accept'],
    leads: [],
    active_leads: 0,
    moving: 0,
    waiting: 0,
  };
  const orchestratedAgent = {
    id: 'agent-orch',
    name: '量化研究组',
    sources: [{ id: 's-1', kind: 'repo', url: 'https://github.com/org/quant' }],
    logins: [],
    login_mode: 'all',
    machines: [],
    spawn_machines: true,
    grants: ['accept', 'integrate'],
    leads: [{ id: 'l-1', name: '因子分管', state: 'active', placement_mode: 'host', active_tasks: 1 }],
    active_leads: 1,
    moving: 1,
    waiting: 0,
  };

  const handlers = (call: { path: string }) => {
    if (call.path === '/api/projects') return { projects: [directAgent, orchestratedAgent] };
    if (call.path === '/api/accounts') return { accounts: [], executors: [], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], pools: [], invites: [] };
    if (call.path.endsWith('/groups')) return { bindings: [], discovered: [] };
    if (call.path.endsWith('/triggers')) return { triggers: [], recent: [], zone: 'Asia/Shanghai', min_interval_ms: 60_000 };
    if (call.path.includes('/leads')) return { leads: orchestratedAgent.leads };
    if (call.path === '/api/github') return { connected: true, login: 'xaine' };
    return undefined;
  };

  // 1. Direct personal agent (`养生小天才`): advanced engineering starts collapsed under Sources & Machines.
  const first = open('#/v1/agents/agent-direct/settings', handlers);
  expect(await screen.findByDisplayValue('养生小天才')).toBeInTheDocument();
  const directNav = screen.getByRole('navigation', { name: '智能体设置分区' });
  await first.user.click(within(directNav).getByRole('link', { name: /代码与机器/ }));
  const directAdv = document.querySelector('[data-slot="v1-agent-advanced-engineering"]') as HTMLDetailsElement;
  expect(directAdv).not.toBeNull();
  expect(directAdv.open).toBe(false);
  expect(directAdv.getAttribute('data-direct-agent')).toBe('true');

  // Zero `项目` wording anywhere in Agent Settings!
  const settingsRoot = document.querySelector('[data-slot="v1-agent-settings"]')!;
  expect(settingsRoot.textContent).not.toContain('项目');
  first.unmount();

  // 2. Orchestrated engineering agent (`量化研究组`): advanced engineering starts expanded under Sources & Machines.
  const second = open('#/v1/agents/agent-orch/settings', handlers);
  expect(await screen.findByDisplayValue('量化研究组')).toBeInTheDocument();
  const orchNav = screen.getByRole('navigation', { name: '智能体设置分区' });
  await second.user.click(within(orchNav).getByRole('link', { name: /代码与机器/ }));
  const orchAdv = document.querySelector('[data-slot="v1-agent-advanced-engineering"]') as HTMLDetailsElement;
  expect(orchAdv).not.toBeNull();
  expect(orchAdv.open).toBe(true);
  expect(orchAdv.getAttribute('data-direct-agent')).toBe('false');
});
