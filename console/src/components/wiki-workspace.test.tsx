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
// Also guards the proposals view: it opens on what still waits, decided proposals are reachable
// only under 历史记录, and 全部通过 is one request for exactly the ids on screen whose outcome
// (a stale page and its reason) stays visible and refreshes both lists.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { WikiGrant, WikiProposal } from '@shared/wiki.ts';
import { WikiWorkspace } from '@/components/wiki-workspace';
import { I18nProvider, type Locale } from '@/lib/i18n';
import { serve, type Handler } from '@/test/harness';
import type { WikiPageDetail, WikiVaultSummary } from '@/lib/types';

const vault = (id: string, name: string): WikiVaultSummary => ({
  id, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', name, description: '',
  repo_path: `/w/${id}`, remote_url: null, branch: 'main', auto_push: false, default_access: 'granted_only',
  default_path_prefixes: [], published_commit: null, last_synced_at: null, sync_error: null,
  last_pushed_commit: null, push_error: null, last_patrol_at: null, last_patrol_issues: 0,
  last_patrol_summary: null, is_default: false, defaultWritePolicy: 'propose', writeRules: [],
  page_count: 2, pending_proposals: 0, grants: [],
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
    return { vaults: [vault('v1', '一号库'), vault('v2', '二号库')], proposals: [], projects: [] };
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
      vaults: [vault('v1', '工程库')], proposals: [],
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
  can_propose: false, path_prefixes: [], read_all_rooms: false, granted_by: 'owner', ...over,
});

test('a grant that reads the whole shared vault is named, and an empty directory scope cannot be saved silently', async () => {
  const user = userEvent.setup();
  const wide = grant({ project_id: 'p2', path_prefixes: [], read_all_rooms: true });
  const service = mount({ vaultId: 'v1' }, ({ path, method, body }) => {
    if (path === '/api/wiki') {
      return {
        vaults: [{ ...vault('v1', '工程库'), grants: [wide] }],
        proposals: [],
        projects: [{ id: 'p1', name: '支付服务' }, { id: 'p2', name: '基础设施' }],
      };
    }
    if (path === '/api/wiki/vaults/v1/pages') return { pages: [] };
    if (path === '/api/wiki/vaults/v1/grants' && method === 'POST') {
      return { grant: grant({ project_id: 'p1', read_all_rooms: Boolean((body as { read_all_rooms?: boolean }).read_all_rooms) }) };
    }
    return undefined;
  });
  await user.click(await screen.findByRole('button', { name: /访问与授权/ }));

  // The existing wide grant says so where the owner reads it, with the way to narrow it.
  const wideRow = screen.getByText('当前放开全库共享目录').closest('li')!;
  expect(within(wideRow).getByText('该授权可读本库所有共享目录。要收窄，请把它改成「按目录授权」并填写前缀。')).toBeVisible();
  expect(within(wideRow).getByText('可跨项目房间')).toBeVisible();

  // Choosing a project with no grant starts in directory mode; saving with no prefix is refused.
  await user.selectOptions(screen.getByLabelText('授权项目'), 'p1');
  expect(screen.getByRole('radio', { name: '按目录授权' })).toBeChecked();
  await user.click(screen.getByRole('button', { name: '保存授权' }));
  expect(await screen.findByText('「按目录授权」至少要填一个目录前缀；要放开全库请切换到「放开全库共享目录」。')).toBeVisible();
  expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/grants')).toHaveLength(0);

  // The whole-shared-vault choice is explicit and is what actually sends an empty prefix list.
  await user.click(screen.getByRole('radio', { name: '放开全库共享目录' }));
  expect(screen.getByText('会放开本库全部共享目录（包括 domains/*），但读不到其他项目的房间。')).toBeVisible();
  await user.click(screen.getByRole('checkbox', { name: /允许读取任何项目的房间/ }));
  await user.click(screen.getByRole('button', { name: '保存授权' }));
  await waitFor(() => {
    expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/grants')).toHaveLength(1);
  });
  const saved = service.calls.find((call) => call.path === '/api/wiki/vaults/v1/grants')!;
  expect(saved.body).toMatchObject({ project_id: 'p1', can_propose: false, read_all_rooms: true, path_prefixes: [] });

  // An existing whole-vault grant reopens in that mode: the prefix field is gone, not blank.
  await user.selectOptions(screen.getByLabelText('授权项目'), 'p2');
  expect(screen.getByRole('radio', { name: '放开全库共享目录' })).toBeChecked();
  expect(screen.queryByLabelText('目录前缀（可多个）')).toBeNull();
});

// ---------------------------------------------------------------------------------------------
// The documentation reader: which pages the tree holds, what the counts say, and what a
// `[[wikilink]]` in a body becomes.

const wikiTree = (): HTMLElement => screen.getByRole('navigation', { name: '已索引页面' });

