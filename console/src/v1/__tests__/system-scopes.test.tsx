// Guards the selected webhook destination, device identity and six-digit admission across navigation.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';
// Finish the route's cold transform before timing DOM interactions.
import '../system/index';

test('single destination is explicit and changes follow the last selected agent', async () => {
  const agents = [{ id: 'alpha', name: '晨会' }, { id: 'beta', name: '风控' }];
  const { user, calls } = open('#/settings/inbound', call => {
    if (call.path === '/api/inbound' && call.method === 'GET') return {
      sources: [], projects: agents, recent: [], kinds: [{ kind: 'tycho-v1', label: 'Tycho' }, { kind: 'standard-webhooks', label: 'Standard Webhooks' }],
      reach: { public_url: null },
    };
    if (call.path === '/api/projects') return { projects: agents };
    return undefined;
  });
  expect(await screen.findByRole('heading', { name: '签名来源' })).toBeVisible();
  await user.click(await screen.findByRole('button', { name: '新建入站来源' }));
  const dialog = within(await screen.findByRole('dialog'));
  await user.type(dialog.getByLabelText('名字'), '报告');
  await user.selectOptions(dialog.getByRole('combobox'), 'standard-webhooks');
  const radios = dialog.getAllByRole('radio');
  expect(radios.every(radio => !(radio as HTMLInputElement).checked)).toBe(true);
  await user.click(dialog.getByRole('radio', { name: '晨会' }));
  await user.click(dialog.getByRole('radio', { name: '风控' }));
  await user.click(dialog.getByRole('button', { name: /保存.*风控/ }));
  await waitFor(() => expect(calls).toContainEqual(expect.objectContaining({
    path: '/api/inbound', method: 'POST', body: expect.objectContaining({ project_ids: ['beta'] }),
  })));
});

