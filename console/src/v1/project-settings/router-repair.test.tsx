// Guards against a repair affecting the wrong registration, silently swapping a login,
// starting a second install on a lost receipt, or treating an OAuth exit as proof of identity.
import { I18nProvider } from '@/lib/i18n';
import { Profiler, StrictMode } from 'react';
import { onlineManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test } from 'vitest';
import { accountsQuery, projectsQuery, executorUpdatesQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, MachineExecutor, Project } from '@/lib/types';
import { deferred, holdClock, pass, refusal, serve, type Handler } from '@/test/harness';
import { ACCOUNTS_PAGE, nodeMachine, own } from '@/test/logins';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { RouterRepair, useRepairFleet } from './router-repair';
import { RouterFields } from './router-account-field';

const executor = 'codex';
const first = '2026-12-01T00:00:00Z';
const second = '2026-12-01T00:00:01Z';
function signedMachine(subscription_id?: string): Machine {
  return { ...target({ logged_in: true, subscription_id }, second), logins: [{
    ...own('test', executor), kind: 'machine', tiers: {}, can_route: true, router_reason: null,
  }] };
}
const plan = { key: 'a'.repeat(64), method: 'npm-tycho-local', resources: null };
const selected = { id: 'account', name: 'Owner', executor, subscription: true, can_route: true,
  machine_refs: ['elsewhere'], host_allowed: false, member_ids: ['source'], reason: null };
const placement = { placement_mode: 'machine', placement_machines: ['test'] as string[], local_access: 'readonly', offline_policy: 'queue' } as const;
const project = {id:'project', login_mode:'all', machines:[], router_candidates:[selected]};
const queued = { machine_id:'test', machine_uid:'uid-test', node_id:'a'.repeat(16), executor, id:'job',
  plan, before_version:null, trigger:'manual', state:'waiting_idle', install_project:'project' };
const done = { ...queued, state:'succeeded', method:plan.method, updated:true, install_report_at:second,
  after_version:'1.2.3', finished_at:'later' };
const missing = { installed: false, version: null, update_supported: true, update_plan: plan };
const waiting = { id: 's', state: 'waiting', machine: 'test', executor, url: 'https://example.invalid', code: 'ABCD' };
const run = '/api/executors/updates/run';
const fleet = { admission: { host_block: null, unverified_by_machine: {} }, active_by_key: {} };

function target(over: Partial<MachineExecutor> = {}, at = first): Machine {
  const machine = nodeMachine('test', { connected: true, capabilities:{lead_turns:true}, executors: {
    at, fresh:true, executors: [{ executor, installed: true, version: '1.2.3', logged_in: false, ...over }],
  } });
  return { ...machine, node: { ...machine.node, release: null } };
}

function setup(machine: Machine, handler: Handler = () => undefined, needLogin = true, initialMatch = false, verified = true, onCommit?: () => void) {
  const page = { ...ACCOUNTS_PAGE, account_logins: { codex: [{ way: 'machine', available: true }] }};
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const service = serve(call => handler(call) ?? (
    call.path === '/api/accounts' ? page : call.path === '/api/machines' ? { machines: [machine] }
    : call.path === '/api/projects' ? {projects:[project]} : call.path === '/api/executors/updates' ? fleet : undefined));
  client.setQueryData(accountsQuery.queryKey, { ...page, machines: [machine] });
  client.setQueryData(projectsQuery.queryKey, initialMatch ? [{ id: 'matching' }] : [project]);
  function Field() {
    const { data } = useQuery(accountsQuery);
    const { data: projects } = useQuery(projectsQuery);
    const account = {...selected, subscription:verified, machine_refs:needLogin ? selected.machine_refs : []};
    return <RouterRepair updates={useRepairFleet()} selected={account} placement={placement} projectId="project" machine={data!.machines[0]!} login={data!.machines[0]?.logins?.[0]}
      scope={(projects?.[0] as {scope?:object})?.scope} matched={!needLogin || projects?.[0]?.id === 'matching'} />;
  }
  const view = render(<StrictMode><QueryClientProvider client={client}>
    {onCommit ? <Profiler id="repair" onRender={onCommit}><Field /></Profiler> : <Field />}
  </QueryClientProvider></StrictMode>);
  return { ...service, ...view, client, user: userEvent.setup() };
}

test('one click starts the existing private sign-in on the target and Escape restores focus', async () => {
  const { calls, user } = setup(target(), call => call.path.startsWith('/api/sign-ins') ? { sign_in: waiting } : undefined);
  const button = screen.getByRole('button', {name: '在此机授权'});
  await user.click(button);
  expect(await screen.findByText('ABCD')).toBeVisible();
  expect(calls.map(call => call.body)).toEqual([{ executor, machine: 'test', project_id: 'project', report_at:first, replace:false, account:selected.id, machine_uid: 'uid-test' }]);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(button).toHaveFocus());
  expect(calls.at(-1)?.path).toBe('/api/sign-ins/s/cancel');
});

test('contradictory quota is not permission to replace a login', () => {
  setup(target({quota:{at:first,windows:[{window:'week',used:0.3}]}}));
  expect(screen.getByText(/还不能核实/)).toBeVisible();
  expect(screen.queryByRole('button', {name:'替换本机登录'})).toBeNull();
});

test('only a different reported identity offers replacement against that exact subscription', async () => {
  const {user,calls} = setup(signedMachine('other'), call =>
    call.path.startsWith('/api/sign-ins') ? {sign_in:waiting} : undefined, true, true);
  await user.click(screen.getByRole('button', {name:'替换本机登录'}));
  expect(calls[0]?.body).toMatchObject({report_at:second,replace:true,account:selected.id});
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
  const after = signedMachine(matched ? selected.id : 'other');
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
  await waitFor(() => expect(matched ? screen.getByText(/已核实所选账号/) : screen.getByRole('button', {name: '替换本机登录'})).toHaveFocus());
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
  expect(screen.queryByRole('button', { name: '安装并授权' })).toBeNull();
  a.unmount();
  const unreported = target();
  unreported.node.executors = null;
  setup(unreported);
  expect(screen.getByText(/尚未上报/)).toBeVisible();
  expect(screen.queryByRole('button', { name: '在此机授权' })).toBeNull();
});

function installing(after = target({}, second), job = done, response: unknown = {queued:[queued], authorize_job:queued.id, authorize_once:'one'}, refreshed = project) {
  const pending = deferred();
  let installed = false;
  const view = setup(target(missing), call => {
    if (call.path === run) return pending.promise;
    if (call.path.startsWith('/api/sign-ins')) return { sign_in: waiting };
    if (installed && call.path === '/api/executors/updates') return { ...fleet, active_by_key: { 'test/codex':job } };
    if (installed && call.path === '/api/machines') return { machines:[after] };
    if (installed && call.path === '/api/projects') return { projects:[refreshed] };
    return undefined;
  });
  return {...view, async start() { await view.user.click(await screen.findByRole('button', { name:'安装并授权' })); },
    finish() { installed = true; pending.resolve(response); }};
}

