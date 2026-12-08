// Agent Wiki Context Budget bar (`#/v1/agents/:id/wiki`):
// Reads real `GET /api/projects/:id/context-preview` & `GET /api/projects/:id/collaboration`
// showing readable shared prefixes, private room writability, byte/token budget, and fit diagnostics.
import type { ContextEffectiveMode } from '@shared/collaboration.ts';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Gauge, Lock } from 'lucide-react';
import { useState } from 'react';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';
import { projectCollaborationQuery, projectContextPreviewQuery } from '@/lib/queries';
import type { ProjectLeadBrief } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Badge, V1Button } from '../primitives.tsx';
import { formatBytesCompact } from './wiki-helpers.ts';

const MODE_LABELS: Record<ContextEffectiveMode, string> = {
  resident: 'proj.collab.modeResident', folded_to_catalog: 'proj.collab.modeFolded', catalog: 'proj.collab.modeCatalog',
  snapshot_file: 'proj.collab.modeSnapshot', native_synced: 'proj.collab.modeNative',
  clipped: 'proj.collab.modeClipped', dropped: 'proj.collab.modeDropped',
};

export function WikiContextBudgetBar({
  agentId,
  vaultId,
  leads,
}: {
  agentId: string;
  vaultId?: string;
  leads: readonly ProjectLeadBrief[];
}) {
  const { t } = useI18n();
  const [role, setRole] = useState<'router' | 'lead' | 'worker'>('router');
  const [leadId, setLeadId] = useState<string>(() => leads[0]?.id ?? '');
  const [diagOpen, setDiagOpen] = useState(false);

  const collabQuery = useQuery({ ...projectCollaborationQuery(agentId), retry: false });
  const machines = collabQuery.data?.machines ?? [];
  const [machineId, setMachineId] = useState('');
  const effectiveMachine = machines.find(m => m.id === machineId)?.id ?? machines[0]?.id ?? null;

  const effectiveLeadId = leadId || leads[0]?.id || null;
  const previewQuery = useQuery({
    ...projectContextPreviewQuery(agentId, {
      role,
      leadId: role === 'lead' ? effectiveLeadId : null,
      machineId: role === 'worker' ? effectiveMachine : null,
    }),
    retry: false,
  });

  const primaryVault = collabQuery.data?.wiki_vaults?.find(vault => vault.id === vaultId) ?? null;
  const preview = previewQuery.data;
  const usedBytes = preview?.total.bytes ?? 0;
  const limitBytes = preview?.limit_bytes ?? 0;
  const pct = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;
  const overLimit = Boolean(preview?.total.over_limit);

  const readableSummary = primaryVault
    ? (primaryVault.all_shared_paths
      ? t('v1b3.wiki.budgetAllShared')
      : primaryVault.effective_path_prefixes.filter((p) => !p.startsWith(`projects/${agentId}`)).map(humanizeDisplayPath).join(', ') || t('v1b3.wiki.budgetNoShared'))
    : null;

  const controls = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--fg-primary)]">
            <Gauge className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
            <span>{t('v1b3.wiki.budgetLabel')}</span>
          </span>

          {/* Role selector */}
          <div className="inline-flex items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] p-0.5">
            {(['router', ...(leads.length > 0 ? (['lead'] as const) : []), ...(effectiveMachine ? (['worker'] as const) : [])] as const).map((r) => (
              <button
                key={r}
                type="button"
                aria-pressed={role === r}
                onClick={() => setRole(r)}
                className={cn(
                  'h-5 cursor-pointer rounded-[var(--radius-v1-xs)] px-2 text-[11px] font-medium transition-[background-color,color] duration-[75ms]',
                  role === r ? 'bg-[var(--surface-primary)] text-[var(--fg-primary)]' : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]',
                )}
              >
                {r === 'router'
                  ? t('v1b3.wiki.budgetRoleRouter')
                  : r === 'lead'
                    ? t('v1b3.wiki.budgetRoleLead')
                    : t('v1b3.wiki.budgetRoleWorker')}
              </button>
            ))}
          </div>

          {role === 'lead' && leads.length > 1 ? (
            <select
              aria-label={t('v1b3.wiki.budgetRoleLead')}
              value={effectiveLeadId ?? ''}
              onChange={(event) => setLeadId(event.target.value)}
              className="h-6 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-1.5 text-[11px] text-[var(--fg-primary)]"
            >
              {leads.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          ) : null}

          {role === 'worker' && <label className="inline-flex items-center gap-1.5 text-[var(--fg-secondary)]">{t('proj.collab.previewMachine')}<select aria-label={t('proj.collab.previewMachine')} value={effectiveMachine ?? ''}
            className="h-7 rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs"
            onChange={e => setMachineId(e.target.value)}>
            {machines.map(m => <option key={m.id} value={m.id}>{m.host}</option>)}
          </select></label>}

          {preview ? (
            <div className="flex items-center gap-2">
              <div className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--surface-muted)]" aria-hidden="true">
                <div
                  className={cn(
                    'h-full rounded-full transition-[width] duration-150',
                    overLimit ? 'bg-[var(--state-failed)]' : pct >= 85 ? 'bg-[var(--state-waiting)]' : 'bg-[var(--fg-secondary)]',
                  )}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <span className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                {t('v1b3.wiki.budgetUsage', {
                  used: formatBytesCompact(usedBytes),
                  limit: formatBytesCompact(limitBytes),
                  tokens: preview.total.tokens,
                })}
              </span>
              {overLimit ? <V1Badge tone="failed">{t('v1b3.wiki.budgetOver')}</V1Badge> : null}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-tertiary)]">
          {primaryVault?.own_room_writable ? (
            <V1Badge tone="neutral">
              <Lock className="size-2.5" aria-hidden="true" />
              <span>{t('v1b3.wiki.budgetPrivateRoom')}</span>
            </V1Badge>
          ) : null}
          {readableSummary ? (
            <span className="break-words">
              {primaryVault?.name} · {t('v1b3.wiki.budgetReadablePrefixes', { prefixes: readableSummary })}
            </span>
          ) : null}
          {primaryVault && <details className="relative">
            <summary className="cursor-pointer">{t('know.memory.effectiveAccess')}</summary>
            <div className="absolute right-0 z-10 mt-1 w-60 rounded border border-[var(--border-subtle)] bg-[var(--surface-primary)] p-3 text-[var(--fg-secondary)]">
              <p>{t('know.memory.writable')} · {primaryVault.write_path_prefixes.filter(p => !p.startsWith(`projects/${agentId}/`)).map(humanizeDisplayPath).join(', ') || t('know.memory.noWrite')}</p>
              {primaryVault.effective_commit && <p className="mt-1 font-mono">{primaryVault.name} @ {primaryVault.effective_commit.slice(0, 8)}</p>}
            </div>
          </details>}
          {preview ? (
            <button
              type="button"
              aria-expanded={diagOpen}
              onClick={() => setDiagOpen((prev) => !prev)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--radius-v1-xs)] px-1.5 py-0.5 text-[11px] text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
            >
              {diagOpen ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronRight className="size-3" aria-hidden="true" />}
              <span>{diagOpen ? t('v1b3.wiki.budgetHideDiag') : t('v1b3.wiki.budgetToggleDiag')}</span>
            </button>
          ) : null}
        </div>
      </div>

      {previewQuery.error && <p role="alert" className="px-4 py-2 text-xs">{previewQuery.error.message}</p>}
      {diagOpen && preview ? (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-primary)] px-4 py-2.5 text-xs">
          <div className="flex flex-wrap gap-4">
            {preview.blocks.map((block) => (
              <div key={block.id} className="flex items-center gap-1.5 text-[11.5px]">
                <span className="text-[var(--fg-tertiary)]">{humanizeDisplayPath(block.label)}:</span>
                <span className="font-mono text-[var(--fg-primary)] tabular-nums">
                  {formatBytesCompact(block.bytes)}
                </span>
              </div>
            ))}
          </div>
          {(preview.diagnostics ?? []).flatMap(group => group.entries).map(entry =>
            <div key={entry.kind + entry.id} className="mt-1 grid gap-1 sm:grid-cols-[minmax(9rem,1fr)_minmax(7rem,auto)_2fr]">
              <span>{humanizeDisplayPath(entry.title)}</span>
              <span>{t(MODE_LABELS[entry.effective_mode])}</span>
              {entry.reason && <span className="text-[var(--fg-secondary)]">{humanizeDisplayPath(entry.reason)}</span>}
            </div>)}
          {preview.warning ? (
            <p className="mt-1.5 text-[11px] text-[var(--state-waiting)]">{humanizeDisplayPath(preview.warning)}</p>
          ) : null}
        </div>
      ) : null}
    </>
  );
  return (
    <div data-slot="v1-wiki-context-budget" className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)]">
      <div className="hidden shell:block">{controls}</div>
      <div className="flex h-9 items-center gap-2 px-3 text-xs shell:hidden">
        <Sheet>
          <SheetTrigger asChild>
            <V1Button size="xs"><Gauge className="size-3.5" />{t('know.memory.budget')}<ChevronRight className="size-3" /></V1Button>
          </SheetTrigger>
          <SheetContent title={t('know.memory.budget')} bodyClassName="p-0">{controls}</SheetContent>
        </Sheet>
        {preview && <span className="font-mono tabular-nums">{formatBytesCompact(usedBytes)} · {pct}%</span>}
        {previewQuery.error && <span>{t('w2.loadError')}</span>}
      </div>
    </div>
  );
}