test('device security uses the real session label and looks up a code with a leading zero', async () => {
  const { user, calls } = open('#/system/security', call => {
    if (call.path === '/api/console-sessions') return { session_days: 7, temporary_ms: 3600000,
      sessions: [{ id: 'device1', device: '实验机浏览器', current: true, method: 'device', entry: 'inside',
        created_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-02T00:00:00Z', expires_at: '2026-01-08T00:00:00Z' }] };
    if (call.path === '/api/admissions/lookup') return { matches: [{ kind: 'device', code: '012345', device: '手机浏览器',
      entry: 'inside', created_at: Date.now(), expires_at: Date.now() + 60000 }] };
    return undefined;
  });
  expect(await screen.findByText('实验机浏览器')).toBeInTheDocument();
  await user.click(screen.getByRole('button',{name:'放行新设备'}));
  await user.type(screen.getByLabelText('六位数字'), '012345');
  await user.click(screen.getByRole('button', { name: '查找' }));
  expect(await screen.findByText('手机浏览器')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /不是我/ }));
  await waitFor(() => expect(calls).toContainEqual({ method: 'POST', path: '/api/admissions/reject', body: { kind: 'device', code: '012345' } }));
});

test('editing an existing generic webhook keeps exactly its checked destinations and exposes its rejection', async () => {
  const agents = [{id:'alpha', name:'晨会'},{id:'beta',name:'风控'},{id:'gamma',name:'结算'}];
  let selected = ['alpha','beta'];
  const {user,calls} = open('#/system/channels', call => {
    if(call.path === '/api/projects') return {projects:agents};
    if(call.path === '/api/inbound') return {
      projects:agents, kinds:[{kind:'tycho-v1',label:'Tycho'}], reach:{public_url:'https://example.test'},
      recent:[], sources:[{id:'event', name:'生产', kind:'tycho-v1', enabled:true, keys:[], project_ids:selected,
        lead_routes:{beta:'preserved'}, path:'/inbound/event',note:'备注',rejected:{text:'签名不匹配',at:'2026-01-01T00:00:00Z'}}],
    };
    if(call.path === '/api/inbound/event' && call.method === 'PUT'){
      selected = (call.body as {project_ids:string[]}).project_ids;
      return {source:{project_ids:selected}};
    }
    return undefined;
  });
  await user.click(await screen.findByRole('link', { name: /签名来源/ }));
  const address = await screen.findByText('https://example.test/inbound/event');
  expect(address).not.toBeVisible();
  await user.click(screen.getByRole('button', { name: /复制.*投递地址/ }));
  expect(await navigator.clipboard.readText()).toBe('https://example.test/inbound/event');
  await user.click(screen.getByText('接入信息', { selector: 'summary' }));
  expect(address).toBeVisible();
  expect(screen.getByText(/签名不匹配/)).toBeInTheDocument();
  const area = document.querySelector('[data-slot="v1-system-inbound"]') as HTMLElement;
  await user.click(within(area).getByRole('button',{name:'修改'}));
  const form = within(screen.getByRole('dialog'));
  expect(form.getByRole('checkbox',{name:'风控'})).toBeChecked();
  await user.click(form.getByRole('checkbox',{name:'晨会'}));
  await user.click(form.getByRole('checkbox',{name:'结算'}));
  await user.click(form.getByRole('button',{name:/保存.*风控.*结算/}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/inbound/event',body:{name:'生产',kind:'tycho-v1',note:'备注',project_ids:['beta','gamma']}}));
  await user.click(within(area).getByRole('button',{name:'修改'}));
  expect(within(screen.getByRole('dialog')).getByRole('checkbox',{name:'晨会'})).not.toBeChecked();
  expect(within(screen.getByRole('dialog')).getByRole('checkbox',{name:'结算'})).toBeChecked();
});

test('advanced settings preserve fractional minutes, explicit zero, and ordered member IDs', async () => {
  const items = [
    { key:'run.timeoutMs', title:'等待时间', value:90000, default:60000, type:'duration', unit:'minutes' },
    { key:'dispatch.order.light', title:'轻量档顺序',value:['b'],default:[],type:'logins' },
  ];
  const {user,calls} = open('#/system/settings', call => {
    if(call.path === '/api/settings') return {settings:items};
    if(call.path === '/api/accounts') return {accounts:[{id:'a',name:'甲',executor:'codex'},{id:'b',name:'乙',executor:'claude'}],logical_accounts:[],tier_forms:{}};
    if(call.path === '/api/machines') return {machines:[]};
    if(call.method === 'PUT' && call.path.startsWith('/api/settings/')) {
      const item = items.find(s=> call.path.endsWith(s.key));
      if(item) item.value = (call.body as {value:number|string[]}).value;
      return {ok:true};
    }
    return undefined;
  });
  await screen.findByText('2 项参数');
  expect(screen.queryByRole('spinbutton',{name:'等待时间'})).toBeNull();
  await user.click(screen.getByRole('button',{name:/编辑.*等待时间/}));
  const duration = screen.getByRole('spinbutton',{name:'等待时间'});
  expect(duration).toHaveValue(1.5);
  expect(screen.queryByText('run.timeoutMs')).toBeNull();
  await user.clear(duration);
  const row = within(screen.getByRole('region',{name:'等待时间'}));
  expect(row.getByRole('button',{name:'保存'})).toBeDisabled();
  await user.type(duration,'0');
  const search = screen.getByRole('searchbox');
  await user.type(search, 'dispatch.order.light');
  expect(screen.queryByRole('spinbutton', { name: '等待时间' })).toBeNull();
  await user.clear(search);
  const restored = await screen.findByRole('spinbutton', { name: '等待时间' });
  expect(restored).toHaveValue(0);
  await user.click(within(screen.getByRole('region', { name: '等待时间' })).getByRole('button', { name: '取消' }));
  expect(restored).toHaveValue(1.5);
  await user.clear(restored);
  await user.type(restored, '0');
  await user.click(within(screen.getByRole('region',{name:'等待时间'})).getByRole('button',{name:'保存'}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/settings/run.timeoutMs',body:{value:0}}));
  await user.click(screen.getByRole('button',{name:/编辑.*轻量档顺序/}));
  const order = within(screen.getByRole('region',{name:'轻量档顺序'}));
  await user.selectOptions(order.getByRole('combobox'), 'a');
  await user.click(order.getByRole('button',{name:'保存'}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/settings/dispatch.order.light',body:{value:['b','a']}}));
});

test('WeCom saves the secret with the server field name and checks the new handshake', async () => {
  const {user,calls} = open('#/system/channels', call => {
    if(call.path === '/api/settings') return {settings:[
      {key:'wecom.owner',title:'接收人',value:''}, {key:'wecom.botId',title:'机器人 Bot ID',value:''},
    ]};
    if(call.method === 'PUT') return {ok:true};
    if(call.path === '/api/wecom/reconnect') return {ok:true,wecom:{connected:false,error:'握手被拒绝'}};
    return undefined;
  });
  await user.click(await screen.findByRole('link', { name: /企业微信/ }));
  const bot = await screen.findByLabelText('机器人 Bot ID');
  await user.type(bot,'robot');
  await user.type(screen.getByLabelText('接收人'),'receiver');
  await user.type(screen.getByLabelText('WeCom Secret'),'fictional-test-secret');
  await user.click(screen.getByRole('button',{name:'保存'}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/settings/wecom.botId',body:{value:'robot'}}));
  expect(calls).toContainEqual({method:'PUT',path:'/api/wecom/secret',body:{secret:'fictional-test-secret'}});
  await user.click(screen.getByRole('button',{name:'测试连接'}));
  expect(await screen.findByText('握手被拒绝')).toBeInTheDocument();
  await user.click(screen.getByRole('link',{name:'所有连接'}));
  await user.click(screen.getByRole('link',{name:/远程接入/}));
  expect(screen.getByRole('heading',{name:'远程接入'})).toBeInTheDocument();
});

test('missing or failed health evidence does not turn into a success claim', async () => {
  const {user} = open('#/system',call=>{
    if(call.path === '/api/doctor') return {checks:[]};
    if(call.path === '/api/host/update') return {current_version:'1.0.0',installed:true, latest:null,
      last_checked_at:'2026-01-01',check_error:'版本源离线',update_available:false};
    if(call.path === '/api/machines') return {machines:[]};
    return undefined;
  });
  expect(await screen.findByText('等待核验结果')).toBeInTheDocument();
  expect(screen.queryByText(/全部 0 项正常/)).toBeNull();
  await user.click(screen.getByRole('link',{name:'更新与备份'}));
  expect(await screen.findByText('版本源离线')).toBeInTheDocument();
  expect(screen.queryByText('已是最新稳定版')).toBeNull();
  expect(screen.queryByText(/全部 0 项正常/)).toBeNull();
  await user.click(screen.getByText('机器与执行器版本',{selector:'summary'}));
  expect(screen.getAllByText('等待机器汇报').length).toBeGreaterThan(0);
});

test('setting list allows multiple expanded rows simultaneously and preserves dirty draft markers when collapsed', async () => {
  const items = [
    { key: 'run.timeoutMs', title: '单轮超时', value: 90000, default: 60000, type: 'duration', unit: 'minutes', group: '执行' },
    { key: 'dispatch.maxRunsPerMachine', title: '单机并行上限', value: 4, default: 4, type: 'integer', group: '执行' },
  ];
  const { user } = open('#/system/settings', call => {
    if (call.path === '/api/settings') return { settings: items };
    if (call.path === '/api/accounts') return { accounts: [], logical_accounts: [], tier_forms: {} };
    if (call.path === '/api/machines') return { machines: [] };
    return undefined;
  });

  const firstToggle = await screen.findByRole('button', { name: /编辑.*单轮超时/ });
  const secondToggle = screen.getByRole('button', { name: /编辑.*单机并行上限/ });
  await user.click(firstToggle);
  const timeoutField = screen.getByRole('spinbutton', { name: '单轮超时' });
  await user.clear(timeoutField);
  await user.type(timeoutField, '3');

  const firstRow = firstToggle.closest<HTMLElement>('[data-setting-row="run.timeoutMs"]')!;
  expect(firstRow).toHaveAttribute('data-dirty', 'true');

  // Opening a second setting must keep the first open and retain its dirty marker.
  await user.click(secondToggle);
  expect(firstToggle).toHaveAttribute('aria-expanded', 'true');
  expect(secondToggle).toHaveAttribute('aria-expanded', 'true');
  expect(firstRow).toHaveAttribute('data-dirty', 'true');

  // Collapsing the first row keeps its dirty marker, dot, badge, and draft value visible.
  await user.click(firstToggle);
  expect(firstToggle).toHaveAttribute('aria-expanded', 'false');
  expect(firstRow).toHaveAttribute('data-dirty', 'true');
  expect(firstRow.querySelector('[data-slot="setting-dirty-dot"]')).not.toBeNull();
  expect(within(firstRow).getByText('未保存')).toBeVisible();
  expect(within(firstRow).getByText(/3/)).toBeVisible();
});
