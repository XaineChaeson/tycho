// Bulk edits must preserve each member's untouched tier content, limits, and permissions. A mismatched readback must stay visible.
import { screen, within, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';

test('editing two of seven logins changes only their light model and verifies each stored value', async () => {
  const machines = Array.from({length:7}, (_, i)=>({
    id:'h'+i, uid:'uid'+i, host:'h'+i, node:{connected:true},
    logins:[{name:'研究', id:'l'+i, executor:'claude', configured:true, account_label:'team', signed_in:true,
      tiers:{ light:{kind:'content',text:JSON.stringify({model:'old',keep:i})},standard:{kind:'content',text:'{}'} },
      tier_sources:{light:'override',standard:'default'}, permission_mode:'plan', max_runs:i+1,
      timeout_ms:5001+i, config_version:'v'+i, status:{active_runs:0,usage:[]}}],
  }));
  const {user,calls} = open('#/compute',call=>{
    if(call.path==='/api/accounts') return {accounts:[],login_groups:[machines.flatMap(m=>m.logins.map(l=>l.id))],tier_forms:{claude:{format:'settings-json',fields:['model','effort'],efforts:['low','high']}}, permission_modes:{claude:['plan']}};
    if(call.path==='/api/machines') return {machines,pools:[],invites:[]};
    if(call.method==='PUT' && call.path.startsWith('/api/logins/')) {
      const id = call.path.split('/').at(-1);
      const m = machines.find(m=>m.logins[0]?.id===id)!;
      const patch = call.body as {tiers:{light:{kind:string;text:string}}};
      if(id!=='l4') m.logins[0]!.tiers.light=patch.tiers.light;
      return {machine:m};
    }
  });
  await user.click(await screen.findByRole('button',{name:/账号详情|查看详情|详情 ·/}));
  const drawer = screen.getByRole('dialog');
  await user.click(await within(drawer).findByText('按成员调整档位与限制'));
  const form = within(drawer).getByRole('group',{name:'选择要修改的登录成员'});
  await user.click(within(form).getByLabelText('h1'));
  await user.click(within(form).getByLabelText('h4'));
  await user.selectOptions(within(drawer).getByLabelText('编辑档位'),'light');
  await user.type(within(drawer).getByRole('textbox',{name:'新模型'}),'new');
  await user.click(within(drawer).getByRole('button',{name:'应用至 2 个成员'}));
  await waitFor(()=>expect(calls.filter(c=>c.method==='PUT')).toHaveLength(2));
  for(const i of [1,4]) {
    const body=calls.find(c=>c.path==='/api/logins/l'+i)?.body as {tiers:{light:{text:string}}; timeout_ms:number;max_runs:number;permission_mode:string;config_version:string};
    expect(body).toMatchObject({timeout_ms:5001+i,max_runs:i+1,permission_mode:'plan',config_version:'v'+i});
    expect(body.tiers).not.toHaveProperty('standard');
    expect(JSON.parse(body.tiers.light.text)).toEqual({keep:i,model:'new'});
  }
  expect(await within(drawer).findByText(/h4.*回读不一致/)).toBeVisible();
  expect(within(drawer).getByText(/h1.*已核实/)).toBeVisible();
});
