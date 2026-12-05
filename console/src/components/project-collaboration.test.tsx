// The project「上下文」tab is read-only: it must show the Wiki pages and skills that apply to
// this project, and the injection preview built from the service's own fitting functions — with
// host names instead of bare machine ids, on-demand pages searchable, native-sync and local-skill
// collisions named, and the real injected text readable.
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import { clearDisclosureMemory } from '@/components/bits';
import { IDLE_STATE, open, type Handler } from '@/test/harness';

const route = '#/projects/p1/collaboration';
const endpoint = '/api/projects/p1/collaboration';
const commit = '0123456789abcdef0123456789abcdef01234567';

const access = {
  wiki_vaults: [{
    id: 'v1', name: '工程手册', is_default: true, access_source: 'grant', effective_commit: commit,
    effective_path_prefixes: ['global/', 'projects/p1/'], all_shared_paths: false,
    grant: { can_propose: false, read_all_rooms: false }, own_room_writable: true,
    write_policy: 'propose', write_rules: [{ prefix: 'projects/p1/', policy: 'auto_commit' }],
    page_count: 3,
    resident: [{ page_id: 'guide', path: 'global/guide.md', title: '维护约定', summary: '值班交接', cite: 'wiki:v1/guide@01234567', loading: 'resident', status: 'active', review_after: null, bytes: 1900, machines: null }],
    on_demand_pages: [
      { page_id: 'deploy', path: 'global/deploy.md', title: '发布流程', summary: '灰度到全量', cite: 'wiki:v1/deploy@01234567', loading: 'on_demand', status: 'active', review_after: null, bytes: 700, machines: null },
      { page_id: 'probe', path: 'global/probe.md', title: '探针手册', summary: '只给设备间', cite: 'wiki:v1/probe@01234567', loading: 'on_demand', status: 'active', review_after: null, bytes: 300, machines: ['lab-2'] },
    ],
    on_demand: 2, sync_error: false, push_error: true,
  }],
  lead_wiki_prefixes: [{
    id: 'ops', name: '运维分管', state: 'active', wiki_prefixes: ['global/ops/', 'wiki:v1/handover@01234567'],
    pages: [
      { prefix: 'global/ops/', path: 'global/ops/', page_id: null, title: null, cite: null },
      { prefix: 'wiki:v1/handover@01234567', path: 'global/handover.md', page_id: 'handover', title: '交接规范', cite: 'wiki:v1/handover@01234567' },
    ],
  }],
  machines: [{ id: 'lab-1', host: '研发机' }, { id: 'lab-2', host: '设备间' }],
  skills: [
    {
      id: 'dir-check', slug: 'check', name: '巡检', description: '检查读数', loading: 'resident', enabled: true,
      source: 'directory', scope: 'project', machine_ids: ['lab-1'], bytes: 1234, rel_path: 'skills/check/SKILL.md',
      native_sync: [
        { machine_id: 'lab-1', host: '研发机', state: 'synced', reason: null },
        { machine_id: 'lab-2', host: '设备间', state: 'skipped', reason: '本机已有同名目录' },
      ],
    },
    {
      id: 'dir-deploy', slug: 'deploy', name: '部署', description: '发布到机器', loading: 'on_demand', enabled: false,
      source: 'managed', scope: 'global', machine_ids: null, bytes: 2048, rel_path: 'skills/deploy/SKILL.md',
      native_sync: [{ machine_id: 'lab-2', host: '设备间', state: 'unknown', reason: null }],
    },
  ],
  local_skills: [
    {
      machine_id: 'lab-2', host: '设备间', connected: false, skills: [
        { slug: 'check', name: '本机巡检', description: '读取设备状态', conflicts_managed: true },
        { slug: 'probe', name: '节点探针', description: '自建探针', conflicts_managed: false },
      ],
    },
    { machine_id: 'lab-3', host: '空节点', connected: true, skills: [] },
  ],
};

