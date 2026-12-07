// Guards the knowledge base reader's address: a message badge names the vault, the page and the
// commit it reads it at, so opening `#/wiki?vault=…&page=…&commit=…` — and refreshing on it — has
// to land on that vault, that page, and that version of it rather than on the first of each and
// whatever the index holds now.
// Also guards against flattening project rooms and exposing stored IDs and role codes as labels.
// Also guards the reader's two-count rule: a deprecated page is not part of the working tree (its
// folder count, the docs tab count and the archive section must agree on what is shown), it never
// wears the 常驻 badge even when its frontmatter says `loading: resident`, and a `[[wikilink]]` is
// a link to a title — an alias when written, grey text when the target is not loaded, a real link
// with a deprecation note when the target is deprecated, and never touched inside code.
// Also guards the change log: it lists what actually landed (time, actor, where it came from, the
// pages it touched, a revert per entry) straight from `GET /api/wiki/vaults/:id/commits`, pages it
// by cursor instead of loading a vault's whole history, and shows a project room by its name rather
// than by its 26-character id.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { WikiCommit, WikiGrant } from '@shared/wiki.ts';
import { WikiWorkspace } from '@/components/wiki-workspace';
import { I18nProvider, type Locale } from '@/lib/i18n';
import { serve, type Handler } from '@/test/harness';
import type { WikiPageDetail, WikiVaultSummary } from '@/lib/types';

const vault = (id: string, name: string): WikiVaultSummary => ({
  id, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', name, description: '',
  repo_path: `/w/${id}`, remote_url: null, branch: 'main', default_access: 'granted_only',
  default_path_prefixes: [], published_commit: null, last_synced_at: null, sync_error: null,
  last_pushed_commit: null, push_error: null, last_patrol_at: null, last_patrol_issues: 0,
  last_patrol_summary: null, is_default: false,
  page_count: 2, grants: [],
});

const page = (vaultId: string, pageId: string, title: string, path: string, over: Partial<WikiPageDetail> = {}): WikiPageDetail => ({
  vault_id: vaultId, page_id: pageId, path, title, summary: '', body: `# ${title}\n\n正文`, owner: 'owner',
  scope: 'team', status: 'active', review_after: null, superseded_by: null, search_phrases: [], sources: [],
  links: [], locked_sections: [], content_sha256: 'sha', commit_sha: 'abcdef1234567890', mutation_version: 1,
  dirty: false, updated_at: '2026-11-05T00:00:00Z', loading: 'on_demand', backlinks: [], vault_name: '工程 Wiki',
  ...over,
});

const WIKI: Handler = (call) => {
  if (call.path === '/api/wiki') {
    return { vaults: [vault('v1', '一号库'), vault('v2', '二号库')], projects: [] };
  }
  if (call.path === '/api/wiki/vaults/v1/pages') {
    return { pages: [page('v1', 'p1', 'First page', 'a/first.md')] };
  }
  if (call.path === '/api/wiki/vaults/v2/pages') {
    return { pages: [page('v2', 'w1', 'Another page', 'b/another.md'), page('v2', 'p2', 'Second page', 'b/second.md')] };
  }
  if (call.path === '/api/wiki/vaults/v2/page?page_id=p2') {
    return page('v2', 'p2', 'Second page', 'b/second.md');
  }
  if (call.path === '/api/wiki/vaults/v2/page?page_id=w1') {
    return page('v2', 'w1', 'Another page', 'b/another.md');
  }
  if (call.path === '/api/wiki/vaults/v2/page?page_id=removed&commit=9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c') {
    return page('v2', 'removed', 'Historical page', 'b/removed.md');
  }
  if (call.path === '/api/wiki/vaults/v1/page?page_id=p1') {
    return page('v1', 'p1', 'First page', 'a/first.md');
  }
  return undefined;
};

function mount(props: { vaultId?: string | null; pageId?: string | null; commit?: string | null }, handler = WIKI, locale: Locale = 'zh-CN') {
  const service = serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale={locale}><WikiWorkspace {...props} /></I18nProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return service;
}

const payments = '01M904T7BPJ8KRH4XM45RMCC8R';
const platform = '01M904T7BPJ8KRH4XM45RMCC8S';
const missing = '01M904T7BPJ8KRH4XM45RMCC8T';

