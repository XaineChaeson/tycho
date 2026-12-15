// Guard against writing a representative login, resetting global tier roles, or widening machine scope silently.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { deferred, open, shellStream } from '@/test/harness';
// Finish cold route transforms before the first DOM query starts its timeout.
import '../project-settings/index.tsx';

beforeEach(() => sessionStorage.clear());

const members = Array.from({length: 7}, (_, i) => ({
  uid: 'uid-' + i, id: 'node-' + i, pool_id: null,
  node: { connected: i !== 0, ephemeral: false },
  logins: [{ id: 'login-' + i, executor: 'codex', name: '成员 ' + i, configured: true,
    account_label: '研究订阅', tiers: {}, signed_in: true, status: { usage: [], active_runs: 0 } }],
}));
const slots = { standard: { p1: ['billing'], off: ['other'], p2: [] }, light: { off: ['billing'], p1: ['other'], p2: [] } };
function openAgent(options: {priority?: string[]; stale?: string; offline?: number; allowed?: string[]; runtime?: Record<string, unknown>} = {}) {
  return open('#/agents/a/settings', call => {
    if (call.path === '/api/projects') return {projects: [{id:'a', name:'研究员', placement_mode:options.priority ? 'machine' : 'host', placement_machines:options.priority, router: {account: options.stale, account_name: options.stale}, effective_runtime: options.runtime, logins:options.allowed ?? ['login-1','login-4'], login_mode:'selected',
      sources:[{id:'s',kind:'repo',url:'https://github.com/example/quant'}], machines:[{uid:'uid-1',name:'node-1'}],
      category:'研究组',deletable:{allowed:false,can_force:true,active_runs:2,counts:[{label:'轮次',count:9,unit:'轮'}],scope_removed:[]},grants:[], spawn_machines:false, dispatch_config_version:'r', moving:0, waiting:0 }]};
    if (call.path === '/api/accounts') return {accounts:['billing','other'].map(id => ({id, name:id, executor:'claude', tiers:{}, status:{active_runs:0,usage:[]}})), login_groups:[members.flatMap(m=>m.logins.map(l=>l.id))], dispatch_slots:slots};
    if (call.path === '/api/machines') return {machines:members.map((m,i)=>({...m,node:{...m.node, connected:i !== options.offline}})),pools:[],invites:[]};
    if (call.path.includes('/leads')) return {leads:[{id:'lead-a',name:'研究分管',charter:'研究',router_account:options.stale,state:'active',wiki_prefixes:['alpha/'],placement_mode:'host',placement_machines:[],offline_policy:'queue',grants_override:null,active_tasks:0}]};
    if (call.path.endsWith('/groups')) return {bindings:[],discovered:[],projects:[]};
    if (call.path.endsWith('/triggers')) return {triggers:[],recent:[]};
    return undefined;
  });
}
async function openSection(user: ReturnType<typeof open>['user'], label: RegExp | string) {
  const nav = await screen.findByRole('navigation', { name: '智能体设置分区' });
  await user.click(within(nav).getByRole('link', { name: label }));
}

