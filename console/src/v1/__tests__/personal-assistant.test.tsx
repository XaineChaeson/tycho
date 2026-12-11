// Guard the project/Wiki transaction boundary and keep the page revision the owner actually edited.
import { fireEvent, screen, within, waitFor } from '@testing-library/react';
import { expect, test } from 'vitest';
import { go, open, refusal } from '@/test/harness';

const agent = { id: 'a', name: '养生小天才', sources: [], machines: [], logins: [], login_mode: 'all',
  grants: ['accept'], moving: 0, waiting: 0, spawn_machines: false };
const path = 'projects/a/assistant.md';
const head = 'a'.repeat(40);
const revised = 'b'.repeat(40);
const vault = { id: 'v', name: '日常', is_default: true, effective_commit: head, page_count: 0,
  resident: [], on_demand_pages: [], deprecated_pages: [], own_room_writable: true, grant: { pinned_commit: null } };
const row = { page_id: 'instructions', title: '职责与偏好', path, loading: 'resident' };
const writePath = '/api/wiki/vaults/v/pages';


test('creation asks for two fields and retries just the Wiki write on the original assistant', async () => {
  let available = false;
  let made = false;
  const {user, calls} = open('#/dispatch', call => {
    if (call.path === '/api/projects' && call.method === 'POST') { made = true; return { project: agent }; }
    if (call.path === '/api/projects') return { projects: made ? [agent] : [] };
    if (call.path === '/api/projects/a/conversation?meta_only=1') return {project:agent,segments:[],segment:null,writable:true,contexts:[],legacy:0,busy:null};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults: available ? [vault] : [], skills: [], local_skills: []};
    if (call.path === writePath) return { status: 'applied', commit: revised };
    return undefined;
  });
  await user.click(await screen.findByRole('button', {name:'新建智能体'}));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getAllByRole('textbox')).toHaveLength(2);
  fireEvent.change(dialog.getByLabelText('名字'), {target:{value:agent.name}});
  fireEvent.change(dialog.getByLabelText(/希望它长期怎样帮你/), {target:{value:'每天提醒休息'}});
  await user.click(dialog.getByRole('button', {name:'建立'}));
  expect(await dialog.findByRole('alert')).toHaveTextContent(/已建立/);
  expect(dialog.getByDisplayValue('每天提醒休息')).toBeVisible();
  available = true;
  await user.click(dialog.getByRole('button', {name:/重试/}));
  expect(await screen.findByRole('textbox',{name:/消息/})).toBeVisible();
  expect(window.location.hash).toBe('#/agents/a/chat');
  expect(calls.filter(c=>c.path==='/api/projects')).toHaveLength(1);
  expect(calls.find(c=>c.path===writePath)?.body).toMatchObject({
    path, project_id:'a', base_commit:head, base_mutation_version:0, base_content_sha256:null,
    new_content:expect.stringContaining('每天提醒休息'),
  });
});

test('a preferences page opens its Wiki references in the same project and revision', async () => {
  open('#/agents/a/settings?section=preferences', call => {
    if (call.path === '/api/projects') return {projects:[agent]};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults:[{...vault, resident:[row,
      {...row, page_id:'walk', path:'projects/a/walk.md', title:'午后散步计划'}]}]};
    if (call.path.includes('/page?')) return {...row, body:'参考 [[projects/a/walk]]', commit_sha:head};
  });
  expect(await screen.findByRole('link',{name:'午后散步计划'}))
    .toHaveAttribute('href', '#/agents/a/wiki?vault=v&page=walk&commit=' + head);
});