const pages = [
  { ...page('v1', 'retry', '回调重试', `projects/${payments}/retry.md`), scope: payments, owner: 'router' },
  { ...page('v1', 'limits', '接口配额', `projects/${payments}/notes/limits.md`), scope: `${payments}, ${platform}, shared, TY-cluster`, owner: 'owner' },
  { ...page('v1', 'deploy', '发布步骤', `projects/${platform}/deploy.md`), scope: 'global', owner: 'system' },
  { ...page('v1', 'old', '历史手册', `projects/${missing}/old.md`), scope: missing, owner: 'migration' },
  { ...page('v1', 'overview', '值班总览', 'projects/overview.md'), scope: 'TY-cluster', owner: '平台值班组' },
];

const projectRooms: Handler = ({ path }) => {
  if (path === '/api/wiki') {
    return {
      vaults: [vault('v1', '工程库')],
      projects: [{ id: payments, name: '支付服务' }, { id: platform, name: '基础设施' }],
    };
  }
  if (path === '/api/wiki/vaults/v1/pages') return { pages };
  return pages.find((p) => path === `/api/wiki/vaults/v1/page?page_id=${p.page_id}`);
};

test('project paths group by room and use titles, with a short label for an unavailable project', async () => {
  const user = userEvent.setup();
  mount({ vaultId: 'v1', pageId: 'deploy' }, projectRooms);
  await screen.findByRole('heading', { name: '发布步骤' });
  const tree = screen.getByRole('navigation', { name: '已索引页面' });
  const paymentsSummary = within(tree).getByText('项目 · 支付服务');
  const paymentsRoom = paymentsSummary.closest('details')!;
  const platformRoom = within(tree).getByText('项目 · 基础设施').closest('details')!;
  const oldRoom = within(tree).getByText('项目 · 项目不可用').closest('details')!;
  expect(tree).not.toHaveTextContent(payments);
  expect(tree).not.toHaveTextContent(missing);
  expect(within(tree).getByRole('button', { name: '值班总览' })).toBeVisible();
  expect(platformRoom).toHaveAttribute('open');
  expect(paymentsRoom).not.toHaveAttribute('open');
  expect(oldRoom).not.toHaveAttribute('open');

  await user.click(paymentsSummary);
  expect(within(paymentsRoom).getByRole('button', { name: '回调重试' }))
    .toHaveAttribute('title', `projects/${payments}/retry.md`);
  await user.click(within(paymentsRoom).getByRole('button', { name: '接口配额' }));
  expect(await screen.findByRole('heading', { name: '接口配额' })).toBeVisible();
  expect(platformRoom).toHaveAttribute('open');
});

test.each([
  ['retry', '支付服务', '项目负责人'],
  ['limits', '支付服务、基础设施、全局共享、TY-cluster', '主人'],
  ['deploy', '全局共享', '系统'],
  ['old', '项目不可用', '自动迁移'],
  ['overview', 'TY-cluster', '平台值班组'],
])('Wiki detail for %s presents readable scope and owner', async (pageId, scope, owner) => {
  mount({ vaultId: 'v1', pageId }, projectRooms);
  const terms = await screen.findAllByRole('definition');
  expect(terms.map((term) => term.textContent)).toEqual(expect.arrayContaining([owner, scope]));
});

test('an address names the vault and the page, and the reader opens on them', async () => {
  const service = mount({ vaultId: 'v2', pageId: 'p2' });

  // The reader shows the page the address named, with that vault current in the switcher and
  // the page current in the tree.
  expect(await screen.findByRole('heading', { level: 3, name: 'Second page' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /二号库/ })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('button', { name: /Second page/ })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('button', { name: /Another page/ })).not.toHaveAttribute('aria-current');

  // The read is the named vault's page, and the first vault was never read at all.
  expect(service.reads).toContain('/api/wiki/vaults/v2/page?page_id=p2');
  expect(service.reads).not.toContain('/api/wiki/vaults/v1/pages');
  expect(service.reads).not.toContain('/api/wiki/vaults/v2/page?page_id=w1');
});

test('with no vault or page in the address the reader stays on the first of each', async () => {
  const service = mount({});

  expect(await screen.findByRole('heading', { level: 3, name: 'First page' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /一号库/ })).toHaveAttribute('aria-current', 'true');
  expect(service.reads).toContain('/api/wiki/vaults/v1/pages');
  expect(service.reads).not.toContain('/api/wiki/vaults/v2/pages');
});

