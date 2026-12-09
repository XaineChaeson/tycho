import { useWikiCopy } from './wiki-copy';
import { useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { post, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, WIKI } from '@/lib/queries';
import type { WikiPageDetail } from '@/lib/types';
import { humanizeDisplayPath, V1Button } from '../primitives';

type EditablePage = WikiPageDetail & {raw_frontmatter?: string};

export function PrivatePageEditor({page, agentId}: {page: EditablePage; agentId: string}) {
  const [params] = useSearchParams();
  const {t} = useI18n();
  const copy = useWikiCopy();
  const client = useQueryClient();
  const [draft, setDraft] = useState<{base: EditablePage; text: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{path: string; commit: string} | null>(null);
  if (params.has('commit')) {
    const current = new URLSearchParams(params);
    current.delete('commit');
    return <Link className="self-center text-xs text-[var(--accent)] hover:underline" to={'?' + current}>{copy('inspector.openCurrent')}</Link>;
  }
  if (page.mutation_version === null) return null;
  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    try {
      const baseHeader = draft.base.raw_frontmatter ?? '';
      const updated = await post<{commit:string}>('/api/wiki/vaults/' + encodeURIComponent(draft.base.vault_id) + '/pages', {
        project_id: agentId, path:draft.base.path, new_content:'---\n' + baseHeader + '---\n' + draft.text,
        base_commit:draft.base.commit_sha, base_content_sha256:draft.base.content_sha256,
        ...(draft.base.mutation_version === null ? {} : {base_mutation_version:draft.base.mutation_version}),
      });
      setSaved({path:draft.base.path, commit:updated.commit});
      setDraft(null);
      await Promise.all([WIKI, [PAGE,'v1-wiki-page',page.vault_id], [PAGE,'v1-wiki-pages',page.vault_id],
        [PAGE,'project-collaboration',agentId], [PAGE,'project-context-preview',agentId]].map(queryKey => client.invalidateQueries({queryKey})));
    } catch (e) {setError(humanizeDisplayPath(messageOf(e)));} finally {setBusy(false);}
  }
  return <>{saved?.path === page.path && saved.commit && <span role="status" className="self-center text-xs">{t('common.saved')} · <code>{saved.commit.slice(0,8)}</code></span>}<Sheet open={draft !== null} onOpenChange={open => {
    if (busy) return;
    setError('');
    setDraft(open ? {base:page, text:page.body} : null);
  }}>
    <SheetTrigger asChild><V1Button size="xs"><Pencil size={13} aria-hidden="true"/>{copy('inspector.edit')}</V1Button></SheetTrigger>
    {draft && <SheetContent title={copy('inspector.edit')} description={humanizeDisplayPath(draft.base.title)}
      footer={<><V1Button disabled={busy} onClick={() => setDraft(null)}>{t('common.cancel')}</V1Button>
        <V1Button variant="primary" disabled={busy || !draft.text.trim() || draft.text === draft.base.body} onClick={() => void save()}>
          {t(busy ? 'common.saving' : 'common.save')}</V1Button></>}>
      <label className="block text-xs font-medium">{copy('inspector.body')}
        <textarea className="mt-2 block min-h-72 w-full resize-y rounded border border-[var(--border-input)] bg-[var(--surface-primary)] p-3 font-mono text-sm"
          value={draft.text} onChange={e => setDraft({...draft,text:e.target.value})} disabled={busy}/>
      </label>
      <p className="mt-2 text-xs text-[var(--fg-secondary)]">{copy('inspector.editBase',{commit:draft.base.commit_sha.slice(0,8)})}</p>
      {error && <p role="alert" className="mt-3 text-sm text-[var(--state-failed)]">{error}</p>}
    </SheetContent>}
  </Sheet></>;
}
