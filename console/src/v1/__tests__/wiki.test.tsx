// Guards Memory Wiki (`#/v1/wiki` & `#/v1/agents/:id/wiki`) Batch 3 contracts:
// - Document Reading tab folds deprecated pages at the bottom of the 256px tree, renders
//   `已废弃 · 替代` & `已逾期` banners, and hides bare 26-char ULIDs.
// - Audit Feed tab starts commits collapsed, computes real LCS line-level diff via `line-diff.ts`
//   on expand, gates `revert` behind native `<dialog>` (Cancel focused first), and exposes one-time Undo.
// - Agent Wiki mode reads `/api/projects/:id/context-preview` byte budget and prioritizes its private room.
// - Patrol & Remote tab surfaces two-step recovery guidance on fork/sync errors.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { open, refusal } from '@/test/harness';

const VAULT_ID = '01M99VAULT1111111111111111';
const AGENT_ID = '01M99AGENT2222222222222222';

const baseVault = (extra: Record<string, unknown> = {}) => ({
  id: VAULT_ID,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
  name: '团队记忆库',
  description: '共享领域规范',
  repo_path: '/srv/wiki/team',
  remote_url: 'org/team-wiki',
  branch: 'main',
  default_access: 'granted_only',
  default_path_prefixes: [],
  published_commit: 'bbbbbbb000000000000000000000000000000000',
  last_synced_at: '2026-12-08T00:00:00Z',
  sync_error: null,
  last_pushed_commit: 'bbbbbbb000000000000000000000000000000000',
  push_error: null,
  last_patrol_at: '2026-12-08T00:00:00Z',
  last_patrol_issues: 0,
  last_patrol_summary: null,
  is_default: true,
  page_count: 3,
  grants: [{
    vault_id: VAULT_ID,
    project_id: AGENT_ID,
    created_at: '2026-12-01T00:00:00Z',
    pinned_commit: null,
    path_prefixes: ['env/'],
    write_path_prefixes: ['env/'],
    granted_by: 'owner',
  }],
  ...extra,
});

