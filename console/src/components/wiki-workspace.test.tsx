// Guards the knowledge base reader's address: a message badge names the vault, the page and the
// commit it reads it at, so opening `#/wiki?vault=…&page=…&commit=…` — and refreshing on it — has
// to land on that vault, that page, and that version of it rather than on the first of each and
// whatever the index holds now.
// Also guards against flattening project rooms and exposing stored IDs and role codes as labels.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { WikiGrant } from '@shared/wiki.ts';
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

const page = (vaultId: string, pageId: string, title: string, path: string): WikiPageDetail => ({
  vault_id: vaultId, page_id: pageId, path, title, summary: '', body: `# ${title}\n\n正文`, owner: 'owner',
  scope: 'team', status: 'active', review_after: null, superseded_by: null, search_phrases: [], sources: [],
  links: [], locked_sections: [], content_sha256: 'sha', commit_sha: 'abcdef1234567890', mutation_version: 1,
  dirty: false, updated_at: '2026-11-05T00:00:00Z', loading: 'on_demand', backlinks: [], vault_name: '工程 Wiki',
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
