// A direct skill link must survive tab switches, and source failures must remain visible.
import { screen, waitFor, within } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { SkillSource } from '@/lib/types';
import { open, type Call, type Handler } from '@/test/harness';

test('the directory shows its first skill and selecting another updates the inline details and address', async () => {
  const { user } = open('#/skills', call => {
    if (call.path === '/api/skills') return {dir:'/skills', ignored:[], registry:{}, skills:['release','review'].map(slug => ({
      id:slug,slug,name:slug,body:slug+' body',description:slug+' description',rel_path:slug+'/SKILL.md',bytes:20,
      binding:{enabled:true,loading:'resident',project_ids:null,machine_ids:null},
    }))};
    return undefined;
  });
  const detail = await screen.findByRole('article');
  expect(within(detail).getByText('release body')).toBeVisible();
  const review = screen.getByRole('link',{name:/host:review/});
  await user.click(review);
  expect(review).toHaveAttribute('aria-current','true');
  expect(await within(detail).findByText('review body')).toBeVisible();
  expect(within(detail).getByText('review description')).toBeVisible();
  expect(window.location.hash).toBe('#/skills?skill=review');
});

test('opens the named skill and shows the Git sources available to maintain it', async () => {
  const { user, calls } = open('#/skills?skill=reading', call => {
    if (call.path === '/api/projects') return {projects: [{ id:'agent-1', name:'交接助手', leads:[] }]};
    if (call.path === '/api/accounts') return {logins:[],logical_accounts:[]};
    if (call.path === '/api/machines') return {machines: [{id:'m1',host:'排查机器'}], pools:[], invites:[]};
    if (call.path === '/api/skills/registry/reading' && call.method === 'PUT') return {ok:true};
    if (call.path === '/api/skills') return {dir:'/skills', ignored:[], registry:{}, skills:['baseline','reading'].map(slug => ({
      id: slug, slug, name: slug, body: slug + ' instructions', description: '', rel_path: slug + '/SKILL.md', bytes: 45,
      binding: {enabled:true,loading:'on_demand',project_ids:null,machine_ids:null},
    }))};
    if (call.path === '/api/skill-sources') return {sources:[]};
    return undefined;
  });
  await screen.findByText('reading instructions');
  expect(screen.getByRole('switch', {name:'参与 Tycho 派发注入'})).toBeChecked();
  await user.click(screen.getByRole('switch', {name:'参与 Tycho 派发注入'}));
  const scope = screen.getByRole('option', {name:'指定智能体'}).closest('select')!;
  await user.selectOptions(scope, 'projects');
  await user.click(screen.getByRole('checkbox', {name:'交接助手'}));
  await user.selectOptions(screen.getByRole('combobox', {name:'逐轮材料加载'}), 'resident');
  await user.selectOptions(screen.getByRole('combobox', {name:'分发机器'}), 'machines');
  await user.click(screen.getByRole('checkbox', {name:'排查机器'}));
  await user.click(screen.getByRole('button', {name:'保存配置'}));
  await waitFor(() => expect(calls).toContainEqual({method:'PUT',path:'/api/skills/registry/reading',body:{
    enabled:false, loading:'resident', project_ids:['agent-1'], machine_ids:['m1'],
  }}));
  expect(screen.getByRole('heading', {level:1, name:'技能目录'})).toBeVisible();
  const tabs = screen.getByRole('tablist', {name:'技能目录'});
  const historyLength = window.history.length;
  await user.click(within(tabs).getByRole('tab', {name:'Git 技能源'}));
  expect(await screen.findByRole('button', {name:/添加.*源/})).toBeInTheDocument();
  expect(window.location.hash).toContain('skill=reading');
  await user.keyboard('{Home}');
  expect(await within(tabs).findByRole('tab', {name:'技能与范围', selected:true})).toHaveFocus();
  expect(await within(screen.getByRole('tabpanel')).findByText('reading instructions')).toBeVisible();
  expect(window.history.length).toBe(historyLength);
});

const AT = '2026-12-01T08:00:00Z';

function makeSource(over: Partial<SkillSource> = {}): SkillSource {
  return {
    id: 'src-1',
    created_at: AT,
    updated_at: AT,
    name: 'personal-skills',
    remote_url: 'https://github.com/XaineChaeson/personal-skills.git',
    branch: 'main',
    subpath: 'skills',
    include_slugs: [],
    auto_sync_interval_ms: 900_000,
    enabled: true,
    repo_path: '/data/skill-sources/src-1',
    published_commit: '2452baa1234567890abcdef',
    synced_slugs: ['docs-architect', 'engineering-architect'],
    skipped_slugs: [],
    last_checked_at: AT,
    last_synced_at: AT,
    sync_error: null,
    ...over,
  };
}

