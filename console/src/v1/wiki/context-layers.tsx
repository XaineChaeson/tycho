import { useWikiCopy } from './wiki-copy';
import type { ContextEffectiveMode, ProjectKnowledgeAccess } from '@shared/collaboration.ts';
import { BookOpen, FileText, Layers, SquareTerminal } from 'lucide-react';
import { Link } from 'react-router';
import type { AssembledContext, PreviewSkill } from '@/lib/context-preview';
import { useI18n } from '@/lib/i18n';
import { humanizeDisplayPath, V1Badge } from '../primitives';

export const modes: Record<ContextEffectiveMode, string> = {
  resident: 'proj.collab.modeResident', folded_to_catalog: 'proj.collab.modeFolded', catalog: 'proj.collab.modeCatalog',
  snapshot_file: 'proj.collab.modeSnapshot', native_synced: 'proj.collab.modeNative',
  clipped: 'proj.collab.modeClipped', dropped: 'proj.collab.modeDropped',
};
const exposureLabel = {
  native_discovery: 'inspector.native', round_snapshot: 'inspector.snapshot', catalog_index: 'inspector.catalogSkill',
} as const satisfies Record<PreviewSkill['exposure'], string>;
const heading = 'mb-3 flex items-center gap-2 text-sm font-semibold';
const intro = 'text-xs leading-relaxed text-[var(--fg-secondary)]';
const section = 'min-w-0 border-t border-[var(--border-subtle)] py-5';
const snippet = 'mt-2 max-h-96 overflow-auto rounded bg-[var(--surface-subtle)] p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere';

