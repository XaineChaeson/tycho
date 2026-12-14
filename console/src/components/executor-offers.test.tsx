// A login offer belongs to one registered executor. Losing that offer must not
// repurpose a typed secret, choose another login or send a stale provider draft.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import type { ActionCardRecord } from '@shared/config-parity.ts';
import { DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY, jobKey, type ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { accountsQuery } from '@/lib/queries';
import type { AccountsAndMachines } from '@/lib/types';
import { nodeMachine } from '@/test/logins';
import { MachineFleet } from '@/v1/compute/machine-fleet';
import { useMachineActions } from '@/v1/compute/machine-actions';
import { AccountForm } from './action-card-account';
import { AddAccountWindow } from './add-account';

const full = 'fake-full';
const unknown = 'unknown-unregistered-exec';
const page: AccountsAndMachines = {
  accounts: [], machines: [], invites: [], permission_modes: {}, tier_forms: {},
  executors: [full], credential_executors: [full],
  account_logins: {
    [full]: [{ way: 'provider', available: true }],
    [unknown]: [{ way: 'key', available: true }],
  },
  provider_forms: { [full]: { key: { label: '测试密钥' }, lines: [
    { id: 'official', label: '原线路', route: 'primary', fields: [] },
    { id: 'alternate', label: '备用线路', route: 'alternate', fields: [
      { name: 'address', kind: 'text', label: '测试地址' },
      { name: 'more', kind: 'more', label: '附加参数' },
    ] },
  ] } },
};

function mountCard(executor: string) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(accountsQuery.queryKey, page);
  const submit = vi.fn();
  const card: ActionCardRecord = {
    id: 'test', card_kind: 'account_create_api_key', params: { executor }, status: 'in_progress',
    created_at: '2026-12-14T00:00:00Z', expires_at: '2026-12-15T00:00:00Z',
    action_id: null, scope: 'global', project_id: null, lead_id: null, segment_id: null,
    message_id: null, tool_call_id: null, origin: 'owner', title: '添加账号', reason: '演练',
    bound_session_id: null, flow_session_id: null, completed_at: null, completed_by: null,
    receipt_summary: null, receipt_message_id: null,
  };
  render(<QueryClientProvider client={client}>
    <AccountForm card={card} submit={submit} actions={vi.fn()} complete={vi.fn()} />
  </QueryClientProvider>);
  return { client, submit };
}

test('安全卡按注册执行器的线路表单提交，撤销所选线路时收回密钥入口', async () => {
  const { client, submit } = mountCard(full);
  fireEvent.click(screen.getByRole('radio', { name: /备用线路/ }));
  expect(screen.queryByText('附加参数')).toBeNull();
  fireEvent.change(screen.getByLabelText('测试地址'), { target: { value: 'test' } });
  fireEvent.change(screen.getByLabelText('账号名称'), { target: { value: '演练' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'inert' } });
  fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
  expect(submit).toHaveBeenCalledWith({ executor: full, name: '演练', credential: 'inert',
    provider: { line: 'alternate', address: 'test' } });
  const form = page.provider_forms![full]!;
  act(() => { client.setQueryData(accountsQuery.queryKey, { ...page,
    provider_forms: { [full]: { ...form, lines: form.lines.slice(0, 1) } } }); });
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryByLabelText('API Key')).toBeNull();
});

test('过期的登录方式不能给未注册的执行器开放账号入口', () => {
  mountCard(unknown);
  expect(screen.getByRole('alert')).toBeVisible();
  expect(screen.queryByLabelText('API Key')).toBeNull();
});

test('填写密钥时撤销执行器，原添加窗口不能继续提交', () => {
  const client = new QueryClient();
  const submit = vi.fn();
  const keyPage: AccountsAndMachines = { ...page, account_logins: { [full]: [{ way: 'key', available: true }] } };
  const windowFor = (data: AccountsAndMachines) => <MemoryRouter>
    <QueryClientProvider client={client}>
      <AddAccountWindow open page={data} busy={false} onClose={vi.fn()} onCreate={submit} />
    </QueryClientProvider>
  </MemoryRouter>;
  const view = render(windowFor(keyPage));
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  expect(view.container.ownerDocument.querySelector('input[type=password]')).toBeVisible();
  view.rerender(windowFor({ ...keyPage, executors: [] }));
  expect(screen.getByRole('alert')).toBeVisible();
  expect(view.container.ownerDocument.querySelector('input[type=password]')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

test('机器页按主机登记显示占用者，节点单方上报不能开放自动更新', () => {
  const at = '2026-12-14T00:00:00Z';
  const machine = nodeMachine('lab', { connected: true, executors: {
    at, executors: [full, unknown].map(executor => ({
      executor, installed: true, logged_in: false, version: '1.0.0', update_supported: true,
    })),
  } });
  const accountsPage = { ...page, machines: [{ ...machine, node: { ...machine.node, release: null } }] };
  const fleet: ExecutorFleetStatus = {
    policy: DEFAULT_EXECUTOR_AUTO_UPDATE_POLICY, jobs: [], upstream: {},
    admission: { host_block: null, unverified_by_machine: {} },
    active_by_key: { [jobKey(machine.id, full)]: {
      id: 'fixture', machine_id: machine.id, executor: full, trigger: 'manual', state: 'waiting_idle',
      wait_reason: 'occupied', blocker: full, method: null, before_version: null, after_version: null,
      updated: false, error: null, output: null, started_at: at, finished_at: null,
    } },
  };
  function Fleet() {
    return <MachineFleet accountsPage={accountsPage} fleet={fleet} actions={useMachineActions()} readsReady unverified={false} />;
  }
  render(<QueryClientProvider client={new QueryClient()}><Fleet /></QueryClientProvider>);
  expect(screen.getByText(/Fake-full 正在使用共用位置/)).toBeVisible();
  expect(screen.getByLabelText('自动更新 Fake-full')).toBeEnabled();
  expect(screen.getByLabelText('自动更新 Unknown-unregistered-exec')).toBeDisabled();
});