function makeSkillsHandler(initialSources: SkillSource[]): { handler: Handler; calls: Call[] } {
  let sources = structuredClone(initialSources);
  const calls: Call[] = [];
  const handler: Handler = (call) => {
    if (call.method !== 'GET') calls.push(call);
    if (call.method === 'GET' && call.path === '/api/skills') {
      return { dir: '/data/skills', skills: [], ignored: [] };
    }
    if (call.method === 'GET' && call.path === '/api/skill-sources') {
      return { sources };
    }
    if (call.method === 'POST' && call.path === '/api/skill-sources') {
      const body = call.body as Record<string, unknown>;
      const created = makeSource({
        id: 'src-new',
        name: String(body.name ?? ''),
        remote_url: String(body.remote_url ?? ''),
        branch: String(body.branch ?? 'main'),
        subpath: String(body.subpath ?? 'skills'),
        published_commit: 'abcdef1234567',
        synced_slugs: ['modern-web-guidance'],
      });
      sources = [...sources, created];
      return {
        source: created,
        sync: { source: created, changed: true, commit: created.published_commit, synced_slugs: created.synced_slugs, skipped: [] },
      };
    }
    if (call.method === 'POST' && call.path === '/api/skill-sources/sync-all') {
      return {
        results: sources.map((s) => ({ source: s, changed: true, commit: s.published_commit, synced_slugs: s.synced_slugs, skipped: [] })),
        sources,
      };
    }
    if (call.method === 'POST' && /^\/api\/skill-sources\/[^/]+\/sync$/.test(call.path)) {
      const id = call.path.split('/')[3]!;
      const target = sources.find((s) => s.id === id)!;
      target.published_commit = '9999999abcdef';
      return { source: target, changed: true, commit: target.published_commit, synced_slugs: target.synced_slugs, skipped: [] };
    }
    if (call.method === 'PUT' && call.path === '/api/skill-sources/src-new') {
      const source = sources.find(s => s.id === 'src-new')!;
      source.name = (call.body as {name: string}).name;
      return {source};
    }
    if (call.method === 'DELETE' && /^\/api\/skill-sources\/[^/]+$/.test(call.path)) {
      const id = call.path.split('/')[3]!;
      sources = sources.filter((s) => s.id !== id);
      return { deleted: true };
    }
    return undefined;
  };
  return { handler, calls };
}

test('SkillSourcesPanel creates, syncs, shows skipped/error metadata, and confirms delete', async () => {
  const { handler, calls } = makeSkillsHandler([]);
  const { user } = open('#/skills?tab=sources', handler);

  const section = await screen.findByRole('region', { name: 'Git 技能源列表' });
  expect(await within(section).findByText('尚未配置 Git 技能源')).toBeInTheDocument();

  // Add a new skill source via Sheet
  await user.click(within(section).getByRole('button', { name: '添加技能源' }));
  const dialog = await screen.findByRole('dialog');
  await user.type(within(dialog).getByLabelText('名称'), 'modern-web');
  await user.type(within(dialog).getByLabelText('Git 仓库地址'), 'https://github.com/GoogleChrome/modern-web-guidance.git');
  await user.click(within(dialog).getByRole('button', { name: '保存并同步' }));

  await waitFor(() => {
    expect(within(section).getByText('modern-web')).toBeInTheDocument();
  });
  expect(within(section).getByText('modern-web-guidance')).toBeInTheDocument();
  expect(within(section).getByText('abcdef1')).toBeInTheDocument();

  // Trigger manual sync on the row
  await user.click(within(section).getByRole('button', { name: '立即同步' }));
  await waitFor(() => {
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/skill-sources/src-new/sync')).toBe(true);
  });

  await user.click(within(section).getByRole('button', {name:'编辑'}));
  const editor = await screen.findByRole('dialog');
  const nameField = within(editor).getByLabelText('名称');
  await user.clear(nameField);
  await user.type(nameField, 'handover');
  await user.click(within(editor).getByRole('button', {name:/保存/}));
  await within(section).findByText('handover');
  await user.click(within(section).getByRole('button', {name:'全部同步'}));
  await waitFor(() => expect(calls.some(c => c.method === 'POST' && c.path.endsWith('/sync-all'))).toBe(true));

  // Delete requires confirmation
  await user.click(within(section).getByRole('button', { name: '删除' }));
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  const confirm = await screen.findByRole('alertdialog');
  await user.click(within(confirm).getByRole('button', { name: '确认删除' }));
  await waitFor(() => {
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/skill-sources/src-new')).toBe(true);
  });
});

test('source sync errors name the source and preserve its retry action', async () => {
  const source = makeSource({sync_error: '无法快进到远端提交'});
  const { handler } = makeSkillsHandler([source]);
  open('#/skills?tab=sources', handler);
  const row = await screen.findByRole('listitem', {name: source.name});
  expect(within(row).getByRole('alert')).toHaveTextContent('无法快进到远端提交');
  expect(within(row).getByRole('button', {name:'立即同步'})).toBeEnabled();
});
