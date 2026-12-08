// Guards Agent Three-Pane Files & Artifacts Workbench (`#/v1/agents/:id/files`) contracts:
// - Consumes `GET /api/projects/:id/file-catalog` with cursor pagination and zero side effects on browse.
// - Separates ephemeral temporary files from persistent agent library counts.
// - Consecutively selecting 3 files updates `?file=`, renders each preview inline (Markdown in 74ch
//   editorial stage, strictly sandboxed HTML ArtifactFrame without `allow-same-origin`, unretrieved
//   artifact placeholder), and NEVER occludes the left catalog.
// - Unretrieved artifacts trigger `POST /api/tasks/:taskId/artifacts` only on explicit click.
// - Deleting a file requires native `<dialog>` confirmation with initial focus on Cancel.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { deferred, open, refusal } from '@/test/harness';
import type { ProjectFileCatalogItem } from '../types.ts';

const agent = {
  id: 'p1',
  name: '控制台研究',
  sources: [],
  logins: [],
  login_mode: 'all',
  machines: [],
  spawn_machines: false,
  moving: 0,
  waiting: 0,
};

const PAGE1_ITEMS: ProjectFileCatalogItem[] = [
  {
    id: 'p:f-md',
    file_id: 'f-md',
    project_id: 'p1',
    source: 'project_file',
    kind: 'doc',
    name: 'architecture-notes.md',
    mime: 'text/markdown',
    size: 2048,
    origin: 'owner',
    summary: '架构总览',
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
    previewable: false,
    is_image: false,
    is_ephemeral: false,
    retention: 'project',
    expires_at: null,
    availability: 'local',
    raw_url: '/api/projects/p1/files/f-md/raw',
    preview_url: null,
  },
  {
    id: 'p:f-html',
    file_id: 'f-html',
    project_id: 'p1',
    source: 'project_file',
    kind: 'artifact',
    name: 'metrics-chart.html',
    mime: 'text/html',
    size: 4096,
    origin: 'router',
    summary: '交互图表',
    created_at: '2026-12-08T00:01:00Z',
    updated_at: '2026-12-08T00:01:00Z',
    previewable: true,
    is_image: false,
    is_ephemeral: false,
    retention: 'project',
    expires_at: null,
    availability: 'local',
    raw_url: '/api/projects/p1/files/f-html/raw',
    preview_url: '/api/projects/p1/files/f-html/preview',
  },
  {
    id: 'a:run-1:remote-bundle.txt',
    source: 'run_artifact',
    kind: 'artifact',
    name: 'remote-bundle.txt',
    task_id: 'task-9',
    task_title: '远端节点编译产物',
    task_revision: 1,
    run_id: 'run-1',
    ref: 'remote-bundle.txt',
    created_at: '2026-12-08T00:02:00Z',
    is_ephemeral: false,
    availability: 'not_retrieved',
    raw_url: null,
  },
];

const PAGE2_ITEMS: ProjectFileCatalogItem[] = [
  {
    id: 'p:f-csv',
    file_id: 'f-csv',
    project_id: 'p1',
    source: 'project_file',
    kind: 'doc',
    name: 'benchmarks.csv',
    mime: 'text/csv',
    size: 512,
    origin: 'worker',
    summary: '基准数据',
    created_at: '2026-12-07T12:00:00Z',
    updated_at: '2026-12-07T12:00:00Z',
    previewable: false,
    is_image: false,
    is_ephemeral: false,
    retention: 'project',
    expires_at: null,
    availability: 'local',
    raw_url: '/api/projects/p1/files/f-csv/raw',
    preview_url: null,
  },
];

const EPHEMERAL_ITEMS: ProjectFileCatalogItem[] = [
  {
    id: 'p:f-tmp',
    file_id: 'f-tmp',
    project_id: 'p1',
    source: 'project_file',
    kind: 'upload',
    name: 'draft-shot.png',
    mime: 'image/png',
    size: 1200,
    origin: 'worker',
    summary: '临时截图',
    created_at: '2026-12-08T00:03:00Z',
    updated_at: '2026-12-08T00:03:00Z',
    previewable: false,
    is_image: true,
    is_ephemeral: true,
    retention: 'temporary',
    expires_at: '2026-12-11T00:03:00Z',
    availability: 'local',
    raw_url: '/api/projects/p1/files/f-tmp/raw',
    preview_url: null,
  },
];

afterEach(() => {
  document.documentElement.removeAttribute('data-ui');
  localStorage.clear();
});