test('an address that names a commit reads the page at that version', async () => {
  const commit = '9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c';
  const service = mount({ vaultId: 'v2', pageId: 'removed', commit });

  // The page the badge named is read at the commit it named, not at whatever the index holds now.
  expect(await screen.findByRole('heading', { level: 3, name: 'Historical page' })).toBeInTheDocument();
  expect(service.reads).toContain(`/api/wiki/vaults/v2/page?page_id=removed&commit=${commit}`);
  expect(service.reads).not.toContain('/api/wiki/vaults/v2/page?page_id=removed');
});

test.each([
  ['zh-CN', '健康巡检', '全量巡检报告（检查 5 页）', '共享页面缺少 owner、scope。请补齐维护者（owner）和适用范围（scope）中的缺项。', '3 项待处理问题', '同步索引'],
  ['en', 'Run lint', 'Full patrol report (5 pages checked)', 'Shared page is missing owner, scope. Fill in the missing frontmatter.', 'Issues needing attention: 3', 'Sync index'],
])('patrol names pages and reports the actual check scope in %s', async (locale, check, fullTitle, message, count, sync) => {
  const user = userEvent.setup();
  const issues = [
    { severity: 'error', code: 'broken_link', page_id: 'retry', path: pages[0]!.path, target: 'missing', message: 'Old broken-link text' },
    { severity: 'warn', code: 'missing_frontmatter', page_id: 'old-id', path: pages[4]!.path, missing_fields: ['owner', 'scope'], message: 'Old frontmatter text' },
    { severity: 'warn', code: 'future_check', page_id: 'deploy', path: pages[2]!.path, message: 'Unrecognized check text' },
  ];
  const service = mount({ vaultId: 'v1', pageId: 'overview' }, (call) => {
    const report = { vault_id: 'v1', checked_pages: 5, commit_sha: 'abcdef', issues };
    if (call.path === '/api/wiki/vaults/v1/lint') return { ...report, mode: 'full' };
    if (call.path === '/api/wiki/vaults/v1/sync') return {
      commit: 'abcdef', indexed: 5, added: [], updated: ['retry'], removed: [],
      lint: { ...report, checked_pages: 1, mode: 'incremental', issues: issues.slice(0, 1) },
    };
    if (call.path === '/api/wiki/patrol') return {
      patrolled_at: '2026-11-05T00:00:00Z', total_issues: 3,
      vaults: [{ ...report, commit: 'abcdef', mode: 'full' }],
    };
    if (call.path === '/api/wiki') return {
      ...(projectRooms(call) as { projects: unknown[] }),
      vaults: [{ ...vault('v1', '工程库'), last_patrol_issues: 3, last_patrol_summary: '3 项提示' }],
    };
    return projectRooms(call);
  }, locale);
  await screen.findByRole('heading', { name: '值班总览' });
  await user.click(screen.getByRole('button', { name: check }));
  const report = (await screen.findByText(fullTitle)).closest('[role="status"]')!;
  const withinReport = within(report as HTMLElement);
  expect(withinReport.getByText(message)).toBeVisible();
  expect(withinReport.getByText('Unrecognized check text')).toBeVisible();
  expect(screen.getByRole('button', { name: count })).toBeVisible();
  expect(withinReport.getByRole('button', { name: '值班总览' })).toHaveAttribute('title', 'projects/overview.md');
  await user.click(withinReport.getByRole('button', { name: '支付服务 / 回调重试' }));
  await screen.findByRole('heading', { name: '回调重试' });
  expect(service.reads).toContain('/api/wiki/vaults/v1/page?page_id=retry');
  await user.click(screen.getByRole('button', { name: sync }));
  expect(await screen.findByText(locale === 'en' ? 'Incremental patrol report (1 checked)' : '增量巡检报告（检查 1 页）')).toBeVisible();
  await user.click(screen.getByRole('button', { name: locale === 'en' ? 'Patrol all' : '全局巡检' }));
  expect(await screen.findByText(fullTitle)).toBeVisible();
  await user.click(screen.getByRole('button', { name: count }));
  expect(screen.queryByText('3 项提示')).toBeNull();
});