const routerPreview = {
  role: 'router', project_id: 'p1', lead_id: null, machine_id: null, named_skills: [],
  limit_bytes: 8192, limit_label: 'router.materialKb',
  blocks: [{ id: 'wiki_resident', label: '常驻 Wiki 正文', bytes: 4096, tokens: 1366 }],
  total: { bytes: 4096, tokens: 1366, over_limit: false },
  diagnostics: [{
    brief_bytes: 4096, brief_limit_bytes: 8192, snapshot_bytes: 0, snapshot_limit_bytes: 0,
    entries: [
      { id: 'guide', kind: 'page', title: '维护约定', loading: 'resident', effective_mode: 'resident', raw_bytes: 4096, fitted_bytes: 4096 },
      { id: 'dir-deploy', kind: 'skill', title: '部署', loading: 'on_demand', effective_mode: 'catalog', raw_bytes: 2048, fitted_bytes: 80, reason: '超出预算' },
    ],
  }],
  native_sync: [], missing_skills: ['dir-gone'], text: '常驻 Wiki：维护约定正文', warning: '预算紧张',
};

const workerPreview = {
  role: 'worker', project_id: 'p1', lead_id: null, machine_id: 'lab-1', named_skills: ['dir-deploy'],
  limit_bytes: 16384, limit_label: 'wiki.briefLimitKb',
  blocks: [{ id: 'skills', label: '技能说明', bytes: 9000, tokens: 3000 }],
  total: { bytes: 9000, tokens: 3000, over_limit: true },
  diagnostics: [{
    brief_bytes: 9000, brief_limit_bytes: 16384, snapshot_bytes: 0, snapshot_limit_bytes: 0,
    entries: [{ id: 'dir-deploy', kind: 'skill', title: '部署', loading: 'on_demand', effective_mode: 'clipped', raw_bytes: 2048, fitted_bytes: 512, reason: '单条上限' }],
  }],
  native_sync: [{ machine_id: 'lab-1', host: '研发机', state: 'skipped', reason: '本机已有同名目录' }],
  missing_skills: [], text: '技能说明正文',
};

const skillsCatalog = {
  dir: '/data/skills',
  ignored: [],
  registry: {},
  skills: [{
    slug: 'check', id: 'dir-check', name: '巡检', description: '检查读数', body: '# 巡检\n\n逐项检查读数。',
    bytes: 1234, sha256: 'sha', rel_path: 'skills/check/SKILL.md', binding: {},
  }],
};

const handler: Handler = ({ path }) => {
  if (path === endpoint) return access;
  if (path === '/api/projects/p1/context-preview?role=router') return routerPreview;
  if (path === '/api/projects/p1/context-preview?role=lead&lead_id=ops') return { ...routerPreview, role: 'lead', lead_id: 'ops' };
  if (path === '/api/projects/p1/context-preview?role=worker&machine_id=lab-1') return { ...workerPreview, named_skills: [] };
  if (path === '/api/projects/p1/context-preview?role=worker&machine_id=lab-1&named_skills=dir-deploy') return workerPreview;
  if (path === '/api/skills') return skillsCatalog;
  return undefined;
};

beforeEach(() => {
  clearDisclosureMemory();
});

