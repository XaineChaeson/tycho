// What this file guards, in the words of the failures it was written from:
//
// 1. A Wiki page card printed a raw 26-character room id as its path, so the owner could not tell
//    what the page actually was. Guarded: the default card body holds no 26-character id, the
//    semantic file name stands in, and the full path stays reachable as a `title` and in the
//    drawer.
// 2. The section read「有效 Wiki 1」while the same row said 10 pages, and the two numbers were read
//    as a contradiction. Guarded: the summary band labels what each count counts, so one knowledge
//    base and three pages cannot be mistaken for one kind of number.
// 3. Read/write/commit facts took the first screen of every vault. Guarded: they wait in a
//    collapsed `授权与写入` disclosure, while a vault that failed to sync or push says so and
//    opens itself without the owner clicking anything. What the project may write is the grant's
//    own prefix list, with its room tagged rather than printed as an id.
// 4. A deprecated page sat among the working pages and moved their counts with it. Guarded: it
//    leaves the lists and every count, and waits behind the vault's own `已废弃 / 归档` disclosure.
// 5. On-demand pages were a flat list nothing could be searched or filtered by. Guarded: the
//    resident pages come first and are never folded away, and the on-demand catalogue can be
//    filtered by source and by domain lead.
// 6. There was nowhere to read a page's body without leaving the project. Guarded: a card opens a
//    right-hand drawer that fetches the page at the vault's frozen commit, and a `[[wikilink]]`
//    inside it switches the drawer to the page it names.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, test } from 'vitest';
import type { ContextPreview, ContextWikiPage, ProjectKnowledgeAccess } from '@shared/collaboration.ts';
import { clearDisclosureMemory } from '@/components/bits';
import { ProjectKnowledge } from '@/components/project-knowledge';
import { I18nProvider } from '@/lib/i18n';
import type { WikiPageDetail } from '@/lib/types';
import { serve, type Handler } from '@/test/harness';

const projectId = 'p1';
const commit = '0123456789abcdef0123456789abcdef01234567';
// A 26-character ULID, the shape of a project room: exactly what a card must never print.
const room = '01M83XKGPWQM4Q44G9PSJ3S1HB';

const page = (
  over: Partial<ContextWikiPage> & Pick<ContextWikiPage, 'page_id' | 'path' | 'title'>,
): ContextWikiPage => ({
  summary: '',
  cite: `wiki:v1/${over.page_id}@01234567`,
  loading: 'on_demand',
  status: 'active',
  review_after: null,
  bytes: 400,
  machines: null,
  ...over,
});

const healthy: ProjectKnowledgeAccess = {
  wiki_vaults: [{
    id: 'v1', name: '工程手册', is_default: true, access_source: 'grant', effective_commit: commit,
    all_shared_paths: false, effective_path_prefixes: ['global/', 'projects/p1/'],
    write_path_prefixes: ['global/', 'projects/p1/'],
    grant: { write_path_prefixes: ['global/'] }, own_room_writable: true,
    page_count: 4,
    resident: [
      page({ page_id: 'guardrails', path: 'projects/p1/guardrails.md', title: '变更铁律', summary: '提交前先跑门禁', loading: 'resident', bytes: 1900 }),
    ],
    on_demand_pages: [
      page({ page_id: 'retry', path: `projects/${room}/retry.md`, title: '回调重试', summary: '重试策略与退避', bytes: 700 }),
      page({ page_id: 'deploy', path: 'global/deploy.md', title: '发布流程', summary: '灰度到全量', bytes: 300, review_after: '2099-01-01' }),
      // History, not part of the working set: it must leave every list and every count, and wait
      // behind the vault's own 已废弃 disclosure.
      page({ page_id: 'old', path: 'global/old.md', title: '旧发布流程', summary: '已被替代', bytes: 200, status: 'deprecated' }),
    ],
    on_demand: 3, sync_error: false, push_error: false,
  }],
  lead_wiki_prefixes: [{
    id: 'ops', name: '运维分管', state: 'active', wiki_prefixes: ['global/'],
    pages: [{ prefix: 'global/', path: 'global/', page_id: null, title: null, cite: null }],
  }],
  machines: [{ id: 'lab-1', host: '研发机' }],
  skills: [],
  local_skills: [],
};

