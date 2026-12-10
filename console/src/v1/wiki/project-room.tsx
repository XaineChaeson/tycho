import { useWikiCopy } from './wiki-copy';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, ExternalLink, ScanText } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { projectCollaborationQuery } from '@/lib/queries';
import { cn } from '@/lib/utils';
import { useV1Agent } from '../agent-workspace';
import { humanizeDisplayPath, moveTabFocus, V1Empty } from '../primitives';
import { ContextInspector } from './context-inspector';
import { WikiDocsPane } from './docs-pane';

export function V1ProjectWikiRoomPage() {
  const { agentId, agent, leads } = useV1Agent();
  const { t } = useI18n();
  const copy = useWikiCopy();
  const [params, setParams] = useSearchParams();
  const isRoom = params.get('view') === 'room' || (!params.has('view') && params.has('page'));
  const access = useQuery(projectCollaborationQuery(agentId));
  const vaults = access.data?.wiki_vaults ?? [];
  const vault = params.has('vault') ? vaults.find(v => v.id === params.get('vault'))
    : vaults.find(v => v.is_default) ?? vaults[0];
  const pages = useMemo(() => vault ? [...vault.resident, ...vault.on_demand_pages, ...(vault.deprecated_pages ?? [])] : [], [vault]);
  const agentNames = useMemo(() => new Map([[agentId, agent?.name ?? '']]), [agentId, agent?.name]);
  function update(values: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [k,v] of Object.entries(values)) if (v === null) next.delete(k); else next.set(k,v);
    setParams(next);
  }
  return <div data-slot="v1-wiki-page" data-wiki-mode="agent" className="flex min-h-0 min-w-0 flex-1 flex-col">
    <header className="flex min-h-11 flex-none flex-wrap items-stretch justify-between gap-x-2 border-b border-[var(--border-subtle)] px-3 text-xs sm:px-5">
      <div role="tablist" aria-label={copy('inspector.view')} onKeyDown={moveTabFocus} className="flex items-stretch gap-2">
        {(['context','room'] as const).map(view => {
          const selected = (view === 'room') === isRoom;
          const Icon = view === 'room' ? BookOpen : ScanText;
          return <button type="button" role="tab" key={view} id={'memory-' + view} aria-selected={selected} tabIndex={selected ? 0 : -1}
            aria-controls="memory-content" onClick={() => update({view})}
            className={cn('flex cursor-pointer items-center gap-1.5 border-b-2 border-transparent px-1.5 py-2.5',
              selected ? 'border-[var(--accent)] font-semibold text-[var(--accent)]' : 'text-[var(--fg-secondary)] hover:text-[var(--fg-primary)]')}>
            <Icon size={15} aria-hidden="true"/>{copy(view === 'room' ? 'inspector.room' : 'inspector.tab')}</button>;
        })}
      </div>
      <Link to="/wiki" aria-label={t('know.memory.manageGlobal')} title={t('know.memory.manageGlobal')}
        className="inline-flex items-center gap-1.5 rounded text-[var(--fg-secondary)] hover:underline">
        <span className="hidden sm:inline">{t('know.memory.manageGlobal')}</span><ExternalLink size={15} aria-hidden="true"/>
      </Link>
    </header>
    <div role="tabpanel" id="memory-content" aria-labelledby={'memory-' + (isRoom ? 'room' : 'context')} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!isRoom ? <ContextInspector key={agentId} agentId={agentId} routerMachines={agent?.placement_mode === 'machine' ? agent.placement_machines : undefined} leads={leads} vaults={vaults}/> : <>
        {access.error && <p role="alert" className="p-3 text-xs">{humanizeDisplayPath(access.error.message)}</p>}
        {vault && <div className="flex flex-wrap items-center gap-3 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-2 text-xs">
          {vaults.length > 1 ? <select aria-label={t('v1b3.wiki.vaultSelectAria')} value={vault.id}
            className="max-w-full rounded border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 py-1"
            onChange={e => update({view:'room', vault:e.target.value, page:null, commit:null})}>
            {vaults.map(v => <option value={v.id} key={v.id}>{humanizeDisplayPath(v.name)}</option>)}</select> : <span>{humanizeDisplayPath(vault.name)}</span>}
          {vault.own_room_writable && <span>{t('v1b3.wiki.budgetPrivateRoom')}</span>}
          <details><summary className="cursor-pointer">{t('know.memory.effectiveAccess')}</summary>
            <p>{vault.all_shared_paths ? t('v1b3.wiki.budgetAllShared') : t('v1b3.wiki.budgetReadablePrefixes', {prefixes: vault.effective_path_prefixes.map(humanizeDisplayPath).join(', ')})}</p>
            <p>{t('know.memory.writable')} · {vault.write_path_prefixes.filter(p => !p.startsWith('projects/')).map(humanizeDisplayPath).join(', ') || t('know.memory.noWrite')}</p>
          </details>
        </div>}
        {vault ? <>
          {vault.page_count === null && <p role="status" className="px-4 py-2 text-xs">{t('know.memory.directoryUnavailable')}</p>}
          <WikiDocsPane key={agentId + vault.id} vault={vault} pages={pages} selectedPageId={params.get('page')}
            commit={params.get('commit') ?? vault.effective_commit} agentId={agentId} agentNames={agentNames} onSelectPage={(page, directory) => update(directory ? {page, commit:null} : {page})}/>
        </> : access.isPending ? <p role="status" className="p-4 text-xs">{t('common.loading')}</p>
          : !access.error && <V1Empty title={t(params.has('vault') ? 'w2.missing' : 'v1b3.wiki.emptyVaultTitle')}/>}
      </>}
    </div>
  </div>;
}