test('only an explicit new installation continues once, even if the machine reports before the receipt', async () => {
  const task = installing();
  expect(await screen.findByText(/需你本人确认/)).toHaveTextContent('Owner');
  await task.start();
  expect(task.calls.map(call => call.body)).toEqual([{
    executor, install_request:expect.stringMatching(/^[0-9a-f]{32}$/), machine_ids:['test'], approvals:[['uid-test',null,plan.key,'install','project']],
    authorize:{ account:selected.id, mode:'machine', access:'readonly' },
  }]);
  task.client.setQueryData(accountsQuery.queryKey, prev => ({...prev!, machines:[target({}, second)]}));
  await screen.findByRole('button', {name:'取消后续授权'});
  task.finish();
  expect(await screen.findByText('ABCD')).toBeVisible();
  expect(screen.getByRole('dialog')).toHaveTextContent('Owner');
  expect(task.calls.map(c => c.path)).toEqual([run, '/api/sign-ins']);
  expect(task.calls[1]!.body).toEqual({machine:'test', machine_uid:'uid-test', executor, project_id:'project', install_job:queued.id, install_once:'one'});
  expect(task.reads.filter(path => ['/api/accounts', '/api/machines', '/api/projects'].includes(path))).toEqual(['/api/projects']);
});

test('an invalidated machine report is read again even when the install timestamp matches', async () => {
  const task = installing(signedMachine('other'));
  await task.start();
  task.client.setQueryData(accountsQuery.queryKey, prev => ({...prev!, machines:[target({}, second)]}));
  await task.client.invalidateQueries({ queryKey: accountsQuery.queryKey, refetchType:'none' });
  task.finish();
  await screen.findByRole('button', {name:'替换本机登录'});
  expect(task.reads).toContain('/api/machines');
  expect(task.calls.map(c => c.path)).toEqual([run]);
});

test('the same new report cannot substitute for a fresh project membership check', async () => {
  const task = installing(target({}, second), done, undefined, {...project,router_candidates:[]});
  await task.start();
  task.client.setQueryData(accountsQuery.queryKey, prev => ({...prev!, machines:[target({}, second)]}));
  task.finish();
  await screen.findByRole('button', {name:'在此机授权'});
  expect(task.reads).toContain('/api/projects');
  expect(task.calls.map(c => c.path)).toEqual([run]);
});

test('a cancelled continuation stays cancelled through later reports and manual refresh', async () => {
  const task = installing();
  await task.start();
  await task.user.click(screen.getByRole('button', {name:'取消后续授权'}));
  await task.user.click(screen.getByRole('button', {name:'重新核对'}));
  task.client.setQueryData(accountsQuery.queryKey, prev => ({...prev!, machines:[target({}, second)]}));
  task.finish();
  await screen.findByRole('button', {name:'在此机授权'});
  expect(task.calls.map(c => c.path)).toEqual([run]);
});

test.each(['cancel','refresh','offline','changed','plan','old','earlier','members','unknown','reconciled','revoked','managed','another','unverified'])(
  'installation stays read-only on %s', async reason => {
    const job = {...done};
    if (reason === 'changed') job.machine_uid = 'other';
    if (reason === 'plan') job.plan = {...plan, key:'b'.repeat(64)};
    if (reason === 'earlier') job.install_report_at = '2026-11-30T00:00:00Z';
    if (reason === 'reconciled') job.install_report_at = '';
    const after = reason === 'another' ? signedMachine('other') :
      target({logged_in:reason === 'unverified' ? null : false}, reason === 'old' ? first : job.install_report_at || second);
    const task = installing(after, job, reason === 'unknown' ? {} : undefined,
      reason === 'revoked' ? {...project,router_candidates:[]} :
      reason === 'members' ? {...project,router_candidates:[{...selected, member_ids:['other']}]} :
      reason === 'managed' ? {...project,router_candidates:[{...selected, machine_refs:[]}]} : project);
    await task.start();
    if (reason === 'cancel') await task.user.click(screen.getByRole('button', {name:'取消后续授权'}));
    if (reason === 'refresh') {
      expect(screen.queryByRole('button', {name:'重新核对'})).toBeNull();
      await task.user.click(screen.getByRole('button', {name:'取消后续授权'}));
      await task.user.click(screen.getByRole('button', {name:'重新核对'}));
    }
    if (reason === 'offline') { onlineManager.setOnline(false); onlineManager.setOnline(true); }
    task.finish();
    if (reason === 'unverified') {
      expect(await screen.findByText(/还不能核实/)).toBeVisible();
      expect(screen.queryByRole('button',{name:'替换本机登录'})).toBeNull();
    } else await screen.findByRole('button', {name: reason === 'another' ? '替换本机登录' : '在此机授权'});
    expect(task.calls.map(c => c.path)).toEqual([run]);
  });

test('only a standalone managed login can inherit an install without machine authorization', async () => {
  const client = new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}});
  const upstream = {source:'global',account:selected.id,tier:'standard'};
  const {calls} = serve(call => call.path === run ? {queued:[]} : undefined);
  client.setQueryData(accountsQuery.queryKey, {...ACCOUNTS_PAGE, machines:[target(missing)], account_logins:{codex:[{way:'machine',available:true}]}});
  client.setQueryData(executorUpdatesQuery.queryKey, fleet);
  const form = (machine:Machine, machine_refs:string[] = []) =>
    <QueryClientProvider client={client}>
      <RouterFields agent={{...project,router_inheritance:{router:upstream},
        router_candidates:[{...selected,subscription:false,member_ids:undefined,machine_refs}] } as unknown as Project}
        placement={placement} machines={[machine]} account={null} tier={null}
        disabled={false} edit={() => {}} onChange={() => {throw Error('unexpected edit');}}/>
    </QueryClientProvider>;
  const {container,rerender} = render(form(target(missing),['test']));
  expect(screen.queryByRole('button',{name:/安装/})).toBeNull();
  rerender(form(target(missing)));
  expect(screen.getByText(/继承全局设置.*Owner/)).toBeVisible();
  expect(container.querySelector('[name=router_account]')).toHaveValue('');
  expect(container.querySelector('[name=router_tier]')).toBeDisabled();
  await userEvent.setup().click(await screen.findByRole('button',{name:'安装 Harness'}));
  expect(calls[0]?.body).toMatchObject({inherit:{...upstream,lead_id:null,own:null}});
  expect(calls[0]?.body).not.toHaveProperty('authorize');
  for (const machine of [target({logged_in:null},second), signedMachine('other')]) {
    rerender(form(machine));
    expect(screen.queryByRole('button',{name:/授权|替换/})).toBeNull();
  }
  expect(calls.map(c => c.path)).toEqual([run]);
});