const pagesFixture = [
  {
    vault_id: VAULT_ID,
    page_id: 'env/cluster',
    path: 'env/cluster.md',
    title: '集群接入规范',
    summary: '节点接入说明',
    body: '# 集群接入规范\n\n第一行正文。\n第二行最新说明。',
    owner: 'human',
    scope: 'global',
    status: 'active',
    loading: 'resident',
    review_after: '2025-01-01',
    superseded_by: null,
    search_phrases: [],
    sources: [],
    links: [],
    locked_sections: [],
    content_sha256: 'sha1',
    commit_sha: 'bbbbbbb000000000000000000000000000000000',
    mutation_version: 2,
    dirty: false,
    updated_at: '2026-12-08T00:00:00Z',
  },
  {
    vault_id: VAULT_ID,
    page_id: 'env/old-guide',
    path: 'env/old-guide.md',
    title: '旧版接入手册',
    summary: '已废弃',
    body: '# 旧版接入手册\n\n请改读新规范。',
    owner: 'human',
    scope: 'global',
    status: 'deprecated',
    loading: 'on_demand',
    review_after: null,
    superseded_by: 'env/cluster',
    search_phrases: [],
    sources: [],
    links: [],
    locked_sections: [],
    content_sha256: 'sha2',
    commit_sha: 'bbbbbbb000000000000000000000000000000000',
    mutation_version: 1,
    dirty: false,
    updated_at: '2026-12-01T00:00:00Z',
  },
];

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('wiki docs folds deprecated pages at bottom, shows overdue/deprecated banners, and audit feed renders real LCS line diff + revert + one-time undo', async () => {
  const { user, calls } = open('#/v1/wiki', (call) => {
    if (call.path === '/api/projects') return { projects: [{ id: AGENT_ID, name: '研发助手', sources: [], logins: [], login_mode: 'all', machines: [], spawn_machines: false, moving: 0, waiting: 0 }] };
    if (call.path === '/api/wiki') return { vaults: [baseVault({ sync_error: '本地与远端历史分叉，无法快进' })], projects: [{ id: AGENT_ID, name: '研发助手' }] };
    if (call.path === `/api/wiki/vaults/${VAULT_ID}/pages`) return { pages: pagesFixture };
    if (call.path.startsWith(`/api/wiki/vaults/${VAULT_ID}/page?`)) {
      const url = new URL(call.path, 'http://localhost');
      const pid = url.searchParams.get('page_id');
      const commit = url.searchParams.get('commit');
      if (pid === 'env/old-guide') {
        return { ...pagesFixture[1], backlinks: [], vault_name: '团队记忆库' };
      }
      if (commit === 'aaaaaaa000000000000000000000000000000000') {
        return { ...pagesFixture[0], body: '# 集群接入规范\n\n第一行正文。\n旧版第二行。', backlinks: [], vault_name: '团队记忆库' };
      }
      return { ...pagesFixture[0], backlinks: [], vault_name: '团队记忆库' };
    }
    if (call.path.startsWith(`/api/wiki/vaults/${VAULT_ID}/commits`)) {
      return {
        commits: [{
          vault_id: VAULT_ID,
          commit_sha: 'bbbbbbb000000000000000000000000000000000',
          parent_sha: 'aaaaaaa000000000000000000000000000000000',
          at: '2026-12-08T01:00:00Z',
          actor_ref: 'owner',
          origin: 'console',
          operation_key: null,
          reverts_sha: null,
          summary: '更新集群接入说明',
          paths: ['env/cluster.md'],
        }],
        next_cursor: null,
      };
    }
    if (call.path === `/api/wiki/vaults/${VAULT_ID}/revert` && call.method === 'POST') {
      const body = call.body as { commit: string };
      return {
        commit: body.commit === 'bbbbbbb000000000000000000000000000000000'
          ? 'ccccccc000000000000000000000000000000000'
          : 'ddddddd000000000000000000000000000000000',
        parent_sha: body.commit,
        pushed: true,
        remote_ref: 'refs/heads/main',
      };
    }
    if (call.path === `/api/wiki/vaults/${VAULT_ID}/lint`) {
      return { vault_id: VAULT_ID, commit_sha: 'bbbbbbb', checked_pages: 2, issues: [] };
    }
    return undefined;
  });

  // Active page opens with overdue review banner; deprecated group starts folded at tree bottom.
  expect(await screen.findByText('已逾期 · 复核期限 2025-01-01')).toBeInTheDocument();
  const deprecatedDetails = document.querySelector('[data-slot="v1-wiki-deprecated-group"]') as HTMLDetailsElement;
  expect(deprecatedDetails).not.toBeNull();
  expect(deprecatedDetails.open).toBe(false);

  // Open deprecated group and click deprecated page -> shows `已废弃 · 替代：集群接入规范`.
  await user.click(within(deprecatedDetails).getByText(/已废弃页面/));
  await user.click(screen.getByRole('button', { name: '旧版接入手册' }));
  expect(await screen.findByText('已废弃 · 替代：集群接入规范')).toBeInTheDocument();

  // Switch to Audit Feed tab: commit starts collapsed, expanding computes real line diff (`-旧版第二行。` / `+第二行最新说明。`).
  await user.click(screen.getByRole('tab', { name: '变更审计' }));
  const commitSummary = await screen.findByText('更新集群接入说明');
  const commitRow = commitSummary.closest('details') as HTMLDetailsElement;
  expect(commitRow.open).toBe(false);

  await user.click(commitSummary);
  expect(await screen.findByText('旧版第二行。')).toBeInTheDocument();
  expect(screen.getByText('第二行最新说明。')).toBeInTheDocument();

  // Click Revert -> opens native `<dialog>` with Cancel focused first -> confirms -> reveals one-time Undo!
  await user.click(screen.getByRole('button', { name: '回滚此提交' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));
  await user.click(within(dialog!).getByRole('button', { name: '确认回滚' }));

  await waitFor(() => expect(calls).toContainEqual({
    path: `/api/wiki/vaults/${VAULT_ID}/revert`,
    method: 'POST',
    body: { commit: 'bbbbbbb000000000000000000000000000000000' },
  }));

  // One-time Undo reverts the inverse commit (`ccccccc...`) and disappears after use.
  const undoBtn = await screen.findByRole('button', { name: '撤销回滚（Undo）' });
  await user.click(undoBtn);
  await waitFor(() => expect(calls).toContainEqual({
    path: `/api/wiki/vaults/${VAULT_ID}/revert`,
    method: 'POST',
    body: { commit: 'ccccccc000000000000000000000000000000000' },
  }));
  expect(screen.queryByRole('button', { name: '撤销回滚（Undo）' })).toBeNull();

  // Switch to Patrol & Remote tab -> renders two-step recovery guidance on fork error.
  await user.click(screen.getByRole('tab', { name: '巡检与远端' }));
  expect(await screen.findByText('同步或推送异常 · 两步恢复指引')).toBeInTheDocument();

  // Zero bare 26-char ULIDs and zero `项目` wording anywhere.
  const wikiRoot = document.querySelector('[data-slot="v1-wiki-page"]')!;
  expect(wikiRoot.textContent).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  expect(wikiRoot.textContent).not.toContain('项目');
});

test('agent wiki room reads context-preview byte budget and prioritizes agent private room', async () => {
  const filename = '01M8X2HPR83N9RZW8BZAJ74EZ6.md';
  const { reads, user } = open(`#/v1/agents/${AGENT_ID}/wiki`, (call) => {
    if (call.path === '/api/projects') {
      return {
        projects: [{
          id: AGENT_ID,
          name: '研发助手',
          sources: [],
          logins: [],
          login_mode: 'all',
          machines: [],
          spawn_machines: false,
          moving: 0,
          waiting: 0,
          leads: [{id:'lead-1', name:'工程分管', state:'active'}, {id:'lead-2', name:'复核分管', state:'active'}],
        }],
      };
    }
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: [{ id: AGENT_ID, name: '研发助手' }] };
    if (call.path === `/api/wiki/vaults/${VAULT_ID}/pages`) {
      return {
        pages: [
          ...pagesFixture, { ...pagesFixture[0], title: '他人私有笔记', path: 'projects/other/secret.md' },
          {
            ...pagesFixture[0],
            page_id: `projects/${AGENT_ID}/notes`,
            path: `projects/${AGENT_ID}/${filename}`,
            title: '私有房间备忘',
            body: '# 私有房间备忘\n\n仅此智能体可写。',
          },
        ],
      };
    }
    if (call.path.startsWith('/api/wiki/search?')) return {hits: []};
    if (call.path.startsWith(`/api/wiki/vaults/${VAULT_ID}/page?`)) {
      return {
        ...pagesFixture[0],
        page_id: `projects/${AGENT_ID}/notes`,
        path: `projects/${AGENT_ID}/${filename}`,
        title: '私有房间备忘',
        body: '# 私有房间备忘\n\n仅此智能体可写。',
        backlinks: [],
        vault_name: '团队记忆库',
      };
    }
    if (call.path === `/api/projects/${AGENT_ID}/collaboration`) {
      return {
        project_id: AGENT_ID,
        wiki_vaults: [{
          id: VAULT_ID,
          name: '团队记忆库',
          is_default: true,
          access_source: 'grant',
          effective_commit: 'bbbbbbb',
          all_shared_paths: false,
          effective_path_prefixes: ['env/'],
          write_path_prefixes: ['env/'],
          own_room_writable: true,
          resident: [{...pagesFixture[0], page_id: 'notes', path: `projects/${AGENT_ID}/${filename}`, title: '私有房间备忘', cite: 'wiki:private' }],
          on_demand_pages: [pagesFixture[0]], deprecated_pages: [pagesFixture[1]],
          sync_error: false,
          push_error: false,
        }],
        machines: [{id: 'm1',host: '台式机'}, {id: 'm2',host: '研究机'}],
        skills: [],
        local_skills: [],
      };
    }
    if (call.path.startsWith(`/api/projects/${AGENT_ID}/context-preview`)) {
      return {
        role: 'router',
        project_id: AGENT_ID,
        lead_id: null,
        machine_id: null,
        limit_bytes: 32768,
        limit_label: 'router.materialKb',
        blocks: [{ id: 'wiki_resident', label: '常驻知识', bytes: 4096, tokens: 1366 }],
        total: { bytes: 4096, tokens: 1366, over_limit: false },
        diagnostics: [{entries:[{id:'fit-1',kind:'page',title:'发布核验清单',effective_mode:'dropped',reason:'超过本轮材料预算'}]}],
        native_sync: [],
        text: '',
      };
    }
    return undefined;
  });

  await screen.findByRole('heading', {name: '私有房间备忘'});
  for (const name of ['变更审计','访问与授权','巡检与远端']) expect(screen.queryByRole('tab', {name})).toBeNull();
  expect(screen.getByRole('link', {name:/到全局记忆库维护/})).toHaveAttribute('href', '#/wiki');
  expect(document.body.textContent).not.toContain(filename);
  expect(screen.queryByText('他人私有笔记')).toBeNull();
  await user.type(screen.getByRole('searchbox', {name:'检索记忆库页面'}), '接入');
  expect(await screen.findByRole('button', {name:/集群接入规范/})).toBeInTheDocument();
  await waitFor(() => expect(reads.some(p => p.startsWith('/api/wiki/search?') && p.includes('project_id=' + AGENT_ID))).toBe(true));
  expect(reads.some(p => p.endsWith('/pages'))).toBe(false);
  expect(reads.some(p => p.includes('/page?') && p.includes('project_id=' + AGENT_ID))).toBe(true);
  expect(await screen.findByText(/4\.0 KiB \/ 32\.0 KiB/)).toBeInTheDocument();
  expect(screen.getByText('私有房间可写')).toBeInTheDocument();
  await user.click(screen.getByRole('button', {name:'分管'}));
  await user.selectOptions(screen.getByRole('combobox', {name:'分管'}), 'lead-2');
  await waitFor(() => expect(reads.some(p => p.includes('role=lead&lead_id=lead-2'))).toBe(true));
  await user.click(screen.getByRole('button', {name:'Worker'}));
  await user.selectOptions(screen.getByRole('combobox', {name:'目标机器'}), 'm2');
  await waitFor(() => expect(reads.some(p => p.includes('role=worker&machine_id=m2'))).toBe(true));
  await user.click(screen.getByRole('button', {name:'展开拟合明细'}));
  expect(await screen.findByText('超过本轮材料预算')).toBeInTheDocument();
  expect(screen.getByText('已丢弃')).toBeInTheDocument();
  expect(reads.some((r) => r.startsWith(`/api/projects/${AGENT_ID}/context-preview`))).toBe(true);
});

