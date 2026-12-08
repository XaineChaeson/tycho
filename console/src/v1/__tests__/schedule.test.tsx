// Keep partial cross-agent reads visible and scoped links, wakes and historical rules actionable.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { Trigger } from '@/lib/types';
import { nextTimes } from '../schedule/items';
import { open, refusal } from '@/test/harness';

const minute = 60_000;
const iso = (offset: number) => new Date(Date.now() + offset * minute).toISOString();
const rule = (id: string, offset: number, ended = false) => ({
  id, name: id, instruction: 'Check the server', source: 'schedule', enabled: true,
  schedule: {kind:'every', every_ms: 60 * minute, anchor: iso(-30)}, zone:'UTC',
  ended: ended ? 'done' : null, next_at: ended ? null : iso(offset), next_local: ended ? null : iso(offset),
  expires_at:null, revision:1, missed:'latest', schedule_text:'Every hour', event:null,
});
const projects = [{id:'a',name:'Alpha'}, {id:'b',name:'Bravo'}, {id:'c',name:'Charlie'}];
function setup(hash: string) {
  return open(hash, call => {
    if (call.path === '/api/projects') return {projects};
    if (call.path === '/api/projects/c/triggers') throw refusal('offline',503);
    if (call.path === '/api/projects/a/triggers') return {triggers:[rule('Later',20),rule('Finished',-5,true)],
      scheduled_tasks:[{id:'w',title:'Wake release',wake_at:iso(30),paused:false}], zone:'UTC',recent:[]};
    if (call.path === '/api/projects/b/triggers') return {triggers:[rule('Sooner',5)],zone:'UTC',recent:[]};
    if (call.path === '/api/tasks/w/continue' || call.path === '/api/tasks/w/hold') return {ok:true};
  });
}

test('overview sorts known moments, names unread agents and retains filters on return', async () => {
  const {user}=setup('#/schedule?kind=schedule&status=active');
  const overview=within(await screen.findByRole('region',{name:'全局定时'}));
  expect(await overview.findByRole('alert')).toHaveTextContent('Charlie');
  const items=within(overview.getByRole('list',{name:'定时安排'})).getAllByRole('link');
  expect(items.map(item=>item.textContent)).toEqual([expect.stringContaining('Sooner'),expect.stringContaining('Later')]);
  await user.click(items[1]!);
  expect(await screen.findByRole('heading',{name:'Later'})).toBeVisible();
  await user.click(screen.getByRole('link',{name:'返回全局定时'}));
  expect(window.location.hash).toBe('#/schedule?kind=schedule&status=active');
});

test('ended rules stay hidden until requested and wake actions address the task',async()=>{
  const {user,calls}=setup('#/agents/a/schedule');
  const region=within(await screen.findByRole('region',{name:'定时'}));
  expect(await region.findByRole('button',{name:/Later/})).toBeVisible();
  expect(region.queryByText('Finished')).toBeNull();
  await user.selectOptions(region.getByLabelText('状态'),'ended');
  expect(await region.findByRole('button',{name:/Finished/})).toBeVisible();
  await user.click(region.getByRole('button',{name:'预约唤醒'}));
  await user.click(region.getByRole('button',{name:'立即唤醒'}));
  await waitFor(()=>expect(calls).toContainEqual({method:'POST',path:'/api/tasks/w/continue',body:{note:'立即唤醒'}}));
  await user.click(region.getByRole('button',{name:'暂挂'}));
  await waitFor(()=>expect(calls).toContainEqual({method:'POST',path:'/api/tasks/w/hold',body:{reason:''}}));
});

test('cleanup confirms the ended rules in this category and never deletes active or event rules',async()=>{
  const {user,calls}=setup('#/agents/a/schedule?status=ended');
  const region=within(await screen.findByRole('region',{name:'定时'}));
  await user.click(await region.findByRole('button',{name:/清空已结束/}));
  const dialog=within(await screen.findByRole('dialog'));
  expect(calls.filter(call=>call.method==='DELETE')).toEqual([]);
  await user.click(dialog.getByRole('button',{name:/删除|清空/}));
  await waitFor(()=>expect(calls.filter(call=>call.method==='DELETE')).toEqual([
    {method:'DELETE',path:'/api/triggers/Finished',body:undefined},
  ]));
});

test('forecast starts at the ledger cursor, follows cron daylight shifts and stops at expiry',()=>{
  const daily={...rule('Day start',0),schedule:{kind:'cron',expr:'0 9 * * *',zone:'America/New_York'},
    next_at:'2026-03-07T14:00:00.000Z',expires_at:'2026-03-09T12:59:59.000Z'} as Trigger;
  expect(nextTimes(daily).map(time=>time.toISOString())).toEqual([
    '2026-03-07T14:00:00.000Z','2026-03-08T13:00:00.000Z',
  ]);
  expect(nextTimes({...daily,enabled:false})).toEqual([]);
});