test('managed accounts need the install alone', async () => {
  const {calls,user} = setup(target(missing), call => call.path === run ? {queued:[]} : undefined, false);
  await user.click(await screen.findByRole('button', {name:'安装 Harness'}));
  expect(calls[0]!.body).not.toHaveProperty('authorize');
});

test('an uncertain install is reconciled rather than repeated', async () => {
  holdClock();
  const { calls, user } = setup(target(missing), call => {
    if (call.path === run) throw new Error('untrusted output');
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: '安装并授权' }));
  expect(await screen.findByText(/安装请求是否送达/)).toBeVisible();
  await pass(16_000);
  expect(calls).toHaveLength(1);
  expect(screen.queryByText(/untrusted output/)).toBeNull();
  expect(screen.queryByRole('button', { name: '安装并授权' })).toBeNull();
});

test('missing project permission is a refusal, never a lost receipt or an automatic retry', async () => {
  const { user, calls } = setup(target(missing), call => call.path === run ? { queued: [] } : undefined);
  await user.click(await screen.findByRole('button', { name: '安装并授权' }));
  expect(await screen.findByText(/未获准安装/)).toBeVisible();
  expect(calls).toHaveLength(1);
});

test('an old successful upgrade cannot hide an available first install', async () => {
  setup(target(missing), call => call.path === '/api/executors/updates' ? {
    ...fleet, active_by_key: { 'test/codex': {
      id: 'previous', machine_uid: 'uid-test', state: 'succeeded', finished_at: 'before', before_version: '1.0.0',
    } },
  } : undefined);
  expect(await screen.findByRole('button', { name: '安装并授权' })).toBeEnabled();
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
  const after = signedMachine(selected.id);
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
  expect(await screen.findByText(/还不能核实/)).toBeVisible();
});

test('a click during a disconnect cannot queue a delayed install on reconnection', async () => {
  const { calls, user, unmount } = setup(target(missing), call => {
    if (call.path === run) throw new Error('offline');
    return undefined;
  });
  const install = await screen.findByRole('button', { name: '安装并授权' });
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
  const { client } = setup(signedMachine(selected.id), undefined, true, true);
  expect(screen.getByText(/已核实所选账号/)).toBeVisible();
  expect(client.getQueryCache().find({ queryKey: accountsQuery.queryKey })?.getObserversCount()).toBe(1);
});

// The account in the form is deliberately empty. Never promote a preview to a saved binding.
test.each([null, 'lead'])('inheritance on %s uses the saved upstream choice and keeps existing machine rows', async lead => {
  const client = new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}});
  const machine = target();
  const machines = [machine, {...machine, id:'other', uid:'uid-other', node:{...machine.node,connected:false}}];
  const upstream = {source:lead ? 'project' : 'global', account:selected.id, tier:'standard'};
  const key = lead ? 'lead' : 'router';
  const { calls } = serve(call => call.path.startsWith('/api/sign-ins') ? {sign_in:waiting} : undefined);
  client.setQueryData(accountsQuery.queryKey, {...ACCOUNTS_PAGE, machines, account_logins:{codex:[{way:'machine',available:true}]}});
  client.setQueryData(executorUpdatesQuery.queryKey, fleet);
  const form = (binding: typeof upstream | null, refs = placement.placement_machines, current = machine) =>
    <QueryClientProvider client={client}>
      <RouterFields lead={lead ?? undefined} agent={{...project,router_inheritance:{[key]:binding}} as unknown as Project}
        placement={{...placement,placement_machines:refs}} machines={[current,machines[1]!]} account={null} tier={null}
        disabled={false} edit={() => {}} onChange={() => {throw Error('unexpected edit');}}/>
    </QueryClientProvider>;
  const user = userEvent.setup();
  const {rerender,container} = render(form(null));
  const authorize = () => screen.queryByRole('button',{name:'在此机授权'});
  expect(authorize()).toBeNull();
  rerender(form({...upstream,account:'unknown'}));
  expect(authorize()).toBeNull();
  rerender(form(upstream));
  expect(screen.getByText(lead ? /继承项目总控.*Owner/ : /继承全局设置.*Owner/)).toBeVisible();
  expect(container.querySelector('[name=router_account]')).toHaveValue('');
  expect(container.querySelector('[name=router_tier]')).toBeDisabled();
  const button = authorize()!;
  expect(button).toBeVisible();
  rerender(form(upstream,['test','other']));
  expect(authorize()).toBe(button);
  await user.click(button);
  expect(await screen.findByText('ABCD')).toBeVisible();
  expect(calls[0]?.body).toMatchObject({inherit:{...upstream,lead_id:lead,own:null}});
  rerender(form(null));
  await waitFor(() => expect(calls.at(-1)?.path).toBe('/api/sign-ins/s/cancel'));
  expect(authorize()).toBeNull();
  const old = signedMachine();
  old.logins![0]!.id = 'source';
  rerender(form(upstream,['test'],old));
  expect(screen.queryByText(/已核实所选账号/)).toBeNull();
  expect(screen.queryByRole('button',{name:'替换本机登录'})).toBeNull();
  rerender(form(upstream,['test'],{...target({logged_in:true,subscription_id:'other'}),logins:old.logins}));
  expect(screen.getByRole('button',{name:'替换本机登录'})).toBeVisible();
});

test.each(['preflight', 'empty queue'])('a refused install rereads an expired machine report (%s)', async reason => {
  const after = target(missing);
  after.node.executors!.fresh = false;
  const {user, calls, reads} = setup(target(missing), call => {
    if (call.path === '/api/machines') return {machines:[after]};
    if (call.path !== run) return;
    if (reason === 'preflight') throw refusal('请重新核对机器报告。');
    return {queued:[]};
  }, false, false, false);
  await user.click(await screen.findByRole('button', {name:'安装 Harness'}));
  expect(await screen.findByText(/机器报告已过期/)).toBeVisible();
  expect(screen.getByRole('button', {name:'安装 Harness'})).toBeDisabled();
  expect(reads).toContain('/api/projects');
  expect(calls.map(c => c.path)).toEqual([run]);
});

test('an explicit preflight refusal rechecks the project without replaying installation', async () => {
  const {user, calls, reads} = setup(target(missing), call => {
    if (call.path === run) throw refusal('继承的账号或授权已变化，请重新核对。');
  });
  await user.click(await screen.findByRole('button', {name:'安装并授权'}));
  expect(await screen.findByText(/未获准安装/)).toBeVisible();
  expect(reads).toContain('/api/projects');
  expect(calls).toHaveLength(1);
});