const grant = (over: Partial<WikiGrant>): WikiGrant => ({
  vault_id: 'v1', project_id: 'p1', created_at: '2026-11-01T00:00:00Z', pinned_commit: null,
  write_path_prefixes: [], path_prefixes: [], granted_by: 'owner', ...over,
});

test('a grant names its readable and writable scopes, and an empty directory scope cannot be saved silently', async () => {
  const user = userEvent.setup();
  // The wide read scope and a write grant on one shared directory: one line each, room-tagged.
  const wide = grant({ project_id: 'p2', path_prefixes: [], write_path_prefixes: ['env/', 'playbooks/'] });
  const service = mount({ vaultId: 'v1' }, ({ path, method, body }) => {
    if (path === '/api/wiki') {
      return {
        vaults: [{ ...vault('v1', '工程库'), grants: [wide] }],
        projects: [{ id: 'p1', name: '支付服务' }, { id: 'p2', name: '基础设施' }],
      };
    }
    if (path === '/api/wiki/vaults/v1/pages') return { pages: [] };
    if (path === '/api/wiki/vaults/v1/grants' && method === 'POST') {
      return { grant: grant({ project_id: 'p1', path_prefixes: (body as { path_prefixes?: string[] }).path_prefixes ?? [] }) };
    }
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: /访问与授权/ }));

  // The existing grant says what it may write and what it reads by default, where the owner reads it.
  const wideRow = screen.getByText('默认放开全库共享目录').closest('li')!;
  expect(within(wideRow).getByText('可写前缀')).toBeVisible();
  expect(within(wideRow).getByText('env/')).toBeVisible();
  expect(within(wideRow).getByText('该项目的默认范围覆盖本库所有共享目录。要收窄，请把它改成「按目录授权」并填写前缀。')).toBeVisible();

  // Choosing a project with no grant starts in directory mode; saving with no prefix is refused.
  await user.selectOptions(screen.getByLabelText('授权项目'), 'p1');
  expect(screen.getByRole('radio', { name: '按目录授权' })).toBeChecked();
  await user.click(screen.getByRole('button', { name: '保存授权' }));
  expect(await screen.findByText('「按目录授权」至少要填一个目录前缀；要放开全库请切换到「放开全库共享目录」。')).toBeVisible();
  expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/grants')).toHaveLength(0);

  // The write grant is a prefix list of its own, and it is what the grant route receives.
  await user.type(screen.getByLabelText('可写前缀'), 'global/, env/');
  // The whole-shared-vault choice is explicit and is what actually sends an empty prefix list.
  await user.click(screen.getByRole('radio', { name: '放开全库共享目录' }));
  expect(screen.getByText('把本库全部共享目录（包括 domains/*）放进该项目的默认范围；别的项目房间仍不进默认上下文，也要靠按需查阅才读得到。')).toBeVisible();
  expect(screen.getByText('按需查读：负责人与执行轮次点名即可查阅本库任意页面；外部入站回合（如群里 @）自动收窄回上面的默认范围。')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '保存授权' }));
  await waitFor(() => {
    expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/grants')).toHaveLength(1);
  });
  const saved = service.calls.find((call) => call.path === '/api/wiki/vaults/v1/grants')!;
  expect(saved.body).toMatchObject({
    project_id: 'p1', path_prefixes: [], write_path_prefixes: ['global/', 'env/'],
  });

  // An existing whole-vault read scope reopens in that mode: the read prefix field is gone, and the
  // whole-shared notice takes its place.
  await user.selectOptions(screen.getByLabelText('授权项目'), 'p2');
  expect(screen.getByRole('radio', { name: '放开全库共享目录' })).toBeChecked();
  expect(screen.queryByLabelText('目录前缀（可多个）')).toBeNull();
  // Its write prefixes come back with it, so editing one does not silently drop the others.
  expect(screen.getByLabelText('可写前缀')).toHaveValue('env/, playbooks/');
});

// ---------------------------------------------------------------------------------------------
// The documentation reader: which pages the tree holds, what the counts say, and what a
// `[[wikilink]]` in a body becomes.

const wikiTree = (): HTMLElement => screen.getByRole('navigation', { name: '已索引页面' });

// A vault that hands the same page list to the tree and to the reader, so a click lands on the row
// the test just read.
function pageService(pages: WikiPageDetail[]): Handler {
  return ({ path }) => {
    if (path === '/api/wiki') return { vaults: [vault('v1', '工程库')], projects: [] };
    if (path === '/api/wiki/vaults/v1/pages') return { pages };
    return pages.find((entry) => path === `/api/wiki/vaults/v1/page?page_id=${entry.page_id}`);
  };
}

