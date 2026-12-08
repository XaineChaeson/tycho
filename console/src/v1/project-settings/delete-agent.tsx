// The first confirmation always describes the ledger's current impact. Forced deletion is a separate choice.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { del, messageOf } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { Project } from '@/lib/types';
import { V1Button, V1ConfirmDialog } from '../primitives';

export function DeleteAgent({ agent, onClose }: { agent: Project; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [force, setForce] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const impact = agent.deletable;
  async function remove() {
    if (busy || (force ? !impact?.can_force || name !== agent.name : !impact?.allowed)) return;
    setBusy(true);
    setError(null);
    try {
      await del('/api/projects/' + encodeURIComponent(agent.id), { confirm_name: agent.name, ...(force ? {force: true} : {}) });
      await invalidateDomains(client, ['projects','overview','tasks']);
      onClose();
      void navigate('/dispatch', { replace: true });
    } catch (err) {
      setError(messageOf(err));
      await invalidateDomains(client, ['projects'], { projectId: agent.id });
    } finally {
      setBusy(false);
    }
  }
  return force ? <V1ConfirmDialog key="force" open destructive busy={busy} error={error}
    title={t('v1b3.agentSettings.deleteForceConfirm')} description={t('v1b3.agentSettings.deleteForceDesc')}
    confirmDisabled={name !== agent.name || !impact?.can_force}
    confirmLabel={t('v1b3.agentSettings.deleteForceConfirm')} onConfirm={remove} onClose={onClose}>
    <label className="grid gap-1 text-sm">{t('w3b.agent.forceName',{name: agent.name})}
      <input className="rounded border px-2 py-1.5" autoComplete="off" value={name} onChange={e=>setName(e.target.value)}/>
    </label>
  </V1ConfirmDialog> : <V1ConfirmDialog key="impact" open destructive busy={busy} error={error}
    title={t('v1b3.agentSettings.deleteTitle',{name:agent.name})} description={t('v1b3.agentSettings.deleteDesc')}
    confirmDisabled={!impact?.allowed} confirmLabel={t('v1b3.agentSettings.deleteConfirm')} onConfirm={remove} onClose={onClose}>
    {impact ? <div className="grid gap-2 text-xs">
      <strong>{t('w3b.agent.runningImpact',{count:impact.active_runs ?? 0})}</strong>
      {impact.reason && <p>{impact.reason}</p>}
      {([[t('w3b.agent.deleteRecords'), impact.counts],[t('w3b.agent.removeScope'), impact.scope_removed]] as const)
        .map(([title, entries])=> <div key={title}><span>{title}</span>
          {entries.length ? <ul>{entries.map(row=><li key={row.label}>{row.label} · {row.count} {row.unit}</li>)}</ul>
            : <span className="ml-2 text-[var(--fg-secondary)]">{t('w3b.agent.noRecords')}</span>}</div>)}
      {impact.can_force && !impact.allowed && <V1Button variant="danger" size="sm" onClick={()=>setForce(true)}>{t('w3b.agent.reviewForce')}</V1Button>}
    </div> : <p>{t('w3b.agent.deleteUnknown')}</p>}
  </V1ConfirmDialog>;
}
