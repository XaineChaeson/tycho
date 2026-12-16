// Dispatch Diagnostics tab body extracted from `TaskDetailPane` to keep inspector modules well
// under the architecture SLOC cap while preserving identical diagnostics semantics.
import { AlertTriangle, FolderGit2, KeyRound, ShieldAlert } from 'lucide-react';
import { taskStateLabel } from '@shared/labels.ts';
import type { Run } from '@/lib/types';
import { useWorkCopy } from './work-copy';
import { useI18n } from '@/lib/i18n';
import { ExecutorRepairCard } from '../compute/executor-repair-card';
import { isBareUlid, V1Badge, V1SectionLabel, V1StatusGlyph } from '../primitives';
import type { DispatchDiagnosticCandidate, DispatchDiagnosticsResponse } from '../types';

const BLOCKED_REASON_KEYS: Record<string, string> = {
  pinned_elsewhere: 'v1.dispatch.blocked.pinned_elsewhere',
  review_author: 'v1.dispatch.blocked.review_author',
  off: 'v1.dispatch.blocked.off',
  missing_tier: 'v1.dispatch.blocked.missing_tier',
  placement_scope: 'v1.dispatch.blocked.placement_scope',
  no_machine: 'v1.dispatch.blocked.no_machine',
  resting: 'v1.dispatch.blocked.resting',
  rejected: 'v1.dispatch.blocked.rejected',
  busy: 'v1.dispatch.blocked.busy',
  no_candidate: 'v1.dispatch.blocked.no_candidate',
  paused: 'v1.dispatch.blocked.paused',
  project_paused: 'v1.dispatch.blocked.project_paused',
  breaker_open: 'v1.dispatch.blocked.breaker_open',
  breaker_half_open_busy: 'v1.dispatch.blocked.breaker_half_open_busy',
  degraded: 'v1.dispatch.blocked.degraded',
  recovering: 'v1.dispatch.blocked.recovering',
  wake_at: 'v1.dispatch.blocked.wake_at',
};

const SLOT_REASON_KEYS: Record<DispatchDiagnosticCandidate['slot_reason'], string> = {
  configured: 'v1.dispatch.slotReason.configured',
  default_p2: 'v1.dispatch.slotReason.default_p2',
  linear_order: 'v1.dispatch.slotReason.linear_order',
};

const POLICY_SOURCE_KEYS: Record<string, string> = {
  dispatch_slots: 'v1.dispatch.policySource.dispatch_slots',
  project_order: 'v1.dispatch.policySource.project_order',
  global_order: 'v1.dispatch.policySource.global_order',
  pinned: 'v1.dispatch.policySource.pinned',
};

function translateBlocked(
  code: string | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
  locale: string,
): string | null {
  if (!code) return null;
  if (BLOCKED_REASON_KEYS[code]) return t(BLOCKED_REASON_KEYS[code]!);
  const label = taskStateLabel(code, locale);
  return label && label !== code ? label : code;
}

function RecordedPlacement({ run, round }: { run: Run; round: number }) {
  const copy = useWorkCopy();
  const actual = run.executor && !isBareUlid(run.executor) ? run.executor : null;
  const preferred = run.prefer_executor;
  const placement = run.placed_by;
  const rule = placement === 'order' || placement === 'pinned' || placement === 'spread'
    || placement === 'same_executor' || placement === 'prefer' ? copy(`placement.${placement}`) : copy('placement.unknown');
  return (
    <section data-slot="round-placement" className="grid gap-1.5 border-b border-[var(--border-subtle)] pb-4 text-xs leading-relaxed wrap-anywhere">
      <V1SectionLabel>{copy('placement.record', { round, revision: run.task_revision ?? '—' })}</V1SectionLabel>
      <p className="font-medium text-[var(--fg-primary)]">
        {copy('placement.executor', { actual: actual ?? copy('stream.unrecorded'),
          preferred: preferred === null ? copy('placement.none') : preferred && !isBareUlid(preferred) ? preferred : copy('stream.unrecorded') })}
      </p>
      <p className="text-[var(--fg-secondary)]">
        {rule}{preferred && actual && preferred !== actual ? copy('placement.reasonMissing') : null}
      </p>
    </section>
  );
}