// The install callback can open the dialog before React commits the parent's new machine props.
test.each(['installed','replaced','missing','offline'])('sign-in uses the newly read report for the original registration (%s)', async state => {
  const fresh = target(state === 'missing' ? missing : {}, second);
  if (state === 'replaced') fresh.uid = 'new-uid';
  if (state === 'offline') fresh.node.connected = false;
  let unrelatedReports = 0;
  const other = {...target(), id:'other', uid:'uid-other', get node(){ unrelatedReports++; return fresh.node; }};
  const page = {...ACCOUNTS_PAGE, invites:[], machines:[other,fresh]} as unknown as AccountsAndMachines;
  const {calls} = serve(call => call.path.startsWith('/api/sign-ins') ? {sign_in:waiting} : undefined);
  render(<StrictMode><QueryClientProvider client={new QueryClient()}>
    <MachineSignInSteps executor={executor} page={page} fixedMachine={state === 'installed' ? target(missing) : target()}
      busy={false} repair={{project_id:project.id,install_job:'job',install_once:'one'}} onDone={()=>{}} onBack={()=>{}}/>
  </QueryClientProvider></StrictMode>);
  if (state === 'installed') {
    expect(await screen.findByText('ABCD')).toBeVisible();
    expect(unrelatedReports).toBe(0);
    expect(calls.map(c => c.body)).toEqual([{machine:'test', machine_uid:'uid-test', executor, project_id:project.id, install_job:'job', install_once:'one'}]);
  } else {
    expect(await screen.findByRole('alert')).toHaveTextContent(/登录进度暂时未知/);
    expect(calls).toHaveLength(0);
  }
});

test('moving the draft changes pin eligibility without rereading unrelated subscription labels', () => {
  const client = new QueryClient();
  let labels = 0;
  const group = {...selected, get name() { labels++; return 'Owner'; }};
  const pin = {...selected,id:'pin',subscription:false,member_ids:undefined,machine_refs:['test'],name:'fixed'};
  const agent = {...project,router_candidates:[group,pin]} as unknown as Project;
  const form = (refs:string[]) => <I18nProvider><QueryClientProvider client={client}>
    <RouterFields agent={agent} machines={[]} placement={{...placement,placement_machines:refs}} account="pin"
      tier={null} disabled={false} edit={()=>{}} onChange={()=>{}} />
  </QueryClientProvider></I18nProvider>;
  const {container,rerender} = render(form(['test']));
  const option = () => container.querySelector<HTMLOptionElement>('[name=router_account] option[value=pin]')!;
  expect(option().disabled).toBe(false);
  const initial = labels;
  expect(initial).toBeGreaterThan(0);
  rerender(form(['other']));
  expect(option().disabled).toBe(true);
  rerender(form(['test']));
  expect(option().disabled).toBe(false);
  expect(labels).toBe(initial);
});


test('a cancelled repair cannot be replaced by a late waiting session read', async () => {
  holdClock();
  const pending = deferred();
  const { calls, reads, user } = setup(target(), call => {
    if (call.path === '/api/sign-ins') return {sign_in:{...waiting,state:'starting',code:null,url:null}};
    if (call.path === '/api/sign-ins/s') return pending.promise;
    if (call.path.endsWith('/cancel')) return {sign_in:{...waiting,state:'cancelled',code:null,url:null}};
  });
  await user.click(screen.getByRole('button', {name:'在此机授权'}));
  await pass(1000);
  expect(reads.filter(path => path.startsWith('/api/sign-ins/'))).toEqual(['/api/sign-ins/s']);
  await user.click(screen.getByRole('button',{name:'取消这次登录'}));
  await pass();
  expect(calls.map(c=>c.path)).toEqual(['/api/sign-ins','/api/sign-ins/s/cancel']);
  expect(screen.queryByText('ABCD')).toBeNull();
  pending.resolve({sign_in:waiting});
  await pass();
  expect(screen.queryByText('ABCD')).toBeNull();
});

test('offline targets only inspect local logins when project scope depends on them', () => {
  const client = new QueryClient();
  const offline = target();
  let reads = 0;
  const machine = {...offline, node:{...offline.node,connected:false}, get logins(){ reads++; return []; }};
  const form = (login_mode:Project['login_mode']) => <QueryClientProvider client={client}>
    <RouterFields agent={{...project,login_mode,logins:[]} as unknown as Project} machines={[machine]}
      placement={{...placement}} account={selected.id} tier="standard" disabled={false} edit={()=>{}} onChange={()=>{}} />
  </QueryClientProvider>;
  const {rerender} = render(form('all'));
  expect(screen.getByRole('button',{name:'重新核对'})).toBeVisible();
  expect(reads).toBe(0);
  rerender(form('selected'));
  expect(screen.getByText(/项目未允许这台机器/)).toBeVisible();
  expect(screen.queryByRole('button',{name:'重新核对'})).toBeNull();
});

const stopPath = '/api/sign-ins/s/cancel';
const stopped = {sign_in:{...waiting,state:'cancelled',url:null,code:null}};

test.each(['double','close','unknown','incomplete','foreign','refused','switch'])('one stop per live session with a held cancellation response: %s', async mode => {
  holdClock();
  const firstStop = deferred();
  let stops = 0, starts = 0;
  const {calls, user, unmount, client} = setup(target(), call => {
    if (call.path === '/api/sign-ins') return {sign_in: ++starts === 1 ? waiting : {...waiting,id:'other',code:'NEW'}};
    if (call.path === stopPath) return ++stops === 1 ? firstStop.promise : stopped;
  });
  const open = () => user.click(screen.getByRole('button',{name:'在此机授权'}));
  const cancel = () => screen.getByRole('button',{name:'取消这次登录'});
  await open();
  await user.click(cancel());
  if (mode === 'double') await user.click(cancel());
  if (['close','unknown','incomplete','foreign'].includes(mode)) unmount();
  if (mode === 'switch') {
    await user.keyboard('{Escape}');
    await open();
    expect(screen.getByText('NEW')).toBeVisible();
  }
  const inFlight = stops;
  if (mode === 'unknown' || mode === 'refused') firstStop.reject(refusal('取消未送达'));
  else if (mode === 'incomplete') firstStop.resolve({sign_in:{id:'s'}});
  else if (mode === 'foreign') firstStop.resolve({sign_in:{...stopped.sign_in,id:'other'}});
  else firstStop.resolve(stopped);
  await pass();
  if (mode === 'refused') {
    expect(screen.getByText('取消未送达')).toBeVisible();
    await user.click(cancel());
    await pass();
    unmount();
  }
  if (mode === 'switch') {
    expect(screen.getByText('NEW')).toBeVisible();
    expect(client.getQueryData(['page','sign-in','s'])).toBeUndefined();
    unmount();
    expect(calls.at(-1)?.path).toBe('/api/sign-ins/other/cancel');
  }
  expect(inFlight).toBe(1);
  expect(stops).toBe(['unknown','incomplete','foreign','refused'].includes(mode) ? 2 : 1);
});

