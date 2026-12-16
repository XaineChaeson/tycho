import { useWikiCopy } from './wiki-copy';
import type { AssembledContext, PreviewKind } from '@/lib/context-preview';
import { useI18n } from '@/lib/i18n';
import { V1Badge } from '../primitives';
import { formatBytesCompact } from './wiki-helpers';

const colors: Record<PreviewKind | 'system', string> = {
  system: 'var(--series-1)', charter: 'var(--accent)', resident_wiki: 'var(--series-3)', wiki_catalog: 'var(--series-2)',
  skills: 'var(--state-review)', tools_and_runtime: 'var(--series-5)', task_brief: 'var(--series-4)',
};

export function WikiContextBudgetBar({ preview }: { preview: AssembledContext }) {
  const {t, locale} = useI18n();
  const copy = useWikiCopy();
  const {budget, layers, delivery} = preview;
  // A lead's first charter section is the system message. Later charter sections are startup material.
  const first = preview.sections[0];
  const sections = layers.flatMap<{kind: PreviewKind | 'system'; bytes: number; chars: number; label: string}>(layer => {
    if (layer.kind !== 'charter' || preview.role === 'worker' || first?.kind !== 'charter') return [layer];
    const chars = first.end_char - first.start_char;
    const bytes = new TextEncoder().encode(Array.from(preview.assembled_prompt_preview).slice(first.start_char, first.end_char).join('')).length;
    const system = {kind:'system' as const, bytes, chars, label:'System Prompt'};
    return layer.bytes > bytes ? [system, {...layer, bytes:layer.bytes - bytes, chars:layer.chars - chars}] : [system];
  });
  const n = (value: number) => value.toLocaleString(locale);
  const clipped = preview.diagnostics.flatMap(d => d.entries).filter(e => e.effective_mode === 'clipped' || e.effective_mode === 'dropped');
  return <section data-slot="v1-wiki-context-budget" className="rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-4 sm:p-5">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h3 className="text-sm font-semibold">{copy('inspector.distribution')}</h3>
      <p className="text-xs text-[var(--fg-secondary)] tabular-nums"><strong className="text-sm text-[var(--fg-primary)]">{n(budget.total_bytes)} B</strong>
        {' · '}{copy('inspector.charCount', {n:n(budget.total_chars)})}{' · ≈ '}{n(budget.est_tokens)} tokens</p>
    </div>
    <div aria-hidden="true" className="mt-3 mb-4 flex h-3 overflow-hidden rounded-sm bg-[var(--surface-muted)]">
      {sections.filter(l => l.bytes > 0).map(l => <span key={l.kind} style={{width: (100 * l.bytes / budget.total_bytes) + '%', backgroundColor: colors[l.kind]}} />)}
    </div>
    <ul className="grid grid-cols-2 gap-x-3 gap-y-3 sm:grid-cols-3 wide:flex wide:justify-between">
      {sections.map(layer => <li key={layer.kind} className="min-w-0 text-xs">
        <span className="flex items-center gap-1.5 text-[var(--fg-secondary)]"><i aria-hidden="true" className="size-2 shrink-0 rounded-sm" style={{backgroundColor: colors[layer.kind]}} />{layer.label}</span>
        <span className="mt-1 block font-mono tabular-nums">{n(layer.bytes)} B · {copy('inspector.charCount', {n:n(layer.chars)})}</span>
      </li>)}
    </ul>
    <div className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-[var(--border-subtle)] pt-3 text-xs text-[var(--fg-secondary)]">
      <span>{copy('inspector.materialBudget')}</span>
      <span className="font-mono">{formatBytesCompact(budget.budgeted_bytes)} / {formatBytesCompact(budget.budget_bytes)} · {n(Math.round(budget.used_ratio * 100))}%</span>
      <code>{preview.limit_label}</code>
      {budget.used_ratio > 1 && <V1Badge tone="failed">{t('v1b3.wiki.budgetOver')}</V1Badge>}
      {clipped.length > 0 && <V1Badge tone="waiting">{copy('inspector.adjusted', {n:clipped.length})}</V1Badge>}
    </div>
    {delivery && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--fg-secondary)] tabular-nums">
      {delivery.cold_bytes !== undefined && <span>{copy('inspector.phaseBytes', {
        cold: n(delivery.cold_bytes), warm: n(delivery.unchanged_resume_bytes ?? 0),
      })}</span>}
      {delivery.access === 'controller' && <span>{copy('inspector.controller')}</span>}
      {!!delivery.next_device_bytes && <span>{copy('inspector.deviceBytes', {n:n(delivery.next_device_bytes)})}</span>}
      {!!delivery.deferred_pages && <span>{copy('inspector.deferred', {n:n(delivery.deferred_pages)})}</span>}
      {delivery.catalog_mode === 'partial' && <span>{copy('inspector.catalog', {
        sent:n(delivery.catalog_sent_bytes ?? 0), total:n(delivery.catalog_bytes ?? 0),
      })}</span>}
      {delivery.catalog_mode === 'none' && <span>{copy('inspector.none')}</span>}
      {delivery.wiki_mcp_planned !== undefined && <span>{copy(delivery.wiki_mcp_planned ? 'inspector.mcp' : 'inspector.files',
        {n:n(delivery.wiki_snapshot_files ?? 0)})}</span>}
    </div>}
  </section>;
}