export function TaskDiagnosticsPane({
  record,
  isPending,
  error,
  diag,
  resolveLoginLabel,
  taskId,
  taskRevision,
}: {
  record?: { run: Run; round: number };
  isPending: boolean;
  error: Error | null;
  diag: DispatchDiagnosticsResponse | undefined;
  resolveLoginLabel: (loginId: string | null | undefined) => string;
  taskId?: string | null;
  taskRevision?: number | null;
}) {
  const { locale, t } = useI18n();
  const layer = diag?.blocking_layer ?? 'none';
  const showExecutorRepair = layer === 'executor_env_error' && (diag?.repair_targets?.length ?? 0) > 0;
  const waitCategoryKey = diag?.wait_category && diag.wait_category !== 'none'
    ? `v1.dispatch.waitCategory.${diag.wait_category}`
    : null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto [scrollbar-gutter:stable] p-5">
      {record ? <RecordedPlacement {...record} /> : null}
      {isPending ? (
        <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorLoading')}</p>
      ) : error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
          {t('v1.dispatch.inspectorDiagError', { reason: error.message })}
        </p>
      ) : diag ? (
        <>
          {diag.blocked_by === 'breaker_open' || diag.blocked_by === 'breaker_half_open_busy' ? (
            <div
              role="status"
              data-slot="v1-work-diag-breaker-alert"
              className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]"
            >
              <ShieldAlert className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{t('v1.dispatch.breakerCalloutTitle')}</span>
                <span>{t('v1.dispatch.breakerCalloutDesc')}</span>
              </div>
            </div>
          ) : diag.blocked_by === 'paused' || diag.blocked_by === 'project_paused' ? (
            <div
              role="status"
              data-slot="v1-work-diag-paused-alert"
              className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]"
            >
              <AlertTriangle className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{t('v1.dispatch.pausedCalloutTitle')}</span>
                <span>{t('v1.dispatch.pausedCalloutDesc')}</span>
              </div>
            </div>
          ) : layer === 'source_error' ? (
            <div
              role="status"
              data-slot="v1-work-diag-source-alert"
              className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]"
            >
              <FolderGit2 className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{t('v1.dispatch.sourceCalloutTitle')}</span>
                <span>{t('v1.dispatch.sourceCalloutDesc')}</span>
                {diag.source_error ? (
                  <code translate="no" className="mt-1 block break-words [overflow-wrap:anywhere] font-mono text-[11px]">{diag.source_error}</code>
                ) : null}
              </div>
            </div>
          ) : layer === 'auth_error' ? (
            <div
              role="status"
              data-slot="v1-work-diag-auth-alert"
              className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]"
            >
              <KeyRound className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{t('v1.dispatch.authCalloutTitle')}</span>
                <span>{t('v1.dispatch.authCalloutDesc')}</span>
              </div>
            </div>
          ) : null}

          {showExecutorRepair ? (
            <ExecutorRepairCard
              key={JSON.stringify([taskId, taskRevision ?? diag.revision, diag.repair_targets?.map(item =>
                [item.machine_uid, item.executor, item.action, item.plan_key, item.scope_digest, item.blocked_epoch])])}
              suggestions={diag.repair_targets ?? []}
              taskId={taskId}
              taskRevision={taskRevision ?? diag.revision}
            />
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <V1SectionLabel>{t('v1.dispatch.inspectorDiagSection')}</V1SectionLabel>
              {waitCategoryKey ? (
                <V1Badge tone={diag.wait_category === 'needs_owner_approval' ? 'waiting' : diag.wait_category === 'technical_blocked' ? 'failed' : 'neutral'}>
                  {t(waitCategoryKey)}
                </V1Badge>
              ) : null}
            </div>
            {diag.policy_source ? (
              <span className="text-[11px] text-[var(--fg-tertiary)]">
                {t('v1.dispatch.inspectorPolicy')}:{' '}
                {POLICY_SOURCE_KEYS[diag.policy_source] ? t(POLICY_SOURCE_KEYS[diag.policy_source]!) : diag.policy_source}
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-4 @min-[540px]/inspector:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-[11px] text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorPrediction')}</span>
              {diag.prediction ? (
                <>
                  <span className="truncate text-xs font-medium text-[var(--fg-primary)]">
                    {resolveLoginLabel(diag.prediction.login_id)}
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {diag.prediction.affinity ? (
                      <V1Badge tone="running">{t('v1.dispatch.inspectorAffinity')}</V1Badge>
                    ) : null}
                    {diag.prediction.preference === 'matched' ? (
                      <V1Badge tone="success">{t('v1.dispatch.inspectorPreferMatch')}</V1Badge>
                    ) : diag.prediction.preference === 'fallback' ? (
                      <V1Badge tone="waiting">{t('v1.dispatch.inspectorPreferFallback')}</V1Badge>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="flex flex-col gap-0.5 text-xs">
                  <span className="text-[var(--fg-secondary)]">{t('v1.dispatch.inspectorNoPrediction')}</span>
                  {diag.blocked_by ? (
                    <span className="text-[11px] text-[var(--state-waiting)]">
                      {translateBlocked(diag.blocked_by, t, locale)}
                    </span>
                  ) : null}
                </div>
              )}
            </div>

            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-[11px] text-[var(--fg-tertiary)]">
                {t('v1.dispatch.inspectorRegisteredRuns')} ({diag.registered_runs.length})
              </span>
              {diag.registered_runs.length === 0 ? (
                <span className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoRuns')}</span>
              ) : (
                <ul className="flex flex-col gap-1">
                  {diag.registered_runs.slice(-4).reverse().map((run, idx) => (
                    <li key={run.id} className="flex items-center gap-1.5 text-xs">
                      <V1StatusGlyph state={run.state} className="size-3.5" />
                      <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                        {t('v1.dispatch.roundBadge', { count: diag.registered_runs.length - idx })}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[var(--fg-primary)]">
                        {resolveLoginLabel(run.login_id)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="border-t border-[var(--border-subtle)] pt-4">
            <span className="mb-2 block text-[11px] text-[var(--fg-tertiary)]">
              {t('v1.dispatch.inspectorCandidates')} ({diag.candidates.length})
            </span>
            {diag.candidates.length === 0 ? (
              <p className="text-xs text-[var(--fg-tertiary)]">{t('v1.dispatch.inspectorNoCandidates')}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--fg-tertiary)]">
                      <th className="py-1.5 pr-2 font-medium">{t('v1.dispatch.inspectorColLogin')}</th>
                      <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColSlot')}</th>
                      <th className="px-2 py-1.5 font-medium">{t('v1.dispatch.inspectorColStatus')}</th>
                      <th className="py-1.5 pl-2 text-right font-medium">{t('v1.dispatch.inspectorColQuota')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {diag.candidates.map((cand) => (
                      <tr key={cand.id}>
                        <td className="max-w-[140px] py-2 pr-2">
                          <div className="truncate font-medium text-[var(--fg-primary)]">
                            {isBareUlid(cand.name) ? cand.executor : cand.name}
                          </div>
                          <div className="font-mono text-[10px] text-[var(--fg-tertiary)]">{cand.executor}</div>
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          <span className="inline-flex h-4 items-center rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1 font-mono text-[10px] font-semibold text-[var(--fg-primary)]">
                            {cand.slot ? cand.slot.toUpperCase() : '—'}
                          </span>
                          <div className="mt-0.5 text-[10px] text-[var(--fg-faint)]">
                            {t(SLOT_REASON_KEYS[cand.slot_reason])}
                          </div>
                        </td>
                        <td className="px-2 py-2">
                          {cand.eligible ? (
                            <span className="text-[11px] font-medium text-[var(--state-success)]">
                              {t('v1.dispatch.inspectorEligible')}
                            </span>
                          ) : (
                            <span className="text-[11px] text-[var(--state-waiting)]">
                              {translateBlocked(cand.blocked_by, t, locale) ?? t('v1.dispatch.inspectorBlockedCol')}
                            </span>
                          )}
                        </td>
                        <td className="py-2 pl-2 text-right font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                          {cand.peak_used_pct !== null ? `${Math.round(cand.peak_used_pct)}%` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