test('opening inherited roles preserves standard and light and leaves the draft clean until one role changes', async () => {
  const { user, calls } = openAgent();
  await openSection(user, '派发与权限');
  await user.click(await screen.findByRole('button',{name:'为本智能体自定义槽位'}));
  expect(screen.queryByRole('button',{name:/应用 [1-9]/})).toBeNull();
  const off = await screen.findByRole('group',{name:'other'});
  expect(within(off).getByRole('button',{pressed:true})).toHaveTextContent('停用');
  await user.click(screen.getByRole('button',{name:'轻量档'}));
  expect(within(screen.getByRole('group',{name:'billing'})).getByRole('button',{pressed:true})).toHaveTextContent('停用');
  await user.click(screen.getByRole('button',{name:'标准档'}));
  const next = within(off).getByRole('button',{name:/后备/});
  await user.click(next);
  await user.click(screen.getByRole('button',{name:'应用 1 项更改'}));
  await waitFor(() => expect(calls.find(c=>c.method==='PUT')?.body).toMatchObject({
    dispatch_slots:{standard:{p1:['billing'],p2:expect.arrayContaining(['other'])}},
    dispatch_config_version:'r',
  }));
  expect(calls.find(c=>c.method==='PUT')?.body).not.toHaveProperty('dispatch_slots.light');
});
test('explicit login members survive reopening with an offline representative', async () => {
  const {user,calls,unmount} = openAgent();
  await openSection(user, '派发与权限');
  const count = await screen.findByText('2/7');
  await user.click(count);
  const member = within(count.closest('details')!).getByRole('checkbox',{name:'node-4'});
  expect(member).toBeChecked();
  await user.click(member);
  await user.click(screen.getByRole('button',{name:'应用 1 项更改'}));
  await waitFor(() => expect(calls.find(c=>c.method==='PUT')?.body).toEqual({login_mode:'selected',logins:['login-1']}));
  unmount();
  const reloaded = openAgent({offline:1,allowed:['login-1']});
  await openSection(reloaded.user, '派发与权限');
  const updated = await screen.findByText('1/7');
  await reloaded.user.click(updated);
  expect(within(updated.closest('details')!).getByRole('checkbox',{name:'node-1'})).toBeChecked();
  expect(within(updated.closest('details')!).getByRole('checkbox',{name:'node-0'})).not.toBeChecked();
});
test('clearing the last machine needs explicit consent and drafts survive section switches and refresh', async () => {
  let page = openAgent();
  await openSection(page.user, /代码与机器/);
  const scope = () => screen.getByText('允许执行的机器').closest<HTMLElement>('[data-slot]')!;
  await screen.findByText('允许执行的机器');
  const machine = await within(scope()).findByRole('checkbox',{name:'node-1'});
  await page.user.click(machine);
  const dialog = await screen.findByRole('dialog',{name:/放宽/});
  await page.user.click(within(dialog).getByRole('button',{name:'取消'}));
  expect(machine).toBeChecked();
  await page.user.click(machine);
  await page.user.click(within(screen.getByRole('dialog',{name:/放宽/})).getByRole('button',{name:'允许全部合资格常驻机器'}));
  // Switch back to General section and edit name: both sections keep dirty indicators in nav.
  await openSection(page.user, '基础与外观');
  fireEvent.change(await screen.findByDisplayValue('研究员'),{target:{value:'研究助手'}});
  const nav = screen.getByRole('navigation', { name: '智能体设置分区' });
  expect(within(nav).getByRole('link', { name: /基础与外观/ })).toHaveAttribute('data-dirty', 'true');
  expect(within(nav).getByRole('link', { name: /代码与机器/ })).toHaveAttribute('data-dirty', 'true');
  page.unmount();
  page = openAgent();
  expect(await screen.findByDisplayValue('研究助手')).toBeInTheDocument();
  await openSection(page.user, /代码与机器/);
  expect(await within(scope()).findByRole('checkbox',{name:'node-1'})).not.toBeChecked();
  await page.user.click(screen.getByRole('button',{name:'放弃更改'}));
  await openSection(page.user, '基础与外观');
  expect(await screen.findByDisplayValue('研究员')).toBeInTheDocument();
});