const livePage = page('v1', 'live', '现行手册', 'a/live.md', { loading: 'resident' });
const archivedPage = page('v1', 'old', '旧版手册', 'a/old.md', {
  status: 'deprecated', superseded_by: 'live', loading: 'resident',
});
const droppedPage = page('v1', 'gone', '更旧手册', 'b/gone.md', { status: 'deprecated' });

test('a deprecated page leaves the tree and its counts, and the archive section reveals it', async () => {
  const user = userEvent.setup();
  const service = mount({ vaultId: 'v1' }, pageService([livePage, archivedPage, droppedPage]));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  const tree = wikiTree();

  // Not in the folders, and the folder that held only deprecated pages is gone with them.
  expect(within(tree).queryByRole('button', { name: /旧版手册/ })).toBeNull();
  expect(within(tree).queryByText('目录 · b/')).toBeNull();
  // Every count describes the rows on screen: one live page under a/, one in the docs tab.
  expect(within(tree).getByText('目录 · a/').closest('summary')).toHaveTextContent('1');
  const docsTab = (): HTMLElement => screen.getByRole('button', { name: /文档阅读/ });
  expect(within(docsTab()).getByText('1')).toBeVisible();

  // The archive carries its own count and stays closed until it is asked for.
  const archive = within(tree).getByRole('button', { name: '已废弃 / 归档 (2)' });
  expect(archive).toHaveAttribute('aria-expanded', 'false');
  await user.click(archive);
  const archivedRow = within(tree).getByRole('button', { name: /旧版手册/ });
  expect(archivedRow).toBeVisible();
  expect(within(tree).getByRole('button', { name: /更旧手册/ })).toBeVisible();
  // A page with superseded_by names its replacement readably, and is still openable.
  expect(within(archivedRow).getByText('替代页：现行手册')).toBeVisible();
  await user.click(archivedRow);
  expect(await screen.findByRole('heading', { level: 3, name: '旧版手册' })).toBeVisible();
  expect(service.reads).toContain('/api/wiki/vaults/v1/page?page_id=old');

  // 含已废弃 folds them back into their folders; nothing is hidden, so the archive goes and the
  // counts follow the rows that are shown.
  await user.click(screen.getByRole('checkbox', { name: '含已废弃' }));
  expect(within(tree).queryByRole('button', { name: '已废弃 / 归档 (2)' })).toBeNull();
  expect(within(tree).getByRole('button', { name: /更旧手册/ })).toBeVisible();
  expect(within(tree).getByText('目录 · a/').closest('summary')).toHaveTextContent('2');
  expect(within(docsTab()).getByText('3')).toBeVisible();
});

test('a deprecated page never wears the 常驻 badge, in the tree or in its header', async () => {
  const user = userEvent.setup();
  mount({ vaultId: 'v1' }, pageService([livePage, archivedPage, droppedPage]));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  const tree = wikiTree();

  // An active resident page still says so: the rule is "not for a page that is not active".
  expect(within(within(tree).getByRole('button', { name: /现行手册/ })).getByText('常驻')).toBeVisible();

  // Its frontmatter says `loading: resident`, and it is not active: no badge, only its status.
  await user.click(screen.getByRole('checkbox', { name: '含已废弃' }));
  const deprecatedRow = within(tree).getByRole('button', { name: /旧版手册/ });
  expect(within(deprecatedRow).getByText('已废弃')).toBeVisible();
  expect(within(deprecatedRow).queryByText('常驻')).toBeNull();

  await user.click(deprecatedRow);
  const header = (await screen.findByRole('heading', { level: 3, name: '旧版手册' })).closest('header')!;
  expect(within(header).getByText('已废弃')).toBeVisible();
  expect(within(header).queryByText('常驻')).toBeNull();
});

const linkBody = [
  '见 [[retry]]、[[a/limits|配额]]、[[nope]] 和 [[old]]。',
  '',
  '```text',
  '[[retry]]',
  '```',
  '',
  '行内 `[[retry]]` 不是链接。',
].join('\n');

