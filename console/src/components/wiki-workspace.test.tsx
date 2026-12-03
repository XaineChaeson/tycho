// Guards the knowledge base reader's address: a message badge names the vault, the page and the
// commit it reads it at, so opening `#/wiki?vault=…&page=…&commit=…` — and refreshing on it — has
// to land on that vault, that page, and that version of it rather than on the first of each and
// whatever the index holds now.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import { WikiWorkspace } from '@/components/wiki-workspace';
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

function mount(props: { vaultId?: string | null; pageId?: string | null; commit?: string | null }) {
  const service = serve(WIKI);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <WikiWorkspace {...props} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return service;
}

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