test('the context tab shows the effective Wiki with readable tags and a searchable on-demand catalogue', async () => {
  const { user } = open(route, handler);
  expect(await screen.findByRole('link', { name: '上下文' })).toHaveAttribute('href', route);
  const wiki = within(await screen.findByRole('region', { name: '有效 Wiki' }));
  expect(screen.getByRole('heading', { name: '有效 Wiki' })).toBeVisible();
  expect(wiki.getByRole('link', { name: '前往知识库管理' })).toHaveAttribute('href', '#/wiki');
  expect(wiki.getByText('工程手册')).toBeVisible();
  expect(wiki.getByText('可见 3 页 · 常驻 1 · 按需 2')).toBeVisible();
  expect(wiki.getAllByText('推送失败').length).toBeGreaterThan(0);

  // The summary counts bases and pages apart, each with the label of what it counts.
  const band = wiki.getByText('知识库').closest('[data-slot="stat"]')!;
  expect(band).toHaveTextContent('1');
  expect(wiki.getByText('页面').closest('[data-slot="stat"]')).toHaveTextContent('3');

  // Resident pages are open by default, at the frozen commit, and the card keeps the full path
  // on hover rather than printing it.
  const resident = wiki.getByRole('link', { name: '维护约定' });
  expect(resident).toHaveAttribute('href', '#/wiki?vault=v1&page=guide&commit=' + commit);
  expect(resident).toHaveAttribute('title', 'global/guide.md');
  expect(wiki.getByText('guide.md')).toBeVisible();
  expect(wiki.getByText('值班交接')).toBeVisible();
  // A page outside any project room is tagged as shared, not with the path that says so.
  expect(within(resident.closest('[data-slot="wiki-page-card"]') as HTMLElement).getByText('共享')).toBeVisible();

  // A lead's resolved prefix is a titled link; a directory prefix keeps the raw string.
  expect(wiki.getByRole('link', { name: '交接规范' })).toHaveAttribute('href', '#/wiki?vault=v1&page=handover&commit=01234567');
  expect(wiki.getByText('global/ops/')).toBeVisible();

  // The full on-demand list is here, each row at its frozen commit, and searchable.
  expect(wiki.getByRole('link', { name: '发布流程' })).toHaveAttribute('href', '#/wiki?vault=v1&page=deploy&commit=' + commit);
  expect(wiki.getByRole('link', { name: '探针手册' })).toHaveAttribute('href', '#/wiki?vault=v1&page=probe&commit=' + commit);
  await user.type(wiki.getByRole('searchbox', { name: '筛选按需页面' }), '探针');
  expect(wiki.queryByRole('link', { name: '发布流程' })).toBeNull();
  expect(wiki.getByRole('link', { name: '探针手册' })).toBeVisible();

  // This vault reported a push failure, so its authorization block is already open: the failure
  // is visible without the owner opening anything.
  const auth = wiki.getByText('授权与写策略').closest('details')!;
  expect(auth).toHaveAttribute('open');
  expect(wiki.getByText('直接提交')).toBeVisible();
  expect(wiki.getByText(commit)).toBeVisible();
  const ownRoom = wiki.getByText('本项目专属空间');
  expect(ownRoom).toHaveAttribute('title', 'projects/p1/');
  expect(wiki.getByText('global/')).toBeVisible();

  // A machine-bound page says so in the drawer, where its detail lives.
  await user.click(wiki.getByRole('button', { name: '预览「探针手册」的正文' }));
  expect(within(await screen.findByRole('dialog')).getByText('指定机器')).toBeVisible();
  expect(within(screen.getByRole('dialog')).getByText('设备间')).toBeVisible();
});

test('the skills section names hosts, native sync, and a local collision, and previews a SKILL.md', async () => {
  const { user } = open(route, handler);
  const skills = within(await screen.findByRole('region', { name: '生效技能' }));
  expect(screen.getByRole('heading', { name: '生效技能' })).toBeVisible();
  expect(skills.getByRole('link', { name: '前往技能页管理' })).toHaveAttribute('href', '#/skills');

  // Managed/directory skills: source, scope, bytes and host names — never a bare machine id.
  expect(skills.getByText('巡检')).toBeVisible();
  expect(skills.getByText('常驻')).toBeVisible();
  expect(skills.getByText('主机目录')).toBeVisible();
  expect(skills.getByText('按项目授权')).toBeVisible();
  expect(skills.getByText('1234 字节')).toBeVisible();
  expect(skills.getByText('适用机器：研发机')).toBeVisible();
  expect(skills.getByText('已停用')).toBeVisible();
  expect(skills.getByText('托管来源')).toBeVisible();
  expect(skills.getByText('全部授权机器')).toBeVisible();

  // Native sync per machine: synced, same-name conflict (with its reason), not reported.
  expect(skills.getByText('原生已同步')).toBeVisible();
  const conflict = skills.getByText('同名冲突').closest('[data-slot="badge"]')!;
  expect(conflict).toHaveAttribute('title', '本机已有同名目录');
  expect(skills.getByText('未上报')).toBeVisible();
  expect(skills.queryByText('lab-1')).toBeNull();
  expect(skills.queryByText('lab-2')).toBeNull();

  // The section copy says the machines' own directories are not injected by Tycho.
  const local = within(skills.getByText('授权机器本地技能').parentElement!);
  expect(local.getByText('这些由机器执行器从原生技能目录加载，Tycho 不自动注入 brief 或快照。')).toBeVisible();
  await user.click(local.getByText('设备间'));
  expect(local.getByText('与生效技能同名：本地目录优先')).toBeVisible();
  expect(local.getByText('本机巡检')).toBeVisible();
  expect(local.getByText('节点探针')).toBeVisible();
  expect(local.getByText('空节点').closest('details')).toBeNull();
  expect(local.getByText('0 项技能')).toBeVisible();

  // A filter narrows the list without hiding rows behind a page of results.
  await user.type(skills.getByRole('searchbox', { name: '筛选技能' }), '巡检');
  expect(skills.queryByText('部署')).toBeNull();
  await user.clear(skills.getByRole('searchbox', { name: '筛选技能' }));

  // Clicking a skill reads the host catalogue's one copy of its SKILL.md.
  await user.click(skills.getByText('巡检'));
  expect(await skills.findByText('skills/check/SKILL.md')).toBeVisible();
  expect(await skills.findByText(/逐项检查读数/)).toBeVisible();
});

