// A chat citation must carry original bytes and a real project-file identity.
import { describe, expect, it, vi } from 'vitest';
import { attachCatalogFile, cleanFileText } from '@/lib/file-reference';
import type { ProjectFileCatalogItem } from '../types';

describe('file references', () => {
  it('removes provenance markers from display text', () => {
    expect(cleanFileText('核验截图 [task:01J00000000000000000000000][run:01J00000000000000000000001]')).toBe('核验截图');
  });

  it('copies registered bytes with their image MIME into a draft project file', async () => {
    const item: ProjectFileCatalogItem = { id:'a:r:shot.png', name:'shot.png', source:'run_artifact',
      run_id:'r', task_id:'t', kind:'artifact', created_at:'', is_ephemeral:false, availability:'local',
      raw_url:'/api/runs/r/artifact?name=shot.png' };
    const bytes = new Uint8Array([137,80,78,71,13,10,26,10]);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('/artifact?')) return new Response(bytes);
      expect(url).toBe('/api/projects/p/files');
      expect(init?.headers).toMatchObject({ 'X-File-Mime':'image/png', 'X-File-Draft':'1' });
      expect(await (init!.body as File).arrayBuffer()).toEqual(bytes.buffer);
      return Response.json({ file:{ id:'uploaded',project_id:'p' } });
    });
    try { expect((await attachCatalogFile('p', item)).id).toBe('uploaded'); }
    finally { fetcher.mockRestore(); }
  });
});