test.each(['poll','close','done'])('an old code response cannot rewind a sign-in: %s', async mode => {
  holdClock();
  const oauth = {sign_in:{...waiting,code:null,accepts_code:true}};
  const poll = deferred(), code = deferred();
  const {calls,user,client,unmount} = setup(target(), call => {
    if (call.path === '/api/sign-ins') return oauth;
    if (call.path === '/api/sign-ins/s') return poll.promise;
    if (call.path.endsWith('/code')) return code.promise;
    if (call.path === stopPath) return stopped;
  });
  await user.click(screen.getByRole('button',{name:'在此机授权'}));
  await pass(1000);
  await user.type(screen.getByLabelText('授权码'),'SYNTHETIC');
  await user.click(screen.getByRole('button',{name:'提交授权码'}));
  if (mode === 'close') unmount();
  if (mode === 'done') {
    poll.resolve({sign_in:{...waiting,state:'done',code:null,url:null}});
    await pass();
  }
  code.resolve({sign_in:{...waiting,state:'exchanging',code:null,url:null}});
  await pass();
  if (mode !== 'done') {
    poll.resolve(oauth);
    await pass();
  }
  expect(screen.queryByLabelText('授权码')).toBeNull();
  expect(client.getQueryData<{sign_in:{state:string}}>(['page','sign-in','s'])?.sign_in.state)
    .toBe(mode === 'close' ? undefined : mode === 'done' ? 'done' : 'exchanging');
  if (mode !== 'close') unmount();
  expect(calls.filter(c => c.path === stopPath)).toHaveLength(mode === 'done' ? 0 : 1);
});

test('a pending write from a failed login neither locks nor releases the next attempt', async () => {
  holdClock();
  const old = deferred(), current = deferred();
  const machine = target();
  const page = {...ACCOUNTS_PAGE, invites:[], machines:[machine]} as unknown as AccountsAndMachines;
  let started = 0;
  const {calls} = serve(call => {
    if (call.path === '/api/sign-ins') return {sign_in:++started === 1 ? waiting : {...waiting,id:'second',code:'NEXT'}};
    if (call.path === stopPath) return old.promise;
    if (call.path === '/api/sign-ins/s') return {sign_in:{...waiting,state:'failed'}};
    if (call.path === '/api/sign-ins/second/cancel') return current.promise;
  });
  const user = userEvent.setup();
  render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}})}>
    <MachineSignInSteps executor={executor} page={page} fixedMachine={machine} busy={false} onBack={()=>{}} onDone={()=>{}}/>
  </QueryClientProvider>);
  const cancel = () => screen.getByRole('button',{name:'取消这次登录'});
  await user.click(screen.getByRole('button',{name:'开始登录'}));
  await user.click(cancel());
  await pass(1000);
  await user.click(screen.getByRole('button',{name:'再试一次'}));
  expect(screen.getByText('NEXT')).toBeVisible();
  expect(cancel()).toBeEnabled();
  await user.click(cancel());
  old.reject(refusal('旧会话失败'));
  await pass();
  expect(screen.queryByText('旧会话失败')).toBeNull();
  expect(cancel()).toBeDisabled();
  expect(calls.at(-1)?.path).toBe('/api/sign-ins/second/cancel');
  current.resolve({sign_in:{...stopped.sign_in,id:'second'}});
  await pass();
});

test('resize only reveals the focused one-time code field', async () => {
  const {user} = setup(target(), () => ({sign_in:{...waiting,code:null,accepts_code:true}}));
  await user.click(screen.getByRole('button',{name:'在此机授权'}));
  const input = await screen.findByLabelText('授权码');
  let reveals = 0;
  input.scrollIntoView = () => {reveals++;};
  const resize = () => (window.visualViewport ?? window).dispatchEvent(new Event('resize'));
  await user.click(input);
  resize();
  expect(reveals).toBe(1);
  input.blur();
  resize();
  expect(reveals).toBe(1);
});

test.each(['current','old host','changed','registration','different job','invalidated'])(
  'an install response can supply current progress without replacing a newer fleet: %s', async mode => {
    const pending = deferred();
    const key = 'test/codex';
    const running = {...queued, state:'updating', id:mode === 'different job' ? 'other' : queued.id,
      machine_uid:mode === 'registration' ? 'retired' : queued.machine_uid};
    const status = {...fleet, active_by_key:{[key]:running}};
    let received = false;
    const {user, reads, client, calls} = setup(target(missing), call => {
      if (call.path === run) return pending.promise;
      if (received && call.path === '/api/executors/updates')
        return {...fleet,active_by_key:{[key]:{...queued,state:'reconciling'}}};
    });
    await user.click(await screen.findByRole('button',{name:'安装并授权'}));
    expect(await screen.findByText('正在提交安装请求…')).toBeVisible();
    const before = reads.length;
    if (mode === 'changed') client.setQueryData(executorUpdatesQuery.queryKey, {...fleet,active_by_key:{[key]:done}});
    if (mode === 'invalidated') await client.invalidateQueries({queryKey:executorUpdatesQuery.queryKey,refetchType:'none'});
    received = true;
    pending.resolve({queued:[queued],status:mode === 'old host' ? undefined : status});
    const expected = mode === 'current' ? 'updating' : 'reconciling';
    await waitFor(() => expect(client.getQueryData<typeof status>(executorUpdatesQuery.queryKey)?.active_by_key[key]?.state).toBe(expected));
    expect(reads.slice(before)).toEqual(mode === 'current' ? [] : ['/api/executors/updates']);
    expect(calls.map(c => c.path)).toEqual([run]);
    if (mode === 'current') expect(await screen.findByText('安装中')).toBeVisible();
  });


test.each(['missing','error','expired','membership','unavailable'])('a previous subscription member is not proof: %s', async mode => {
  const machine = signedMachine(mode === 'missing' ? undefined : selected.id);
  if (mode === 'expired') machine.node.executors!.fresh = false;
  if (mode === 'error') machine.node.executors!.executors[0]!.error = 'failed';
  if (mode === 'unavailable') machine.logins![0]!.usable_here = false;
  const {user,calls,reads} = setup(machine, call => {
    if (call.path === '/api/machines') return {machines:[signedMachine(selected.id)]};
    if (call.path === '/api/projects') return {projects:[{id:'matching'}]};
  },true,mode !== 'membership');
  expect(screen.queryByText(/已核实所选账号/)).toBeNull();
  expect(screen.queryByRole('button',{name:/替换本机登录|在此机授权/})).toBeNull();
  await user.click(screen.getByRole('button',{name:'重新核对'}));
  expect(await screen.findByText(/已核实所选账号/)).toBeVisible();
  expect(reads).toContain('/api/projects');
  expect(reads).toContain('/api/machines');
  expect(calls).toHaveLength(0);
});

