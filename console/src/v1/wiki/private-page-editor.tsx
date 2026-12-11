import { useWikiCopy } from './wiki-copy';
import { useQueryClient } from '@tanstack/react-query';
import { Columns2, Eye, Pencil } from 'lucide-react';
import { useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Markdown, type WikiLinkResolver } from '@/components/markdown';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { post, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, WIKI } from '@/lib/queries';
import type { WikiPageDetail } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Button } from '../primitives';

type EditablePage = WikiPageDetail & {raw_frontmatter?: string};
type EditorMode = 'write' | 'split' | 'preview';

export function PrivatePageEditor({page, agentId, wikiLink}: {wikiLink:WikiLinkResolver; page: EditablePage; agentId: string}) {
  const [params] = useSearchParams();
  const {t} = useI18n();
  const copy = useWikiCopy();
  const client = useQueryClient();
  const textareaId = useId();
  const [draft, setDraft] = useState<{base: EditablePage; text: string} | null>(null);
  const [mode, setMode] = useState<EditorMode>('split');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<{path: string; commit: string} | null>(null);
  if (params.has('commit')) {
    const current = new URLSearchParams(params);
    current.delete('commit');
    return <Link className="self-center text-xs text-[var(--accent)] hover:underline" to={'?' + current}>{copy('inspector.openCurrent')}</Link>;
  }
  if (page.mutation_version === null) return null;
  const dirty = Boolean(draft && draft.text !== draft.base.body);
  const lineCount = draft ? (draft.text ? draft.text.split('\n').length : 0) : 0;
  const charCount = draft ? draft.text.length : 0;
  async function save() {
    if (!draft || busy || !draft.text.trim() || draft.text === draft.base.body) return;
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
  const modes: { id: EditorMode; label: string; icon: typeof Pencil; wideOnly?: boolean }[] = [
    { id: 'write', label: copy('inspector.modeWrite'), icon: Pencil },
    { id: 'split', label: copy('inspector.modeSplit'), icon: Columns2, wideOnly: true },
    { id: 'preview', label: copy('inspector.modePreview'), icon: Eye },
  ];
  return <>{saved?.path === page.path && saved.commit && <span role="status" className="self-center text-xs">{t('common.saved')} · <code>{saved.commit.slice(0,8)}</code></span>}<Sheet open={draft !== null} onOpenChange={open => {
    if (busy) return;
    setError('');
    setDraft(open ? {base:page, text:page.body} : null);
    if (open) setMode('split');
  }}>
    <SheetTrigger asChild><V1Button size="xs"><Pencil size={13} aria-hidden="true"/>{copy('inspector.edit')}</V1Button></SheetTrigger>
    {draft && <SheetContent
      data-slot="v1-wiki-private-editor"
      data-dirty={dirty ? 'true' : 'false'}
      className="w-[min(1080px,96vw)]"
      bodyClassName="@container/private-editor flex min-h-0 flex-1 flex-col overflow-hidden p-0"
      title={<>{copy('inspector.edit')}{dirty && <span aria-hidden="true" className="ms-2 inline-block size-1.5 rounded-full bg-[var(--accent)] align-middle" />}</>}
      description={humanizeDisplayPath(draft.base.title)}
      footer={<>
        <span className="me-auto text-xs text-[var(--fg-secondary)] tabular-nums">
          {copy('inspector.editBase', {commit: draft.base.commit_sha.slice(0, 8)})}
          {dirty ? <> · <span className="font-medium text-[var(--accent)]">{copy('at.dirty')}</span></> : null}
        </span>
        <V1Button disabled={busy} onClick={() => setDraft(null)}>{t('common.cancel')}</V1Button>
        <V1Button variant="primary" disabled={busy || !draft.text.trim() || !dirty} onClick={() => void save()}>
          {t(busy ? 'common.saving' : 'common.save')}</V1Button>
      </>}>
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-5 py-2 text-xs">
        <div role="group" aria-label={copy('inspector.edit')} className="inline-flex items-center gap-0.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-section)] bg-[var(--surface-primary)] p-0.5">
          {modes.map(({ id, label, icon: Icon, wideOnly }) => (
            <button
              key={id}
              type="button"
              aria-pressed={mode === id}
              onClick={() => setMode(id)}
              className={cn(
                'inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-2 text-xs font-medium transition-[background-color,color] duration-[75ms]',
                wideOnly && 'hidden @min-[44rem]/private-editor:inline-flex',
                mode === id
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
              )}
            >
              <Icon className="size-3.5" aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
        <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
          {copy('inspector.lineCount', { lines: lineCount, chars: charCount })}
        </span>
      </div>
      {error && <p role="alert" className="mx-5 mt-3 flex-none rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">{error}</p>}
      <div className={cn(
        'grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] divide-[var(--border-subtle)] overflow-hidden',
        mode === 'split' && '@min-[44rem]/private-editor:grid-cols-2 @min-[44rem]/private-editor:divide-x',
      )}>
        {mode !== 'preview' && (
          <div className="flex min-h-0 flex-col bg-[var(--surface-primary)] p-4 sm:p-5">
            <label htmlFor={textareaId} className="sr-only">{copy('inspector.body')}</label>
            <textarea
              id={textareaId}
              className="min-h-0 w-full flex-1 resize-none rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-3.5 font-mono text-[13px] leading-6 text-[var(--fg-primary)] overscroll-contain focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)]"
              value={draft.text}
              onChange={e => setDraft({...draft,text:e.target.value})}
              onKeyDown={event => {
                if ((event.metaKey || event.ctrlKey) && (event.key === 's' || event.key === 'Enter')) {
                  event.preventDefault();
                  void save();
                }
              }}
              disabled={busy}
            />
          </div>
        )}
        {mode !== 'write' && (
          <div
            data-slot="v1-wiki-private-preview"
            className={cn(
              'v1-doc-prose min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] bg-[var(--surface-primary)] px-6 py-5',
              mode === 'split' && 'hidden @min-[44rem]/private-editor:block',
            )}
          >
            {draft.text.trim()
              ? <Markdown wikiLink={link => ({...wikiLink(link), target:'_blank'})} text={draft.text} projectId={agentId} />
              : <p className="text-xs text-[var(--fg-tertiary)]">{copy('inspector.previewEmpty')}</p>}
          </div>
        )}
      </div>
    </SheetContent>}
  </Sheet></>;
}