test('editing one lead field preserves inherited placement, access and knowledge scope', async () => {
  const {user,calls} = openAgent();
  await openSection(user, /分管与协作/);
  await user.click(await screen.findByRole('button',{name:'编辑研究分管'}));
  const dialog = await screen.findByRole('dialog',{name:'编辑分管负责人'});
  fireEvent.change(within(dialog).getByLabelText('分管名称'),{target:{value:'新分管'}});
  await user.click(within(dialog).getByRole('button',{name:'保存'}));
  await waitFor(()=>expect(calls).toContainEqual({path:'/api/projects/a/leads/lead-a',method:'PUT',body:{name:'新分管'}}));
});
test('force delete discloses impact before choosing interruption and requires the exact name', async () => {
  const {user,calls} = openAgent();
  await openSection(user, '危险操作');
  await user.click(await screen.findByRole('button',{name:'删除智能体'}));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('正在运行 2 个任务')).toBeVisible();
  expect(within(dialog).getByText('轮次 · 9 轮')).toBeVisible();
  await user.click(within(dialog).getByRole('button',{name:/选择强制中断/}));
  const next = screen.getByRole('dialog');
  const commit = within(next).getByRole('button',{name:/中断.*删除/});
  expect(commit).toBeDisabled();
  fireEvent.change(within(next).getByRole('textbox'),{target:{value:'研究员'}});
  await user.click(commit);
  await waitFor(()=>expect(calls).toContainEqual({path:'/api/projects/a',method:'DELETE',body:{confirm_name:'研究员',force:true}}));
});

test('lead editor runs inside Inspector sheet and replaces bare 26-char ULID machine IDs with readable hostnames', async () => {
  const ulidMachine = '01M99MAC000000000000000001';
  const ulidLogin = '01M99LOG000000000000000001';
  const { user } = open('#/agents/a/settings', call => {
    if (call.path === '/api/projects') {
      return {
        projects: [{
          id: 'a',
          name: '研究员',
          router_candidates: [{ id: ulidLogin, name: '主机 Codex', executor: 'codex', can_route: true,
            machine_refs: [ulidMachine, 'uid-ulid'], host_allowed: true, reason: null }],
          logins: [],
          login_mode: 'all',
          sources: [{ id: 's', kind: 'repo', url: 'https://github.com/example/quant' }],
          machines: [],
          grants: [],
          spawn_machines: false,
          dispatch_config_version: 'r',
          moving: 0,
          waiting: 0,
        }],
      };
    }
    if (call.path === '/api/accounts') return { accounts: [], dispatch_slots: slots };
    if (call.path === '/api/machines') {
      return {
        machines: [{
          uid: 'uid-ulid',
          id: ulidMachine,
          host: 'workstation-mac.local',
          note: null,
          pool_id: null,
          node: { connected: true, ephemeral: false },
          logins: [{
            id: ulidLogin,
            executor: 'codex',
            name: '主机 Codex',
            configured: true,
            can_route: true,
            signed_in: true,
            tiers: {},
            status: { usage: [], active_runs: 0 },
          }],
        }],
        pools: [],
        invites: [],
      };
    }
    if (call.path.includes('/leads')) {
      return {
        leads: [{
          id: 'lead-a',
          name: '研究分管',
          charter: '负责研究',
          state: 'active',
          wiki_prefixes: [],
          placement_mode: 'host',
          placement_machines: [],
          offline_policy: 'queue',
          grants_override: null,
          active_tasks: 0,
        }],
      };
    }
    if (call.path.endsWith('/groups')) return { bindings: [], discovered: [], projects: [] };
    if (call.path.endsWith('/triggers')) return { triggers: [], recent: [] };
    return undefined;
  });

  await openSection(user, /代码与机器/);
  expect(await screen.findByText('workstation-mac.local')).toBeVisible();
  expect(document.body.textContent).not.toContain(ulidMachine);

  await openSection(user, /分管与协作/);
  await user.click(await screen.findByRole('button', { name: '编辑研究分管' }));
  const sheet = await screen.findByRole('dialog', { name: '编辑分管负责人' });
  expect(sheet).toHaveAttribute('data-slot', 'sheet');
  expect(document.querySelector('dialog.v1-dialog[open]')).toBeNull();
  await user.click(within(sheet).getByText('托管、权限与派发'));
  expect(within(sheet).getByRole('option', { name: 'workstation-mac.local' })).toBeInTheDocument();
  const accounts = within(sheet).getByRole('combobox', { name:'负责人登录' });
  expect(accounts).toHaveTextContent('主机 Codex');
  expect(accounts).not.toHaveTextContent('workstation-mac.local');
  expect(sheet.textContent).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);

  fireEvent.change(within(sheet).getByLabelText('分管名称'), { target: { value: '改名草稿' } });
  expect(sheet).toHaveAttribute('data-dirty', 'true');
  expect(within(sheet).getByRole('button', { name: '保存' })).toBeEnabled();
});