test('file catalog paginates with cursor, isolates ephemeral counts, and selects 3 files without occluding catalog', async () => {
  const { user, calls, reads } = open('#/v1/agents/p1/files', (call) => {
    if (call.path === '/api/projects') return { projects: [agent] };
    if (call.path === '/api/projects/p1/file-catalog?limit=50') {
      return { items: PAGE1_ITEMS, ephemeral_count: 7, next_cursor: 'cursor-page-2' };
    }
    if (call.path === '/api/projects/p1/file-catalog?cursor=cursor-page-2&limit=50') {
      return { items: PAGE2_ITEMS, next_cursor: null };
    }
    if (call.path === '/api/projects/p1/file-catalog?kind=ephemeral&limit=100') {
      return { items: EPHEMERAL_ITEMS, next_cursor: null };
    }
    if (call.path === '/api/projects/p1/files/f-md/raw') {
      return { text: async () => '# 设计标题\n\n正文内容可读。' };
    }
    if (call.path === '/api/tasks/task-9/artifacts' && call.method === 'POST') {
      return { stored: [], problem: '节点离线，产物尚未取回' };
    }
    if (call.path === '/api/projects/p1/files/f-md' && call.method === 'DELETE') {
      return { deleted: true };
    }
    if (call.path === '/api/accounts') return { accounts: [], executors: [], permission_modes: {}, tier_forms: {}, credential_executors: [], account_logins: {} };
    if (call.path === '/api/machines') return { machines: [], invites: [], pools: [] };
    if (call.path === '/api/quota') return { stale_ms: 60_000, logins: [] };
    return undefined;
  });

  const catalog = await screen.findByRole('complementary', { name: '文件与产物' });
  expect(await within(catalog).findByRole('button', { name: /architecture-notes\.md/ })).toBeInTheDocument();

  // Always-visible search box uses Agent terminology.
  expect(within(catalog).getByRole('searchbox', { name: '搜索智能体文件与产物' })).toBeInTheDocument();

  // Persistent count excludes ephemeral; ephemeral has its own separate count pill.
  expect(within(catalog).getByRole('button', { name: /全部持久\s*3/ })).toBeInTheDocument();
  expect(within(catalog).getByRole('button', { name: /临时待清理\s*7/ })).toBeInTheDocument();

  // Zero side-effect writes during catalog browse.
  expect(calls).toEqual([]);

  // Load page 2 via cursor pagination.
  await user.click(within(catalog).getByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(reads).toContain('/api/projects/p1/file-catalog?cursor=cursor-page-2&limit=50'));
  expect(await within(catalog).findByRole('button', { name: /benchmarks\.csv/ })).toBeInTheDocument();

  // Click file #1 (Markdown) -> catalog stays visible, URL syncs `?file=`.
  await user.click(within(catalog).getByRole('button', { name: /architecture-notes\.md/ }));
  await waitFor(() => expect(window.location.hash).toContain('file=p%3Af-md'));
  expect(screen.getByRole('complementary', { name: '文件与产物' })).toBeVisible();

  // Toggle Properties & Outline pane -> displays "智能体文件" without "项目".
  await user.click(screen.getByRole('button', { name: '属性与大纲' }));
  const propsPane = await screen.findByRole('complementary', { name: '属性与大纲' });
  expect(within(propsPane).getByText('智能体文件')).toBeInTheDocument();

  // Click file #2 (HTML Artifact) -> renders strictly sandboxed iframe (`allow-scripts`, NO `allow-same-origin`).
  await user.click(within(catalog).getByRole('button', { name: /metrics-chart\.html/ }));
  await waitFor(() => expect(window.location.hash).toContain('file=p%3Af-html'));
  const preview = await screen.findByRole('region', { name: 'metrics-chart.html' });
  const iframe = preview.querySelector('iframe');
  expect(iframe).not.toBeNull();
  expect(iframe).toHaveAttribute('sandbox', 'allow-scripts');
  expect(iframe!.getAttribute('sandbox')).not.toContain('allow-same-origin');
  expect(screen.getByRole('complementary', { name: '文件与产物' })).toBeVisible();

  // Click file #3 (not_retrieved run artifact) -> honest placeholder + explicit on-demand fetch button.
  await user.click(within(catalog).getByRole('button', { name: /remote-bundle\.txt/ }));
  await waitFor(() => expect(window.location.hash).toContain('file=a%3Arun-1%3Aremote-bundle.txt'));
  expect(await screen.findByText('该产物尚未从执行节点取回到主机')).toBeInTheDocument();
  expect(screen.getByRole('complementary', { name: '文件与产物' })).toBeVisible();

  await user.click(screen.getByRole('button', { name: '按需取回产物' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/tasks/task-9/artifacts',
    method: 'POST',
    body: { run_id: 'run-1' },
  }));
  expect(await screen.findByText('节点离线，产物尚未取回')).toBeVisible();

  // Switch back to file #1 and verify delete requires native `<dialog>` confirmation with Cancel focused.
  await user.click(within(catalog).getByRole('button', { name: /architecture-notes\.md/ }));
  await user.click(await screen.findByRole('button', { name: '删除' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));

  await user.click(within(dialog!).getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(calls).toContainEqual({
    path: '/api/projects/p1/files/f-md',
    method: 'DELETE',
    body: undefined,
  }));
});

test('a file link beyond the first page loads its actual preview without reading ephemeral files', async () => {
  const { reads } = open('#/agents/p1/files?file=f-csv', ({ path }) => {
    if (path.startsWith('/api/projects?') || path === '/api/projects') return { projects: [agent] };
    if (path.endsWith('/file-catalog?limit=50')) return { items: PAGE1_ITEMS, ephemeral_count: 0, next_cursor: 'next' };
    if (path.includes('cursor=next')) return { items: PAGE2_ITEMS, ephemeral_count: 0, next_cursor: null };
    return undefined;
  });
  expect(await screen.findByRole('region', { name: 'benchmarks.csv' })).toBeVisible();
  expect(reads.some(path => path.includes('kind=ephemeral'))).toBe(false);
});

test('a pending or failed catalog does not claim that the library is empty', async () => {
  const request = deferred();
  open('#/agents/p1/files', ({ path }) => {
    if (path.startsWith('/api/projects?') || path === '/api/projects') return { projects: [agent] };
    if (path.endsWith('/file-catalog?limit=50')) return request.promise;
    return undefined;
  });
  const catalog = await screen.findByRole('complementary', { name: '文件与产物' });
  expect(within(catalog).getByText(/加载/)).toBeVisible();
  request.reject(refusal('暂时无法读取文件目录', 503));
  expect(await within(catalog).findByRole('alert')).toHaveTextContent('暂时无法读取文件目录');
  expect(within(catalog).queryByText(/暂无文件/)).toBeNull();
});

test('a missing file link reports the unavailable target after the final page', async () => {
  open('#/agents/p1/files?file=missing', ({ path }) => {
    if (path === '/api/projects' || path === '/api/projects?view=sidebar') return { projects: [agent] };
    if (path.endsWith('/file-catalog?limit=50')) return { items: PAGE1_ITEMS, ephemeral_count: 0, next_cursor: null };
    return undefined;
  });
  expect(await screen.findByText('当前目录中找不到此文件。')).toHaveAttribute('role', 'alert');
  expect(screen.queryByRole('region', { name: 'architecture-notes.md' })).toBeNull();
});

// A filtered catalog cannot supply the all-project deletion set. One failed delete must stay visible.
test('temporary cleanup confirms every project file and reports individual failures', async () => {
  const files = ['a', 'b'].map(id => ({ id, project_id: 'p1', name: id + '.txt', is_ephemeral: true }));
  const { user, calls } = open('#/agents/p1/files', call => {
    if (call.path === '/api/projects') return { projects: [agent] };
    if (call.path.includes('file-catalog')) return { items: [], ephemeral_count: 2, next_cursor: null };
    if (call.path === '/api/projects/p1/files') return { files: [...files, { id:'fixed', is_ephemeral:false }] };
    if (call.method === 'DELETE' && call.path.endsWith('/b?only=ephemeral')) throw refusal('文件正在使用');
    if (call.method === 'DELETE') return { deleted: true };
    return undefined;
  });
  await user.click(await screen.findByRole('button', {name:/临时待清理/}));
  await user.click(await screen.findByRole('button', {name:/清理全部/}));
  const dialog = await screen.findByRole('dialog');
  expect(dialog).toHaveTextContent('a.txt');
  expect(dialog).toHaveTextContent('b.txt');
  expect(calls).toHaveLength(0);
  await user.click(within(dialog).getByRole('button', {name:/清理|删除/}));
  await waitFor(() => expect(calls.filter(c=>c.method==='DELETE').map(c=>c.path)).toEqual(['/api/projects/p1/files/a?only=ephemeral','/api/projects/p1/files/b?only=ephemeral']));
  expect(await screen.findByText(/b.txt.*文件正在使用/)).toBeVisible();
});

// File provenance must survive navigation through the dispatch inspector to the actual diff read.
test('file Diff opens the specified task and round', async () => {
  const item=PAGE1_ITEMS[2]!;
  const {user,reads}=open('#/agents/p1/files',call=>{
    if (call.path==='/api/projects') return {projects:[{...agent,sources:[{id:'repo'}]}]};
    if (call.path.includes('file-catalog')) return {items:[item],next_cursor:null};
    if (call.path==='/api/tasks/task-9') return {task:{id:'task-9',title:'历史任务',state:'done',project_id:'p1'},runs:[{id:'run-1',state:'ended'}],inputs:[]};
    if (call.path.includes('/diff?')) return {source:'none',files:[]};
    return undefined;
  });
  await user.click(await screen.findByRole('button',{name:'属性与大纲'}));
  await user.click(await screen.findByRole('link',{name:'查看任务 Diff'}));
  await waitFor(()=>expect(reads).toContain('/api/tasks/task-9/diff?run=run-1'));
});

test('project search requests matching files outside the first page and shows the project total', async () => {
  const { user, reads } = open('#/agents/p1/files', ({ path }) => {
    if (path === '/api/projects') return { projects: [agent] };
    if (path.includes('file-catalog?')) {
      const q = new URL(path, 'http://local').searchParams.get('q');
      return q ? { items: PAGE2_ITEMS, total: 55, next_cursor: 'next', ephemeral_count: 0 }
        : { items: PAGE1_ITEMS, next_cursor: 'next', ephemeral_count: 0 };
    }
  });
  const search = await screen.findByRole('searchbox', { name: '搜索智能体文件与产物' });
  await user.type(search, 'benchmarks');
  expect(await screen.findByText('找到 55 个文件')).toBeVisible();
  expect(await screen.findByRole('button', { name: /benchmarks.csv/ })).toBeVisible();
  expect(reads.some(path => path.includes('q=benchmarks'))).toBe(true);
});

test('long previews disclose their boundary and a rejected citation exposes the stable reference for manual copy', async () => {
  const { user } = open('#/agents/p1/files', ({ path }) => {
    if (path === '/api/projects') return { projects: [agent] };
    if (path.endsWith('file-catalog?limit=50')) return { items: [PAGE1_ITEMS[0]], next_cursor: null, ephemeral_count: 0 };
  });
  const normalFetch = window.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => url.endsWith('/raw')
    ? Promise.resolve(new Response('x'.repeat(300_000) + 'tail')) : normalFetch(url, init));
  expect(await screen.findByText(/预览已截断，仅展示前 30 万字符/)).toBeVisible();
  expect(screen.getByRole('button', { name: /复制预览/ })).toBeVisible();
  expect(screen.getByRole('link', { name: '下载完整文件' })).toHaveAttribute('href', '/api/projects/p1/files/f-md/raw?download=1');
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
  await user.click(screen.getByRole('button', { name: '复制对话引用' }));
  expect(await screen.findByRole('textbox', { name: '手动复制引用' })).toHaveValue('[architecture-notes.md](tycho-file://f-md)');
  expect(screen.queryByText('已复制引用')).toBeNull();
});

