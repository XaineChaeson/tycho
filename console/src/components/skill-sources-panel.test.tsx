// UI tests for built-in Git Skill Sources (`SkillSourcesPanel` and `SkillSourcesQuickBar`).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { open, serve, type Call, type Handler } from '@/test/harness';
import type { SkillSource } from '@/lib/types';
import { SkillSourcesQuickBar } from './skill-sources-panel';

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
  const { user } = open('#/skills', handler);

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

  // Delete requires confirmation
  await user.click(within(section).getByRole('button', { name: '删除' }));
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  const confirm = await screen.findByRole('alertdialog');
  await user.click(within(confirm).getByRole('button', { name: '确认删除' }));
  await waitFor(() => {
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/skill-sources/src-new')).toBe(true);
  });
});

test('SkillSourcesQuickBar renders when sources exist and syncs all', async () => {
  const { handler, calls } = makeSkillsHandler([
    makeSource({
      skipped_slugs: [{ slug: 'local-x', reason: '本地已存在同名非软链目录' }],
      sync_error: 'network timeout',
    }),
  ]);
  serve(handler);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SkillSourcesQuickBar />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const bar = await waitFor(() => {
    const el = document.querySelector('[data-slot="skill-sources-quickbar"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(within(bar).getByText(/Git 技能源：1 个已启用 · 2 个托管技能/)).toBeInTheDocument();
  expect(within(bar).getByText('1 个源同步异常')).toBeInTheDocument();

  await user.click(within(bar).getByRole('button', { name: '全部同步' }));
  await waitFor(() => {
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/skill-sources/sync-all')).toBe(true);
  });
});
