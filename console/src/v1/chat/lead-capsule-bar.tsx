// Adaptive Sub-Lead Capsule Strip (`38px`) for Agent Chat (`#/v1/agents/:id/chat`).
// - Pure direct personal agents (`leads.length === 0`): renders NOTHING (zero extra bar noise).
// - Multi-lead orchestrated agents (`leads.length > 0`): renders a crisp 38px horizontal capsule
//   strip flush beneath the 48px agent header: `[主智能体] [分管 A ●] [分管 B] [+ 添加分管]`,
//   syncing `?lead=` and exposing running / unread / offline / error status at a glance.
import { useQueryClient } from '@tanstack/react-query';
import { Clock, Pause, Plus, ServerOff, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { ProjectLead, ProjectRootRuntime } from '@/lib/types';
import { cn } from '@/lib/utils';
import { moveTabFocus, V1Button } from '../primitives.tsx';

type CapsulePresence = 'error' | 'offline' | 'paused' | 'thinking' | 'running' | 'attention' | 'idle';

function classifyLead(lead: ProjectLead, pending: number): CapsulePresence {
  if (lead.error) return 'error';
  if (lead.offline_reason) return 'offline';
  if (lead.paused_at != null) return 'paused';
  if (lead.busy || lead.pending_messages > 0) return 'thinking';
  if ((lead.running_tasks ?? 0) > 0 || (lead.queued_tasks ?? 0) > 0) return 'running';
  if (pending > 0 || (lead.waiting_tasks ?? 0) > 0 || (lead.ready_tasks ?? 0) > 0 || (lead.held_tasks ?? 0) > 0) {
    return 'attention';
  }
  return 'idle';
}

function classifyRoot(root: ProjectRootRuntime | null | undefined, rootBusy: boolean, rootOpenDecisions: number): CapsulePresence {
  if (root?.error) return 'error';
  if (root?.busy || rootBusy || (root?.pending_messages ?? 0) > 0) return 'thinking';
  if ((root?.running_tasks ?? 0) > 0 || (root?.queued_tasks ?? 0) > 0) return 'running';
  if (rootOpenDecisions > 0 || (root?.waiting_tasks ?? 0) > 0 || (root?.ready_tasks ?? 0) > 0) {
    return 'attention';
  }
  return 'idle';
}

function PresenceDot({ kind, selected = false }: { kind: CapsulePresence; selected?: boolean }) {
  if (kind === 'offline') {
    return <ServerOff className={cn('size-3 flex-none', selected ? 'text-[var(--cta-fg)]' : 'text-[var(--state-waiting)]')} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (kind === 'paused') {
    return <Pause className={cn('size-3 flex-none', selected ? 'text-[var(--cta-fg)]' : 'text-[var(--state-waiting)]')} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (kind === 'error') {
    return <span className={cn('size-2 flex-none rounded-full', selected ? 'bg-[var(--cta-fg)]' : 'bg-[var(--state-failed)]')} aria-hidden="true" />;
  }
  if (kind === 'thinking' || kind === 'running') {
    return <span className={cn('size-2 flex-none rounded-full motion-safe:animate-pulse', selected ? 'bg-[var(--cta-fg)]' : 'bg-[var(--state-running)]')} aria-hidden="true" />;
  }
  if (kind === 'attention') {
    return <span className={cn('size-2 flex-none rounded-full', selected ? 'bg-[var(--cta-fg)]' : 'bg-[var(--state-waiting)]')} aria-hidden="true" />;
  }
  return <span className={cn('size-1.5 flex-none rounded-full', selected ? 'bg-[var(--cta-fg)]' : 'bg-[var(--fg-faint)]')} aria-hidden="true" />;
}

function CreateLeadDialog({
  open,
  agentId,
  onCreated,
  onClose,
}: {
  open: boolean;
  agentId: string;
  onCreated: (leadId: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState('');
  const [charter, setCharter] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      setName('');
      setCharter('');
      setError(null);
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      nameInputRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);

  async function handleSubmit(): Promise<void> {
    if (!name.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const created = await post<{ lead?: { id?: string } }>(`/api/projects/${encodeURIComponent(agentId)}/leads`, {
        name: name.trim(),
        charter: charter.trim(),
        grants_override: null,
        placement_mode: 'host',
        placement_machines: [],
        offline_policy: 'queue',
        dormant_after_days: null,
        pinned: false,
        wiki_prefixes: [],
        default_pool_id: null,
        router_account: null,
        router_tier: null,
      });
      await invalidateDomains(client, ['leads', 'projects', 'overview'], { projectId: agentId });
      onCreated(created?.lead?.id ?? null);
      onClose();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => {
        if (saving) {
          event.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <form
        className="flex flex-col gap-3.5 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
            {t('v1.chat.createLeadTitle')}
          </h2>
          <V1Button size="icon" variant="ghost" className="size-6" aria-label={t('common.close')} disabled={saving} onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
          </V1Button>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.chat.createLeadName')}</span>
          <input
            ref={nameInputRef}
            type="text"
            required
            disabled={saving}
            value={name}
            placeholder={t('v1.chat.createLeadNamePlaceholder')}
            onChange={(event) => setName(event.target.value)}
            className="h-8 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)]"
          />
        </label>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-medium text-[var(--fg-secondary)]">{t('v1.chat.createLeadCharter')}</span>
          <textarea
            rows={3}
            disabled={saving}
            value={charter}
            placeholder={t('v1.chat.createLeadCharterPlaceholder')}
            onChange={(event) => setCharter(event.target.value)}
            className="rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2.5 text-xs text-[var(--fg-primary)]"
          />
        </label>

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button size="sm" variant="secondary" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button size="sm" variant="primary" type="submit" disabled={saving || !name.trim()}>
            {saving ? t('common.sending') : t('v1.chat.createLeadSubmit')}
          </V1Button>
        </div>
      </form>
    </dialog>
  );
}

export function V1LeadCapsuleBar({
  agentId,
  leads,
  root,
  activeLeadId,
  rootBusy,
  pendingByLead,
  onSelectLead,
}: {
  agentId: string;
  leads: readonly ProjectLead[];
  root: ProjectRootRuntime | null | undefined;
  activeLeadId: string | null;
  rootBusy: boolean;
  pendingByLead: ReadonlyMap<string | null, number>;
  onSelectLead: (leadId: string | null) => void;
}) {
  const { t } = useI18n();
  const [createOpen, setCreateOpen] = useState(false);
  const [dormantMenuOpen, setDormantMenuOpen] = useState(false);

  // Pure direct personal agent: zero sub-lead strip noise!
  if (leads.length === 0) return null;

  const activeLeads = leads.filter((l) => l.state === 'active');
  const dormantLeads = leads.filter((l) => l.state === 'dormant');
  const rootSelected = activeLeadId === null;
  const rootOpenDecisions = pendingByLead.get(null) ?? 0;
  const rootKind = classifyRoot(root, rootBusy, rootOpenDecisions);
  const rootUnread = rootOpenDecisions + (root?.pending_messages ?? 0);
  const rootRunning = root?.running_tasks ?? 0;

  return (
    <>
      <div
        data-slot="v1-lead-capsule-bar"
        role="tablist" onKeyDown={moveTabFocus}
        aria-label={t('v1.chat.leadsBarAria')}
        className="flex h-[38px] flex-none items-center gap-1.5 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 [scrollbar-width:none]"
      >
        {/* Main Agent Capsule */}
        <button
          type="button"
          role="tab"
          aria-selected={rootSelected} tabIndex={rootSelected ? 0 : -1}
          onClick={() => onSelectLead(null)}
          className={cn(
            'inline-flex h-[26px] flex-none cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color] duration-[75ms]',
            rootSelected
              ? 'border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)]'
              : 'border-[var(--border-subtle)] bg-[var(--surface-primary)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]',
          )}
        >
          <PresenceDot kind={rootKind} selected={rootSelected} />
          <span>{t('v1.chat.mainAgentPill')}</span>
          {rootRunning > 0 ? (
            <span className="font-mono text-[10px] tabular-nums opacity-85">
              {rootRunning}
            </span>
          ) : null}
          {rootUnread > 0 ? (
            <span
              data-slot="v1-lead-pending-badge"
              className={cn(
                'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] leading-none tabular-nums',
                rootSelected
                  ? 'bg-[var(--cta-fg)] font-semibold text-[var(--cta-bg)]'
                  : 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
              )}
            >
              {rootUnread}
            </span>
          ) : null}
        </button>

        {/* Active Sub-Lead Capsules */}
        {activeLeads.map((lead) => {
          const selected = activeLeadId === lead.id;
          const pending = pendingByLead.get(lead.id) ?? 0;
          const kind = classifyLead(lead, pending);
          const unread = pending + lead.pending_messages;
          const running = lead.running_tasks ?? 0;
          return (
            <button
              key={lead.id}
              type="button"
              role="tab"
              aria-selected={selected} tabIndex={selected ? 0 : -1}
              data-presence={kind}
              onClick={() => onSelectLead(lead.id)}
              title={lead.offline_reason || lead.charter || lead.name}
              className={cn(
                'inline-flex h-[26px] max-w-[200px] flex-none cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium whitespace-nowrap transition-[background-color,color,border-color] duration-[75ms]',
                selected
                  ? 'border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)]'
                  : kind === 'offline'
                    ? 'border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] text-[var(--fg-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--surface-primary)] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]',
              )}
            >
              <PresenceDot kind={kind} selected={selected} />
              <span className="min-w-0 truncate">{lead.name}</span>
              {kind === 'offline' ? (
                <span className={cn('text-[10px]', selected ? 'text-[var(--cta-fg)]' : 'text-[var(--state-waiting)]')}>{t('v1.chat.leadStatusOffline')}</span>
              ) : kind === 'paused' ? (
                <span className={cn('text-[10px]', selected ? 'text-[var(--cta-fg)]' : 'text-[var(--state-waiting)]')}>{t('v1.chat.leadStatusPaused')}</span>
              ) : running > 0 ? (
                <span className="font-mono text-[10px] tabular-nums opacity-85">{running}</span>
              ) : null}
              {unread > 0 ? (
                <span
                  data-slot="v1-lead-pending-badge"
                  className={cn(
                    'inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 font-mono text-[10px] leading-none tabular-nums',
                    selected
                      ? 'bg-[var(--cta-fg)] font-semibold text-[var(--cta-bg)]'
                      : 'bg-[var(--state-waiting-soft)] text-[var(--state-waiting)]',
                  )}
                >
                  {unread}
                </span>
              ) : null}
            </button>
          );
        })}

        {/* Dormant Sub-Leads Switcher */}
        {dormantLeads.length > 0 ? (
          <div className="relative flex-none">
            <button
              type="button"
              aria-expanded={dormantMenuOpen}
              onClick={() => setDormantMenuOpen((prev) => !prev)}
              className="inline-flex h-[26px] cursor-pointer items-center gap-1 rounded-full border border-dashed border-[var(--border-input)] bg-transparent px-2.5 text-[11px] font-medium text-[var(--fg-tertiary)] transition-colors duration-[75ms] hover:text-[var(--fg-primary)]"
            >
              <Clock className="size-3" aria-hidden="true" />
              <span>{t('v1.chat.dormantLeads', { count: dormantLeads.length })}</span>
            </button>
            {dormantMenuOpen ? (
              <div className="absolute top-full left-0 z-30 mt-1 min-w-[180px] rounded-[var(--radius-v1-md)] border border-[var(--border-input)] bg-[var(--surface-elevated)] p-1 shadow-[var(--shadow-popover)]">
                {dormantLeads.map((lead) => (
                  <button
                    key={lead.id}
                    type="button"
                    onClick={() => {
                      setDormantMenuOpen(false);
                      onSelectLead(lead.id);
                    }}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-v1-xs)] px-2.5 py-1.5 text-left text-xs text-[var(--fg-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <span className="truncate">{lead.name}</span>
                    <span className="text-[10px] text-[var(--fg-tertiary)]">{t('v1.chat.leadStatusDormant')}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Add Sub-Lead Action */}
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="ml-auto inline-flex h-[26px] flex-none cursor-pointer items-center gap-1 rounded-full border border-dashed border-[var(--border-input)] px-2.5 text-[11.5px] font-medium text-[var(--fg-secondary)] transition-colors duration-[75ms] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
        >
          <Plus className="size-3" strokeWidth={1.75} aria-hidden="true" />
          <span>{t('v1.chat.addLeadBtn')}</span>
        </button>
      </div>

      <CreateLeadDialog
        open={createOpen}
        agentId={agentId}
        onCreated={(id) => { if (id) onSelectLead(id); }}
        onClose={() => setCreateOpen(false)}
      />
    </>
  );
}
