// Guards against a repair affecting the wrong registration, silently swapping a login,
// starting a second install on a lost receipt, or treating an OAuth exit as proof of identity.
import { StrictMode } from 'react';
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { accountsQuery, projectsQuery } from '@/lib/queries';
import type { Machine, MachineExecutor } from '@/lib/types';
import { deferred, holdClock, pass, serve, type Handler } from '@/test/harness';
import { ACCOUNTS_PAGE, nodeMachine, own } from '@/test/logins';
import { RouterRepair } from './router-repair';

const executor = 'codex';
function signedMachine(): Machine {
  return { ...target({ logged_in: true }, 'second'), logins: [{
    ...own('test', executor), kind: 'machine', tiers: {}, can_route: true, router_reason: null,
  }] };
}
const plan = { key: 'a'.repeat(64), method: 'npm-tycho-local', resources: null };
const missing = { installed: false, version: null, update_supported: true, update_plan: plan };
const waiting = { id: 's', state: 'waiting', machine: 'test', executor, url: 'https://example.invalid', code: 'ABCD' };
const run = '/api/executors/updates/run';
const fleet = { admission: { host_block: null, unverified_by_machine: {} }, active_by_key: {} };

function target(over: Partial<MachineExecutor> = {}, at = 'first'): Machine {
  const machine = nodeMachine('test', { connected: true, executors: {
    at, executors: [{ executor, installed: true, version: '1.2.3', logged_in: false, ...over }],
  } });
  return { ...machine, node: { ...machine.node, release: null } };
}

function setup(machine: Machine, handler: Handler = () => undefined, needLogin = true, initialMatch = false, verified = true) {
  const page = { ...ACCOUNTS_PAGE, account_logins: { codex: [{ way: 'machine', available: true }] }};
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const service = serve(call => handler(call) ?? (
    call.path === '/api/accounts' ? page : call.path === '/api/machines' ? { machines: [machine] }
    : call.path === '/api/executors/updates' ? fleet : undefined));
  client.setQueryData(accountsQuery.queryKey, { ...page, machines: [machine] });
  client.setQueryData(projectsQuery.queryKey, initialMatch ? [{ id: 'matching' }] : []);
  function Field() {
    const { data } = useQuery(accountsQuery);
    const { data: projects } = useQuery(projectsQuery);
    return <RouterRepair projectId="project" machine={data!.machines[0]!} executor={executor}
      needLogin={needLogin} verified={verified} matched={!needLogin || projects?.[0]?.id === 'matching'} />;
  }
  const view = render(<StrictMode><QueryClientProvider client={client}><Field /></QueryClientProvider></StrictMode>);
  return { ...service, ...view, client, user: userEvent.setup() };
}

test('one click starts the existing private sign-in on the target and Escape restores focus', async () => {
  const { calls, user } = setup(target(), call => call.path.startsWith('/api/sign-ins') ? { sign_in: waiting } : undefined);
  const button = screen.getByRole('button', {name: '在此机授权'});
  await user.click(button);
  expect(await screen.findByText('ABCD')).toBeVisible();
  expect(calls.map(call => call.body)).toEqual([{ executor, machine: 'test', project_id: "project", machine_uid: 'uid-test' }]);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(button).toHaveFocus());
  expect(calls.at(-1)?.path).toBe('/api/sign-ins/s/cancel');
});

test('a late sign-in response after switching targets is cancelled', async () => {
  const late = deferred();
  const { calls, user, unmount } = setup(target(), call => call.path === '/api/sign-ins' ? late.promise : undefined);
  await user.click(screen.getByRole('button', {name: '在此机授权'}));
  await waitFor(() => expect(calls).toHaveLength(1));
  unmount();
  late.resolve({ sign_in: waiting });
  await waitFor(() => expect(calls.at(-1)?.path).toBe('/api/sign-ins/s/cancel'));
});

test.each([true, false])('OAuth success requires a new machine report and matching project identity (%s)', async matched => {
  const after = signedMachine();
  const { calls, reads, user } = setup(target(), call => {
    if (call.path.startsWith('/api/sign-ins')) return { sign_in: { ...waiting, state: 'done' } };
    if (call.path === '/api/machines') return { machines: [after] };
    if (call.path === '/api/projects') return { projects: matched ? [{ id: 'matching' }] : [] };
    return undefined;
  });
  await user.click(screen.getByRole('button', {name: '在此机授权'}));
  expect(await screen.findByText(matched ? /已核实所选账号/ : /当前登录与所选账号不符/)).toBeVisible();
  expect(reads).toContain('/api/projects');
  expect(calls).toHaveLength(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(matched ? screen.getByText(/已核实所选账号/) : screen.getByRole('button', {name: '在此机授权'})).toHaveFocus());
});

test('a usable managed login never prompts for a local login', async () => {
  holdClock();
  const { calls, reads } = setup(target(), undefined, false);
  await pass();
  expect(screen.queryByRole('button', { name: '在此机授权' })).toBeNull();
  expect(calls).toEqual([]);
  expect(reads).toEqual([]);
});

test('missing plan and missing report both avoid remote installation', async () => {
  const a = setup(target({ ...missing, update_plan: undefined }));
  expect(screen.getByText(/请在目标机/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '安装 Harness' })).toBeNull();
  a.unmount();
  const unreported = target();
  unreported.node.executors = null;
  setup(unreported);
  expect(screen.getByText(/尚未上报/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '在此机授权' })).toBeNull();
});