test('the injection preview shows the budget, per-entry fates, missing skills and the real text', async () => {
  const { user } = open(route, handler);
  const preview = within(await screen.findByRole('region', { name: '实际注入预览' }));

  expect(await preview.findByText('总控材料预算')).toBeVisible();
  expect(preview.getByText('已用 4096 / 8192 字节')).toBeVisible();
  expect(preview.getByText('约 1366 tokens')).toBeVisible();
  expect(preview.getByText('预算紧张')).toBeVisible();
  expect(preview.getByText('常驻 Wiki 正文')).toBeVisible();

  // Every entry says where it went, and why, without recomputing the service's own numbers.
  const row = preview.getByText('维护约定').closest('tr')!;
  expect(within(row).getByText('页面')).toBeVisible();
  expect(within(row).getByText('常驻正文')).toBeVisible();
  expect(within(row).getByText('4096 → 4096')).toBeVisible();
  const droppedRow = preview.getByText('部署').closest('tr')!;
  expect(within(droppedRow).getByText('仅目录行')).toBeVisible();
  expect(within(droppedRow).getByText('2048 → 80')).toBeVisible();
  expect(within(droppedRow).getByText('超出预算')).toBeVisible();

  expect(preview.getByText('点名了但不在范围')).toBeVisible();
  expect(preview.getByText('dir-gone')).toBeVisible();
  expect(preview.getByText('常驻 Wiki：维护约定正文')).toBeVisible();
  expect(preview.getByRole('button', { name: /复制正文/ })).toBeVisible();

  // A lead preview asks for the chosen lead.
  await user.selectOptions(preview.getByLabelText('预览角色'), 'lead');
  expect(await preview.findByLabelText('分管负责人')).toBeVisible();
  expect((preview.getByLabelText('分管负责人') as HTMLSelectElement).value).toBe('ops');
});

test('a worker preview names the machine and the on-demand skills, and reports native sync and an overrun', async () => {
  const { user, reads } = open(route, handler);
  const preview = within(await screen.findByRole('region', { name: '实际注入预览' }));

  await user.selectOptions(preview.getByLabelText('预览角色'), 'worker');
  expect((preview.getByLabelText('目标机器') as HTMLSelectElement).value).toBe('lab-1');
  await user.click(preview.getByRole('checkbox', { name: /部署/ }));
  expect(preview.getByRole('checkbox', { name: /部署/ })).toBeChecked();
  await waitFor(() => {
    expect(reads).toContain('/api/projects/p1/context-preview?role=worker&machine_id=lab-1&named_skills=dir-deploy');
  });

  expect(await preview.findByText('整轮 brief 预算')).toBeVisible();
  expect(preview.getByText('已超出预算，超出的部分会被压缩、截断或丢弃。')).toBeVisible();
  expect(preview.getByText('目标机器的原生同步')).toBeVisible();
  expect(preview.getByRole('progressbar', { name: '材料预算' })).toBeVisible();
  expect(preview.getByText('技能说明正文')).toBeVisible();
});

test('English navigation and empty groups explain the absence of each project resource', async () => {
  open(route, ({ path }) => {
    if (path === endpoint) return { wiki_vaults: [], lead_wiki_prefixes: [], machines: [], skills: [], local_skills: [] };
    if (path === '/api/projects/p1/context-preview?role=router') return routerPreview;
    if (path === '/api/state') return { ...IDLE_STATE, locale: 'en' };
    return undefined;
  });
  expect(await screen.findByRole('link', { name: 'Context' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('region', { name: 'Effective Wiki' })).toBeVisible();
  expect(screen.getByRole('region', { name: 'Effective skills' })).toBeVisible();
  expect(screen.getByRole('region', { name: 'Injection preview' })).toBeVisible();
  expect(await screen.findByText('This project has no authorized Wiki vaults.')).toBeVisible();
  expect(screen.getByText('No managed or directory skills apply to this project.')).toBeVisible();
  expect(screen.getByText('No authorized machines have reported local skills.')).toBeVisible();
});