const failed: ProjectKnowledgeAccess = {
  ...healthy,
  wiki_vaults: [{ ...healthy.wiki_vaults[0]!, sync_error: true }],
};

const preview: ContextPreview = {
  role: 'router', project_id: projectId, lead_id: null, machine_id: null,
  limit_bytes: 8192, limit_label: 'router.materialKb',
  blocks: [], total: { bytes: 2600, tokens: 867, over_limit: false },
  diagnostics: [], native_sync: [], text: '',
};

const detail = (over: Pick<WikiPageDetail, 'page_id' | 'path' | 'title' | 'body'>): WikiPageDetail => ({
  vault_id: 'v1', summary: '', owner: 'owner', scope: 'project', status: 'active', review_after: null,
  superseded_by: null, search_phrases: [], sources: [], links: [], locked_sections: [],
  content_sha256: 'sha', commit_sha: commit, dirty: false, mutation_version: null, updated_at: null,
  backlinks: [], vault_name: '工程手册', ...over,
});

// The page-detail reads answer at the same address and commit the knowledge base itself reads them
// at, so the drawer and that reader share one cached answer.
const handler: Handler = ({ path }) => {
  if (path === `/api/wiki/vaults/v1/page?page_id=retry&commit=${commit}`) {
    return detail({
      page_id: 'retry', path: `projects/${room}/retry.md`, title: '回调重试',
      body: '# 回调重试\n\n退避窗口见 [[global/deploy]]。',
    });
  }
  if (path === `/api/wiki/vaults/v1/page?page_id=deploy&commit=${commit}`) {
    return detail({ page_id: 'deploy', path: 'global/deploy.md', title: '发布流程', body: '# 发布流程\n\n先灰度再全量。' });
  }
  if (path === '/api/projects/p1/context-preview?role=router') return preview;
  return undefined;
};