test('an install names exactly one registration and plan, then waits for deliberate authorization', async () => {
  const pending = deferred();
  const queued = { machine_id:'test', machine_uid:'uid-test', executor, id:'job', state:'updating' };
  let installed = false;
  const { calls, user } = setup(target(missing), call => {
    if (call.path === run) return pending.promise;
    if (installed && call.path === '/api/executors/updates') return {
      ...fleet, active_by_key: { 'test/codex': { ...queued, state: 'succeeded', after_version: '1.2.3', finished_at: 'later' } },
    };
    if (installed && call.path === '/api/machines') return { machines: [target({}, 'second')] };
    return undefined;
  });
  await user.dblClick(await screen.findByRole('button', { name: '安装 Harness' }));
  expect(calls.map(call => call.body)).toEqual([{
    executor, machine_ids: ['test'], approvals: [['uid-test', null, plan.key, 'install', 'project']],
  }]);
  installed = true;
  pending.resolve({ queued: [queued], status: { ...fleet, active_by_key: { 'test/codex': queued } } });
  expect(await screen.findByRole('button', {name: '在此机授权'})).toBeVisible();
  expect(calls).toHaveLength(1);
});

test('an uncertain install is reconciled rather than repeated', async () => {
  holdClock();
  const { calls, user } = setup(target(missing), call => {
    if (call.path === run) throw new Error('untrusted output');
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: '安装 Harness' }));
  expect(await screen.findByText(/安装请求是否送达/)).toBeVisible();
  await pass(16_000);
  expect(calls).toHaveLength(1);
  expect(screen.queryByText(/untrusted output/)).toBeNull();
  expect(screen.queryByRole('button', { name: '安装 Harness' })).toBeNull();
});

test('missing project permission is a refusal, never a lost receipt or an automatic retry', async () => {
  const { user, calls } = setup(target(missing), call => call.path === run ? { queued: [] } : undefined);
  await user.click(await screen.findByRole('button', { name: '安装 Harness' }));
  expect(await screen.findByText(/未获准安装/)).toBeVisible();
  expect(calls).toHaveLength(1);
});

test('an old successful upgrade cannot hide an available first install', async () => {
  setup(target(missing), call => call.path === '/api/executors/updates' ? {
    ...fleet, active_by_key: { 'test/codex': {
      id: 'previous', machine_uid: 'uid-test', state: 'succeeded', finished_at: 'before', before_version: '1.0.0',
    } },
  } : undefined);
  expect(await screen.findByRole('button', { name: '安装 Harness' })).toBeEnabled();
});

test('a changed or pending report after sign-in is not permission to change the selection', async () => {
  holdClock();
  const { user, calls } = setup(target(), call => call.path.startsWith('/api/sign-ins') ? {
    sign_in: { ...waiting, state: 'done' },
  } : undefined);
  await user.click(screen.getByRole('button', {name: '在此机授权'}));
  expect(await screen.findByText('正在核对最新报告…')).toBeVisible();
  await pass(46_000);
  expect(screen.getByText(/暂未收到新的登录报告/)).toBeVisible();
  expect(calls).toHaveLength(1);
});

test('a pinned registration never proves a human identity', () => {
  setup(signedMachine(), undefined, true, true, false);
  expect(screen.getByText(/请在目标机确认账号/)).toBeVisible();
  expect(screen.queryByText(/已核实所选账号/)).toBeNull();
});

test('a stale project membership is hidden while re-reading identity after OAuth', async () => {
  const evidence = deferred();
  const after = signedMachine();
  const { user, waiting: inFlight } = setup(target(), call => {
    if (call.path.startsWith('/api/sign-ins')) return { sign_in: { ...waiting, state: 'done' } };
    if (call.path === '/api/machines') return { machines: [after] };
    if (call.path === '/api/projects') return evidence.promise;
    return undefined;
  }, true, true);
  await user.click(screen.getByRole('button', {name: '在此机授权'}));
  await waitFor(() => expect(inFlight('/api/projects')).toBe(1));
  expect(screen.queryByText(/已核实所选账号/)).toBeNull();
  evidence.resolve({ projects: [] });
  expect(await screen.findByText(/当前登录与所选账号不符/)).toBeVisible();
});

test('a click during a disconnect cannot queue a delayed install on reconnection', async () => {
  const { calls, user, unmount } = setup(target(missing), call => {
    if (call.path === run) throw new Error('offline');
    return undefined;
  });
  const install = await screen.findByRole('button', { name: '安装 Harness' });
  try {
    onlineManager.setOnline(false);
    await user.click(install);
    await screen.findByText(/安装请求是否送达/);
    unmount();
  } finally {
    onlineManager.setOnline(true);
  }
  expect(calls).toHaveLength(1);
});

test('a verified target reuses its editor’s machine data without mounting another observer', () => {
  const { client } = setup(signedMachine(), undefined, true, true);
  expect(screen.getByText(/已核实所选账号/)).toBeVisible();
  expect(client.getQueryCache().find({ queryKey: accountsQuery.queryKey })?.getObserversCount()).toBe(1);
});