// A vault that hands the same page list to the tree and to the reader, so a click lands on the row
// the test just read.
function pageService(pages: WikiPageDetail[], proposals: WikiProposal[] = []): Handler {
  return ({ path }) => {
    if (path === '/api/wiki') return { vaults: [vault('v1', '工程库')], proposals, projects: [] };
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
// The proposals view: what waits, what was decided, and one request to pass a batch.

const proposal = (over: Partial<WikiProposal>): WikiProposal => ({
  id: 'p1', created_at: '2026-11-05T00:00:00Z', vault_id: 'v1', project_id: null, page_id: 'retry',
  path: 'retry.md', proposed_by: 'router', source: 'tool', base_commit: 'abcdef1234567890',
  base_mutation_version: 1, branch_name: null, title: '提案', summary: '', new_content: '正文',
  rationale: '', status: 'pending', status_reason: null, decided_at: null, decided_by: null,
  applied_commit: null, ...over,
});

const pendingRetry = proposal({ id: 'p1', page_id: 'retry', path: 'retry.md', title: '回调重试提案' });
const pendingLimits = proposal({ id: 'p2', page_id: 'limits', path: 'a/limits.md', title: '配额提案' });
const appliedLimits: WikiProposal = {
  ...pendingLimits, status: 'applied', applied_commit: 'fedcba9876543210', decided_at: '2026-11-06T00:00:00Z',
};
const appliedRetry: WikiProposal = {
  ...pendingRetry, status: 'applied', applied_commit: 'abc1234567890abc', decided_at: '2026-11-06T01:00:00Z',
};

test('the proposals view opens on what waits, and applied proposals live under 历史记录', async () => {
  const user = userEvent.setup();
  mount({ vaultId: 'v1' }, pageService([livePage], [pendingRetry, appliedLimits]));
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: /修订提案/ }));

  expect(await screen.findByText('回调重试提案')).toBeVisible();
  expect(screen.queryByText('配额提案')).toBeNull();
  expect(screen.getByRole('radio', { name: '待审批 (1)' })).toBeVisible();
  // One pending proposal is not a batch: no 全部通过 button.
  expect(screen.queryByRole('button', { name: /全部通过/ })).toBeNull();

  await user.click(screen.getByRole('radio', { name: '历史记录 (1)' }));
  expect(screen.getByText('配额提案')).toBeVisible();
  expect(screen.queryByText('回调重试提案')).toBeNull();
});

test('全部通过 sends one request for the pending ids and keeps a stale reason visible', async () => {
  const user = userEvent.setup();
  let decided = false;
  const service = mount({ vaultId: 'v1' }, ({ path, method }) => {
    if (path === '/api/wiki/vaults/v1/proposals/approve' && method === 'POST') {
      decided = true;
      return {
        results: [
          { id: 'p1', page_id: 'retry', path: 'retry.md', title: '回调重试提案', outcome: 'stale', reason: '页面已被他人改写' },
          { id: 'p2', page_id: 'limits', path: 'a/limits.md', title: '配额提案', outcome: 'approved', commit: 'fedcba9876543210' },
        ],
      };
    }
    if (path === '/api/wiki') {
      return {
        vaults: [vault('v1', '工程库')], projects: [],
        proposals: decided ? [pendingRetry, appliedLimits] : [pendingRetry, pendingLimits],
      };
    }
    if (path === '/api/wiki/vaults/v1/pages') return { pages: [livePage] };
    if (path === '/api/wiki/vaults/v1/page?page_id=live') return livePage;
    return undefined;
  });
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: /修订提案/ }));
  await user.click(await screen.findByRole('button', { name: '全部通过 (2)' }));

  // Both lists refreshed: one proposal still waits, the approved one moved to the history.
  await waitFor(() => expect(screen.getByRole('radio', { name: '待审批 (1)' })).toBeVisible());
  expect(screen.getByRole('radio', { name: '历史记录 (1)' })).toBeVisible();
  expect(screen.queryByText('配额提案')).toBeNull();

  // One request, exactly the ids that were on screen, and the failure says which page and why.
  const sent = service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/proposals/approve');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.body).toEqual({ ids: ['p1', 'p2'] });
  const failed = screen.getByText('1 条没能通过：').closest('[data-tone="failed"]')!;
  expect(within(failed as HTMLElement).getByText('回调重试提案')).toBeVisible();
  expect(within(failed as HTMLElement).getByText('页面已被他人改写')).toBeVisible();
});

test('a batch that goes through in full says so once, and leaves nothing to act on', async () => {
  const user = userEvent.setup();
  let decided = false;
  const service = mount({ vaultId: 'v1' }, ({ path, method }) => {
    if (path === '/api/wiki/vaults/v1/proposals/approve' && method === 'POST') {
      decided = true;
      return {
        results: [
          { id: 'p1', page_id: 'retry', path: 'retry.md', title: '回调重试提案', outcome: 'approved', commit: 'abc12345' },
          { id: 'p2', page_id: 'limits', path: 'a/limits.md', title: '配额提案', outcome: 'approved', commit: 'def67890' },
        ],
      };
    }
    if (path === '/api/wiki') {
      const proposals = decided
        ? [appliedRetry, appliedLimits]
        : [pendingRetry, pendingLimits];
      return { vaults: [vault('v1', '工程库')], projects: [], proposals };
    }
    if (path === '/api/wiki/vaults/v1/pages') return { pages: [livePage] };
    if (path === '/api/wiki/vaults/v1/page?page_id=live') return livePage;
    return undefined;
  });
  await screen.findByRole('heading', { level: 3, name: '现行手册' });
  await user.click(screen.getByRole('button', { name: /修订提案/ }));
  await user.click(await screen.findByRole('button', { name: '全部通过 (2)' }));

  expect(await screen.findByText('已全部通过并写入 Git：2 条。')).toBeVisible();
  await waitFor(() => expect(screen.getByRole('radio', { name: '待审批 (0)' })).toBeVisible());
  expect(screen.getByText('当前没有待处理的 Wiki 修订提案。')).toBeVisible();
  expect(screen.queryByText(/没能通过/)).toBeNull();
  expect(service.calls.filter((call) => call.path === '/api/wiki/vaults/v1/proposals/approve')).toHaveLength(1);
});
