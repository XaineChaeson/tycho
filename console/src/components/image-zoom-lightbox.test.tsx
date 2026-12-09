// Guards the shared ImageLightbox across mobile touch gestures, desktop keyboard/wheel zoom,
// bounded dragging, multi-image auto-reset, and task deliverable gallery mounting.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { expect, test } from 'vitest';
import type { ProjectFileSummary, Run, TaskPage } from '@/lib/types';
import { RunDelivery } from '@/v1/run-delivery';
import { ImageLightbox } from './artifact-preview';

function stubStageRect(stage: HTMLElement, width = 390, height = 844) {
  stage.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
}

test('ImageLightbox supports double-click 1x<->2.5x, keyboard +/-/0, floating controls, and gallery zoom reset', async () => {
  const pics = [
    { src: '/api/projects/p1/files/img-1/raw', alt: '宽屏实拍 A' },
    { src: '/api/projects/p1/files/img-2/raw', alt: '宽屏实拍 B' },
  ];
  function Harness() {
    const [idx, setIdx] = useState(0);
    return (
      <ImageLightbox
        open
        src={pics[idx]!.src}
        alt={pics[idx]!.alt}
        onOpenChange={() => {}}
        navigation={{ index: idx, count: pics.length, onSelect: setIdx }}
      />
    );
  }

  render(<Harness />);
  const dialog = await screen.findByRole('dialog', { name: '宽屏实拍 A' });
  const stage = dialog.querySelector('[data-slot="lightbox-stage"]') as HTMLElement;
  expect(stage).not.toBeNull();
  stubStageRect(stage, 1280, 800);

  const readout = dialog.querySelector('[data-slot="lightbox-zoom-level"]') as HTMLElement;
  expect(readout).toHaveTextContent('100%');

  // Floating controls expose zoom in/out, reset, open original in new tab, download, and close.
  const openNewTab = within(dialog).getByRole('link', { name: '新标签打开原图' });
  expect(openNewTab).toHaveAttribute('href', pics[0]!.src);
  expect(openNewTab).toHaveAttribute('target', '_blank');
  expect(within(dialog).getByRole('link', { name: '下载原图' })).toHaveAttribute('href', pics[0]!.src);
  expect(within(dialog).getByRole('button', { name: '关闭预览' })).toBeVisible();

  // Double-click zooms cleanly to 2.5x (250%) and second double-click resets to 100%.
  fireEvent.doubleClick(stage, { clientX: 640, clientY: 400 });
  expect(readout).toHaveTextContent('250%');
  expect(stage).toHaveAttribute('data-zoom-scale', '2.50');

  fireEvent.doubleClick(stage, { clientX: 640, clientY: 400 });
  expect(readout).toHaveTextContent('100%');

  // Keyboard `+`, `-`, `0` adjust zoom accurately.
  fireEvent.keyDown(dialog, { key: '+' });
  expect(readout).toHaveTextContent('150%');
  fireEvent.keyDown(dialog, { key: '+' });
  expect(readout).toHaveTextContent('200%');
  fireEvent.keyDown(dialog, { key: '-' });
  expect(readout).toHaveTextContent('150%');
  fireEvent.keyDown(dialog, { key: '0' });
  expect(readout).toHaveTextContent('100%');

  // Zoom in, then switch gallery image -> zoom must automatically reset to 100%.
  fireEvent.click(within(dialog).getByRole('button', { name: '放大' }));
  expect(readout).toHaveTextContent('150%');
  fireEvent.click(within(dialog).getByRole('button', { name: '下一个' }));
  expect(dialog).toHaveAccessibleName('宽屏实拍 B');
  expect(dialog.querySelector('[data-slot="lightbox-zoom-level"]')).toHaveTextContent('100%');
});