// A gallery can span catalogue pages, but only the active directory's locally readable pictures belong in it.
test('image lightbox navigates the entire filtered directory and returns to its original opener', async () => {
  const picture = (id: string, kind: 'artifact' | 'upload' = 'artifact'): ProjectFileCatalogItem => ({
    ...EPHEMERAL_ITEMS[0]!, id, file_id: id, kind, name: id + '.png', is_ephemeral: false, raw_url: '/raw/' + id,
  });
  const one = picture('first');
  const two = picture('second');
  const upload = picture('other-directory', 'upload');
  const remote = { ...picture('not-local'), availability: 'not_retrieved', raw_url: null };
  const missingUrl = { ...picture('missing-url'), raw_url: null };
  const { user, reads } = open('#/agents/p1/files?q=shot', ({path}) => {
    if (path === '/api/projects') return { projects: [agent] };
    if (path.startsWith('/api/projects/p1/file-catalog?')) {
      const query = new URL(path, 'http://test').searchParams;
      if (query.get('q') !== 'shot') throw new Error('Lost gallery search');
      if (query.get('category') === 'all') return { items: [one, upload], next_cursor: 'other-page' };
      if (query.get('category') === 'artifact') return { items: [one, remote, missingUrl], next_cursor: 'more-rows' };
      if (query.get('category') === 'image' && query.get('kind') === 'artifact') {
        return query.get('cursor') === 'next-image-page' ? { items: [two], next_cursor: null }
          : { items: [one, remote, missingUrl], next_cursor: 'next-image-page' };
      }
    }
  });
  const catalog = await screen.findByRole('complementary', {name:'文件与产物'});
  await user.click(within(catalog).getByRole('button', {name:/交互产物/}));
  await within(catalog).findByRole('button', {name:/not-local.png/});
  expect(reads.some(path => path.includes('category=image'))).toBe(false);
  const opener = (await screen.findAllByRole('button', {name:'全屏缩放'}))[1]!;
  await user.click(opener);
  const dialog = await screen.findByRole('dialog', {name:'first.png'});
  expect(await within(dialog).findByText('1 / 2')).toBeVisible();
  expect(within(dialog).getByRole('button', {name:'上一个'})).toBeDisabled();
  await user.click(within(dialog).getByRole('button', {name:'下一个'}));
  expect(within(dialog).getByRole('img', {name:'second.png'})).toBeVisible();
  expect(within(dialog).getByText('2 / 2')).toBeVisible();
  expect(within(dialog).getByRole('button', {name:'下一个'})).toBeDisabled();
  await user.keyboard('{ArrowRight}');
  expect(dialog).toHaveAccessibleName('second.png');
  await user.keyboard('{ArrowLeft}');
  expect(dialog).toHaveAccessibleName('first.png');
  await user.keyboard('{ArrowRight}{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(opener).toHaveFocus();
  expect(screen.getByRole('region', {name:'first.png'})).toBeVisible();
  expect(reads.some(path => path.includes('cursor=other-page') || path.includes('cursor=more-rows'))).toBe(false);
});

test('a visible comparison range retains both arrow keys and displayed files', async () => {
  const [one, two] = ['one','two'].map(id => ({ ...EPHEMERAL_ITEMS[0]!, id, file_id:id, name:id+'.png',
    raw_url:'/raw/'+id, is_ephemeral:false }));
  const {user} = open('#/agents/p1/files', ({path}) => {
    if (path === '/api/projects') return { projects:[agent] };
    if (path === '/api/projects/p1/file-catalog?limit=50') return { items:[one,two], next_cursor:null };
  });
  await user.click(await screen.findByRole('button', {name:'双图对比'}));
  await user.click(screen.getByRole('button', {name:'滑杆'}));
  const slider = screen.getByRole('slider', {name:'滑杆'});
  slider.focus();
  for (const key of ['ArrowLeft','ArrowRight']) {
    expect(fireEvent.keyDown(slider, {key})).toBe(true);
    expect(slider).toHaveFocus();
    expect(screen.getByRole('region', {name:'one.png'})).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
  }
});

test('complete image gallery uses filtered catalogue order without another read', async () => {
  const image = (id: string, kind: 'artifact' | 'upload') => ({
    ...EPHEMERAL_ITEMS[0]!, id, file_id: id, name: id + '.png', raw_url: '/raw/' + id, is_ephemeral: false, kind,
  });
  const { user, reads } = open('#/agents/p1/files', ({ path }) => {
    if (path === '/api/projects') return { projects: [agent] };
    if (path === '/api/projects/p1/file-catalog?limit=50') return {
      items: [
        { ...image('two', 'artifact'), task_id:'a' }, { ...image('other', 'upload'), task_id:'b' },
        { ...image('one', 'artifact'), task_id:'a' },
      ], next_cursor: null,
    };
  });
  const catalog = await screen.findByRole('complementary', { name: '文件与产物' });
  await user.click(within(catalog).getByRole('button', { name: /交互产物/ }));
  await within(catalog).findByRole('button', { name: /two.png/ });
  const opener = (await screen.findAllByRole('button', { name: '全屏缩放' }))[0]!;
  await user.click(opener);
  const dialog = await screen.findByRole('dialog', { name: 'two.png' });
  expect(within(dialog).getByText('1 / 2')).toBeVisible();
  await user.keyboard('{ArrowRight}');
  expect(dialog).toHaveAccessibleName('one.png');
  expect(within(dialog).getByText('2 / 2')).toBeVisible();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(opener).toHaveFocus());
  await user.click(within(catalog).getByRole('button', { name:'按工作线' }));
  await user.click((await screen.findAllByRole('button', { name:'全屏缩放' }))[0]!);
  const grouped = await screen.findByRole('dialog', { name:'two.png' });
  await user.keyboard('{ArrowRight}');
  expect(grouped).toHaveAccessibleName('one.png');
  expect(within(grouped).getByText('2 / 3')).toBeVisible();
  expect(reads.filter(path => path.includes('file-catalog')).every(path => path.endsWith('?limit=50'))).toBe(true);
});