test('pinned paths and outgoing links resolve against the historical commit after HEAD replaced or removed the pages', async () => {
  const commit = 'abcdef0';
  const { user } = open('#/wiki?vault=' + VAULT_ID + '&page=env%2Fcluster.md&commit=' + commit, call => {
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: [] };
    if (call.path.endsWith('/pages')) return { pages: [pagesFixture[0]] };
    if (call.path.includes('/page?')) {
      const params = new URL(call.path, 'http://localhost').searchParams;
      const pageId = params.get('page_id');
      if (params.get('commit') === commit && pageId === 'env/cluster.md') {
        return { ...pagesFixture[0], page_id: 'previous-id', title: '历史集群手册', body: '[[retired-id|旧流程]]', links: ['retired-id'], backlinks: [], commit_sha: commit };
      }
      if (params.get('commit') === commit && pageId === 'retired-id') {
        return { ...pagesFixture[1], page_id: pageId, title: '历史流程', body: '旧提交里的流程正文', links: [], backlinks: [], commit_sha: commit };
      }
      throw refusal('missing at commit', 404);
    }
    return undefined;
  });
  await screen.findByRole('heading', { name: '历史集群手册' });
  await user.click(screen.getByRole('link', { name: '旧流程' }));
  expect(await screen.findByText('旧提交里的流程正文')).toBeInTheDocument();
});

