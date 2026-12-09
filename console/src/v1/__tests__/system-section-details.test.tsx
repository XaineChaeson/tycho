// Guards evidence-only overview, scoped connection forms, and configured backup directory editing.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';

test('overview prioritizes the failing object and discloses successful checks on demand', async () => {
  const {user} = open('#/system', call => {
    if (call.path === '/api/doctor') return {checks: [
      {id:'db', title:'账本校验', text:'可读取', level:'ok', fix:null},
      {id:'im', title:'周报机器人', text:'无法完成握手', level:'fail', fix:{href:'#/settings/wecom.botId', label:'配置'}},
    ]};
    return undefined;
  });
  expect(await screen.findByText('无法完成握手')).toBeVisible();
  expect(screen.getByRole('link',{name:'前往处理'})).toHaveAttribute('href', '#/system/channels?setting=wecom.botId');
  expect(screen.queryByRole('button',{name:'检查版本'})).toBeNull();
  expect(screen.queryByText('可读取')).toBeNull();
  await user.click(screen.getByText('完整自检', {selector:'summary'}));
  expect(screen.getByText('可读取')).toBeVisible();
});

test('connection index has six destinations and never mounts credential fields before selection', async () => {
  const {user} = open('#/system/channels', call => {
    if (call.path === '/api/github') return {connected:true, connection:{login:'tycho-owner',scopes:[]}};
    return undefined;
  });
  const connections = within(await screen.findByRole('list',{name:'所有连接'}));
  expect(connections.getAllByRole('link')).toHaveLength(6);
  expect(await connections.findByText('@tycho-owner')).toBeVisible();
  expect(screen.queryByLabelText('WeCom Secret')).toBeNull();
  await user.click(connections.getByRole('link',{name:/企业微信/}));
  await user.type(await screen.findByLabelText('WeCom Secret'), 'scratch-only');
  await user.click(screen.getByRole('link',{name:'所有连接'}));
  await user.click(screen.getByRole('link',{name:/企业微信/}));
  expect(screen.getByLabelText('WeCom Secret')).toHaveValue('');
});

test('a configured backup directory is editable at its bookmarked destination', async () => {
  const {user,calls} = open('#/system/maintenance?setting=backup.dir', call => {
    if (call.path === '/api/settings') return {settings:[{
      key:'backup.dir',title:'备份目录',value:'/daily',default:'',type:'string',overridden:true,
    }]};
    if (call.path === '/api/overview') return {counts:{},moving:[],recent:[],backup:{configured:true,dir:'/daily'}};
    return undefined;
  });
  const field = await screen.findByRole('textbox',{name:'备份目录'});
  expect(field).toHaveValue('/daily');
  await user.clear(field);
  await user.type(field,'/archive');
  await user.click(screen.getByRole('button',{name:'保存'}));
  await waitFor(() => expect(calls).toContainEqual({path:'/api/settings/backup.dir',method:'PUT',body:{value:'/archive'}}));
});