test.each([
  ['machine', 'machine_folder', '/srv/code', 'code'],
  ['machine', 'router_empty', null, '该托管机器没有项目目录，本轮使用空目录。'],
  ['queue', 'router_empty', null, '托管机器已离线'],
  ['host', 'router_empty', null, '已回退到主机空会话目录。'],
])('execution settings show the actual %s / %s directory', async (mode, cwd_mode, cwd_path, expected) => {
  const { user } = openAgent({ runtime: { mode, cwd_mode, cwd_path, placement_mode: 'machine', source: 'project',
    executor: 'codex', account_name: 'Build', tool_count: 3, problem: mode === 'queue' ? expected : null } });
  await openSection(user, '执行与模型');
  expect(await screen.findByText(expected!)).toBeVisible();
  if (cwd_path) {
    expect(screen.getByText(cwd_path)).not.toBeVisible();
    await user.click(screen.getByText(expected!));
    expect(screen.getByText(cwd_path)).toBeVisible();
  }
});

test.each(['build-station/gemini', 'subscription:' + 'c'.repeat(64), '01M99LOG000000000000000001'])(
  'both fields keep the stale value private and allow clearing %s', async stale => {
    const {user} = openAgent({stale});
    await openSection(user, /运行|执行与模型/);
    const check = async (area: HTMLElement) => {
      const field = within(area).getByRole('option', {name: /已失效/}).closest('select')!;
      expect(field).not.toHaveTextContent(stale);
      expect(field).not.toHaveTextContent('build-station');
      expect(field).toHaveValue(stale);
      await user.click(within(area).getByRole('button', {name: '恢复继承'}));
      expect(field).toHaveValue('');
    };
    await check(document.body);
    await openSection(user, /分管与协作/);
    await user.click(await screen.findByRole('button',{name:'编辑研究分管'}));
    await check(await screen.findByRole('dialog'));
});

test('switching through inheritance preserves the explicitly chosen tier and never silently changes a pin', async () => {
  const {user,calls} = open('#/agents/a/settings?section=runtime', call => {
    if (call.path === '/api/projects') return {projects:[{
      id:'a', name:'研究员', sources:[], machines:[], logins:[], grants:[], login_mode:'all',
      router:{account:'pinned',tier:'standard'},
      router_candidates:[
        {id:'sub',name:'研究组',executor:'codex',subscription:true,member_ids:['pinned'],machine_refs:[],host_allowed:true,can_route:true},
        {id:'pinned',name:'原登录',executor:'codex',machine_refs:[],host_allowed:true,can_route:true},
      ],
    }]};
    if (call.path === '/api/accounts') return {accounts:[]};
    if (call.path === '/api/machines') return {machines:[],pools:[],invites:[]};
    if (call.path.includes('/leads')) return {leads:[]};
    return undefined;
  });
  const input = await screen.findByLabelText('总控执行账号');
  expect(input).toHaveValue('pinned');
  await user.selectOptions(input, 'sub');
  await user.selectOptions(input, '');
  await user.selectOptions(input, 'sub');
  expect(screen.getByLabelText('总控算力档位')).toHaveValue('standard');
  await user.click(screen.getByRole('button',{name:'应用 1 项更改'}));
  await waitFor(()=>expect(calls.find(c=>c.method==='PUT')?.body).toMatchObject({router:{account:'sub',tier:'standard'}}));
});

