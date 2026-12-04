// The existing project address must show its effective read scope and keep contract actions reachable.
import { screen, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import { IDLE_STATE, open } from '@/test/harness';

const route = '#/projects/p1/collaboration';
const endpoint = '/api/projects/p1/collaboration';
const commit = '0123456789abcdef0123456789abcdef01234567';
const empty = { wiki_vaults: [], lead_wiki_prefixes: [], skills: [], local_skills: [], contracts: [] };

test('the project tab keeps its address, shows pinned knowledge and machine scopes, and opens its contract form', async () => {
  const { user } = open(route, ({ path }) => {
    if (path === '/api/tasks?top=1') return { tasks: [
      { id: 'a', project_id: 'p1', title: '生产任务' }, { id: 'b', project_id: 'p1', title: '消费任务' },
    ], children: [] };
    if (path === endpoint) return {
      wiki_vaults: [{ id: 'v1', name: '工程手册', is_default: true, access_source: 'grant', effective_commit: commit,
        effective_path_prefixes: ['global/', 'projects/p1/'], all_shared_paths: false, grant: { can_propose: false },
        own_room_writable: true, write_policy: 'propose', write_rules: [{ prefix: 'projects/p1/', policy: 'auto_commit' }],
        page_count: 4, resident: [{ page_id: 'guide', path: 'global/guide.md', title: '维护约定', summary: '值班交接', cite: 'wiki:v1/guide@01234567' }],
        on_demand: 3, sync_error: false, push_error: true }],
      lead_wiki_prefixes: [{ id: 'ops', name: '运维分管', state: 'dormant', wiki_prefixes: ['global/ops/'] }],
      skills: [{ id: 'host:check', slug: 'check', name: '巡检', description: '检查读数', scope: 'project',
        loading: 'resident', enabled: true, source: 'directory', machine_ids: ['lab-1'] }],
      local_skills: [
        { machine_id: 'lab-2', host: '设备间', connected: false, skills: [{ slug: 'probe', name: '节点探针', description: '读取设备状态' }] },
        { machine_id: 'lab-3', host: '空节点', connected: true, skills: [] },
      ],
      contracts: [{ id: 'c1', contract_name: '接口清单', status: 'pending', registered_version: 1,
        producer_task_id: 'a', consumer_task_id: 'b', artifact_path: 'api.md', clarifications: [] }],
    };
    return undefined;
  });
  expect(await screen.findByRole('link', { name: '知识与契约' })).toHaveAttribute('href', route);
  const wiki = within(await screen.findByRole('region', { name: '有效 Wiki' }));
  expect(wiki.getByRole('link', { name: '前往知识库管理' })).toHaveAttribute('href', '#/wiki');
  expect(wiki.getByText('工程手册')).toBeVisible();
  expect(wiki.getByText('01234567')).toBeVisible();
  expect(wiki.getByText(/按需 3/)).toBeVisible();
  expect(wiki.getByText('推送失败')).toBeVisible();
  expect(wiki.getByText('直接提交')).toBeVisible();
  expect(wiki.getByText('global/ops/')).toBeVisible();
  await user.click(wiki.getByText(/常驻页面/));
  expect(wiki.getByRole('link', { name: '维护约定' })).toHaveAttribute('href', '#/wiki?vault=v1&page=guide&commit=' + commit);
  expect(wiki.getByText('global/guide.md')).toBeVisible();
  expect(wiki.getByText('值班交接')).toBeVisible();

  const skills = within(screen.getByRole('region', { name: '生效技能' }));
  expect(skills.getByRole('link', { name: '前往技能页管理' })).toHaveAttribute('href', '#/skills');
  await user.click(skills.getByText('托管与目录技能'));
  expect(skills.getByText('巡检')).toBeVisible();
  expect(skills.getByText('常驻')).toBeVisible();
  expect(skills.getByText('lab-1')).toBeVisible();
  expect(skills.getByText('授权机器本地技能')).toBeVisible();
  expect(skills.getByText('lab-2')).toBeVisible();
  await user.click(skills.getByText('设备间'));
  expect(skills.getByText('节点探针')).toBeVisible();
  expect(skills.getByText('离线')).toBeVisible();
  expect(skills.getByText('读取设备状态')).toBeVisible();
  expect(skills.getByText('空节点').closest('details')).toBeNull();
  expect(skills.getByText('0 项技能')).toBeVisible();

  const contracts = within(screen.getByRole('region', { name: '任务契约' }));
  expect(contracts.getByText('接口清单')).toBeVisible();
  expect(contracts.getByRole('button', { name: '登记交付' })).toBeEnabled();
  expect(contracts.getByRole('button', { name: '发起澄清' })).toBeEnabled();
  await user.click(contracts.getByRole('button', { name: '新建交付物约定' }));
  expect(await screen.findByRole('dialog', { name: '新建项目内交付物约定' })).toBeVisible();
});

test('an unreadable pin or a grant with no reachable directories cannot look like an empty, unrestricted vault', async () => {
  open(route, ({ path }) => path === endpoint ? {
    ...empty,
    wiki_vaults: [{ id: 'v1', name: '受限知识库', is_default: false, access_source: 'grant', effective_commit: commit,
      effective_path_prefixes: [], all_shared_paths: false, grant: { can_propose: false }, own_room_writable: false,
      write_policy: 'propose', write_rules: [], page_count: null, resident: [], on_demand: null,
      sync_error: true, push_error: false }],
  } : undefined);
  const wiki = within(await screen.findByRole('region', { name: '有效 Wiki' }));
  expect(wiki.getByText('页数暂不可用')).toBeVisible();
  expect(wiki.getByText('同步失败')).toBeVisible();
  expect(wiki.getByText('没有可读目录')).toBeVisible();
});

test('English navigation and empty groups explain the absence of each project resource', async () => {
  open(route, ({ path }) => path === endpoint ? empty : path === '/api/state' ? { ...IDLE_STATE, locale: 'en' } : undefined);
  expect(await screen.findByRole('link', { name: 'Knowledge & Contracts' })).toHaveAttribute('aria-current', 'page');
  expect(await screen.findByText('This project has no authorized Wiki vaults.')).toBeVisible();
  expect(screen.getByText('No managed or directory skills apply to this project.')).toBeVisible();
  expect(screen.getByText('No authorized machines have reported local skills.')).toBeVisible();
  expect(screen.getByRole('region', { name: 'Task contracts' })).toBeVisible();
});
