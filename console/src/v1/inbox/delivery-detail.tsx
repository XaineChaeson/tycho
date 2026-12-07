// Waiting Delivery detail inspector inside Global Inbox (`#/v1/inbox`).
// Surfaces direct artifact/report/PR previews, run-lock & revision optimistic gates,
// and Accept / Rework / Review / Abandon controls via native `<dialog>`.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Check,
  Download,
  ExternalLink,
  FileText,
  GitPullRequest,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { pullRequestReading } from '@shared/pull-request.ts';
import { isTaskInReview, isTaskReviewHeld } from '@shared/task-semantics.ts';
import { formatTime, fullTime } from '@shared/time.ts';
import { Markdown } from '@/components/markdown';
import { api, messageOf, post, projectFileRawUrl } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { taskQuery } from '@/lib/queries';
import type { Project, ReportContent, Task } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
  V1StatusGlyph,
} from '../primitives.tsx';

export function InboxDeliveryDetail({
  task,
  agentById,
}: {
  task: Task;
  agentById: ReadonlyMap<string, Project>;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const detail = useQuery(taskQuery(task.id));

  const [basis, setBasis] = useState('');
  const [reworkNote, setReworkNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmAcceptOpen, setConfirmAcceptOpen] = useState(false);
  const [confirmAbandonOpen, setConfirmAbandonOpen] = useState(false);
  const [openReportRef, setOpenReportRef] = useState<string | null>(null);
  const [reportText, setReportText] = useState<string | null>(null);
  const [reportLoading, setReportLoading] = useState(false);

  useEffect(() => {
    setBasis('');
    setReworkNote('');
    setError(null);
    setOpenReportRef(null);
    setReportText(null);
  }, [task.id]);

  const currentTask = detail.data?.task ?? task;
  const runs = detail.data?.runs ?? [];
  const latestRun = runs.at(-1) ?? currentTask.latest_run ?? null;
  const deliverables = detail.data?.deliverables ?? [];
  const registeredFiles = detail.data?.releases.fetch?.registered?.files ?? [];
  const fetchFailed = detail.data?.releases.fetch?.failed ?? null;
  const reports = latestRun?.report_files ?? [];
  const pr = latestRun?.receipt ? pullRequestReading(latestRun.receipt) : null;

  const hasActiveRun = runs.some((r) => r.state !== 'ended') || currentTask.state === 'needs_verification';
  const isHeld = currentTask.state === 'held';
  const reviewHeld = isTaskReviewHeld(currentTask);
  const inReview = isTaskInReview(currentTask);
  const stalePass = currentTask.review_gate?.kind === 'stale_pass';
  const agentName = (currentTask.project_id ? agentById.get(currentTask.project_id)?.name : null)
    ?? t('v1b3.inbox.agentFallback');

  async function refresh(): Promise<void> {
    await invalidateDomains(client, ['tasks', 'overview', 'projects', 'approvals'], {
      taskId: currentTask.id,
      projectId: currentTask.project_id ?? undefined,
    });
  }

  async function handleToggleReport(runId: string, ref: string): Promise<void> {
    if (openReportRef === ref) {
      setOpenReportRef(null);
      setReportText(null);
      return;
    }
    setOpenReportRef(ref);
    setReportLoading(true);
    setError(null);
    try {
      const payload = await api<ReportContent>(
        `/api/runs/${encodeURIComponent(runId)}/report?ref=${encodeURIComponent(ref)}`,
      );
      setReportText(payload.text);
    } catch (err) {
      setError(messageOf(err));
      setOpenReportRef(null);
    } finally {
      setReportLoading(false);
    }
  }

  async function handleAccept(): Promise<void> {
    if (hasActiveRun || busy) return;
    if (reviewHeld && !basis.trim()) {
      setError(t('v1b3.inbox.deliveryBasisRequired'));
      setConfirmAcceptOpen(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/accept`, {
        basis: basis.trim() || undefined,
        ...(reviewHeld ? { without_review: true } : {}),
      });
      setConfirmAcceptOpen(false);
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRework(): Promise<void> {
    if (hasActiveRun || busy) return;
    const note = reworkNote.trim();
    if (!note) {
      setError(t('v1b3.inbox.deliveryReworkRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/rework`, {
        note,
        revision: currentTask.revision,
      });
      setReworkNote('');
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleStartReview(): Promise<void> {
    if (hasActiveRun || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/review`, {});
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleAbandon(): Promise<void> {
    if (hasActiveRun || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/abandon`, {
        reason: reworkNote.trim() || basis.trim() || undefined,
      });
      setConfirmAbandonOpen(false);
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncDeliverables(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/deliverables`, {});
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRefetchArtifacts(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/tasks/${encodeURIComponent(currentTask.id)}/artifacts`, {});
      await refresh();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const writeDisabled = busy || hasActiveRun;

  return (
    <div data-slot="v1-inbox-delivery-detail" className="mx-auto flex w-full max-w-[74ch] flex-col gap-6 px-6 py-7 shell:px-10">
      <header className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] pb-5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <V1StatusGlyph state={currentTask.state} />
          <V1Badge tone={reviewHeld || isHeld ? 'failed' : 'waiting'}>
            {isHeld ? t('v1b3.inbox.deliveryHeldBadge') : t('v1b3.inbox.deliveryTitle')}
          </V1Badge>
          {typeof currentTask.revision === 'number' ? (
            <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
              {t('v1.dispatch.roundBadge', { count: currentTask.revision })}
            </span>
          ) : null}
          {currentTask.updated_at ? (
            <time
              dateTime={currentTask.updated_at}
              title={fullTime(currentTask.updated_at)}
              className="ml-auto font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
            >
              {formatTime(currentTask.updated_at)}
            </time>
          ) : null}
        </div>

        <h2 className="text-base leading-snug font-semibold tracking-[-0.015em] text-[var(--fg-primary)] text-balance wrap-anywhere">
          {humanizeDisplayPath(currentTask.title)}
        </h2>

        {isHeld && currentTask.reason ? (
          <p className="rounded-[var(--radius-v1-sm)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {currentTask.reason}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)]">
          {currentTask.project_id ? (
            <Link
              to={`/v1/agents/${encodeURIComponent(currentTask.project_id)}/chat`}
              className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
            >
              <span>{agentName}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          ) : (
            <span>{agentName}</span>
          )}
          <Link
            to={`/v1/dispatch?task=${encodeURIComponent(currentTask.id)}`}
            className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
          >
            <span>{t('v1b3.inbox.openTaskLink')}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </Link>
        </div>
      </header>

      {hasActiveRun ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2.5 text-xs text-[var(--state-waiting)]"
        >
          <Lock className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
          <span>{t('v1b3.inbox.runLockNotice')}</span>
        </div>
      ) : null}

      {reviewHeld ? (
        <div role="status" className="rounded-[var(--radius-v1-sm)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-3 py-2.5 text-xs text-[var(--state-failed)]">
          {t('v1b3.inbox.deliveryReviewHeldNotice')}
        </div>
      ) : inReview ? (
        <div role="status" className="rounded-[var(--radius-v1-sm)] border border-[var(--running-border)] bg-[var(--state-running-soft)] px-3 py-2.5 text-xs text-[var(--state-running)]">
          {t('v1b3.inbox.deliveryInReviewNotice')}
        </div>
      ) : stalePass ? (
        <div role="status" className="rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2.5 text-xs text-[var(--state-waiting)]">
          {t('v1b3.inbox.deliveryStalePassNotice')}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
          {error}
        </p>
      ) : null}

      {/* Latest receipt summary */}
      {latestRun?.receipt?.summary ? (
        <section className="flex flex-col gap-2">
          <V1SectionLabel>{t('v1b3.inbox.deliverySummary')}</V1SectionLabel>
          <div className="v1-doc-prose rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-3">
            <Markdown text={latestRun.receipt.summary} projectId={currentTask.project_id ?? undefined} />
          </div>
        </section>
      ) : null}

      {/* Goal */}
      {detail.data?.task.goal ? (
        <section className="flex flex-col gap-1.5">
          <V1SectionLabel>{t('v1b3.inbox.deliveryGoal')}</V1SectionLabel>
          <p className="text-xs leading-6 text-[var(--fg-secondary)] whitespace-pre-wrap wrap-anywhere">
            {detail.data.task.goal}
          </p>
        </section>
      ) : null}

      {/* Direct artifact, report, and PR previews */}
      <section className="flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-4">
        <div className="flex items-center justify-between gap-2">
          <V1SectionLabel>{t('v1b3.inbox.deliveryArtifacts')}</V1SectionLabel>
          <div className="flex items-center gap-1.5">
            {fetchFailed ? (
              <V1Button size="xs" variant="secondary" disabled={busy} onClick={() => void handleRefetchArtifacts()}>
                <RefreshCw className="size-3" aria-hidden="true" />
                <span>{t('v1b3.inbox.deliveryRefetchBtn')}</span>
              </V1Button>
            ) : null}
            {latestRun ? (
              <V1Button size="xs" variant="ghost" disabled={busy} onClick={() => void handleSyncDeliverables()}>
                <RefreshCw className="size-3" aria-hidden="true" />
                <span>{t('v1b3.inbox.deliverySyncBtn')}</span>
              </V1Button>
            ) : null}
          </div>
        </div>

        {pr && 'url' in pr ? (
          <a
            href={pr.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2 text-xs text-[var(--fg-primary)] no-underline transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)]"
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <GitPullRequest className="size-3.5 flex-none text-[var(--fg-secondary)]" aria-hidden="true" />
              <span className="truncate font-mono">{pr.url}</span>
            </span>
            <ExternalLink className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
          </a>
        ) : pr && 'problem' in pr ? (
          <p className="text-xs text-[var(--state-waiting)]">{pr.problem}</p>
        ) : null}

        {deliverables.length > 0 ? (
          <ul className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {deliverables.map((file) => (
              <li key={file.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                <span className="inline-flex min-w-0 items-center gap-2">
                  <FileText className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <span className="truncate text-[var(--fg-primary)]">{humanizeDisplayPath(file.name)}</span>
                </span>
                <div className="flex flex-none items-center gap-2">
                  {currentTask.project_id ? (
                    <Link
                      to={`/v1/agents/${encodeURIComponent(currentTask.project_id)}/files?file=${encodeURIComponent(file.id)}`}
                      className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
                    >
                      <span>{t('v1b3.inbox.deliveryPreviewFile')}</span>
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </Link>
                  ) : null}
                  {currentTask.project_id ? (
                    <a
                      href={projectFileRawUrl(currentTask.project_id, file.id, true)}
                      download={file.name}
                      className="inline-flex items-center gap-1 text-[var(--fg-tertiary)] no-underline hover:text-[var(--fg-primary)]"
                    >
                      <Download className="size-3" aria-hidden="true" />
                    </a>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {latestRun && reports.length > 0 ? (
          <div className="flex flex-col gap-2">
            {reports.map((report) => {
              const expanded = openReportRef === report.ref;
              return (
                <div key={report.ref} className="rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)]">
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <FileText className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="truncate font-medium text-[var(--fg-primary)]">
                        {humanizeDisplayPath(report.name)}
                      </span>
                    </span>
                    <V1Button
                      size="xs"
                      variant="ghost"
                      onClick={() => void handleToggleReport(latestRun.id, report.ref)}
                    >
                      {expanded ? t('v1b3.inbox.deliveryHideReport') : t('v1b3.inbox.deliveryReadReport')}
                    </V1Button>
                  </div>
                  {expanded ? (
                    <div className="border-t border-[var(--border-subtle)] px-4 py-3">
                      {reportLoading ? (
                        <p className="text-xs text-[var(--fg-tertiary)]">{t('common.loading')}</p>
                      ) : reportText ? (
                        <div className="v1-doc-prose">
                          <Markdown text={reportText} projectId={currentTask.project_id ?? undefined} />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {latestRun && registeredFiles.length > 0 ? (
          <ul className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {registeredFiles.map((fileName) => (
              <li key={fileName} className="flex items-center justify-between gap-2 py-2 text-xs">
                <span className="truncate font-mono text-[var(--fg-primary)]">{humanizeDisplayPath(fileName)}</span>
                <a
                  href={`/api/runs/${encodeURIComponent(latestRun.id)}/artifact?name=${encodeURIComponent(fileName)}`}
                  download={fileName}
                  className="inline-flex items-center gap-1 text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
                >
                  <Download className="size-3" aria-hidden="true" />
                  <span>{t('v1.files.actionDownload')}</span>
                </a>
              </li>
            ))}
          </ul>
        ) : null}

        {!(pr && 'url' in pr) && deliverables.length === 0 && reports.length === 0 && registeredFiles.length === 0 ? (
          <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.inbox.deliveryNoArtifacts')}</p>
        ) : null}
      </section>

      {/* Accept & Rework controls */}
      <section className="flex flex-col gap-4 border-t border-[var(--border-subtle)] pt-5">
        <V1SectionLabel>{t('v1b3.inbox.deliveryAcceptSection')}</V1SectionLabel>

        {!isHeld ? (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`accept-basis-${currentTask.id}`} className="text-xs text-[var(--fg-secondary)]">
              {t('v1b3.inbox.deliveryBasisLabel')}
            </label>
            <input
              id={`accept-basis-${currentTask.id}`}
              type="text"
              value={basis}
              disabled={writeDisabled}
              onChange={(event) => setBasis(event.target.value)}
              placeholder={t('v1b3.inbox.deliveryBasisPlaceholder')}
              autoComplete="off"
              className="h-8 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] disabled:opacity-50"
            />
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <V1Button
                variant="primary"
                size="sm"
                disabled={writeDisabled || inReview}
                onClick={() => setConfirmAcceptOpen(true)}
              >
                <Check className="size-3.5" aria-hidden="true" />
                <span>{reviewHeld ? t('v1b3.inbox.deliveryAcceptWithoutReviewBtn') : t('v1b3.inbox.deliveryAcceptBtn')}</span>
              </V1Button>
              {!inReview ? (
                <V1Button
                  variant="secondary"
                  size="sm"
                  disabled={writeDisabled}
                  onClick={() => void handleStartReview()}
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  <span>{t('v1b3.inbox.deliveryStartReviewBtn')}</span>
                </V1Button>
              ) : null}
              <V1Button
                variant="ghost"
                size="sm"
                className="text-[var(--state-failed)] hover:text-[var(--state-failed)]"
                disabled={writeDisabled}
                onClick={() => setConfirmAbandonOpen(true)}
              >
                {t('v1b3.inbox.deliveryAbandonBtn')}
              </V1Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <V1Button
              variant="ghost"
              size="sm"
              className="text-[var(--state-failed)] hover:text-[var(--state-failed)]"
              disabled={writeDisabled}
              onClick={() => setConfirmAbandonOpen(true)}
            >
              {t('v1b3.inbox.deliveryAbandonBtn')}
            </V1Button>
          </div>
        )}

        <div className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-4">
          <label htmlFor={`rework-note-${currentTask.id}`} className="text-xs text-[var(--fg-secondary)]">
            {t('v1b3.inbox.deliveryReworkLabel')}
          </label>
          <textarea
            id={`rework-note-${currentTask.id}`}
            rows={3}
            value={reworkNote}
            disabled={writeDisabled}
            onChange={(event) => setReworkNote(event.target.value)}
            placeholder={t('v1b3.inbox.deliveryReworkPlaceholder')}
            className="w-full resize-y rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] p-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] disabled:opacity-50"
          />
          <div>
            <V1Button
              variant="secondary"
              size="sm"
              disabled={writeDisabled || !reworkNote.trim()}
              onClick={() => void handleRework()}
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>{t('v1b3.inbox.deliveryReworkBtn')}</span>
            </V1Button>
          </div>
        </div>
      </section>

      <V1ConfirmDialog
        open={confirmAcceptOpen}
        title={t('v1b3.inbox.deliveryAcceptConfirmTitle')}
        description={t('v1b3.inbox.deliveryAcceptConfirmDesc', { title: humanizeDisplayPath(currentTask.title) })}
        confirmLabel={t('v1b3.inbox.deliveryAcceptConfirmBtn')}
        busy={busy}
        onConfirm={handleAccept}
        onClose={() => setConfirmAcceptOpen(false)}
      />

      <V1ConfirmDialog
        open={confirmAbandonOpen}
        title={t('v1b3.inbox.deliveryAbandonTitle', { title: humanizeDisplayPath(currentTask.title) })}
        description={t('v1b3.inbox.deliveryAbandonDesc')}
        confirmLabel={t('v1b3.inbox.deliveryAbandonConfirm')}
        destructive
        busy={busy}
        onConfirm={handleAbandon}
        onClose={() => setConfirmAbandonOpen(false)}
      />
    </div>
  );
}
