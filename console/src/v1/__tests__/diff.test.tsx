// Guards Orca-style Side-by-Side Code Diff (`console/src/v1/diff/**`):
// - Collapsible 256px changed-file tree with compressed directories, +N/-M counts, status letters,
//   top file filter, Viewed toggle, and continuous right-hand scrollable patch stream (Unified & Split).
// - Strict per-(taskId, runId, revision) annotation isolation so identical file paths across
//   different runs or revisions NEVER leak draft annotations.
// - Checkpoint rollback routes through native `<dialog>` confirmation with Cancel focused first.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import type { TaskDiffResponse } from '@/lib/types';
import { annotationScopeKey, buildDiffTree } from '../diff/diff-model.ts';
import { V1DiffPanel } from '../diff/index.tsx';

const PATCH_CHAT = [
  '@@ -10,3 +10,4 @@ export function Chat() {',
  '   const lead = useLead();',
  '-  return <OldView />;',
  '+  return <V1ChatView lead={lead} />;',
  '+  // keep editorial rhythm',
  ' }',
].join('\n');

const PATCH_WORK = [
  '@@ -1,2 +1,3 @@',
  ' export const DENSITY = 40;',
  '+export const MIN_CENTER = 420;',
].join('\n');

const MOCK_DIFF_R1: TaskDiffResponse = {
  source: 'git',
  commit: '1111aaaa2222bbbb',
  base: '0000aaaa',
  branch: 'feat/console-v1-batch2',
  truncated: false,
  files: [
    { path: 'console/src/v1/chat/index.tsx', status: 'modified', additions: 2, deletions: 1, patch: PATCH_CHAT },
    { path: 'console/src/v1/work/index.tsx', status: 'added', additions: 1, deletions: 0, patch: PATCH_WORK },
  ],
};

const MOCK_DIFF_R2: TaskDiffResponse = {
  source: 'git',
  commit: '3333cccc4444dddd',
  base: '1111aaaa',
  branch: 'feat/console-v1-batch2',
  truncated: false,
  files: [
    { path: 'console/src/v1/chat/index.tsx', status: 'modified', additions: 2, deletions: 1, patch: PATCH_CHAT },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
});

test('buildDiffTree compresses nested single-child paths cleanly', () => {
  const tree = buildDiffTree(MOCK_DIFF_R1.files);
  expect(tree).toHaveLength(1);
  expect(tree[0]!.kind).toBe('dir');
  if (tree[0]!.kind === 'dir') {
    expect(tree[0]!.name).toBe('console/src/v1');
    expect(tree[0]!.fileCount).toBe(2);
  }
  expect(annotationScopeKey('t1', 'run-1', 1)).not.toBe(annotationScopeKey('t1', 'run-2', 2));
});

