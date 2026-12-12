// Guards Memory Wiki (`#/v1/wiki` & `#/v1/agents/:id/wiki`) Batch 3 contracts:
// - Document Reading tab folds deprecated pages at the bottom of the directory, renders
//   `已废弃 · 替代` & `已逾期` banners, and hides bare 26-char ULIDs.
// - Audit Feed tab starts commits collapsed, computes real LCS line-level diff via `line-diff.ts`
//   on expand, gates `revert` behind native `<dialog>` (Cancel focused first), and exposes one-time Undo.
// - Agent Wiki mode reads `/api/projects/:id/context-preview` byte budget and prioritizes its private room.
// - Patrol & Remote tab surfaces two-step recovery guidance on fork/sync errors.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { open, refusal } from '@/test/harness';
// Finish cold route transforms before the first DOM query starts its timeout.
import '../wiki/index.tsx';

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

test('agent wiki room prioritizes an authorized private room and edits its loaded revision', async () => {
  const filename = '01M8X2HPR83N9RZW8BZAJ74EZ6.md';
  const { reads, user, calls } = open(`#/v1/agents/${AGENT_ID}/wiki?vault=${VAULT_ID}&page=notes&commit=bbbbbbb`, (call) => {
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
      if (call.method === 'POST') return {commit:'cdf1234567'};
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
        raw_frontmatter:'id: custom-page\n', backlinks: [],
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
    return undefined;
  });

  await screen.findByRole('heading', {name: '私有房间备忘'});
  expect(screen.queryByRole('button', {name:'编辑私有页'})).toBeNull();
  const current = screen.getByRole('link', {name:'打开当前授权版本'});
  expect(current.getAttribute('href')).not.toContain('commit=');
  await user.click(current);
  for (const name of ['变更审计','访问与授权','巡检与远端']) expect(screen.queryByRole('tab', {name})).toBeNull();
  expect(screen.getByRole('link', {name:/到全局记忆库维护/})).toHaveAttribute('href', '#/wiki');
  expect(document.body.textContent).not.toContain(filename);
  expect(screen.queryByText('他人私有笔记')).toBeNull();
  await user.type(screen.getByRole('searchbox', {name:'检索记忆库页面'}), '接入');
  expect(await screen.findByRole('button', {name:/集群接入规范/})).toBeInTheDocument();
  await waitFor(() => expect(reads.some(p => p.startsWith('/api/wiki/search?') && p.includes('project_id=' + AGENT_ID))).toBe(true));
  expect(reads.some(p => p.endsWith('/pages'))).toBe(false);
  expect(reads.some(p => p.includes('/page?') && p.includes('project_id=' + AGENT_ID))).toBe(true);
  await user.click(screen.getByRole('button', {name:'编辑私有页'}));
  const editor = await screen.findByRole('textbox', {name:'页面正文'});
  expect(editor).toHaveValue('# 私有房间备忘\n\n仅此智能体可写。');
  const dialog = screen.getByRole('dialog');
  expect(dialog.querySelector('[data-slot="v1-wiki-private-preview"]')).not.toBeNull();
  await user.click(within(dialog).getByRole('button', { name: '预览' }));
  expect(within(dialog).queryByRole('textbox', { name: '页面正文' })).toBeNull();
  expect(within(dialog).getByText('仅此智能体可写。')).toBeVisible();
  await user.click(within(dialog).getByRole('button', { name: '并排预览' }));
  const restoredEditor = await within(dialog).findByRole('textbox', { name: '页面正文' });
  await user.clear(restoredEditor);
  await user.type(restoredEditor, '更新交接时间');
  expect(dialog).toHaveAttribute('data-dirty', 'true');
  await user.click(within(dialog).getByRole('button', {name:'保存'}));
  await waitFor(() => expect(calls.find(c => c.method === 'POST' && c.path.endsWith('/pages'))?.body).toEqual({
    project_id:AGENT_ID, path:`projects/${AGENT_ID}/${filename}`, new_content:'---\nid: custom-page\n---\n更新交接时间',
    base_commit:pagesFixture[0]!.commit_sha, base_content_sha256:'sha1', base_mutation_version:2,
  }));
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

test('each recipient keeps a separate draft when switching agents or editing the vault default', async () => {
  const roomId = '01M8X2HPR83N9RZW8BZAJ74EZ6';
  const agents = [{ id: AGENT_ID, name: '研发助手' }, { id: 'second', name: '审阅助手' }, { id: roomId, name: '值班智能体' }];
  const template = baseVault();
  const roomGrant = { ...template.grants[0]!, project_id: roomId, path_prefixes: ['projects/' + roomId + '/'], write_path_prefixes: ['projects/' + roomId + '/'] };
  const { user } = open('#/wiki?tab=access', call => {
    if (call.path === '/api/wiki') return { vaults: [baseVault({ grants: [...template.grants, roomGrant] })], projects: agents };
    if (call.path === '/api/projects') return { projects: agents.map(agent => ({ ...agent, leads: [] })) };
    if (call.path.endsWith('/pages')) return { pages: pagesFixture };
    return undefined;
  });
  const editor = await screen.findByRole('region', {name:'共享目录授权'});
  await user.click(within(editor).getByText('高级选项'));
  const prefixes = () => within(editor).getByLabelText('可读共享前缀');
  expect(prefixes()).toHaveValue('env/');
  expect(document.querySelector('[data-slot="v1-wiki-access"]')).not.toHaveTextContent(roomId);
  await user.clear(prefixes());
  await user.type(prefixes(), 'unsubmitted/');
  await user.click(screen.getByRole('radio',{name:'全部智能体默认只读共享区'}));
  await user.click(screen.getByRole('button', {name: /^审阅助手/}));
  expect(screen.getByRole('radio', {name:'全部智能体默认只读共享区'})).toBeChecked();
  await user.click(screen.getByRole('button', {name: /^研发助手/}));
  const restored = screen.getByRole('region', {name:'共享目录授权'});
  await user.click(within(restored).getByText('高级选项'));
  expect(within(restored).getByLabelText('可读共享前缀')).toHaveValue('unsubmitted/');
});

test('audit read failures stay unknown until retry establishes the historical page contents', async () => {
  let listed = false;
  let parentAvailable = false;
  const { user } = open('#/wiki?tab=audit', call => {
    if (call.path === '/api/wiki') return {vaults:[baseVault()],projects:[]};
    if (call.path.endsWith('/pages')) return {pages:[]};
    if (call.path.includes('/commits')) {
      if (!listed) throw refusal('提交列表不可读',503);
      return {commits:[{vault_id:VAULT_ID,commit_sha:'bbbbbbb',parent_sha:'aaaaaaa',at:'2026-01-01',actor_ref:'owner',summary:'修改资料',paths:['env/cluster.md']}],next_cursor:null};
    }
    if (call.path.includes('/page?')) {
      if (call.path.endsWith('aaaaaaa') && !parentAvailable) throw refusal('父版本不可读',503);
      return {...pagesFixture[0],body:'相同的正文'};
    }
  });
  const listError = await screen.findByRole('alert');
  expect(listError).toHaveTextContent('提交列表不可读');
  expect(screen.queryByText('当前记忆库还没有提交记录。')).toBeNull();
  listed = true;
  await user.click(within(listError).getByRole('button',{name:'重试'}));
  await user.click(await screen.findByText('修改资料'));
  const diffError = await screen.findByRole('alert');
  expect(diffError).toHaveTextContent('父版本不可读');
  expect(screen.queryByText('新增页面')).toBeNull();
  parentAvailable = true;
  await user.click(within(diffError).getByRole('button',{name:'重试'}));
  expect(await screen.findByText(/正文内容相同/)).toBeVisible();
});

test('clipboard denial offers the exact citation for manual copying', async () => {
  const { user } = open('#/wiki', call => {
    if (call.path === '/api/wiki') return {vaults:[baseVault()],projects:[]};
    if (call.path.endsWith('/pages')) return {pages:pagesFixture};
    if (call.path.includes('/page?')) return {...pagesFixture[0],backlinks:[]};
  });
  const copy = await screen.findByRole('button',{name:'复制引用'});
  vi.spyOn(navigator.clipboard,'writeText').mockRejectedValueOnce(new Error('denied'));
  await user.click(copy);
  expect((await screen.findByRole('textbox',{name:/手动复制/}) as HTMLInputElement).value).toContain('/env/cluster@bbbbbbb');
  expect(screen.queryByText('已复制引用')).toBeNull();
});

test('vault removal clears its URL and sync reports the number of changed pages', async () => {
  const other = baseVault({id:'other', name:'另一个记忆库', is_default:false});
  let removed = false;
  const { user } = open('#/wiki?vault='+VAULT_ID+'&tab=patrol', call => {
    if (call.path === '/api/wiki') return {vaults:removed ? [other] : [baseVault(),other],projects:[]};
    if (call.path.endsWith('/pages')) return {pages:[]};
    if (call.path.endsWith('/lint')) return {checked_pages:0,issues:[]};
    if (call.path.endsWith('/sync')) return {commit:'bbbbbbb',indexed:12,added:['new.md'],updated:['edit.md'],removed:[]};
    if (call.method === 'DELETE') { removed = true; return {}; }
  });
  await user.click(await screen.findByRole('button',{name:'拉取并同步索引'}));
  expect(await screen.findByText('已更新 2 页')).toBeVisible();
  await user.click(screen.getByRole('button',{name:'移除登记'}));
  await user.click(within(screen.getByRole('dialog')).getByRole('button',{name:'确认移除'}));
  expect(await screen.findByText('另一个记忆库')).toBeVisible();
  expect(window.location.hash).not.toContain(VAULT_ID);
});

test('wiki patrol localizes lint issue enum codes to readable Chinese labels while keeping raw codes in title', async () => {
  open('#/wiki?vault=' + VAULT_ID + '&tab=patrol', (call) => {
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: [] };
    if (call.path.endsWith('/pages')) return { pages: pagesFixture };
    if (call.path.endsWith('/lint')) {
      return {
        vault_id: VAULT_ID,
        commit_sha: 'bbbbbbb',
        checked_pages: 6,
        issues: [
          { severity: 'warn', code: 'deprecated_without_replacement', page_id: 'env/old-guide', path: 'env/old-guide.md', message: '页面已废弃但未填写替代页。' },
          { severity: 'error', code: 'broken_link', page_id: 'env/cluster', path: 'env/cluster.md', message: '存在失效引用 [[env/missing]]。' },
          { severity: 'warn', code: 'stale_page', page_id: 'env/cluster', path: 'env/cluster.md', message: '已超过复核期限 2025-01-01。' },
          { severity: 'warn', code: 'missing_frontmatter', page_id: 'env/cluster', path: 'env/cluster.md', message: '缺少 owner/scope 元数据。' },
          { severity: 'warn', code: 'disputed_page', page_id: 'env/cluster', path: 'env/cluster.md', message: '页面处于争议状态。' },
          { severity: 'error', code: 'guardrail_reconcile', page_id: 'env/cluster', path: 'env/cluster.md', message: '护栏核对异常。' },
        ],
      };
    }
  });

  const patrol = await screen.findByText('废弃未替换');
  expect(patrol).toBeVisible();
  expect(patrol).toHaveAttribute('title', 'deprecated_without_replacement');
  expect(patrol).toHaveAttribute('data-lint-code', 'deprecated_without_replacement');

  const broken = screen.getByText('失效链接');
  expect(broken).toHaveAttribute('title', 'broken_link');
  expect(broken).toHaveAttribute('data-lint-code', 'broken_link');

  const stale = screen.getByText('待复核');
  expect(stale).toHaveAttribute('title', 'stale_page');
  expect(screen.getByText('缺少元数据')).toHaveAttribute('title', 'missing_frontmatter');
  expect(screen.getByText('存在争议')).toHaveAttribute('title', 'disputed_page');
  expect(screen.getByText('护栏待核对')).toHaveAttribute('title', 'guardrail_reconcile');

  expect(screen.queryByText('deprecated_without_replacement')).toBeNull();
  expect(screen.queryByText('broken_link')).toBeNull();
  expect(screen.queryByText('stale_page')).toBeNull();
});

test('巡检和沉淀各自展示 Host 的周期、批上限和上次运行', async () => {
  open('#/wiki?vault='+VAULT_ID+'&tab=patrol', call => {
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: [],
      patrol: { interval_ms: 3600000, sync_remote: true, last_run_at: null },
      consolidation: { enabled: false, interval_ms: 86400000, batch_limit: 7, last_run_at: null } };
    if (call.path.endsWith('/lint')) return { checked_pages: 0, issues: [] };
    if (call.path.endsWith('/pages')) return { pages: [] };
  });
  expect(await screen.findByText('Host 自动巡检：每 1 小时')).toBeVisible();
  expect(await screen.findByText(/每批最多 7/)).toBeVisible();
  expect(screen.getByText('自动整理写入已关闭')).toBeVisible();
  expect(screen.getByRole('link', { name: '设置自动整理' })).toHaveAttribute('href', '#/system/settings?setting=wiki.consolidationEnabled');
  expect(screen.getByRole('link', { name: '设置巡检周期' })).toHaveAttribute('href', '#/system/settings?setting=wiki.patrolIntervalMs');
});

test('按次记录保留旧规则缺证和本轮跳过原因，不借用最近一次的状态', async () => {
  const { user } = open('#/wiki?vault='+VAULT_ID+'&tab=patrol', call => {
    if (call.path === '/api/wiki') return { vaults: [baseVault()], projects: [] };
    if (call.path.endsWith('/pages')) return { pages: [] };
    if (call.path.endsWith('/lint')) return {checked_pages: 0, issues: []};
    if (call.path.endsWith('/runs')) return {runs: [
      {id:'a',at:'2026-12-08T00:00:00Z',source:'nightly',rule:1,limit:8,status:'completed',operations:[{status:'skipped_reverted'}]},
      {id:'b',at:'2026-12-07T00:00:00Z',source:'manual',rule:null,checked:null,status:'unknown',operations:[]},
    ]};
  });
  await user.click(await screen.findByText('定时整理'));
  expect(await screen.findByText('已撤回，跳过')).toBeVisible();
  await user.click(screen.getByText('手动巡检'));
  expect(await screen.findByText('旧记录未保存规则版本')).toBeVisible();
});