export function ContextLayers({preview, agentId, vaults}: {
  preview: AssembledContext; agentId: string; vaults: ProjectKnowledgeAccess['wiki_vaults'];
}) {
  const {t, locale} = useI18n();
  const copy = useWikiCopy();
  const charter = preview.layers.find(l => l.kind === 'charter');
  const pages = preview.layers.flatMap(l => l.kind === 'wiki_catalog' || l.kind === 'resident_wiki' ? l.items : []);
  const pageSizes = new Map(vaults.flatMap(vault =>
    [...vault.resident, ...vault.on_demand_pages].map(page => [JSON.stringify([vault.id, page.path, vault.effective_commit]), page.bytes] as const)));
  const skills = preview.layers.find(l => l.kind === 'skills')?.items ?? [];
  const runtime = preview.layers.find(l => l.kind === 'tools_and_runtime');
  const tasks = preview.layers.find(l => l.kind === 'task_brief');
  const diagnostics = preview.diagnostics.flatMap(d => d.entries);
  return <div className="grid min-w-0 gap-x-8 wide:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
    <div className="min-w-0">
      <section className={section}>
        <h3 className={heading}><SquareTerminal size={17} aria-hidden="true" />{copy('inspector.system')}</h3>
        {charter?.preview_text ? <>
          <p className="max-w-prose line-clamp-2 text-sm leading-relaxed text-[var(--fg-secondary)]">{humanizeDisplayPath(charter.preview_text)}</p>
          <details className="mt-2 text-xs"><summary className="cursor-pointer text-[var(--accent)]">{copy('inspector.readSystem')}</summary>
            <pre className={snippet}>{humanizeDisplayPath(charter.preview_text)}</pre>
          </details>
        </> : <p className={intro}>{copy('inspector.noText')}</p>}
      </section>
      <section className={section}>
        <h3 className={heading}><BookOpen size={17} aria-hidden="true" />{copy('inspector.wikiLayer')}</h3>
        {!pages.length && <p className={intro}>{copy('inspector.noWiki')}</p>}
        {(['resident', 'catalog'] as const).map(kind => {
          const rows = pages.filter(p => (p.mode === 'resident') === (kind === 'resident'));
          if (!rows.length) return null;
          return <div key={kind} className="mb-4">
            <div className="flex items-baseline justify-between gap-3 rounded bg-[var(--surface-subtle)] px-3 py-2">
              <h4 className="text-xs font-semibold">{copy(kind === 'resident' ? 'inspector.resident' : 'inspector.catalog')}</h4>
              <span className={intro}>{copy('inspector.pageCount', {n: rows.length})}</span>
            </div>
            <ul className="max-h-96 divide-y divide-[var(--border-subtle)] overflow-y-auto">
              {rows.map(p => {
                const vault = vaults.find(v => v.id === p.vault_id);
                const size = pageSizes.get(JSON.stringify([p.vault_id, p.path, p.commit]));
                const search = new URLSearchParams({vault:p.vault_id, page:p.path, commit:p.commit});
                return <li key={p.vault_id + ':' + p.path} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 py-2">
                  <div className="min-w-0">
                    <Link className="text-sm font-medium text-[var(--accent)] underline-offset-2 hover:underline wrap-anywhere"
                      to={'/agents/' + encodeURIComponent(agentId) + '/wiki?' + search}>{humanizeDisplayPath(p.title)}</Link>
                    <p className={intro}>{humanizeDisplayPath(vault?.name ?? '')} {p.commit.slice(0, 8)}{p.mode === 'directory_count' && ' · ' + copy('inspector.groupCount')}</p>
                  </div>
                  <span className={intro}>{size != null && copy('inspector.sourceSize', {n:size.toLocaleString(locale)}) + ' · '}{copy(p.mode === 'resident' ? 'inspector.textChars' : 'inspector.indexChars', {n:p.chars.toLocaleString(locale)})}</span>
                </li>;
              })}
            </ul>
          </div>;
        })}
      </section>
    </div>
    <div className="min-w-0">
      <section className={section}>
        <h3 className={heading}><Layers size={17} aria-hidden="true" />{copy('inspector.skillLayer')}</h3>
        {!skills.length && <p className={intro}>{copy('inspector.noSkill')}</p>}
        <ul className="max-h-96 divide-y divide-[var(--border-subtle)] overflow-y-auto">
          {skills.map(s => <li key={s.slug} className="space-y-1.5 py-2 first:pt-0">
            <div className="flex flex-wrap items-baseline justify-between gap-1.5">
              <strong className="text-sm font-medium wrap-anywhere">{humanizeDisplayPath(s.name)}</strong>
              <V1Badge tone={s.exposure === 'native_discovery' ? 'success' : 'neutral'}>{s.effective_mode === 'dropped' ? t(modes.dropped) : copy(exposureLabel[s.exposure])}</V1Badge>
            </div>
            <p className={intro}>{humanizeDisplayPath(s.source_name)}{s.effective_mode && s.effective_mode !== 'dropped' && ' · ' + t(modes[s.effective_mode])}
              {s.snapshot_bytes != null && ' · ' + copy('inspector.snapshotSize', {n:s.snapshot_bytes.toLocaleString(locale)})}</p>
            {s.reason && <p className={intro}>{humanizeDisplayPath(s.reason)}</p>}
          </li>)}
        </ul>
      </section>
      <section className={section}>
        <details><summary className="cursor-pointer text-sm font-semibold">{copy('inspector.tools')} · {runtime?.items.length ?? 0}</summary>
          {runtime?.preview_text && <pre className={snippet}>{humanizeDisplayPath(runtime.preview_text)}</pre>}
          <ul className="mt-2 flex max-h-72 flex-wrap gap-2 overflow-y-auto">{runtime?.items.map((item, i) => <li key={i}
            className="max-w-full rounded bg-[var(--surface-subtle)] px-2 py-1 text-xs wrap-anywhere">{humanizeDisplayPath(item.name ?? item.executor ?? '')}
            {item.instructions && <p>{item.instructions.reads}</p>}
            {item.memory && <p>{item.memory.why ?? item.memory.scope}</p>}
            {item.reason && <p>{humanizeDisplayPath(item.reason)}</p>}
          </li>)}</ul>
        </details>
      </section>
      {tasks && <section className={section}><h3 className={heading}><FileText size={17} aria-hidden="true"/>{copy('inspector.dispatch')}</h3>
        {tasks.items.map(item => <p key={item.file} className={intro}><code>{item.file}</code> · {item.reason}</p>)}
      </section>}
      {diagnostics.length > 0 && <details className={section}><summary className="cursor-pointer text-sm font-semibold">
        {copy('inspector.fit')} · {diagnostics.length}</summary>
        <ul className="mt-2 max-h-72 divide-y divide-[var(--border-subtle)] overflow-y-auto">{diagnostics.map(e =>
          <li key={e.kind + e.id} className="py-2 text-xs"><strong>{humanizeDisplayPath(e.title)}</strong> · {t(modes[e.effective_mode])}
            {e.reason && <p className={intro}>{humanizeDisplayPath(e.reason)}</p>}</li>)}</ul>
      </details>}
    </div>
  </div>;
}
