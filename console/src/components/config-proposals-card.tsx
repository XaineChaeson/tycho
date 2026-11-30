// Banner & review surface for Tycho Router self-configuration proposals (project & global safe tuning).
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, ChevronRight, RotateCcw, Sparkles, X } from 'lucide-react';
import { Problem } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatTime } from '@shared/time.ts';
import { useI18n } from '@/lib/i18n';
import { messageOf, post } from '@/lib/api';
import { accountsQuery, configProposalsQuery, settingsQuery } from '@/lib/queries';
import type { ConfigProposalRecord } from '@/lib/types';

function statusBadgeTone(status: ConfigProposalRecord['status']): 'waiting' | 'success' | 'running' | 'ended' {
  switch (status) {
    case 'pending': return 'waiting';
    case 'applied': return 'success';
    case 'auto_applied': return 'running';
    default: return 'ended';
  }
}

const RECENT_PREVIEW_COUNT = 6;

export function ConfigProposalsCard({ className = '' }: { className?: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { data } = useQuery(configProposalsQuery);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showAllRecent, setShowAllRecent] = useState(false);

  const proposals = data?.proposals ?? [];
  const pending = proposals.filter((p) => p.status === 'pending');
  const allRecent = proposals.filter((p) => p.status !== 'pending');
  const recent = showAllRecent ? allRecent : allRecent.slice(0, RECENT_PREVIEW_COUNT);

  if (pending.length === 0 && allRecent.length === 0) return null;

  async function act(id: string, action: 'approve' | 'reject' | 'revert'): Promise<void> {
    if (busyId !== null) return;
    setBusyId(id);
    setErr(null);
    try {
      await post(`/api/config-proposals/${encodeURIComponent(id)}/${action}`, {});
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: configProposalsQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: settingsQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: accountsQuery.queryKey }),
      ]);
    } catch (failure) {
      setErr(messageOf(failure));
    } finally {
      setBusyId(null);
    }
  }

  const statusText = (status: ConfigProposalRecord['status']): string => {
    switch (status) {
      case 'pending': return t('set.proposals.statusPending');
      case 'applied': return t('set.proposals.statusApplied');
      case 'auto_applied': return t('set.proposals.statusAutoApplied');
      case 'rejected': return t('set.proposals.statusRejected');
      case 'reverted': return t('set.proposals.statusReverted');
    }
  };

  const renderRow = (item: ConfigProposalRecord) => {
    const busy = busyId === item.id;
    const scopeLabel = item.scope === 'project' && item.project_name
      ? t('set.proposals.scopeProject', { name: item.project_name })
      : t('set.proposals.scopeGlobal');
    return (
      <div
        key={item.id}
        className="flex flex-wrap items-start justify-between gap-3 border-t border-border/70 px-3.5 py-2.5 first:border-t-0"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={statusBadgeTone(item.status)}>{statusText(item.status)}</Badge>
            <span className="rounded bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">{scopeLabel}</span>
            <strong className="text-xs font-semibold text-foreground">{item.summary}</strong>
            <span className="text-2xs text-faint">{formatTime(item.created_at)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-xs">
            <span className="rounded border border-border/70 bg-muted/60 px-1.5 py-0.5 text-muted-foreground line-through decoration-faint/60">
              {item.before_text}
            </span>
            <ArrowRight className="size-3 text-faint" aria-hidden="true" />
            <span className="rounded border border-brand-border bg-brand-soft px-1.5 py-0.5 font-medium text-brand-foreground">
              {item.after_text}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{item.reason}</p>
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1.5">
          {item.status === 'pending' ? (
            <>
              <Button type="button" size="sm" variant="primary" disabled={busyId !== null} onClick={() => void act(item.id, 'approve')}>
                <Check className="size-3.5" aria-hidden="true" />
                {busy ? t('set.saving') : t('set.proposals.approve')}
              </Button>
              <Button type="button" size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void act(item.id, 'reject')}>
                <X className="size-3.5" aria-hidden="true" />
                {t('set.proposals.reject')}
              </Button>
            </>
          ) : item.status === 'applied' || item.status === 'auto_applied' ? (
            <Button type="button" size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void act(item.id, 'revert')}>
              <RotateCcw className="size-3.5" aria-hidden="true" />
              {t('set.proposals.revert')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <section
      aria-label={t('set.proposals.title')}
      className={`mb-4 overflow-hidden rounded-xl border border-brand-border/80 bg-raised shadow-card ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 bg-brand-soft/60 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-primary" aria-hidden="true" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-foreground">{t('set.proposals.title')}</span>
              {pending.length > 0 ? <Badge tone="waiting">{t('set.proposals.pendingCount', { count: pending.length })}</Badge> : null}
            </div>
            <p className="text-xs text-muted-foreground">{t('set.proposals.subtitle')}</p>
          </div>
        </div>
      </div>

      {err ? <Problem role="alert" className="m-3">{err}</Problem> : null}

      {pending.length > 0 ? <div>{pending.map(renderRow)}</div> : null}

      {allRecent.length > 0 ? (
        <details className="tycho-disclosure border-t border-border/70">
          <summary className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-muted-foreground hover:bg-hover/60 hover:text-foreground">
            <ChevronRight className="tycho-disclosure-chevron size-3.5 flex-none" aria-hidden="true" />
            <span>{t('set.proposals.recentHistory', { count: allRecent.length })}</span>
          </summary>
          <div>{recent.map(renderRow)}</div>
          {allRecent.length > RECENT_PREVIEW_COUNT ? (
            <div className="border-t border-border/70 px-3.5 py-2 text-center">
              <button
                type="button"
                className="cursor-pointer text-xs font-medium text-link hover:underline"
                onClick={() => setShowAllRecent((prev) => !prev)}
              >
                {showAllRecent
                  ? t('set.proposals.collapseHistory', { count: RECENT_PREVIEW_COUNT })
                  : t('set.proposals.expandHistory', { count: allRecent.length - RECENT_PREVIEW_COUNT, total: allRecent.length })}
              </button>
            </div>
          ) : null}
        </details>
      ) : null}
    </section>
  );
}