test('moving a machine into and out of the ordered selection keeps keyboard focus', async () => {
  const { user } = openAgent();
  await openSection(user, '执行与模型');
  await user.selectOptions(await screen.findByRole('combobox', {name:'运行位置'}), 'machine');
  const machine = await screen.findByRole('checkbox', {name:'node-1'});
  machine.focus();
  await user.keyboard(' ');
  expect(machine).toHaveFocus();
  expect(machine).toBeChecked();
  const scroll = vi.spyOn(machine.closest('label')!, 'scrollIntoView').mockClear();
  await user.keyboard(' ');
  expect(machine).toHaveFocus();
  expect(machine).not.toBeChecked();
  expect(scroll).toHaveBeenCalledWith({block:'nearest', inline:'nearest'});
});

test('only a clipped focused machine needs scrolling after a priority edit', async () => {
  const { user } = openAgent();
  await openSection(user, '执行与模型');
  await user.selectOptions(await screen.findByRole('combobox', {name:'运行位置'}), 'machine');
  const target = screen.getByRole('checkbox', {name:'node-5'});
  const label = target.closest('label')!;
  const scroll = vi.spyOn(label, 'scrollIntoView').mockClear();
  let report: (ratio: number) => void;
  const disconnect = vi.fn();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: {intersectionRatio:number}[])=>void) {
      report = ratio => callback([{intersectionRatio:ratio}]);
    }
    observe(element: Element) {expect(element).toBe(label);}
    disconnect = disconnect;
  });
  try {
    await user.click(target);
    expect(scroll).not.toHaveBeenCalled();
    report!(1);
    await user.keyboard(' ');
    report!(1);
    expect(scroll).not.toHaveBeenCalled();
    await user.keyboard(' ');
    report!(0.4);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(target).toHaveFocus();
    await user.keyboard(' ');
    target.blur();
    report!(0);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a legacy name and a UID keep their own priority through move and undo', async () => {
  const { user, calls } = openAgent({priority:['node-1', 'uid-1', 'uid-2']});
  await openSection(user, '执行与模型');
  const rows = () => screen.getAllByRole('checkbox', {name:/^node-[12]#/});
  expect(rows().map(row => row.closest('label')!.textContent)).toEqual(['node-1#1', 'node-1#2', 'node-2#3']);
  await user.click(screen.getAllByRole('button', {name:'提高优先级'})[0]!);
  const target = rows()[2]!;
  await user.click(target);
  expect(target).toHaveFocus();
  await user.keyboard(' ');
  expect(target).toBeChecked();
  await user.click(screen.getByRole('button', {name:'应用 1 项更改'}));
  await waitFor(() => expect(calls.find(c=>c.method==='PUT')?.body).toMatchObject({
    placement_machines:['uid-1', 'node-1', 'uid-2'],
  }));
});

test('clearing the last priority keeps the focused row attached and ready for undo', async () => {
  const {user} = openAgent();
  await openSection(user, '执行与模型');
  await user.selectOptions(await screen.findByRole('combobox', {name:'运行位置'}), 'machine');
  const target = screen.getByRole('checkbox', {name:'node-5'});
  await user.click(target);
  const removed: Node[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) removed.push(...record.removedNodes);
  });
  observer.observe(target.closest('fieldset')!, {subtree:true, childList:true});
  await user.keyboard(' ');
  observer.disconnect();
  expect(removed.some(node => node.contains(target))).toBe(false);
  expect(target).not.toBeChecked();
  expect(target).toHaveFocus();
  await user.keyboard(' ');
  expect(target).toBeChecked();
});

test('checking one target leaves other controls and their native state untouched', async () => {
  const {user} = openAgent();
  await openSection(user, '执行与模型');
  await user.selectOptions(await screen.findByRole('combobox', {name:'运行位置'}), 'machine');
  const other = screen.getByRole('checkbox',{name:'node-5'});
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver(records => changes.push(...records));
  observer.observe(other, {attributes:true});
  await user.click(screen.getByRole('checkbox',{name:'node-2'}));
  expect(screen.getByRole('checkbox',{name:'node-5'})).toBe(other);
  observer.disconnect();
  expect(changes.map(m => m.attributeName)).toEqual([]);
});

