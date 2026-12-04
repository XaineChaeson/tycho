// Guards against deleted attachments vanishing from history, stale links downloading a 404,
// and a network or image decoder error being reported as confirmed expiry.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ItemView } from './conversation.tsx';
import { Markdown } from './markdown.tsx';
import { conversationItems } from '@/lib/conversation';
import type { Message, ProjectFileSummary } from '@/lib/types';
import { projectFilesQuery } from '@/lib/queries';
import { deferred } from '@/test/harness';

const screenshot: ProjectFileSummary = {
  id: 'screenshot', project_id: 'p1', name: '验收.png', mime: 'image/png', size: 256,
  kind: 'upload', origin: 'worker', summary: null, message_id: null,
  created_at: '2026-11-21', updated_at: '2026-11-21', previewable: false, is_image: true,
  is_ephemeral: true,
};
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
afterEach(() => vi.unstubAllGlobals());

test('historical messages keep one placeholder per missing attachment, including a cited file', () => {
  const messages: Message[] = [
    { id: 'a', direction: 'in', external_id: 'a', state: 'received', text: '',
      expired_attachment_ids: ['removed'], attachments: [{ ...screenshot, unavailable: true }] },
    { id: 'b', direction: 'out', external_id: 'reply:a', state: null,
      text: '[草稿.jpg](tycho-file://cited)', expired_attachment_ids: ['cited', 'uncited'] },
  ];
  const items = conversationItems({ messages, changes: new Map(), approvals: [], sending: null });
  const query = client();
  query.setQueryData(projectFilesQuery('p1').queryKey, { files: [] });
  const { container } = render(<QueryClientProvider client={query}>
    {items.map((item) => <ItemView key={item.key} projectId="p1" item={item} />)}
  </QueryClientProvider>);
  expect(screen.getAllByText('附件已过期清理')).toHaveLength(4);
  expect(container).toHaveTextContent('验收.png');
  expect(container).toHaveTextContent('草稿.jpg');
  expect(container.querySelector('a, img, iframe')).toBeNull();
});

test('inline files wait for the directory and only report expiration after a successful lookup', async () => {
  const answer = deferred<Response>();
  vi.stubGlobal('fetch', vi.fn(() => answer.promise));
  const { container } = render(<QueryClientProvider client={client()}>
    <Markdown projectId="p1" text="[示意图](tycho-file://gone)" />
  </QueryClientProvider>);
  expect(container).toHaveTextContent('示意图');
  expect(screen.queryByText('附件已过期清理')).toBeNull();
  expect(container.querySelector('a')).toBeNull();
  answer.resolve(Response.json({ error: '暂时无法读取' }, { status: 503 }));
  await screen.findByText(/暂时无法读取/);
  expect(screen.queryByText('附件已过期清理')).toBeNull();
});

test('a known missing blob keeps its filename for document, download, and artifact links', () => {
  const query = client();
  const files = ['notes.txt', 'export.zip', 'report.html'].map((name, i) => ({
    ...screenshot, id: String(i), name, mime: ['text/plain', 'application/zip', 'text/html'][i],
    is_image: false, previewable: i === 2, unavailable: true,
  }));
  query.setQueryData(projectFilesQuery('p1').queryKey, { files });
  const { container } = render(<QueryClientProvider client={query}>
    <Markdown projectId="p1" text="[文档](tycho-file://0) / [下载](tycho-file://1) / [预览](tycho-file://2)" />
  </QueryClientProvider>);
  expect(screen.getAllByText('附件已过期清理')).toHaveLength(3);
  for (const file of files) expect(container).toHaveTextContent(file.name);
  expect(container.querySelector('iframe, button, a')).toBeNull();
});

test('a document removed after its message loaded shows the expiry in the preview', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  const query = client();
  query.setQueryData(projectFilesQuery('p1').queryKey, { files: [{
    ...screenshot, is_image: false, name: 'notes.txt', mime: 'text/plain',
  }] });
  render(<QueryClientProvider client={query}>
    <Markdown projectId="p1" text="[文档](tycho-file://screenshot)" />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: '文档' }));
  await screen.findByText('附件已过期清理');
  expect(screen.getByRole('dialog').querySelector('a')).toBeNull();
});

test.each([404, 503])('image load failure replaces broken thumbnails and Markdown images (HTTP %s)', async (status) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })));
  const query = client();
  query.setQueryData(projectFilesQuery('p1').queryKey, { files: [screenshot] });
  const { container } = render(<QueryClientProvider client={query}>
    <ItemView projectId="p1" item={{ key: 'old', kind: 'mine', text: '', attachments: [screenshot] }} />
    <Markdown projectId="p1" text="[当时的截图](tycho-file://screenshot)" />
  </QueryClientProvider>);
  for (const img of screen.getAllByRole('img')) fireEvent.error(img);
  await waitFor(() => expect(screen.getAllByText(status === 404 ? '附件已过期清理' : '无法显示图片')).toHaveLength(2));
  expect(container.querySelector('img, a')).toBeNull();
  expect(container).toHaveTextContent('验收.png');
  if (status !== 404) expect(screen.queryByText('附件已过期清理')).toBeNull();
});

test('an image removed between thumbnail and zoom falls back in its original bubble', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  render(<ItemView projectId="p1" item={{ key: 'old', kind: 'mine', text: '', attachments: [screenshot] }} />);
  fireEvent.click(screen.getByRole('button', { name: /验收.png/ }));
  fireEvent.error(within(screen.getByRole('dialog')).getByRole('img'));
  await screen.findByText('附件已过期清理');
  expect(screen.queryByRole('img')).toBeNull();
});
