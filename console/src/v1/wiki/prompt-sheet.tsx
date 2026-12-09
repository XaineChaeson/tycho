import { useWikiCopy } from './wiki-copy';
import { useMemo, useState } from 'react';
import { CodeXml, Search } from 'lucide-react';
import { CopyButton } from '@/components/bits';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import type { AssembledContext } from '@/lib/context-preview';

import { humanizeDisplayPath, V1Button } from '../primitives';

export function PromptSheet({ preview }: { preview: AssembledContext }) {

  const copy = useWikiCopy();
  const [query, setQuery] = useState('');
  const text = preview.assembled_prompt_preview;
  const sections = useMemo(() => {
    // Service offsets count Unicode code points; JS string offsets count UTF-16 code units.
    const chars = Array.from(text);
    return preview.sections.map(section => ({
      ...section, shown: humanizeDisplayPath(chars.slice(section.start_char, section.end_char).join('')),
    }));
  }, [text, preview.sections]);
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped ? new RegExp('(' + escaped + ')', 'iu') : null;
  const results = sections.map(section => ({ ...section, words: pattern ? section.shown.split(pattern) : [section.shown] }))
    .filter(section => !pattern || section.words.length > 1);
  return <Sheet onOpenChange={open => { if (!open) setQuery(''); }}>
    <SheetTrigger asChild><V1Button variant="primary" size="md"><CodeXml size={16} aria-hidden="true" />{copy('inspector.raw')}</V1Button></SheetTrigger>
    <SheetContent title={copy('inspector.raw')} description={copy('inspector.rawNote')} className="w-[min(56rem,100%)]"
      bodyClassName="flex flex-col overflow-hidden p-0">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3">
        <label className="flex min-w-0 flex-1 items-center gap-2 rounded border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2">
          <Search size={14} aria-hidden="true" />
          <input type="search" autoComplete="off" aria-label={copy('inspector.searchRaw')} placeholder={copy('inspector.searchRaw')}
            className="h-8 min-w-0 flex-1 bg-transparent" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <CopyButton value={text} valueName="Prompt" label={copy('inspector.copyRaw')} showLabel />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5">
        {results.length === 0 && <p role="status" className="py-5 text-sm">{copy('inspector.noMatches')}</p>}
        {results.map(section => <section key={section.start_char} className="border-b border-[var(--border-subtle)] py-4">
          <h3 className="mb-2 flex items-baseline justify-between gap-2 text-xs font-semibold">
            {section.label}<span className="font-mono font-normal text-[var(--fg-secondary)]">{section.start_char}–{section.end_char}</span>
          </h3>
          <pre className="m-0 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{section.words.map((word, i) => i % 2
            ? <mark key={i} className="bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]">{word}</mark> : word)}</pre>
        </section>)}
      </div>
    </SheetContent>
  </Sheet>;
}