test('a pinned citation reads the requested revision even when the current index no longer lists that page', async () => {
  const { reads } = open('#/wiki?vault=' + VAULT_ID + '&page=retired-page&commit=abcdef0', call => {
    if (call.path === '/api/wiki') return {vaults:[baseVault()], projects:[]};
    if (call.path.endsWith('/pages')) throw new Error('当前目录不可用');
    if (call.path.includes('/page?')) return { ...pagesFixture[0], title:'固定版本', body:'历史正文', backlinks:[], links:[] };
    return undefined;
  });
  await screen.findByText('历史正文');
  expect(reads).toContain('/api/wiki/vaults/' + VAULT_ID + '/page?page_id=retired-page&commit=abcdef0');
});

test('switching the recipient of a grant reloads its saved prefixes and drops unsaved edits', async () => {
  const agents = [{ id: AGENT_ID, name: '研发助手' }, { id: 'second', name: '审阅助手' }];
  const { user } = open('#/wiki?tab=access', call => {
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: agents };
    if (call.path === '/api/projects') return { projects: agents.map(agent => ({ ...agent, leads: [] })) };
    if (call.path.endsWith('/pages')) return { pages: pagesFixture };
    return undefined;
  });
  const select = await screen.findByRole('combobox', { name: '智能体' });
  const prefixes = () => screen.getByLabelText('可读共享前缀');
  expect(prefixes()).toHaveValue('env/');
  await user.clear(prefixes());
  await user.type(prefixes(), 'unsubmitted/');
  await user.selectOptions(select, 'second');
  expect(prefixes()).toHaveValue('');
  await user.selectOptions(screen.getByRole('combobox', { name: '智能体' }), AGENT_ID);
  expect(prefixes()).toHaveValue('env/');
});
