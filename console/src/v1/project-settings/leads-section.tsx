// Team Sub-Leads management inside Adaptive Agent Settings (`#/v1/agents/:id/settings`).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, PowerOff, Users } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { projectTeamQuery } from '@/lib/queries';
import type { ProjectLead } from '@/lib/types';
import {
  V1Badge,
  V1Button,
  V1ConfirmDialog,
} from '../primitives.tsx';

function AddSubLeadDialog({
  open,
  agentId,
  onClose,
  onCreated,
}: {
  open: boolean;
  agentId: string;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [name, setName] = useState('');
  const [charter, setCharter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);

  async function handleSubmit(): Promise<void> {
    if (busy || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/projects/${encodeURIComponent(agentId)}/leads`, {
        name: name.trim(),
        charter: charter.trim(),
      });
      setName('');
      setCharter('');
      onClose();
      await onCreated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="flex flex-col gap-3.5 p-5 text-xs">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {t('v1b3.agentSettings.leadsAddBtn')}
        </h2>
        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="flex flex-col gap-1">
          <label htmlFor="v1-lead-name" className="text-[var(--fg-secondary)]">{t('v1b3.agentSettings.leadsNameLabel')}</label>
          <input
            id="v1-lead-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
          />
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="v1-lead-charter" className="text-[var(--fg-secondary)]">{t('v1b3.agentSettings.leadsCharterLabel')}</label>
          <textarea
            id="v1-lead-charter"
            rows={3}
            value={charter}
            onChange={(e) => setCharter(e.target.value)}
            className="w-full resize-y rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2.5 text-xs text-[var(--fg-primary)]"
          />
        </div>

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button size="sm" variant="primary" disabled={busy || !name.trim()} onClick={() => void handleSubmit()}>
            {busy ? t('common.saving') : t('common.save')}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

export function AgentLeadsSection({ agentId }: { agentId: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const teamQuery = useQuery({ ...projectTeamQuery(agentId, true), retry: false });

  const [addOpen, setAddOpen] = useState(false);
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
      await post(`/api/projects/${encodeURIComponent(agentId)}/leads/${encodeURIComponent(retireTarget.id)}/retire`, {});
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
        <V1Button size="xs" variant="secondary" onClick={() => setAddOpen(true)}>
          <Plus className="size-3" aria-hidden="true" />
          <span>{t('v1b3.agentSettings.leadsAddBtn')}</span>
        </V1Button>
      </div>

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
                  <span className="font-medium text-[var(--fg-primary)]">{lead.name}</span>
                  <V1Badge tone={lead.state === 'active' ? 'success' : 'neutral'}>{lead.state}</V1Badge>
                  {lead.placement_mode === 'machine' ? (
                    <V1Badge tone="neutral">{lead.placement_machines.join(', ') || 'machine'}</V1Badge>
                  ) : null}
                </div>
                {lead.charter ? (
                  <p className="text-[11.5px] text-[var(--fg-secondary)] wrap-anywhere">{lead.charter}</p>
                ) : null}
              </div>
              <V1Button size="xs" variant="ghost" onClick={() => setRetireTarget(lead)}>
                <PowerOff className="size-3" aria-hidden="true" />
                <span>{t('v1b3.agentSettings.leadsRetireBtn')}</span>
              </V1Button>
            </div>
          ))}
        </div>
      )}

      <AddSubLeadDialog
        open={addOpen}
        agentId={agentId}
        onClose={() => setAddOpen(false)}
        onCreated={refresh}
      />

      <V1ConfirmDialog
        open={Boolean(retireTarget)}
        title={t('v1b3.agentSettings.leadsRetireTitle', { name: retireTarget?.name ?? '' })}
        description={t('v1b3.agentSettings.leadsRetireDesc')}
        confirmLabel={t('v1b3.agentSettings.leadsRetireConfirm')}
        destructive
        busy={busy}
        onConfirm={handleConfirmRetire}
        onClose={() => setRetireTarget(null)}
      />
    </div>
  );
}
