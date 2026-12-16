import { useWikiCopy } from './wiki-copy';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ProjectKnowledgeAccess } from '@shared/collaboration.ts';
import { Cpu, GitBranch, Monitor } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, projectContextPreviewQuery } from '@/lib/queries';
import type { ProjectLeadBrief } from '@/lib/types';
import { humanizeDisplayPath, V1Button } from '../primitives';
import { ContextLayers } from './context-layers';
import { PromptSheet } from './prompt-sheet';
import { WikiContextBudgetBar } from './context-budget-bar';

const selectClass = 'h-8 pointer-coarse:min-h-11 min-w-0 max-w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2 text-xs text-[var(--fg-primary)]';
type Role = 'router' | 'lead' | 'worker';

export function ContextInspector({ agentId, leads, vaults, routerMachines }: {
  routerMachines?: readonly string[]; agentId: string; leads: readonly ProjectLeadBrief[]; vaults: ProjectKnowledgeAccess['wiki_vaults'];
}) {
  const {t} = useI18n();
  const copy = useWikiCopy();
  const [role, setRole] = useState<Role>('router');
  const [chosenLead, setLead] = useState('');
  const [workerLead, setWorkerLead] = useState('');
  const workerLeadId = leads.find(l => l.id === workerLead)?.id ?? '';
  const [machine, setMachine] = useState('');
  const [routerMachine, setRouterMachine] = useState('');
  const machines = useQuery({...accountsQuery, enabled: role === 'router' && !!routerMachines});
  const candidates = (routerMachines ?? []).map(ref => machines.data?.machines.find(m => m.uid === ref)?.id ?? ref);
  const routerTarget = candidates.includes(routerMachine) ? routerMachine : '';
  const [executor, setExecutor] = useState('');
  const leadId = leads.find(l => l.id === chosenLead)?.id ?? leads[0]?.id;
  const roles: Role[] = ['router', ...(leadId ? ['lead' as const] : []), 'worker'];
  const effectiveRole = role === 'lead' && !leadId ? 'router' : role;
  const labels: Record<Role,string> = {router: t('proj.collab.roleRouter'), lead:t('v1b3.wiki.budgetRoleLead'), worker:'Worker'};
  const query = useQuery({
    ...projectContextPreviewQuery(agentId, {role:effectiveRole, leadId:effectiveRole === 'lead' ? leadId : effectiveRole === 'worker' ? workerLeadId : null,
      machineId: effectiveRole === 'worker' ? machine : effectiveRole === 'router' ? routerTarget : null, executor: effectiveRole === 'worker' ? executor : undefined}),
    placeholderData: keepPreviousData, retry:false,
  });
  const preview = query.isPlaceholderData ? undefined : query.data;
  const menu = query.data?.perspective;
  const placement = preview?.perspective;
  const sources = preview?.layers?.find(l => l.kind === 'charter')?.items.flatMap(i => i.sources) ?? [];
  const revisions = new Map<string, Set<string>>();
  for (const layer of preview?.layers ?? []) {
    if (layer.kind !== 'wiki_catalog' && layer.kind !== 'resident_wiki') continue;
    for (const page of layer.items) {
      const commits = revisions.get(page.vault_id) ?? new Set<string>();
      commits.add(page.commit);
      revisions.set(page.vault_id, commits);
    }
  }
  return <div data-slot="v1-wiki-context-inspector" className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
    <div className="mx-auto w-full max-w-[var(--content-max)] space-y-5 px-4 py-5 shell:px-6 wide:px-8">
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label={copy('inspector.roleSelect')} className="inline-flex gap-0.5 rounded-[var(--radius-v1-sm)] bg-[var(--surface-muted)] p-1">
          {roles.map(r => <button key={r} type="button" aria-pressed={effectiveRole === r} onClick={() => setRole(r)}
            className={'cursor-pointer rounded-[var(--radius-v1-xs)] px-3 py-1.5 text-xs font-medium ' + (effectiveRole === r
              ? 'bg-[var(--surface-primary)] text-[var(--accent)] shadow-sm' : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)]')}>{labels[r]}</button>)}
        </div>
        {effectiveRole === 'lead' && <label className="flex min-w-0 items-center gap-2 text-xs">{labels.lead}
          <select className={selectClass} value={leadId} onChange={e => setLead(e.target.value)}>{leads.map(l =>
            <option key={l.id} value={l.id}>{humanizeDisplayPath(l.name)}</option>)}</select></label>}
        {effectiveRole === 'router' && routerMachines && <label className="flex min-w-0 items-center gap-2 text-xs">{t('proj.collab.previewMachine')}
          <select className={selectClass} value={routerTarget} onChange={e => setRouterMachine(e.target.value)}>
            <option value="">{copy('inspector.auto')}</option>
            {menu?.available_machines.filter(m => candidates.includes(m.id)).map(m => <option key={m.id} value={m.id}>{humanizeDisplayPath(m.label)}</option>)}
          </select></label>}
        {effectiveRole === 'worker' && <>
          {leads.length > 0 && <label className="flex min-w-0 items-center gap-2 text-xs">{copy('inspector.taskOwner')}
            <select className={selectClass} value={workerLeadId} onChange={e => setWorkerLead(e.target.value)}>
              <option value="">{labels.router}</option>
              {leads.map(l => <option key={l.id} value={l.id}>{humanizeDisplayPath(l.name)}</option>)}
            </select></label>}
          <label className="flex min-w-0 items-center gap-2 text-xs">{t('proj.collab.previewMachine')}
            <select className={selectClass} value={machine} onChange={e => {setMachine(e.target.value); setExecutor('');}}>
              <option value="">{copy('inspector.auto')}</option>
              {menu?.available_machines.map(m => <option key={m.id} value={m.id}>{humanizeDisplayPath(m.label)}</option>)}
            </select></label>
          <label className="flex min-w-0 items-center gap-2 text-xs">{t('tsk.diag.executorLabel')}
            <select className={selectClass} value={executor} onChange={e => setExecutor(e.target.value)} disabled={!placement && !executor}>
              <option value="">{copy('inspector.auto')}</option>
              {menu?.available_executors.map(e => <option key={e.id} value={e.id}>{e.id}
                {e.installed !== true && ' · ' + copy(e.installed === false ? 'inspector.notInstalled' : 'inspector.unknownInstall')}</option>)}
            </select></label>
        </>}
      </div>
      {query.error && <p role="alert" className="flex flex-wrap items-center gap-3 text-sm">{humanizeDisplayPath(query.error.message)}
        <V1Button onClick={() => void query.refetch()}>{t('common.retry')}</V1Button></p>}
      {(query.isPending || query.isPlaceholderData) && <p role="status" className="text-sm">{t('common.loading')}</p>}
      {preview && (!preview.budget || !placement) && <p role="alert">{copy('inspector.rawError')}</p>}
      {preview?.budget && placement && <>
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold tracking-tight">{copy(effectiveRole === 'worker' ? 'inspector.workerStartup' : 'inspector.startup')}</h2>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--fg-secondary)]">
              <span>{humanizeDisplayPath(preview.project.lead_name ?? preview.project.name)}</span>
              <span className="inline-flex items-center gap-1.5"><Monitor size={13} aria-hidden="true"/>{humanizeDisplayPath(placement.machine_label ??
                copy(placement.placement === 'host' ? 'inspector.host' : 'inspector.pendingMachine'))}</span>
              <span className="inline-flex items-center gap-1.5"><Cpu size={13} aria-hidden="true"/>{placement.executor ?? copy('inspector.unresolved')}</span>
            </div>
          </div>
          <PromptSheet preview={preview}/>
        </header>
        {(sources.length > 0 || revisions.size > 0) && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--fg-secondary)]">
          <span className="inline-flex items-center gap-1.5 font-medium"><GitBranch size={13} aria-hidden="true"/>{copy('inspector.source')}</span>
          {sources.map(s => <span key={s.id} className="wrap-anywhere">{humanizeDisplayPath(s.kind === 'repo' ? s.url : s.path)}</span>)}
          {[...revisions].map(([id, commits]) => <span key={id}>{humanizeDisplayPath(vaults.find(v => v.id === id)?.name ?? 'Wiki')} · {commits.size === 1 ? <code>{[...commits][0]?.slice(0, 8)}</code> : copy('inspector.revisionCount', {n:commits.size})}</span>)}
        </div>}
        <WikiContextBudgetBar preview={preview}/>
        <ContextLayers preview={preview} agentId={agentId} vaults={vaults}/>
      </>}
    </div>
  </div>;
}