function mount(options: { access?: ProjectKnowledgeAccess; handler?: Handler } = {}) {
  const service = serve(options.handler ?? handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="zh-CN">
          <ProjectKnowledge access={options.access ?? healthy} projectId={projectId} />
        </I18nProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return service;
}

function cardOf(title: string): HTMLElement {
  return screen.getByRole('link', { name: title }).closest('[data-slot="wiki-page-card"]') as HTMLElement;
}

function statOf(label: string): HTMLElement {
  return screen.getByText(label).closest('[data-slot="stat"]') as HTMLElement;
}

beforeEach(() => {
  clearDisclosureMemory();
});

test('the summary band names what each count counts, so one base and three pages cannot read as one number', async () => {
  mount();
  // One knowledge base, three pages, one of them resident — four different things, four labels.
  expect(statOf('知识库')).toHaveTextContent('1');
  expect(statOf('页面')).toHaveTextContent('3');
  expect(statOf('常驻页面')).toHaveTextContent('1');
  expect(statOf('常驻正文')).toHaveTextContent('1.9 KB');
  // Only once the preview below has been read may the resident total be shown against its budget.
  expect(await screen.findByText('占材料预算 23%')).toBeVisible();
});

test('a card keeps the 26-character room out of its body and the full path on hover and in the drawer', async () => {
  const user = userEvent.setup();
  mount();
  const card = cardOf('回调重试');
  expect(within(card).queryByText(/[0-9A-HJKMNP-TV-Z]{26}/)).toBeNull();
  expect(within(card).getByText('retry.md')).toBeVisible();
  expect(within(card).getByRole('link', { name: '回调重试' })).toHaveAttribute('title', `projects/${room}/retry.md`);

  await user.click(within(card).getByRole('button', { name: '预览「回调重试」的正文' }));
  const drawer = await screen.findByRole('dialog');
  expect(await within(drawer).findByText(`projects/${room}/retry.md`)).toBeVisible();
});

test('read, write and commit facts are folded away in a healthy vault and open themselves when a vault failed', async () => {
  const user = userEvent.setup();
  mount();
  const folded = screen.getByText('授权与写入').closest('details')!;
  expect(folded).not.toHaveAttribute('open');
  expect(within(folded).queryByText('默认目录范围')).toBeNull();
  expect(screen.queryByText(commit)).toBeNull();

  await user.click(screen.getByText('授权与写入'));
  expect(within(folded).getByText('默认目录范围')).toBeVisible();
  expect(within(folded).getByText('按需读取范围')).toBeVisible();
  expect(within(folded).getByText('同步提交号')).toBeVisible();
  expect(within(folded).getByText(commit)).toBeVisible();
  // What this project may commit to: the grant's own prefix, with its room tagged, not printed.
  expect(within(folded).getByText('可写前缀')).toBeVisible();
  expect(within(within(folded).getByText('可写前缀').parentElement!).getByText('global/')).toBeVisible();
});

test('a vault that failed to sync says so and opens its own authorization block', () => {
  mount({ access: failed });
  expect(screen.getAllByText('同步失败').length).toBeGreaterThan(0);
  const opened = screen.getByText('授权与写入').closest('details')!;
  expect(opened).toHaveAttribute('open');
  expect(within(opened).getByText('默认目录范围')).toBeVisible();
});

test('a deprecated page leaves the lists and the counts, and waits behind the vault archive', async () => {
  const user = userEvent.setup();
  mount();

  // Not in the catalogue, and the catalogue's own count describes the rows it holds.
  expect(screen.getByText('按需知识（2）')).toBeVisible();
  expect(screen.queryByRole('link', { name: '旧发布流程' })).toBeNull();
  expect(screen.getByText('可见 3 页 · 常驻 1 · 按需 2')).toBeVisible();

  const archive = screen.getByText('已废弃 / 归档 (1)').closest('details')!;
  expect(archive).not.toHaveAttribute('open');
  await user.click(archive.querySelector('summary')!);
  expect(within(archive).getByRole('button', { name: '旧发布流程' })).toBeVisible();
  expect(within(archive).getByText('已废弃')).toBeVisible();
});

test('a card opens the drawer with the page text, and a wikilink in it switches the drawer to its target', async () => {
  const user = userEvent.setup();
  const service = mount();
  await user.click(within(cardOf('回调重试')).getByRole('button', { name: '预览「回调重试」的正文' }));

  const drawer = await screen.findByRole('dialog');
  expect(await within(drawer).findByText(/退避窗口见/)).toBeVisible();
  expect(service.reads).toContain(`/api/wiki/vaults/v1/page?page_id=retry&commit=${commit}`);

  // A `[[wikilink]]` names a page this vault's payload already holds, so the drawer switches in
  // place rather than sending the owner to another surface.
  await user.click(within(drawer).getByRole('button', { name: '发布流程' }));
  const switched = await screen.findByRole('dialog');
  expect(await within(switched).findByText(/先灰度再全量/)).toBeVisible();
  expect(service.reads).toContain(`/api/wiki/vaults/v1/page?page_id=deploy&commit=${commit}`);
});

test('resident pages come first, are not collapsed, and the on-demand list filters by source and lead', async () => {
  const user = userEvent.setup();
  mount();

  // What is injected every round is visible at once, above everything on demand.
  const resident = screen.getByText('常驻铁律（1）');
  const onDemand = screen.getByText('按需知识（2）');
  expect(Boolean(resident.compareDocumentPosition(onDemand) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  expect(screen.getByRole('link', { name: '变更铁律' }).closest('details')).toBeNull();
  expect(screen.getByRole('link', { name: '回调重试' }).closest('details')).toBeNull();

  // This project's own room and the shared vault are told apart by their structure.
  await user.selectOptions(screen.getByLabelText('来源'), 'own');
  expect(screen.queryByRole('link', { name: '回调重试' })).toBeNull();
  expect(screen.getByText('没有匹配的按需页面。')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('来源'), 'shared');
  expect(screen.getByRole('link', { name: '回调重试' })).toBeVisible();
  expect(screen.getByRole('link', { name: '变更铁律' })).toBeVisible();

  // A domain lead reaches the pages under the prefixes the service resolved for it.
  await user.selectOptions(screen.getByLabelText('分管'), 'ops');
  expect(screen.queryByRole('link', { name: '回调重试' })).toBeNull();
  expect(screen.getByRole('link', { name: '发布流程' })).toBeVisible();
});