test.each(['close','switch'])('a late project read cannot lock or close the next authorization: %s', async mode => {
  holdClock();
  const pending = deferred();
  let starts = 0;
  const {user,client,waiting:held,calls} = setup(target(), call => {
    if (call.path === '/api/sign-ins') return {sign_in: ++starts === 1 ? {...waiting,state:'done'} : {...waiting,id:'new'}};
    if (call.path === '/api/machines') return {machines:[signedMachine('other')]};
    if (call.path === '/api/projects') return pending.promise;
  });
  await user.click(screen.getByRole('button',{name:'在此机授权'}));
  await waitFor(() => expect(held('/api/projects')).toBe(1));
  if (mode === 'close') await user.keyboard('{Escape}');
  else client.setQueryData(projectsQuery.queryKey,[{...project,scope:{}}]);
  const replace = await screen.findByRole('button',{name:'替换本机登录'});
  expect(replace).toBeEnabled();
  await user.click(replace);
  expect(await screen.findByText('ABCD')).toBeVisible();
  if (mode === 'close') pending.resolve({projects:[project]});
  else pending.reject(refusal('old'));
  await pass();
  expect(screen.getByRole('dialog')).toHaveTextContent('ABCD');
  expect(screen.queryByText(/无法核对最新状态/)).toBeNull();
  expect(calls.map(c=>c.path)).toEqual(['/api/sign-ins','/api/sign-ins']);
});

test.each(['missing','pending','confirmed','failed','other'])('check again reads the actual install record without replay: %s', async mode => {
  holdClock();
  let checking = false;
  const {calls,reads,user} = setup(target(missing), call => {
    if (call.path === run) {
      if (mode === 'failed') return {queued:[queued]};
      throw new Error('lost');
    }
    if (!checking) return;
    if (call.path === '/api/executors/updates') {
      const current = mode === 'pending' ? {...queued,state:'updating'} : mode === 'other' ? {...done,machine_uid:'retired'}
        : mode === 'failed' ? {...done,state:'failed',updated:false} : done;
      return mode === 'missing' ? fleet : {...fleet,active_by_key:{'test/codex':current}};
    }
    if (mode === 'confirmed' && call.path === '/api/machines') return {machines:[target({},second)]};
  });
  await user.click(await screen.findByRole('button',{name:'安装并授权'}));
  await screen.findByText(/安装请求是否送达/);
  checking = true;
  const before = reads.length;
  await user.click(screen.getByRole('button',{name:'重新核对'}));
  await pass();
  expect(reads.slice(before).filter(p=>p==='/api/executors/updates')).toHaveLength(1);
  if (mode === 'confirmed') expect(await screen.findByRole('button',{name:'在此机授权'})).toBeEnabled();
  else if (mode === 'failed') expect(await screen.findByRole('button',{name:'安装并授权'})).toBeEnabled();
  else {
    expect(await screen.findByText(mode === 'pending' ? /安装中/ : /安装请求是否送达/)).toBeVisible();
    expect(screen.queryByRole('button',{name:'安装并授权'})).toBeNull();
  }
  expect(calls.map(c=>c.path)).toEqual([run]);
});

test.each(['managed','mixed','fixed','local'])('machine report separates subscription identity and access: %s', async kind => {
  const client = new QueryClient();
  const machine = signedMachine(kind === 'mixed' ? selected.id : undefined);
  const localId = machine.logins![0]!.id!;
  machine.node.executors!.executors[0]!.credential = {adopted:false};
  const candidate = {...selected, machine_refs:kind === 'local' ? ['test'] : [],
    member_ids:kind === 'managed' ? ['central'] : ['central',localId]};
  const pin = {...selected,id:localId,machine_refs:['test'],subscription:false,member_ids:undefined};
  client.setQueryData(accountsQuery.queryKey, {...ACCOUNTS_PAGE,machines:[machine],account_logins:{codex:[{way:'machine',available:true}]}});
  const {container} = render(<QueryClientProvider client={client}>
    <RouterFields agent={{...project,router_candidates:[candidate,pin]} as unknown as Project}
      placement={placement} machines={[machine]} account={kind === 'fixed' ? localId : candidate.id}
      tier={null} disabled={false} edit={()=>{}} onChange={()=>{}}/>
  </QueryClientProvider>);
  expect(container.querySelectorAll('[name=router_account] option[value=account]')).toHaveLength(1);
  expect(screen.queryByRole('button',{name:/替换本机登录|在此机授权/})).toBeNull();
  expect(screen.getByText(kind === 'fixed' ? /请在目标机确认账号/ : kind === 'local' ? /还不能核实/
    : kind === 'mixed' ? /已核实所选账号/ : /无法使用托管登录/)).toBeVisible();
});

test('the refresh control hands focus to the verified target when the control disappears', async () => {
  const {user} = setup(signedMachine(), call => {
    if (call.path === '/api/machines') return {machines:[signedMachine(selected.id)]};
    if (call.path === '/api/projects') return {projects:[{id:'matching'}]};
  },true,true);
  await user.click(screen.getByRole('button',{name:'重新核对'}));
  await waitFor(() => expect(screen.getByText(/已核实所选账号/)).toHaveFocus());
});

test('an initial installation status read does not report a blocked host', async () => {
  const initial = deferred();
  setup(target(missing), call => call.path === '/api/executors/updates' ? initial.promise : undefined);
  expect(screen.queryByText(/核对主机恢复状态/)).toBeNull();
  expect(screen.getByText('正在核对最新报告…')).toBeVisible();
  initial.resolve(fleet);
  expect(await screen.findByRole('button',{name:'安装并授权'})).toBeEnabled();
});

