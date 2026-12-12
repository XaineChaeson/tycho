// Guards old bookmarks and both search surfaces reaching the same writable preference.
import { fireEvent, screen, within } from '@testing-library/react';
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

const legacySettings = [
  {key:'dispatch.presets', title:'派发预设', group:'执行', type:'presets', visibility:'advanced', help:'', value:{}, default:{}, stored:true},
  {key:'dispatch.maxRunsPerMachine', title:'派发并发数', group:'执行', type:'integer', help:'', value:3, default:3},
];

test.each(['#/settings/dispatch.presets', '#/system/settings?setting=dispatch.presets'])(
  'retired bookmark %s drops the editor even with an older Host', async hash => {
    const {user} = open(hash, call => call.path === '/api/settings' ? {settings:legacySettings} : undefined);
    await screen.findByText('派发并发数');
    expect(window.location.hash).toBe('#/system/settings');
    await user.type(screen.getByRole('searchbox', {name:'搜索设置'}), '派发');
    expect(screen.queryByText('派发预设')).toBeNull();
    expect(document.querySelector('[data-setting-row="dispatch.presets"]')).toBeNull();
  },
);

test('system search and command palette omit presets but keep active dispatch controls', async () => {
  const {user} = open('#/system', call => call.path === '/api/settings' ? {settings:legacySettings} : undefined);
  await user.type(await screen.findByRole('searchbox', {name:'搜索设置'}), '派发');
  await screen.findByRole('link', {name:'派发并发数'});
  expect(screen.queryByText('派发预设')).toBeNull();
  fireEvent.keyDown(window, {key:'k', ctrlKey:true});
  const palette = within(await screen.findByRole('dialog', {name:'搜索或跳转'}));
  await user.type(palette.getByRole('combobox'), 'dispatch.');
  await palette.findByRole('option', {name:/派发并发数/});
  expect(palette.queryByRole('option', {name:/派发预设/})).toBeNull();
});