test('ImageLightbox supports two-finger touch pinch zoom (1x-5x), touch double-tap, and bounded single-finger pan', async () => {
  render(<ImageLightbox open src="/shot.png" alt="手机实拍" onOpenChange={() => {}} />);
  const dialog = await screen.findByRole('dialog', { name: '手机实拍' });
  const stage = dialog.querySelector('[data-slot="lightbox-stage"]') as HTMLElement;
  stubStageRect(stage, 390, 844);

  // Two-finger pinch from 100px apart to 250px apart -> 250%.
  fireEvent.pointerDown(stage, { pointerId: 1, pointerType: 'touch', clientX: 145, clientY: 420 });
  fireEvent.pointerDown(stage, { pointerId: 2, pointerType: 'touch', clientX: 245, clientY: 420 });
  fireEvent.pointerMove(stage, { pointerId: 1, pointerType: 'touch', clientX: 70, clientY: 420 });
  fireEvent.pointerMove(stage, { pointerId: 2, pointerType: 'touch', clientX: 320, clientY: 420 });
  fireEvent.pointerUp(stage, { pointerId: 1, pointerType: 'touch', clientX: 70, clientY: 420 });
  fireEvent.pointerUp(stage, { pointerId: 2, pointerType: 'touch', clientX: 320, clientY: 420 });

  expect(dialog.querySelector('[data-slot="lightbox-zoom-level"]')).toHaveTextContent('250%');

  // Single-finger drag shifts pan offset within clamped viewport bounds (maxX = (390*2.5 - 390)/2 = 292.5).
  fireEvent.pointerDown(stage, { pointerId: 3, pointerType: 'touch', clientX: 200, clientY: 420 });
  fireEvent.pointerMove(stage, { pointerId: 3, pointerType: 'touch', clientX: 1000, clientY: 420 });
  fireEvent.pointerUp(stage, { pointerId: 3, pointerType: 'touch', clientX: 1000, clientY: 420 });
  expect(Number(stage.getAttribute('data-pan-x'))).toBeLessThanOrEqual(293);
  expect(Number(stage.getAttribute('data-pan-x'))).toBeGreaterThan(0);

  // Touch double-tap resets cleanly back to 100%.
  fireEvent.pointerDown(stage, { pointerId: 4, pointerType: 'touch', clientX: 195, clientY: 420 });
  fireEvent.pointerUp(stage, { pointerId: 4, pointerType: 'touch', clientX: 195, clientY: 420 });
  fireEvent.pointerDown(stage, { pointerId: 5, pointerType: 'touch', clientX: 196, clientY: 421 });
  fireEvent.pointerUp(stage, { pointerId: 5, pointerType: 'touch', clientX: 196, clientY: 421 });
  expect(dialog.querySelector('[data-slot="lightbox-zoom-level"]')).toHaveTextContent('100%');
});

test('RunDelivery mounts deliverable screenshots into the shared multi-image zoom lightbox', async () => {
  const deliverables: ProjectFileSummary[] = [
    {
      id: 'shot-1',
      project_id: 'p1',
      name: 'desktop-after.png',
      mime: 'image/png',
      size: 20480,
      kind: 'artifact',
      origin: 'worker',
      summary: null,
      message_id: null,
      created_at: '2026-12-10T01:00:00Z',
      updated_at: '2026-12-10T01:00:00Z',
      is_image: true,
      is_ephemeral: true,
      previewable: false,
    },
    {
      id: 'shot-2',
      project_id: 'p1',
      name: 'mobile-after.png',
      mime: 'image/png',
      size: 16384,
      kind: 'artifact',
      origin: 'worker',
      summary: null,
      message_id: null,
      created_at: '2026-12-10T01:01:00Z',
      updated_at: '2026-12-10T01:01:00Z',
      is_image: true,
      is_ephemeral: true,
      previewable: false,
    },
  ];
  const run: Run = {
    id: 'run-1',
    task_id: 't1',
    task_revision: 1,
    login_id: null,
    host: 'srv-1',
    session_ref: null,
    state: 'ended',
    exit_kind: 'completed',
    executor: 'codex',
    receipt: { status: 'done', summary: '验收完成' },
    error: null,
    created_at: '2026-12-10T01:00:00Z',
    started_at: '2026-12-10T01:00:00Z',
    ended_at: '2026-12-10T01:02:00Z',
  };
  const data = {
    task: { id: 't1', project_id: 'p1', title: '交付实拍', state: 'done', source: null, source_state: null, source_label: null },
    runs: [run],
    inputs: [],
    approvals: [],
    deliverables,
    releases: { version: '1.3', last: null, intent: null, attempting: false, fetch: null, packages: [] },
  } as unknown as TaskPage;

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RunDelivery data={data} run={run} />
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const thumbBtn = screen.getByRole('button', { name: '放大预览：desktop-after.png' });
  fireEvent.click(thumbBtn);

  const dialog = await screen.findByRole('dialog', { name: 'desktop-after.png' });
  expect(within(dialog).getByText('1 / 2')).toBeVisible();
  expect(within(dialog).getByRole('img', { name: 'desktop-after.png' })).toHaveAttribute('src', '/api/projects/p1/files/shot-1/raw');

  fireEvent.click(within(dialog).getByRole('button', { name: '下一个' }));
  expect(dialog).toHaveAccessibleName('mobile-after.png');
  expect(within(dialog).getByText('2 / 2')).toBeVisible();
});
