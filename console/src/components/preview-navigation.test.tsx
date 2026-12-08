// A preview owns dismissal and gallery navigation only while the reader is inside it.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { expect, test, vi } from 'vitest';
import { Sheet, SheetContent } from './ui/dialog';
import { ImageLightbox } from './artifact-preview';
import { ProjectFilePreview } from './file-preview';
import type { ProjectFileSummary } from '@/lib/types';

const files: ProjectFileSummary[] = ['a.png', 'b.txt', 'c.png'].map((name, i) => ({
  id: String(i), project_id: 'p', name, mime: i === 1 ? 'text/plain' : 'image/png',
  kind: 'upload', origin: 'owner', size: 4, summary: null, message_id: null,
  created_at: '2026-01-01', updated_at: '2026-01-01', is_image: i !== 1,
  is_ephemeral: false, previewable: false,
}));

test('mixed previews stay in one dialog, leave editable controls alone and return to the opener on Escape', async () => {
  const parentKeys = vi.fn();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('body'));
  function Gallery() {
    const [index, select] = useState<number | null>(null);
    return <div onKeyDown={parentKeys}><button onClick={() => select(0)}>open</button>
      <ProjectFilePreview projectId="p" file={index === null ? null : files[index]!}
        onOpenChange={open => { if (!open) select(null); }}
        navigation={{ index: index ?? 0, count: files.length, onSelect: select }}
        footer={<><input aria-label="search"/><input type="range" aria-label="comparison"/></>} />
    </div>;
  }
  try {
    render(<Gallery/>);
    const opener = screen.getByRole('button', { name: 'open' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', {name:'a.png'});
    expect(within(dialog).getByRole('button', { name: '上一个' })).toBeDisabled();
    fireEvent.keyDown(dialog, {key: 'ArrowRight'});
    expect(await screen.findByRole('dialog', {name:'b.txt'})).toBe(dialog);
    for (const input of [screen.getByRole('textbox'), screen.getByRole('slider')]) {
      input.focus();
      expect(fireEvent.keyDown(input, {key:'ArrowRight'})).toBe(true);
      expect(dialog).toHaveAccessibleName('b.txt');
    }
    const next = within(dialog).getByRole('button', {name:'下一个'});
    fireEvent.click(next);
    expect(dialog).toHaveAccessibleName('c.png');
    expect(next).toBeDisabled();
    expect(within(dialog).getByText('3 / 3')).toBeVisible();
    fireEvent.keyDown(dialog,{key:'ArrowLeft'});
    const input = screen.getByRole('textbox');
    input.focus();
    parentKeys.mockClear();
    fireEvent.keyDown(input,{key:'Escape'});
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(parentKeys).not.toHaveBeenCalled();
    await waitFor(() => expect(opener).toHaveFocus());
  } finally { vi.restoreAllMocks(); }
});

test('Escape in a standalone lightbox restores the exact button and keeps the enclosing drawer open', async () => {
  function Drawer() {
    const [drawer, setDrawer] = useState(true);
    const [open, setOpen] = useState(false);
    return <Sheet open={drawer} onOpenChange={setDrawer}>
      <SheetContent title="Files">
        <button onClick={() => setOpen(true)}>photo</button>
        <ImageLightbox open={open} src="/photo" alt="detail" onOpenChange={setOpen}/>
      </SheetContent>
    </Sheet>;
  }
  render(<Drawer/>);
  const opener = await screen.findByRole('button', {name:'photo'});
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole('dialog', {name:'detail'});
  fireEvent.keyDown(within(dialog).getByRole('button', {name:'关闭预览'}), {key:'Escape'});
  await waitFor(() => expect(opener).toHaveFocus());
  expect(screen.queryByRole('dialog', {name:'detail'})).toBeNull();
  expect(screen.getByRole('dialog', {name:'Files'})).toBeVisible();
});