test.each([false, true])('reuse the saved project only when no newer read intervened (revoked=%s)', async revoked => {
  const receipt = deferred();
  let changed = false;
  const base = {id:'a', name:'研究员', sources:[], machines:[], logins:[], grants:[], login_mode:'all',
    router:{account:'sub',tier:'standard'}, router_candidates:[
      {id:'sub',name:'研究组',executor:'codex',subscription:true,member_ids:['pinned'],machine_refs:[],host_allowed:true,can_route:true},
    ]};
  const applied = {...base,router:{account:'sub',tier:'light'},
    effective_runtime:{mode:'host',account_name:'已核实的负责人',placement_mode:'host',source:'project',tool_count:2}};
  const {user,reads,calls} = open('#/agents/a/settings?section=runtime', call => {
    if (call.path === '/api/projects') return {projects:[changed ? {...base,router_candidates:[],
      effective_runtime:{...applied.effective_runtime,account_name:'已撤销权限'}} : base]};
    if (call.path === '/api/accounts') return {accounts:[]};
    if (call.path === '/api/machines') return {machines:[],pools:[],invites:[]};
    if (call.method === 'PUT') return receipt.promise;
  });
  const tier = await screen.findByLabelText('总控算力档位');
  const count = reads.filter(p=>p==='/api/projects').length;
  await user.selectOptions(tier,'light');
  await user.click(screen.getByRole('button',{name:'应用 1 项更改'}));
  await waitFor(() => expect(calls.some(c=>c.method==='PUT')).toBe(true));
  if (revoked) {
    changed = true;
    act(() => shellStream().emit('changed',{domain:'projects'}));
    expect(await screen.findByText('已撤销权限')).toBeVisible();
  }
  await act(async () => receipt.resolve({project:applied}));
  await waitFor(() => expect(tier).toBeEnabled());
  expect(await screen.findByText(revoked ? '已撤销权限' : '已核实的负责人')).toBeVisible();
  expect(tier).toHaveValue(revoked ? 'standard' : 'light');
  if (!revoked) expect(reads.filter(p=>p==='/api/projects')).toHaveLength(count);
});

test('same-name subscriptions and unverified logins can be distinguished before choosing', async () => {
  const prefix = '研发'.repeat(36);
  const facts = {executor:'codex',can_route:true,machine_refs:[],host_allowed:true};
  const {user} = open('#/agents/a/settings?section=runtime', call => {
    if (call.path === '/api/projects') return {projects:[{
      id:'a', name:'研发', sources:[], machines:[], logins:[], grants:[], login_mode:'all',
      router_candidates:[
        ...['a12bc3','d45ef6'].map(key => ({...facts, id:key, name:prefix+' · #'+key, subscription:true})),
        ...['lab-1','lab-2'].map(ref => ({...facts,id:ref+'/codex', name:ref+'/codex', machine_refs:[ref]})),
      ],
    }]};
    if (call.path === '/api/accounts') return {accounts:[]};
    if (call.path === '/api/machines') return {machines:[],pools:[],invites:[]};
    return undefined;
  });
  const field = await screen.findByLabelText('总控执行账号');
  expect(field).toHaveAttribute('data-slot','select');
  const labels = within(field).getAllByRole('option').map(o=>o.textContent);
  expect(new Set(labels).size).toBe(5);
  expect(labels.join(' ')).not.toMatch(/lab-[12]/);
  expect(labels[1]).toContain(prefix+' · #a12bc3');
  expect(labels[2]).toContain(prefix+' · #d45ef6');
  await user.selectOptions(field, 'd45ef6');
  expect(field).toHaveFocus();
  expect(field).toHaveValue('d45ef6');
});
