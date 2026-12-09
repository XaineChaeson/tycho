// Guards the live example across midnight, the saved preference, failed edits and reset.
import { screen, within, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { open, refusal } from '@/test/harness';

afterEach(() => vi.useRealTimers());

test('quiet hours example uses the saved UTC offset and updates after a change', async () => {
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date('2026-07-01T18:00:00Z'));
  const settings = [
    {key:'push.quietHoursEnabled', title:'夜间免打扰', type:'boolean', value:true},
    {key:'push.quietHoursStart', title:'开始时间', type:'clock', value:'23:00'},
    {key:'push.quietHoursEnd', title:'结束时间', type:'clock', value:'08:00'},
    {key:'push.quietHoursUtcOffsetMinutes', title:'时区偏移', type:'integer', value:480},
    {key:'push.quietHoursAllowUrgentBypass', title:'紧急例外', type:'boolean', value:false},
    {key:'push.digestWindowMs', title:'合并窗口', type:'duration', unit:'minutes', value:60000},
  ].map(s => ({...s, default:s.value, group:'通知'}));
  const {user, calls} = open('#/system/notifications', call => {
    if(call.path === '/api/settings') return {settings: structuredClone(settings)};
    if(call.method === 'PUT') {
      const s = settings.find(s => call.path === '/api/settings/'+s.key)!;
      s.value = (call.body as {value:typeof s.value}).value;
      return {ok:true};
    }
    return undefined;
  });
  const example = within(await screen.findByRole('region',{name:'此刻的通知示例'}));
  expect(example.getByText(/02:00/)).toBeVisible();
  expect(example.getByText(/普通待决事项将进入汇总/)).toBeVisible();
  await user.click(screen.getByRole('button',{name:/编辑.*紧急例外/}));
  await user.click(screen.getByRole('checkbox',{name:'紧急例外'}));
  await user.click(screen.getByRole('button',{name:'保存'}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/settings/push.quietHoursAllowUrgentBypass',body:{value:true}}));
  expect(await example.findByText(/标为紧急的待决事项会立即通知/)).toBeVisible();
});

test('modified-only rows keep a rejected draft and restore the selected key to default', async () => {
  const settings = [
    {key:'debug.limit',title:'保留条数',group:'现场',type:'integer',value:2,default:3,overridden:true},
    {key:'debug.ttl',title:'保留天数',group:'现场',type:'integer',value:1,default:1,overridden:false},
  ];
  const {user,calls} = open('#/system/settings?setting=debug.limit', call => {
    if(call.path === '/api/settings') return {settings: structuredClone(settings)};
    if(call.method === 'PUT') throw refusal('条数最多为 5');
    if(call.method === 'DELETE') { Object.assign(settings[0]!,{value:3,overridden:false}); return {ok:true}; }
    return undefined;
  });
  const field = await screen.findByRole('spinbutton',{name:'保留条数'});
  await user.click(screen.getByRole('checkbox',{name:'仅看已改'}));
  expect(screen.queryByRole('button',{name:/编辑.*保留天数/})).toBeNull();
  await user.clear(field);
  await user.type(field,'7');
  await user.click(screen.getByRole('button',{name:'保存'}));
  expect(await screen.findByText('条数最多为 5')).toBeVisible();
  expect(field).toHaveValue(7);
  await user.click(screen.getByRole('button',{name:/恢复默认/}));
  await waitFor(() => expect(calls).toContainEqual({method:'DELETE',path:'/api/settings/debug.limit',body:undefined}));
  await waitFor(() => expect(screen.queryByRole('button',{name:/编辑.*保留条数/})).toBeNull());
});