test('an editor holds its original page CAS, preserves a conflicting draft, and lets its owner compare the latest text', async () => {
  let changed = false;
  const {user,calls} = open('#/agents/a/settings?section=preferences', call => {
    if (call.path==='/api/projects') return {projects:[agent]};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults:[{...vault, effective_commit:changed?revised:head, page_count:1, resident:[row]}], skills:[],local_skills:[]};
    if (call.path.startsWith('/api/wiki/vaults/v/page?')) return {...row, body:changed?'午休后散步':'每天下午休息', mutation_version:changed?3:2,
      content_sha256:changed?'next':'base',commit_sha:changed?revised:head};
    if (call.path===writePath) {if(!changed){changed=true;throw refusal('stale_snapshot：目标页面已改变，请重读后再提交：'+path);} return {commit:revised};}
    return undefined;
  });
  const section = within(await screen.findByRole('region',{name:'职责与偏好'}));
  expect(await section.findByText('每天下午休息')).toBeVisible();
  await user.click(section.getByRole('button',{name:'修改'}));
  fireEvent.change(section.getByRole('textbox'),{target:{value:'简短答复'}});
  await user.click(section.getByRole('button',{name:'保存'}));
  expect(await section.findByRole('alert')).toHaveTextContent(/有新修订/);
  expect(calls.find(c=>c.path===writePath)?.body).toMatchObject({base_commit:head,base_mutation_version:2,base_content_sha256:'base'});
  await user.click(section.getByRole('button',{name:/读取最新/}));
  expect(await section.findByText('午休后散步')).toBeVisible();
  expect(section.getByRole('textbox')).toHaveValue('简短答复');
  await user.click(section.getByRole('button',{name:'保存'}));
  await waitFor(()=>expect(calls.filter(c=>c.path===writePath).at(-1)?.body).toMatchObject({base_commit:revised,base_mutation_version:3}));
});

test('a failed Wiki POST can be resumed in settings after leaving the creation dialog', async () => {
  let made = false;
  const {user,calls} = open('#/dispatch',call=>{
    if (call.path==='/api/accounts') return {accounts:[]};
    if (call.path==='/api/machines') return {machines:[],pools:[],invites:[]};
    if (call.path==='/api/projects' && call.method==='POST') {made=true;return {project:agent};}
    if (call.path==='/api/projects') return {projects:made?[agent]:[]};
    if (call.path.endsWith('/collaboration')) return {wiki_vaults:[vault],skills:[],local_skills:[]};
    if (call.path===writePath) throw refusal('知识库连接中断');
    return undefined;
  });
  await user.click(await screen.findByRole('button',{name:'新建智能体'}));
  const dialog = within(screen.getByRole('dialog'));
  expect(await dialog.findByRole('link',{name:'配置登录'})).toHaveAttribute('href','#/compute?tab=accounts');
  fireEvent.change(dialog.getByLabelText('名字'),{target:{value:agent.name}});
  fireEvent.change(dialog.getByLabelText(/希望它长期怎样帮你/),{target:{value:'提醒喝水'}});
  await user.click(dialog.getByRole('button',{name:'建立'}));
  expect(await dialog.findByRole('alert')).toHaveTextContent('知识库连接中断');
  await user.click(dialog.getByRole('button',{name:'先进入对话'}));
  await go('#/agents/a/settings');
  const nav = await screen.findByRole('navigation', { name: '智能体设置分区' });
  await user.click(within(nav).getByRole('link', { name: /职责与偏好/ }));
  const section = within(await screen.findByRole('region',{name:'职责与偏好'}));
  await user.click(await section.findByRole('button',{name:'修改'}));
  expect(section.getByRole('textbox')).toHaveValue('提醒喝水');
  expect(calls.filter(call=>call.path==='/api/projects')).toHaveLength(1);
});

test('a read-only vault cannot offer to create a missing preferences page', async () => {
  const {calls} = open('#/agents/a/settings?section=preferences',call=>{
    if(call.path==='/api/projects') return {projects:[agent]};
    if(call.path.endsWith('/collaboration')) return {wiki_vaults:[{...vault,own_room_writable:false}],skills:[],local_skills:[]};
    return undefined;
  });
  const section=within(await screen.findByRole('region',{name:'职责与偏好'}));
  expect(await section.findByText(/没有可写的知识库房间/)).toBeVisible();
  expect(section.queryByRole('button',{name:'修改'})).toBeNull();
  expect(calls).toHaveLength(0);
});

test('pinned history displays the saved instructions and has no write action', async () => {
  const {calls} = open('#/agents/a/settings?section=preferences',call=>{
    if(call.path==='/api/projects') return {projects:[agent]};
    if(call.path.endsWith('/collaboration')) return {wiki_vaults:[{...vault,grant:{pinned_commit:head},page_count:1,resident:[row]}],skills:[],local_skills:[]};
    if(call.path.startsWith('/api/wiki/vaults/v/page?')) return {...row,body:'固定的偏好',commit_sha:head,mutation_version:null};
    return undefined;
  });
  const section=within(await screen.findByRole('region',{name:'职责与偏好'}));
  expect(await section.findByText('固定的偏好')).toBeVisible();
  expect(section.getByText(/固定.*版本/)).toBeVisible();
  expect(section.queryByRole('button',{name:'修改'})).toBeNull();
  expect(calls).toHaveLength(0);
});
