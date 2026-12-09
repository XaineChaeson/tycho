// Guards old bookmarks and both search surfaces reaching the same writable preference.
import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';
import { settingDestination } from '@/lib/setting-destination';

test.each([
  ['backup.dir', 'maintenance'], ['push.quietHoursEnabled', 'notifications'],
  ['login.sessionDays', 'security'], ['gateway.ssh', 'channels'], ['run.timeoutMs', 'settings'],
])('legacy setting %s opens its owning section', async (key, section) => {
  open('#/settings/' + key);
  const nav = await screen.findByRole('navigation', {name:'系统管理分区'});
  expect(window.location.hash).toBe('#' + settingDestination(key));
  expect(within(nav).getByRole('link', {current:'page'})).toHaveAttribute('href', '#/system/' + section);
});

test('settings search links to the sole editor on another page', async () => {
  const {user} = open('#/system/settings', call => call.path === '/api/settings'
    ? { settings: [{key:'backup.dir',title:'备份目录',value:'',help:'',type:'path'}] } : undefined);
  await user.type(await screen.findByRole('searchbox', {name:'搜索设置'}), 'backup.dir');
  const result = await screen.findByRole('link', {name:/备份目录/});
  expect(result).toHaveAttribute('href', '#/system/maintenance?setting=backup.dir');
  await user.click(result);
  expect(await screen.findByRole('heading', {name:'更新与备份'})).toBeInTheDocument();
});
