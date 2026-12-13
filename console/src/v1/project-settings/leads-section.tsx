// Team Sub-Leads management inside Adaptive Agent Settings (`#/v1/agents/:id/settings`).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, PowerOff, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { LeadEditor, type LeadTargets } from './lead-editor';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { projectTeamQuery } from '@/lib/queries';
import type { Project, ProjectLead } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
} from '../primitives.tsx';

export function AgentLeadsSection({ agent, ...targets }: LeadTargets & { agent: Project }) {
  const agentId=agent.id;
  const { t } = useI18n();
  const client = useQueryClient();
  const teamQuery = useQuery({ ...projectTeamQuery(agentId, true), retry: false });

  const [editing, setEditing] = useState<ProjectLead | 'new' | null>(null);
  const [migrate, setMigrate] = useState('');
  const [reason, setReason] = useState('');
  const [created, setCreated] = useState<ProjectLead | null>(null);
  const [retireTarget, setRetireTarget] = useState<ProjectLead | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const leads = teamQuery.data?.leads ?? [];
  const activeLeads = leads.filter((l) => l.state !== 'retired');

  async function refresh(): Promise<void> {
    await invalidateDomains(client, ['leads', 'projects'], { projectId: agentId });
  }

  async function handleConfirmRetire(): Promise<void> {
    if (!retireTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/leads/${encodeURIComponent(retireTarget.id)}/retire`, {
        ...(migrate === 'root' ? {migrate_to_project:true} : migrate ? {migrate_to_lead_id:migrate} : {}),
        ...(reason.trim() && {reason:reason.trim()}),
      });
      setRetireTarget(null);
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-slot="v1-agent-leads-section" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-xs font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.leadsTitle')}</h3>
          <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.leadsDesc')}</p>
        </div>
        <V1Button size="xs" className="min-h-10" variant="secondary" onClick={() => setEditing('new')}>
          <Plus className="size-3" aria-hidden="true" />
          <span>{t('v1b3.agentSettings.leadsAddBtn')}</span>
        </V1Button>
      </div>

      {created && <Link className="inline-flex min-h-10 w-fit items-center text-xs underline" to={'/agents/'+encodeURIComponent(agentId)+'/chat?lead='+encodeURIComponent(created.id)}>
        {t('w3b.agent.leadChat',{name:created.name})}
      </Link>}
      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
          {error}
        </p>
      ) : null}

      {activeLeads.length === 0 ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.agentSettings.leadsEmpty')}</p>
      ) : (
        <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
          {activeLeads.map((lead) => (
            <div key={lead.id} className="flex flex-wrap items-start justify-between gap-3 py-2.5 text-xs">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <Users className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <span className="font-medium text-[var(--fg-primary)]">{humanizeDisplayPath(lead.name)}</span>
                  <V1Badge tone="neutral">{t(lead.state === 'active' ? 'proj.leads.stateActive' : 'proj.leads.stateDormant')}</V1Badge>
                </div>
                {lead.charter ? (
                  <p className="text-[11.5px] text-[var(--fg-secondary)] wrap-anywhere">{humanizeDisplayPath(lead.charter)}</p>
                ) : null}
              </div>
              <V1Button size="xs" className="min-h-10" variant="secondary" aria-label={t('w3b.agent.leadEdit',{name:lead.name})} onClick={()=>setEditing(lead)}>{t('proj.leads.editBtn')}</V1Button>
              <V1Button size="xs" className="min-h-10" variant="ghost" onClick={() => {setMigrate('');setReason('');setRetireTarget(lead);}}>
                <PowerOff className="size-3" aria-hidden="true" />
                <span>{t('v1b3.agentSettings.leadsRetireBtn')}</span>
              </V1Button>
            </div>
          ))}
        </div>
      )}

      {editing && <LeadEditor {...targets} agent={agent} lead={editing === 'new' ? null : editing}
        onClose={()=>setEditing(null)} onSaved={async lead=>{if(editing==='new') setCreated(lead); await refresh();}}/>}

      <V1ConfirmDialog
        open={Boolean(retireTarget)}
        title={t('v1b3.agentSettings.leadsRetireTitle', { name: retireTarget?.name ?? '' })}
        description={t('v1b3.agentSettings.leadsRetireDesc')}
        confirmLabel={t('v1b3.agentSettings.leadsRetireConfirm')}
        destructive
        busy={busy}
        confirmDisabled={Boolean(retireTarget?.active_tasks && !migrate)}
        onConfirm={handleConfirmRetire}
        onClose={() => setRetireTarget(null)}
      >
        <label className="grid gap-1 text-xs">{t('proj.leads.retireMigrateLabel')}
          <select className="rounded border px-2 py-1.5" value={migrate} onChange={e=>setMigrate(e.target.value)}>
            <option value="">{t('proj.leads.retireMigrateNone')}</option>
            <option value="root">{t('w3b.agent.leadToRoot')}</option>
            {activeLeads.filter(l=>l.id!==retireTarget?.id && l.state==='active').map(l=><option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-xs">{t('proj.leads.retireReason')}
          <input className="rounded border px-2 py-1.5" value={reason} onChange={e=>setReason(e.target.value)}/>
        </label>
      </V1ConfirmDialog>
    </div>
  );
}
