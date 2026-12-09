// An empty stored read list opens the whole vault. Tree edits must preserve root files,
// inherited defaults, private rooms, and existing custom prefixes without widening access.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { open } from '@/test/harness';
import { changeLevel, countCoverage, effectiveScope, grantScope, noScope, readPayload } from '../wiki/access-model';
import { parseDraft } from '../wiki/access-fields';

const page = { path: 'env/setup.md', title: '部署手册', loading: 'resident' };
const file = { prefix: page.path, name: 'setup.md', kind: 'file', children: [], total_pages: 1, resident_pages: 1, sample_titles: [page.title], pages: [page] };
const dir = { ...file, prefix: 'env/', name: 'env', kind: 'dir', children: [file] };
const root = { ...file, prefix: 'index.md', name: 'index.md', pages: [{ path: 'index.md', title: '首页', loading:'on_demand' }], sample_titles:['首页'], resident_pages:0 };
function setup(inherited = false) {
  const agents = [{ id:'a', name:'研发助手' }];
  const vault = { id:'vault', name:'团队资料', is_default:true, default_access: inherited ? 'all_projects' : 'granted_only',
    default_path_prefixes: inherited ? ['env/'] : [], grants: [] as Record<string, unknown>[] };
  return open('#/wiki?tab=access', call => {
    if (call.path === '/api/wiki') return { vaults:[vault], projects:agents };
    if (call.path === '/api/projects') return { projects: agents };
    if (call.path.endsWith('/tree')) return { shared_tree:[dir, root], vault_id:'vault', head_commit:'aaa' };
    if (call.path.endsWith('/pages')) return { pages: [...file.pages, ...root.pages].map(p => ({ ...p, status:'active' })) };
    if (call.method === 'POST' && call.path.endsWith('/grants')) {
      vault.grants = [call.body as Record<string, unknown>];
      return vault.grants[0];
    }
    return undefined;
  });
}

test('granting write also adds read, preserves exact file prefixes and counts a leaf once', async () => {
  const {user, calls} = setup();
  const tree = within(await screen.findByRole('region', {name:'共享目录授权'}));
  const env = within(await tree.findByRole('group', {name:'env/'}));
  await user.click(env.getByRole('radio', {name:'可读写'}));
  await user.click(tree.getByRole('button', {name:'展开 env/'}));
  expect(within(tree.getByRole('group', {name:'env/setup.md'})).getByRole('radio',{name:'只读'})).toBeDisabled();
  await user.click(within(tree.getByRole('group', {name:'index.md'})).getByRole('radio',{name:'只读'}));
  const preview = within(screen.getByRole('region',{name:'生效预览'}));
  expect(preview.getByText('2 页 · 其中 1 页常驻')).toBeVisible();
  await user.click(preview.getByRole('button', {name:'保存授权'}));
  await waitFor(() => expect(calls.find(c => c.method === 'POST' && c.path.endsWith('/grants'))?.body).toMatchObject({
    path_prefixes: ['env/', 'index.md'], write_path_prefixes:['env/'],
  }));
  await waitFor(() => expect(preview.getByRole('button', {name:'保存授权'})).toBeDisabled());
});

test('inherited read can be promoted but cannot be denied, and an empty selection stays private', async () => {
  const {user, calls} = setup(true);
  const tree = within(await screen.findByRole('region', {name:'共享目录授权'}));
  const env = within(await tree.findByRole('group', {name:'env/'}));
  expect(env.getByRole('radio',{name:'无权限'})).toBeDisabled();
  expect(env.getByRole('radio',{name:'只读'})).toBeChecked();
  const index = within(tree.getByRole('group',{name:'index.md'}));
  await user.click(index.getByRole('radio', {name:'只读'}));
  await user.click(screen.getByRole('button', {name:'保存授权'}));
  await waitFor(() => expect(screen.getByRole('button', {name:'保存授权'})).toBeDisabled());
  await user.click(index.getByRole('radio', {name:'无权限'}));
  await user.click(screen.getByRole('button', {name:'保存授权'}));
  await waitFor(() => expect(calls.filter(c => c.method === 'POST').at(-1)?.body).toMatchObject({
    path_prefixes:['projects/{project_slug}/'], write_path_prefixes:[],
  }));
});

test('custom write additions join the read scope while an unchanged legacy write grant retains its original scope', () => {
  const original = {all:false, read:['env/'], write:['ops/']};
  const draft = parseDraft(false,'env/','ops/, index.md',original).scope!;
  expect(readPayload(draft)).toEqual(['env/','index.md']);
  expect(draft.write).toEqual(['index.md','ops/']);
  const repaired = changeLevel(draft,noScope,'ops/','write');
  expect(readPayload(repaired)).toContain('ops/');
  expect(readPayload(parseDraft(false,'*').scope!)).toEqual([]);
  expect(readPayload(parseDraft(false,'').scope!)).toEqual(['projects/{project_slug}/']);
  const empty = effectiveScope(noScope,grantScope(undefined),'a');
  expect(countCoverage([],empty)).toEqual({pages:0,resident:0});
});
