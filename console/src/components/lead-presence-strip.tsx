// Team Presence Strip & Lead Identity Strip for projects with Domain Leads.
// - Zero overhead when `leads.length === 0`.
// - Unified 5-state visual language: offline > thinking (busy/inbox) > running > attention > idle.
// - Supplemental hovercards follow `modern-web-guidance` (`hovercard` + `content-first-noise-reduction`):
//   native `popover="hint"`, `role="tooltip"` + `aria-describedby` (never `aria-expanded` on tabs,
//   never steals focus), CSS anchor positioning gated in `@supports (position-area: block-end)`.
import { Clock, Server, ServerOff, Settings2, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { GRANTS, isGrantId } from '@shared/grants.ts';
import { formatTime } from '@shared/time.ts';
import { Dot } from '@/components/bits';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { useI18n } from '@/lib/i18n';
import { resolveMachineDisplayName } from '@/lib/machines';
import type { Machine, ProjectLead, ProjectRootRuntime } from '@/lib/types';
import { cn } from '@/lib/utils';

type PresenceKind = 'error' | 'offline' | 'thinking' | 'running' | 'attention' | 'idle';

function formatElapsed(sinceIso: string | null | undefined, nowMs: number): string | null {
  if (!sinceIso) return null;
  const start = Date.parse(sinceIso);
  if (!Number.isFinite(start)) return null;
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000));
  if (sec < 30) return null;
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h${mins % 60 > 0 ? `${mins % 60}m` : ''}`;
}

function grantsSummaryText(grants: readonly string[] | undefined, t: ReturnType<typeof useI18n>['t']): string {
  if (!grants || grants.length === 0) return t('proj.leads.presenceGrantsNone');
  return grants
    .map((id) => (isGrantId(id) ? GRANTS[id].label : id))
    .join(' · ');
}

interface SeatData {
  key: string;
  leadId: string | null;
  name: string;
  charter?: string;
  busy: boolean;
  busySince?: string | null;
  runningTasks: number;
  queuedTasks: number;
  scheduledTasks: number;
  heldTasks: number;
  readyTasks: number;
  waitingTasks: number;
  activeTasks: number;
  openDecisions: number;
  pendingMessages: number;
  runningTitles: readonly string[];
  offlineReason?: string | null;
  error?: string | null;
  placementLabel?: string;
  effectiveGrants?: readonly string[];
  lastActiveAt?: string | null;
}

function classifySeat(seat: SeatData): PresenceKind {
  if (seat.error) return 'error';
  if (seat.offlineReason) return 'offline';
  if (seat.busy || seat.pendingMessages > 0) return 'thinking';
  if (seat.runningTasks > 0 || seat.queuedTasks > 0) return 'running';
  if (seat.openDecisions > 0 || seat.waitingTasks > 0 || seat.readyTasks > 0 || seat.heldTasks > 0) return 'attention';
  return 'idle';
}

function seatSubtitle(seat: SeatData, kind: PresenceKind, nowMs: number, t: ReturnType<typeof useI18n>['t']): string {
  if (kind === 'error') return t('proj.leads.presenceError');
  if (kind === 'offline') return t('proj.leads.presenceOffline');
  const parts: string[] = [];
  if (seat.busy) {
    const elapsed = formatElapsed(seat.busySince, nowMs);
    parts.push(elapsed ? t('proj.leads.presenceThinkingElapsed', { elapsed }) : t('proj.leads.presenceThinking'));
  }
  if (seat.pendingMessages > 0) {
    parts.push(t('proj.leads.presenceInbox', { count: seat.pendingMessages }));
  }
  if (seat.runningTasks > 0) {
    parts.push(t('proj.leads.presenceRunning', { count: seat.runningTasks }));
  } else if (seat.queuedTasks > 0) {
    parts.push(t('proj.leads.presenceQueued', { count: seat.queuedTasks }));
  }
  if (parts.length < 2 && seat.openDecisions > 0) {
    parts.push(t('proj.leads.presenceDecisions', { count: seat.openDecisions }));
  }
  if (parts.length < 2 && seat.heldTasks > 0) {
    parts.push(t('proj.leads.presenceHeld', { count: seat.heldTasks }));
  }
  if (parts.length < 2 && seat.waitingTasks > 0) {
    parts.push(t('proj.leads.presenceWaiting', { count: seat.waitingTasks }));
  }
  if (parts.length < 2 && seat.readyTasks > 0) {
    parts.push(t('proj.leads.presenceReady', { count: seat.readyTasks }));
  }
  if (parts.length < 2 && seat.scheduledTasks > 0) {
    parts.push(t('proj.leads.presenceScheduled', { count: seat.scheduledTasks }));
  }
  if (parts.length > 0) return parts.slice(0, 2).join(' · ');
  if (seat.activeTasks > 0) return t('proj.leads.presenceRunning', { count: seat.activeTasks });
  if (seat.lastActiveAt) {
    const rel = formatTime(seat.lastActiveAt, new Date(nowMs));
    return rel ? `${t('proj.leads.presenceIdle')} · ${rel}` : t('proj.leads.presenceIdle');
  }
  return t('proj.leads.presenceIdle');
}

function SeatStatusIndicator({ kind }: { kind: PresenceKind }) {
  if (kind === 'error') {
    return <Dot tone="failed" pulse={false} className="size-2" />;
  }
  if (kind === 'offline') {
    return <ServerOff className="size-3 flex-none text-waiting-foreground" aria-hidden="true" />;
  }
  if (kind === 'thinking') {
    return <span className="inline-block size-2 flex-none rounded-full bg-primary animate-breathe" aria-hidden="true" />;
  }
  if (kind === 'running') {
    return <Dot tone="running" pulse className="size-2" />;
  }
  if (kind === 'attention') {
    return <Dot tone="waiting" pulse={false} className="size-2" />;
  }
  return <span className="inline-block size-1.5 flex-none rounded-full bg-ended/70" aria-hidden="true" />;
}

const ACCENT_RAIL: Record<PresenceKind, string> = {
  error: 'bg-failed',
  offline: 'bg-waiting',
  thinking: 'bg-primary',
  running: 'bg-running',
  attention: 'bg-waiting',
  idle: 'bg-transparent',
};

function PresenceSeatCard({
  seat,
  selected,
  nowMs,
  onSelect,
}: {
  seat: SeatData;
  selected: boolean;
  nowMs: number;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const cardId = `lead-hc-${uid}`;
  const anchorName = `--lead-seat-${uid}`;
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const kind = classifySeat(seat);
  const subtitle = seatSubtitle(seat, kind, nowMs, t);
  const hasPreview = Boolean(seat.charter || seat.offlineReason || seat.placementLabel || seat.runningTitles.length > 0 || seat.effectiveGrants);

  useEffect(() => () => {
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  const showPreview = (): void => {
    if (!hasPreview) return;
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (openTimerRef.current !== null) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = null;
      const el = popoverRef.current as (HTMLDivElement & { showPopover?: () => void; matches?: (s: string) => boolean }) | null;
      if (!el || typeof el.showPopover !== 'function') return;
      try {
        if (!el.matches(':popover-open')) el.showPopover();
      } catch {
        // Ignore browsers without Popover API support.
      }
    }, 180);
  };

  const hidePreview = (): void => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void; matches?: (s: string) => boolean }) | null;
      if (!el || typeof el.hidePopover !== 'function') return;
      try {
        if (el.matches(':popover-open')) el.hidePopover();
      } catch {
        // Ignore.
      }
    }, 120);
  };

  const triggerStyle = { anchorName } as CSSProperties;
  const popoverStyle = { positionAnchor: anchorName } as CSSProperties;

  return (
    <>
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-describedby={hasPreview ? cardId : undefined}
        data-presence={kind}
        style={triggerStyle}
        onClick={onSelect}
        onMouseEnter={showPreview}
        onMouseLeave={hidePreview}
        onFocus={showPreview}
        onBlur={hidePreview}
        {...(hasPreview ? ({ interestfor: cardId } as Record<string, string>) : {})}
        className={cn(
          'group/seat relative flex h-[46px] min-w-[132px] max-w-[214px] flex-none cursor-pointer flex-col justify-center overflow-hidden rounded-lg border px-2.5 text-left transition-colors duration-100',
          selected
            ? 'border-primary/70 bg-brand-soft/75 text-foreground shadow-xs'
            : kind === 'offline'
              ? 'border-waiting-border/80 bg-waiting-soft/45 text-foreground hover:bg-waiting-soft/70'
              : 'border-border/80 bg-background/85 text-foreground hover:border-border-strong hover:bg-raised',
        )}
      >
        <div className="flex items-center gap-1.5">
          <SeatStatusIndicator kind={kind} />
          <span className={cn('min-w-0 flex-1 truncate text-xs font-medium', selected ? 'text-brand-foreground' : 'text-foreground')}>
            {seat.name}
          </span>
          {seat.openDecisions > 0 ? (
            <span className="flex-none rounded-full bg-waiting-soft px-1.5 text-2xs leading-4 font-semibold text-waiting-foreground tabular-nums">
              {seat.openDecisions}
            </span>
          ) : null}
          {seat.runningTasks > 0 ? (
            <span className="flex-none rounded-full bg-running-soft px-1.5 font-mono text-2xs leading-4 font-semibold text-running-foreground tabular-nums">
              {seat.runningTasks}
            </span>
          ) : seat.openDecisions === 0 && seat.activeTasks > 0 ? (
            <span className="flex-none font-mono text-2xs text-muted-foreground tabular-nums">
              {seat.activeTasks}
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-1 text-[11px] leading-3.5 text-muted-foreground">
          <span className="truncate tabular-nums">{subtitle}</span>
        </div>
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-0 h-[2px] transition-opacity duration-150',
            selected ? 'bg-primary opacity-100' : cn(ACCENT_RAIL[kind], kind === 'idle' ? 'opacity-0' : 'opacity-65 group-hover/seat:opacity-100'),
          )}
        />
      </button>

      {hasPreview ? (
        <div
          ref={popoverRef}
          id={cardId}
          role="tooltip"
          style={popoverStyle}
          {...({ popover: 'hint' } as Record<string, string>)}
          className="lead-hovercard pointer-events-none w-[290px] max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-raised p-3 text-left text-xs text-foreground shadow-lg"
        >
          <div className="flex items-center gap-1.5">
            <SeatStatusIndicator kind={kind} />
            <span className="min-w-0 flex-1 truncate font-semibold text-foreground">{seat.name}</span>
            <span className="flex-none text-2xs text-muted-foreground tabular-nums">{subtitle}</span>
          </div>
          {seat.charter ? (
            <p className="mt-1.5 line-clamp-3 text-2xs leading-4 text-muted-foreground">{seat.charter}</p>
          ) : null}
          {seat.offlineReason ? (
            <p className="mt-1.5 rounded-md bg-waiting-soft px-2 py-1 text-2xs text-waiting-foreground">{seat.offlineReason}</p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border/70 pt-2 text-2xs text-muted-foreground">
            {seat.placementLabel ? (
              <span className="inline-flex items-center gap-1">
                <Server className="size-3 flex-none" aria-hidden="true" />
                {seat.placementLabel}
              </span>
            ) : null}
            {seat.effectiveGrants ? (
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="size-3 flex-none" aria-hidden="true" />
                {t('proj.leads.presenceGrantsLabel', { grants: grantsSummaryText(seat.effectiveGrants, t) })}
              </span>
            ) : null}
          </div>
          {seat.runningTitles.length > 0 ? (
            <div className="mt-2 border-t border-border/70 pt-2">
              <div className="text-2xs font-medium text-muted-foreground">{t('proj.leads.presenceRunningNow')}</div>
              <ul className="mt-1 flex flex-col gap-1">
                {seat.runningTitles.slice(0, 2).map((title, idx) => (
                  <li key={`${idx}-${title}`} className="flex items-center gap-1.5 text-2xs text-foreground">
                    <Dot tone="running" pulse={false} className="size-1.5" />
                    <span className="truncate">{title}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function LeadPresenceStrip({
  leads,
  root,
  machines = [],
  activeLeadId,
  rootOpenDecisions,
  rootBusy,
  onSelect,
}: {
  leads: readonly ProjectLead[];
  root?: ProjectRootRuntime | null;
  machines?: readonly Pick<Machine, 'id' | 'uid'>[];
  activeLeadId: string | null;
  rootOpenDecisions: number;
  rootBusy?: boolean;
  onSelect: (leadId: string | null) => void;
}) {
  const { t } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasElapsedClock = Boolean(root?.busy_since || leads.some((l) => Boolean(l.busy_since)));

  useEffect(() => {
    if (!hasElapsedClock) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [hasElapsedClock]);

  if (leads.length === 0) return null;
  const activeLeads = leads.filter((l) => l.state === 'active');
  const dormantLeads = leads.filter((l) => l.state === 'dormant');
  const activeDormant = dormantLeads.find((l) => l.id === activeLeadId);

  const rootSeat: SeatData = {
    key: 'root',
    leadId: null,
    name: t('proj.leads.rootChannel'),
    busy: Boolean(root?.busy || rootBusy),
    busySince: root?.busy_since ?? null,
    runningTasks: root?.running_tasks ?? 0,
    queuedTasks: root?.queued_tasks ?? 0,
    scheduledTasks: root?.scheduled_tasks ?? 0,
    heldTasks: root?.held_tasks ?? 0,
    readyTasks: root?.ready_tasks ?? 0,
    waitingTasks: root?.waiting_tasks ?? 0,
    activeTasks: root?.active_tasks ?? 0,
    openDecisions: Math.max(rootOpenDecisions, root?.open_decisions ?? 0),
    pendingMessages: root?.pending_messages ?? 0,
    runningTitles: root?.running_titles ?? [],
    error: root?.error ?? null,
    placementLabel: t('proj.leads.presenceHostOnline'),
    effectiveGrants: root?.effective_grants,
  };

  return (
    <div
      role="tablist"
      aria-label={t('proj.leads.channelBarAria')}
      className="flex flex-none items-center overflow-x-auto border-b border-border/70 bg-raised/55 px-4 py-2"
    >
      <div className="mx-auto flex w-full max-w-[780px] items-center gap-2">
        <PresenceSeatCard
          seat={rootSeat}
          selected={activeLeadId === null}
          nowMs={nowMs}
          onSelect={() => onSelect(null)}
        />

        {activeLeads.map((lead) => {
          const machineRefs = lead.online_machines?.length ? lead.online_machines : lead.placement_machines;
          const resolvedMachines = machineRefs.map((ref) => resolveMachineDisplayName(machines, ref));
          const placementLabel = lead.placement_mode === 'machine'
            ? (lead.offline_reason
              ? t('proj.leads.presenceOffline')
              : t('proj.leads.presenceNodeOnline', {
                machines: resolvedMachines.join(', ') || 'node',
              }))
            : t('proj.leads.presenceHostOnline');
          const seat: SeatData = {
            key: lead.id,
            leadId: lead.id,
            name: lead.name,
            charter: lead.charter,
            busy: Boolean(lead.busy),
            busySince: lead.busy_since ?? null,
            runningTasks: lead.running_tasks ?? 0,
            queuedTasks: lead.queued_tasks ?? 0,
            scheduledTasks: lead.scheduled_tasks ?? 0,
            heldTasks: lead.held_tasks ?? 0,
            readyTasks: lead.ready_tasks ?? 0,
            waitingTasks: lead.waiting_tasks ?? 0,
            activeTasks: lead.active_tasks,
            openDecisions: lead.open_decisions,
            pendingMessages: lead.pending_messages,
            runningTitles: lead.running_titles ?? [],
            offlineReason: lead.offline_reason,
            error: lead.error ?? null,
            placementLabel,
            effectiveGrants: lead.effective_grants,
            lastActiveAt: lead.last_active_at,
          };
          return (
            <PresenceSeatCard
              key={lead.id}
              seat={seat}
              selected={activeLeadId === lead.id}
              nowMs={nowMs}
              onSelect={() => onSelect(lead.id)}
            />
          );
        })}

        {dormantLeads.length > 0 ? (
          <Menu>
            <MenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  'inline-flex h-[46px] flex-none cursor-pointer items-center gap-1.5 rounded-lg border border-dashed px-2.5 text-xs font-medium transition-colors duration-100',
                  activeDormant
                    ? 'border-waiting-border bg-waiting-soft text-waiting-foreground'
                    : 'border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <Clock className="size-3.5 flex-none" aria-hidden="true" />
                <span>{activeDormant ? `${activeDormant.name} (${t('proj.leads.stateDormant')})` : t('proj.leads.dormantMenu', { count: dormantLeads.length })}</span>
              </button>
            </MenuTrigger>
            <MenuContent>
              {dormantLeads.map((lead) => (
                <MenuItem key={lead.id} onSelect={() => onSelect(lead.id)}>
                  <span className="truncate">{lead.name}</span>
                  <span className="ml-auto text-2xs text-muted-foreground">{t('proj.leads.stateDormant')}</span>
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        ) : null}
      </div>
    </div>
  );
}

export function LeadIdentityStrip({
  projectId,
  lead,
}: {
  projectId: string;
  lead: ProjectLead;
}) {
  const { t } = useI18n();
  const placementLabel = lead.placement_mode === 'machine'
    ? (lead.offline_reason
      ? t('proj.leads.presenceOffline')
      : t('proj.leads.presenceNodeOnline', {
        machines: (lead.online_machines?.length ? lead.online_machines : lead.placement_machines).join(', ') || 'node',
      }))
    : t('proj.leads.presenceHostOnline');
  const grantsText = grantsSummaryText(lead.effective_grants, t);

  return (
    <div data-slot="lead-identity-strip" className="flex-none px-4 pt-2">
      <div className="mx-auto flex w-full max-w-[760px] flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-border/70 bg-muted/45 px-3 py-1.5 text-2xs text-muted-foreground">
        {lead.charter ? (
          <span className="min-w-0 flex-1 truncate text-foreground/85" title={lead.charter}>
            {lead.charter}
          </span>
        ) : null}
        <span className="inline-flex flex-none items-center gap-1">
          {lead.offline_reason ? <ServerOff className="size-3 text-waiting-foreground" aria-hidden="true" /> : <Server className="size-3" aria-hidden="true" />}
          <span className={lead.offline_reason ? 'text-waiting-foreground' : undefined}>{placementLabel}</span>
        </span>
        <span className="inline-flex flex-none items-center gap-1">
          <ShieldCheck className="size-3" aria-hidden="true" />
          <span>{t('proj.leads.presenceGrantsLabel', { grants: grantsText })}</span>
        </span>
        <Link
          to={`/projects/${encodeURIComponent(projectId)}/settings?section=router`}
          className="inline-flex flex-none items-center gap-1 font-medium text-link no-underline hover:underline"
        >
          <Settings2 className="size-3" aria-hidden="true" />
          <span>{t('proj.leads.presenceConfigure')}</span>
        </Link>
      </div>
    </div>
  );
}