test.each(['same','old','peer','absent','plan','reconciling'])('a lost POST can only recover from its own terminal failure: %s', async mode => {
  holdClock();
  let request: string | undefined;
  let record = false;
  const {user,calls} = setup(target(missing), call => {
    if (call.path === run) {
      request = (call.body as {install_request?:string}).install_request;
      throw new Error('lost');
    }
    if (record && call.path === '/api/executors/updates') {
      const job = {...queued, state:mode === 'reconciling' ? 'reconciling' : 'failed',
        finished_at:mode === 'reconciling' ? null : second,
        node_id:mode === 'peer' ? 'other' : queued.node_id,
        plan:mode === 'plan' ? {...plan,key:'other'} : plan,
        install_request:mode === 'old' ? 'old' : mode === 'absent' ? undefined : request};
      return {...fleet,active_by_key:{'test/codex':job}};
    }
  });
  await user.click(await screen.findByRole('button',{name:'安装并授权'}));
  await screen.findByText(/安装请求是否送达/);
  record = true;
  await user.click(screen.getByRole('button',{name:'重新核对'}));
  await pass();
  if (mode === 'same') {
    expect(await screen.findByText(/上次安装未成功/)).toBeVisible();
    expect(screen.getByRole('button',{name:'安装并授权'})).toBeEnabled();
  } else expect(screen.queryByRole('button',{name:'安装并授权'})).toBeNull();
  expect(request).toMatch(/^[0-9a-f]{32}$/);
  expect(calls.map(c=>c.path)).toEqual([run]);
});
test('wrong account while machine authorization is unavailable',async()=>{
  const {client}=setup(signedMachine('other'),undefined,true,true);
  await screen.findByRole('button',{name:'替换本机登录'});
  client.setQueryData(accountsQuery.queryKey,(data)=>({...data!,account_logins:{codex:[{way:'machine',available:false}]}}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'替换本机登录'})).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('当前登录与所选账号不符');
});

test('submission report failure cannot leave manual refresh showing stale actions',async()=>{
  const {calls,user}=setup(target(missing), call=>{
    if(call.path==='/api/machines')throw new Error('failure');
    if(call.path===run) return {queued:[]};
  });
  await screen.findByRole('button',{name:'安装并授权'});
  await user.click(screen.getByRole('button',{name:'重新核对'}));
  await screen.findByText(/无法核对最新状态/);
  expect(screen.getByRole('button',{name:'安装并授权'})).toBeDisabled();
  expect(calls).toEqual([]);
});

test.each(['stale','missing','no plan'])('unknown install survives a temporary report gap: %s',async mode=>{
  const machine=target(missing);
  const {client,user,calls}=setup(machine,call=>{if(call.path===run)throw new Error('unknown')});
  await user.click(await screen.findByRole('button',{name:'安装并授权'}));
  await screen.findByText(/安装请求是否送达/);
  const old=target(missing);
  if(mode==='missing')old.node.executors=null;
  if(mode==='no plan')delete old.node.executors!.executors[0]!.update_plan;
  if(mode==='stale')old.node.executors!.fresh=false;
  client.setQueryData(accountsQuery.queryKey,data=>({...data!,machines:[old]}));
  await waitFor(()=>expect(screen.queryByText(/安装请求是否送达/)).toBeNull());
  if(mode==='stale')expect(screen.getByText(/机器报告已过期/)).toBeVisible();
  client.setQueryData(accountsQuery.queryKey,data=>({...data!,machines:[machine]}));
  await screen.findByText(/安装请求是否送达/);
  expect(screen.queryByRole('button',{name:'安装并授权'})).toBeNull();
  expect(calls.map(c=>c.path)).toEqual([run]);
});

test('observing the matching installation before the POST completes cannot consume its continuation', async () => {
  holdClock();
  const task = installing();
  await task.start();
  const request = (task.calls[0]!.body as {install_request:string}).install_request;
  task.client.setQueryData(executorUpdatesQuery.queryKey, {
    ...fleet,active_by_key:{'test/codex':{...done,install_request:request}},
  });
  await pass();
  expect(task.reads).not.toContain('/api/projects');
  task.finish();
  expect(await screen.findByText('ABCD')).toBeVisible();
  expect(task.calls.map(c=>c.path)).toEqual([run, '/api/sign-ins']);
});

test('a single status names the target, progress and what cancelling does', async () => {
  const task=installing();
  await task.start();
  const status=screen.getByRole('status');
  expect(status).toHaveTextContent(/test.*正在提交安装请求/);
  expect(status).toHaveFocus();
  expect(screen.queryByText(/未安装/)).toBeNull();
  expect(screen.queryByRole('button',{name:'重新核对'})).toBeNull();
  const stop=screen.getByRole('button',{name:'取消后续授权'});
  expect(stop).toHaveAccessibleDescription(/安装.*继续/);
  expect(stop).toHaveClass('max-w-full', 'whitespace-normal');
  await task.user.click(stop);
  expect(status).toHaveFocus();
  expect(status).toHaveTextContent(/不再自动打开授权/);
  expect(screen.getByRole('button',{name:'重新核对'})).toBeEnabled();
  task.finish();
  await screen.findByRole('button',{name:'在此机授权'});
  expect(task.calls.map(c=>c.path)).toEqual([run]);
});

test.each(['cancel','blocked','revoked','superseded','stay'])('install verification held while the target changes: %s',async mode=>{
  holdClock();
  const read=deferred();
  let armed=false;
  const {client,calls,waiting:busy,user}=setup(target(missing),call=>{
    if(call.path===run){armed=true;return {queued:[queued],authorize_job:queued.id,authorize_once:'one'};}
    if(!armed)return;
    if(call.path==='/api/executors/updates')return {...fleet,active_by_key:{'test/codex':done}};
    if(call.path==='/api/projects')return read.promise;
    if(call.path==='/api/machines')return {machines:[target({},second)]};
    if(call.path.startsWith('/api/sign-ins'))return {sign_in:waiting};
  });
  await user.click(await screen.findByRole('button',{name:'安装并授权'}));
  await waitFor(()=>expect(busy('/api/projects')).toBe(1));
  if(mode==='cancel'){
    screen.getByRole('button',{name:'取消后续授权'}).click();
    await pass();
    screen.getByRole('button',{name:'重新核对'}).click();
  }
  if(mode==='blocked'||mode==='superseded')client.setQueryData(executorUpdatesQuery.queryKey,{
    admission:{...fleet.admission,host_block:mode==='blocked'?'recovery':null},
    active_by_key:{'test/codex':mode==='blocked'?done:{...done,id:'next'}},
  });
  read.resolve({projects:[mode==='revoked'?{...project,router_candidates:[]}:project]});
  await pass();
  if(mode==='stay')expect(await screen.findByText('ABCD')).toBeVisible();
  expect(calls.map(v=>v.path)).toEqual(mode==='stay'?[run,'/api/sign-ins']:[run]);
});