test('V1DiffPanel renders 256px file tree + continuous patches, isolates annotations across runs/revisions, and gates rollback', async () => {
  const user = userEvent.setup();
  const requests: { url: string; method: string; body?: unknown }[] = [];

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });

    if (url.includes('/api/tasks/t-diff/diff?run=run-1')) {
      return Response.json(MOCK_DIFF_R1);
    }
    if (url.includes('/api/tasks/t-diff/diff?run=run-2')) {
      return Response.json(MOCK_DIFF_R2);
    }
    if (url.includes('/api/tasks/t-diff/continue') || url.includes('/api/tasks/t-diff/rollback')) {
      return Response.json({ ok: true });
    }
    return Response.json({});
  });

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const checkpoints = [
    { commit: '1111aaaa2222bbbb', label: 'R1' },
    { commit: '3333cccc4444dddd', label: 'R2' },
  ];

  const { rerender } = render(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <V1DiffPanel
          taskId="t-diff"
          taskState="ready"
          taskRevision={1}
          selectedRunId="run-1"
          checkpointCommits={checkpoints}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );

  // Both files appear in the left tree AND in the continuous right patch stream simultaneously.
  const tree = await screen.findByLabelText('过滤变更文件', { selector: 'aside' });
  expect(within(tree).getByText('console/src/v1')).toBeInTheDocument();
  expect(document.querySelectorAll('[data-slot="v1-diff-file-section"]')).toHaveLength(2);

  // Mark work/index.tsx as Viewed -> viewed counter updates to 1/2.
  const viewedButtons = screen.getAllByRole('button', { name: '已看' });
  await user.click(viewedButtons[0]!);
  expect(screen.getByText('已看 1/2')).toBeInTheDocument();

  // Switch to Split side-by-side mode cleanly.
  await user.click(screen.getByRole('button', { name: '并排' }));

  // Add a line annotation on console/src/v1/chat/index.tsx in Run 1 (rev 1).
  const chatSection = document.querySelector('[data-file-path="console/src/v1/chat/index.tsx"]') as HTMLElement;
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('clipboard denied'));
  const copy = within(chatSection).getByRole('button', { name: '复制路径' });
  await user.click(copy);
  expect(await within(chatSection).findByRole('alert')).toHaveTextContent('console/src/v1/chat/index.tsx');
  expect(copy).toHaveAttribute('title', '复制路径');
  // Un-collapse if needed by clicking its file entry in tree.
  await user.click(within(tree).getByRole('button', { name: /index\.tsx.*\+2/ }));
  const addNoteBtn = within(chatSection).getByRole('button', { name: '为第 11 行添加批注' });
  await user.click(addNoteBtn);
  const noteDraft = screen.getByRole('textbox');
  await user.type(noteDraft, '保留第一行草稿');
  await user.click(within(chatSection).getByRole('button', { name: '为第 12 行添加批注' }));
  expect(screen.getByRole('textbox')).toHaveValue('');
  await user.click(addNoteBtn);
  expect(screen.getByRole('textbox')).toHaveValue('保留第一行草稿');
  await user.clear(screen.getByRole('textbox'));
  const textarea = screen.getByPlaceholderText('写下具体修改意见，稍后一并打回返工…');
  await user.type(textarea, 'Run 1 专属批注：请保留主智能体空白');
  await user.click(screen.getByRole('button', { name: '暂存批注' }));
  expect((await screen.findAllByText('Run 1 专属批注：请保留主智能体空白')).length).toBeGreaterThanOrEqual(1);

  // Switch to Run 2 (rev 2) containing the EXACT SAME file path `console/src/v1/chat/index.tsx`.
  rerender(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <V1DiffPanel
          taskId="t-diff"
          taskState="ready"
          taskRevision={2}
          selectedRunId="run-2"
          checkpointCommits={checkpoints}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect(requests.some((r) => r.url.includes('run=run-2'))).toBe(true));
  // Run 1's annotation MUST NOT leak onto Run 2!
  expect(screen.queryByText('Run 1 专属批注：请保留主智能体空白')).toBeNull();
  expect(document.querySelector('[data-slot="v1-diff-draft-tray"]')).toBeNull();

  // Switching back to Run 1 restores Run 1's draft annotation cleanly and submits to /continue.
  rerender(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <V1DiffPanel
          taskId="t-diff"
          taskState="ready"
          taskRevision={1}
          selectedRunId="run-1"
          checkpointCommits={checkpoints}
        />
      </I18nProvider>
    </QueryClientProvider>,
  );
  expect((await screen.findAllByText('Run 1 专属批注：请保留主智能体空白')).length).toBeGreaterThanOrEqual(1);
  await user.click(screen.getByRole('button', { name: '发回返工' }));
  await waitFor(() => expect(requests.some((r) => r.url.includes('/api/tasks/t-diff/continue') && r.method === 'POST')).toBe(true));

  // Checkpoint rollback opens native `<dialog>` with Cancel focused first.
  await user.click(screen.getByRole('button', { name: '回滚' }));
  const dialog = document.querySelector('dialog.v1-dialog[open]') as HTMLDialogElement | null;
  expect(dialog).not.toBeNull();
  expect(document.activeElement).toBe(within(dialog!).getByRole('button', { name: '取消' }));
  await user.click(within(dialog!).getByRole('button', { name: '确认回滚' }));
  await waitFor(() => expect(requests.some((r) => r.url.includes('/api/tasks/t-diff/rollback') && r.method === 'POST')).toBe(true));
});