const linkPages = [
  page('v1', 'home', '首页', 'index.md', { body: linkBody }),
  page('v1', 'retry', '回调重试', 'retry.md'),
  page('v1', 'limits', '接口配额', 'a/limits.md'),
  page('v1', 'old', '历史手册', 'old.md', { status: 'deprecated', superseded_by: 'retry' }),
];

test('wikilinks resolve to titles and aliases, and keep their brackets inside code', async () => {
  mount({ vaultId: 'v1' }, pageService(linkPages));
  await screen.findByRole('heading', { level: 3, name: '首页' });

  expect(screen.getByRole('link', { name: '回调重试' })).toHaveAttribute('href', '/wiki?vault=v1&page=retry');
  expect(screen.getByRole('link', { name: '配额' })).toHaveAttribute('href', '/wiki?vault=v1&page=limits');
  // A target the vault has not loaded keeps the words it was typed as, and is not a link.
  expect(screen.queryByRole('link', { name: 'nope' })).toBeNull();
  expect(document.querySelector('[data-wiki-link="nope"]')).toHaveTextContent('nope');
  // A deprecated target still opens, and says so with what replaced it.
  const deprecatedLink = screen.getByRole('link', { name: '历史手册' });
  expect(deprecatedLink).toHaveAttribute('href', '/wiki?vault=v1&page=old');
  expect(deprecatedLink).toHaveAttribute('title', '该页已废弃；替代页：回调重试');
  // Only body text became a link: the fence and the inline code span keep their brackets.
  expect(document.querySelectorAll('[data-wiki-link="retry"]')).toHaveLength(1);
  expect(screen.getAllByText('[[retry]]').filter((node) => node.tagName === 'CODE')).toHaveLength(2);
});

// ---------------------------------------------------------------------------------------------
// The change log: what landed, in what order, and the one action that takes a commit back.

const commit = (over: Partial<WikiCommit>): WikiCommit => ({
  vault_id: 'v1', commit_sha: 'abcdef1234567890abcdef1234567890abcdef12', parent_sha: null,
  at: '2026-11-06T02:00:00Z', actor_ref: 'router', origin: 'tool', operation_key: null,
  reverts_sha: null, summary: '直写：回调重试', paths: ['retry.md'], ...over,
});

const newest = commit({
  commit_sha: 'aaaaaaa1111111111111111111111111111111aa', summary: '直写：接口约定', actor_ref: 'router',
  origin: 'tool', at: '2026-11-06T03:00:00Z', paths: [`projects/${payments}/retry.md`, 'global/deploy.md'],
});
const older = commit({
  commit_sha: 'bbbbbbb2222222222222222222222222222222bb', summary: '手工修订：发布流程', actor_ref: 'owner',
  origin: 'console', at: '2026-11-05T03:00:00Z', paths: ['global/deploy.md'],
});
const oldest = commit({
  commit_sha: 'ccccccc3333333333333333333333333333333cc', summary: '回退：一次误提交', actor_ref: 'owner',
  origin: 'cli', at: '2026-11-04T03:00:00Z', reverts_sha: 'ddddddd4444444444444444444444444444444dd',
  paths: ['global/deploy.md'],
});

// The change log's pages, keyed by the query the console actually sends: the vault, the path filter
// it narrowed to, and the cursor of the page before it.
function commitService(pagesOf: (query: URLSearchParams) => unknown): Handler {
  return (call) => {
    if (call.path === '/api/wiki') {
      return {
        vaults: [vault('v1', '工程库')],
        projects: [{ id: payments, name: '支付服务' }],
      };
    }
    if (call.path === '/api/wiki/vaults/v1/pages') return { pages: [livePage] };
    if (call.path === '/api/wiki/vaults/v1/page?page_id=live') return livePage;
    if (call.path.startsWith('/api/wiki/vaults/v1/commits?')) {
      return pagesOf(new URLSearchParams(call.path.slice(call.path.indexOf('?') + 1)));
    }
    if (call.path === '/api/wiki/vaults/v1/revert' && call.method === 'POST') {
      return { commit: 'eeeeeee5555555555555555555555555555555ee', parent_sha: newest.commit_sha, pushed: false };
    }
    return undefined;
  };
}