test.each([0,15_000])('one fleet reader serves all targets with staleTime %i',async staleTime=>{
  holdClock();
  const client=new QueryClient({ defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false,staleTime}}});
  const ids=['test','second','third','fourth','fifth'];
  const machines=ids.map(id=>({...target(missing),id,uid:'uid-'+id}));
  const page={...ACCOUNTS_PAGE,machines,account_logins:{codex:[{way:'machine',available:true}]}};
  const service=serve(call=>call.path==='/api/executors/updates'?fleet:undefined);
  client.setQueryData(accountsQuery.queryKey,page);
  client.setQueryData(projectsQuery.queryKey,[project]);
  const tree=(n:number)=><StrictMode><QueryClientProvider client={client}><RouterFields agent={project as unknown as Project}
    placement={{...placement,placement_machines:ids.slice(0,n)}} machines={machines} account={selected.id} tier={null} disabled={false}
    edit={()=>{}} onChange={()=>{}}/></QueryClientProvider></StrictMode>;
  const view=render(tree(1));
  await screen.findByRole('button',{name:'安装并授权'});
  for(const n of [2,3,4,5]){
    view.rerender(tree(n));
    await waitFor(()=>expect(screen.getAllByRole('button',{name:'安装并授权'})).toHaveLength(n));
    await pass();
  }
  const subs=client.getQueryCache().find({queryKey:executorUpdatesQuery.queryKey})?.getObserversCount();
  const start=service.reads.length;
  await pass(15_300);
  const ticks=service.reads.length-start;
  expect(start).toEqual(1);
  expect(subs).toEqual(1);
  expect(ticks).toEqual(3);
});

test.each(['B-refresh','A-cancel','offline','unmount','switch-account','baseline','gap','removed'])('adjacent machine isolated when %s', async mode=>{
  holdClock();
  const client=new QueryClient({defaultOptions:{queries:{retry:false,staleTime:Infinity}}});
  const machine=target(missing),after=target({},second);
  const other={...target(missing),id:'other',uid:'uid-other'};
  const props={...project,login_mode:'all',grants:{install:true},logins:[],router_candidates:[selected,{...selected,id:'second',name:'new'}]};
  const page={...ACCOUNTS_PAGE,machines:[machine,other],account_logins:{codex:[{way:'machine',available:true}]}};
  const read=deferred();
  let armed=false;
  const service=serve(call=>{
    if(call.path===run){
      armed=true;
      if(mode==='gap')throw new Error('lost');
      return {queued:[queued],authorize_job:queued.id,authorize_once:'one'};
    }
    if(call.path==='/api/executors/updates')return armed&&mode!=='gap'?{...fleet,active_by_key:{'test/codex':done}}:fleet;
    if(call.path==='/api/projects')return read.promise;
    if(call.path==='/api/accounts')return page;
    if(call.path==='/api/machines')return {machines:[after,other]};
    if(call.path.startsWith('/api/sign-ins'))return {sign_in:waiting};
  });
  client.setQueryData(accountsQuery.queryKey,page);
  client.setQueryData(projectsQuery.queryKey,[props]);
  const placed={...placement,placement_machines:['test','other']};
  function Fields({account}:{account:string}){
    const {data:projects}=useQuery(projectsQuery);
    const {data}=useQuery(accountsQuery);
    return <RouterFields agent={projects![0]!} placement={placed} machines={data!.machines}
      account={account} tier={null} disabled={false} edit={()=>{}} onChange={()=>{}}/>;
  }
  const tree=(account:string)=><StrictMode><QueryClientProvider client={client}><Fields account={account}/></QueryClientProvider></StrictMode>;
  const view=render(tree(selected.id));
  const user=userEvent.setup();
  await user.click((await screen.findAllByRole('button',{name:'安装并授权'}))[0]!);
  if(mode==='gap'){
    await screen.findByText(/安装请求是否送达/);
    const offline=target(missing);
    offline.node.connected=false;
    client.setQueryData(accountsQuery.queryKey,data=>({...data!,machines:[offline,other]}));
    await waitFor(()=>expect(screen.queryByText(/安装请求是否送达/)).toBeNull());
    client.setQueryData(accountsQuery.queryKey,page);
    await screen.findByText(/安装请求是否送达/);
    expect(screen.getAllByRole('button',{name:'安装并授权'})).toHaveLength(1);
    expect(service.calls.map(c=>c.path)).toEqual([run]);
    return;
  }
  await waitFor(()=>expect(service.waiting('/api/projects')).toBe(1));
  if(mode==='B-refresh'){
    await user.click(screen.getAllByRole('button',{name:'重新核对'}).at(-1)!);
  }
  if(mode==='A-cancel')await user.click(screen.getByRole('button',{name:/取消后续授权/}));
  if(mode==='offline'){onlineManager.setOnline(false);onlineManager.setOnline(true);}
  if(mode==='unmount')view.unmount();
  if(mode==='switch-account')view.rerender(tree('second'));
  read.resolve({projects:[props]});
  await pass();
  const shouldContinue=mode==='baseline'||mode==='B-refresh'||mode==='removed';
  if(mode==='removed'){
    await screen.findByText('ABCD');
    await user.keyboard('{Escape}');
    await screen.findByRole('button',{name:'在此机授权'});
    client.setQueryData(accountsQuery.queryKey,data=>({...data!,machines:[target(missing,'2026-12-01T00:00:02Z'),other]}));
    await waitFor(()=>expect(screen.getAllByRole('button',{name:'安装并授权'})).toHaveLength(2));
  }
  if(mode==='baseline')expect(await screen.findByText('ABCD')).toBeVisible();
  expect(service.calls.map(v=>v.path)).toEqual(mode==='removed' ? [run,'/api/sign-ins',stopPath] : shouldContinue ? [run,'/api/sign-ins'] : [run]);
  if(shouldContinue)expect(service.calls[1]?.body).toMatchObject({machine:'test',machine_uid:'uid-test'});
});

test('a live installation replaces submitting while its HTTP receipt is still in flight', async () => {
  holdClock();
  const task = installing();
  await task.start();
  const {install_request} = task.calls[0]!.body as {install_request:string};
  task.client.setQueryData(executorUpdatesQuery.queryKey, {...fleet, active_by_key:{
    'test/codex': {...queued, state:'updating', install_request},
  }});
  await pass();
  expect(screen.getByRole('status')).toHaveTextContent(/安装中/);
  expect(screen.getByRole('status')).not.toHaveTextContent(/正在提交|未安装/);
  expect(task.calls.map(c => c.path)).toEqual([run]);
  await task.user.click(screen.getByRole('button', {name:'取消后续授权'}));
  task.finish();
  await screen.findByRole('button', {name:'在此机授权'});
  expect(task.calls.map(c => c.path)).toEqual([run]);
});

test('the acceptance snapshot and mutation result commit the same progress only once', async () => {
  holdClock();
  const pending = deferred();
  const status = {...fleet, active_by_key:{'test/codex':{...queued, state:'updating'}}};
  const commits: string[] = [];
  const task = setup(target(missing), call => call.path === run ? pending.promise : undefined, true, false, true,
    () => commits.push(document.querySelector('[role=status]')?.textContent ?? ''));
  await task.user.click(await screen.findByRole('button', {name:'安装并授权'}));
  await screen.findByText('正在提交安装请求…');
  pending.resolve({queued:[queued], status});
  await screen.findByText('安装中');
  await pass();
  expect(commits.filter(text => text.includes('安装中'))).toHaveLength(1);
  expect(task.calls.map(c => c.path)).toEqual([run]);
});