test('the change log names what landed and pages by cursor, never by a project room id', async () => {
  const user = userEvent.setup();
  const service = mount({ vaultId: 'v1' }, commitService((query) => {
    if (query.get('limit') !== '25') throw new Error(`unexpected page size: ${query.get('limit')}`);
    return query.get('cursor') === null
      ? { commits: [newest, older], next_cursor: 'cursor-1' }
      : { commits: [oldest], next_cursor: null };
  }));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: '变更记录' }));

  const feed = await screen.findByRole('region', { name: '变更记录（直写审计）' });
  const rows = within(feed).getAllByRole('listitem');
  expect(rows).toHaveLength(2);
  // One row per commit: what it says, who made it and where from, and the pages it touched.
  expect(within(rows[0]!).getByText('直写：接口约定')).toBeVisible();
  expect(within(rows[0]!).getByText('router')).toBeVisible();
  expect(within(rows[0]!).getByText('tool')).toBeVisible();
  expect(within(rows[0]!).getByText('aaaaaaa1')).toBeVisible();
  expect(within(rows[1]!).getByText('手工修订：发布流程')).toBeVisible();

  // A room is named, not printed: the chip says the project's name and keeps the raw path on hover.
  const roomChip = within(rows[0]!).getByRole('button', { name: '支付服务 / retry.md' });
  expect(roomChip).toHaveAttribute('title', `projects/${payments}/retry.md`);
  expect(within(feed).queryByText(payments)).toBeNull();

  // The next page is one request away, and the page after it says there is none.
  await user.click(within(feed).getByRole('button', { name: '加载更早的提交' }));
  expect(await within(feed).findByText('回退：一次误提交')).toBeVisible();
  expect(within(feed).getByText('回退 ddddddd4')).toBeVisible();
  expect(screen.queryByRole('button', { name: '加载更早的提交' })).toBeNull();
  expect(service.reads).toContain('/api/wiki/vaults/v1/commits?limit=25&cursor=cursor-1');
});

test('a path chip narrows the change log to that page, and clearing it asks for everything again', async () => {
  const user = userEvent.setup();
  const asked: string[] = [];
  mount({ vaultId: 'v1' }, commitService((query) => {
    asked.push(query.get('path') ?? '');
    return query.get('path') === null
      ? { commits: [newest, older], next_cursor: null }
      : { commits: [newest], next_cursor: null };
  }));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: '变更记录' }));
  const feed = await screen.findByRole('region', { name: '变更记录（直写审计）' });

  await user.click(within(feed).getByRole('button', { name: '支付服务 / retry.md' }));
  // Only the commit that touched the page stays, and the filter says so with the way out.
  await waitFor(() => expect(within(feed).queryByText('手工修订：发布流程')).toBeNull());
  expect(within(feed).getByText('直写：接口约定')).toBeVisible();
  // The filter bar names the page the feed was narrowed to; the row's own chip names it too.
  const filterBar = within(feed).getByRole('button', { name: '清空' }).parentElement!;
  expect(within(filterBar).getByText('支付服务 / retry.md')).toBeVisible();
  expect(asked).toContain(`projects/${payments}/retry.md`);

  await user.click(within(filterBar).getByRole('button', { name: '清空' }));
  expect(await within(feed).findByText('手工修订：发布流程')).toBeVisible();
  await waitFor(() => expect(asked.at(-1)).toBe(''));
});

test('a revert names the commit it takes back, asks first, and sends exactly that commit', async () => {
  const user = userEvent.setup();
  const service = mount({ vaultId: 'v1' }, commitService(() => ({ commits: [newest], next_cursor: null })));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: '变更记录' }));

  const feed = await screen.findByRole('region', { name: '变更记录（直写审计）' });
  await user.click(within(feed).getAllByRole('button', { name: '回退' })[0]!);

  // The confirmation says which commit and which change, before anything is sent.
  const confirm = await screen.findByRole('alertdialog');
  expect(within(confirm).getByText('回退《直写：接口约定》的提交 aaaaaaa1？')).toBeVisible();
  expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/revert')).toHaveLength(0);
  await user.click(within(confirm).getByRole('button', { name: '回退' }));

  await waitFor(() => {
    expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/revert')).toHaveLength(1);
  });
  const sent = service.calls.find((call) => call.path === '/api/wiki/vaults/v1/revert')!;
  expect(sent.body).toEqual({ commit: newest.commit_sha });
  expect(await screen.findByText('已回退提交 aaaaaaa1。')).toBeVisible();
});

