// Lint & Remote tab for Console v1 Wiki:
// Single-column top-to-bottom rhythm: compact remote sync & health summary bar at top
// (with one-click sync/push/patrol actions and remote binding), full-width lint issue list below,
// and native `<dialog>` vault removal footer.
import { WikiRunHistory } from './run-history.tsx';
import { Link } from 'react-router';
import { settingDestination } from '@/lib/setting-destination';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  CloudUpload,
  GitCommitHorizontal,
  Link2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { formatTime } from '@shared/time.ts';
import { WIKI_FORK_CONFLICT_MARK, type WikiLintIssue, type WikiLintReport } from '@shared/wiki.ts';
import { api, del, messageOf, patch, post } from '@/lib/api';
import { useI18n, type MessageKey } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { WikiVaultSummary, WikiConsolePage } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';

const WIKI_LINT_CODE_KEY: Record<WikiLintIssue['code'], MessageKey> = {
  broken_link: 'v1b3.wiki.lintCode.broken_link',
  missing_frontmatter: 'v1b3.wiki.lintCode.missing_frontmatter',
  disputed_page: 'v1b3.wiki.lintCode.disputed_page',
  guardrail_reconcile: 'v1b3.wiki.lintCode.guardrail_reconcile',
  stale_page: 'v1b3.wiki.lintCode.stale_page',
  deprecated_without_replacement: 'v1b3.wiki.lintCode.deprecated_without_replacement',
};

export function WikiPatrolPane({
  vault, patrol, consolidation, agentNames,
  onJumpToPage,
  onMutated,
  onRemoved,
}: {
  agentNames: ReadonlyMap<string, string>;
  vault: WikiVaultSummary;
  patrol?: WikiConsolePage['patrol'];
  consolidation?: WikiConsolePage['consolidation'];
  onJumpToPage: (pageId: string) => void;
  onMutated: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const { t } = useI18n();
  const remoteInputId = useId();
  const [remoteDraft, setRemoteDraft] = useState(vault.remote_url ?? '');
  const [busyAction, setBusyAction] = useState<'sync' | 'push' | 'lint' | 'bind' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    setRemoteDraft(vault.remote_url ?? '');
    setError(null);
    setNotice(null);
  }, [vault.id, vault.remote_url]);

  const lintQuery = useQuery({
    queryKey: [PAGE, 'v1-wiki-lint', vault.id],
    queryFn: ({ signal }) => api<WikiLintReport>(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/lint`, { signal }),
    retry: false,
  });

  const hasSyncOrPushIssue = Boolean(
    vault.sync_error
    || vault.push_error
    || (vault.sync_error ?? '').includes(WIKI_FORK_CONFLICT_MARK),
  );

  async function runSync(): Promise<void> {
    if (busyAction) return;
    setBusyAction('sync');
    setError(null);
    setNotice(null);
    try {
      const res = await post<{ added: string[]; updated: string[]; removed: string[] }>(
        `/api/wiki/vaults/${encodeURIComponent(vault.id)}/sync`,
        {},
      );
      setNotice(t('know.memory.pagesSynced', { count: res.added.length + res.updated.length + res.removed.length }));
      await Promise.all([onMutated(), lintQuery.refetch()]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function runPush(): Promise<void> {
    if (busyAction) return;
    setBusyAction('push');
    setError(null);
    setNotice(null);
    try {
      const res = await post<{ commit: string; status: string }>(
        `/api/wiki/vaults/${encodeURIComponent(vault.id)}/push`,
        {},
      );
      setNotice(`${res.status} · ${res.commit.slice(0, 7)}`);
      await onMutated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function runPatrol(): Promise<void> {
    if (busyAction) return;
    setBusyAction('lint');
    setError(null);
    setNotice(null);
    try {
      await post('/api/wiki/patrol', { vault_id: vault.id });
      await Promise.all([onMutated(), lintQuery.refetch()]);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleBindRemote(): Promise<void> {
    if (busyAction) return;
    setBusyAction('bind');
    setError(null);
    setNotice(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, {
        remote_url: remoteDraft.trim() || null,
      });
      await onMutated();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRemoveVault(): Promise<void> {
    if (busyAction) return;
    setBusyAction('delete');
    setError(null);
    try {
      await del(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`);
      setConfirmDeleteOpen(false);
      await onRemoved();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyAction(null);
    }
  }

  const lint = lintQuery.data;

  return (
    <div data-slot="v1-wiki-patrol" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full min-w-0 max-w-[var(--content-max)] flex-col gap-6 px-4 py-6 shell:px-8">
        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 font-mono text-xs text-[var(--state-success)]">
            {notice}
          </p>
        ) : null}

        {(patrol || consolidation) && <div data-slot="wiki-patrol-schedule" className="flex flex-wrap gap-x-8 gap-y-3 rounded-[var(--radius-v1-md)] border border-[var(--border-section)] px-4 py-3 text-xs text-[var(--fg-secondary)]">
          {patrol && <div className="grid gap-1">
            <strong className="text-[var(--fg-primary)]">{patrol.interval_ms <= 0 ? t('know.wiki.patrolBarOff') : patrol.interval_ms % 3600000 === 0
              ? t('know.wiki.patrolBarEveryHours', { hours: patrol.interval_ms / 3600000 })
              : t('know.wiki.patrolBarEveryMinutes', { minutes: patrol.interval_ms / 60000 })}</strong>
            <span>{t('know.wiki.patrolLastRun')}{patrol.last_run_at ? formatTime(patrol.last_run_at) : t('know.wiki.patrolNever')}</span>
          </div>}
          {consolidation && <div className="grid gap-1">
            <strong className="text-[var(--fg-primary)]">{consolidation.enabled === false ? t('know.wiki.consolidationDisabled') : consolidation.interval_ms <= 0 ? t('know.wiki.consolidationOff') : consolidation.interval_ms % 3600000 === 0
              ? t('know.wiki.consolidationHours', { hours: consolidation.interval_ms / 3600000 })
              : t('know.wiki.consolidationMinutes', { minutes: consolidation.interval_ms / 60000 })}</strong>
            <span>{t('know.wiki.consolidationLimit', { count: consolidation.batch_limit })} · {t('know.wiki.consolidationLast', { time: consolidation.last_run_at ? formatTime(consolidation.last_run_at) : t('know.wiki.consolidationNever') })}</span>
          </div>}
          <div className="flex flex-wrap items-center gap-x-4">
            {patrol && <Link className="inline-flex min-h-10 items-center underline underline-offset-4" to={settingDestination('wiki.patrolIntervalMs')}>{t('know.wiki.configurePatrol')}</Link>}
            {consolidation && <Link className="inline-flex min-h-10 items-center underline underline-offset-4" to={settingDestination('wiki.consolidationEnabled')}>{t('know.wiki.configureConsolidation')}</Link>}
          </div>
        </div>}

        <WikiRunHistory vault={vault.id} agentNames={agentNames} />

        {/* Band 1: Compact two-strip sync & health summary bar */}
        <section
          data-slot="v1-wiki-patrol-summary"
          className="flex min-w-0 flex-col rounded-[var(--radius-v1-md)] border border-[var(--border-section)] bg-[var(--surface-subtle)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3.5">
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.wiki.patrolRemoteTitle')}</h2>
                {!vault.remote_url ? <V1Badge tone="neutral">{t('v1b3.wiki.patrolLocalOnly')}</V1Badge> : null}
              </div>

              <dl className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs">
                <div className="inline-flex items-center gap-1.5">
                  <GitCommitHorizontal className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <dt className="text-[var(--fg-tertiary)]">{t('v1b3.wiki.patrolSyncedCommit')}</dt>
                  <dd className="font-mono text-[var(--fg-primary)] tabular-nums">
                    {vault.published_commit ? vault.published_commit.slice(0, 7) : '—'}
                    {vault.last_synced_at ? ` · ${formatTime(vault.last_synced_at)}` : ''}
                  </dd>
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <CloudUpload className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <dt className="text-[var(--fg-tertiary)]">{t('v1b3.wiki.patrolPushedCommit')}</dt>
                  <dd className="font-mono text-[var(--fg-primary)] tabular-nums">
                    {vault.last_pushed_commit ? vault.last_pushed_commit.slice(0, 7) : '—'}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <V1Button size="sm" variant="primary" disabled={Boolean(busyAction)} onClick={() => void runSync()}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{t('v1b3.wiki.patrolSyncBtn')}</span>
              </V1Button>
              {vault.remote_url ? (
                <V1Button size="sm" variant="secondary" disabled={Boolean(busyAction)} onClick={() => void runPush()}>
                  <CloudUpload className="size-3.5" aria-hidden="true" />
                  <span>{t('v1b3.wiki.patrolPushBtn')}</span>
                </V1Button>
              ) : null}
              <V1Button size="sm" variant="secondary" disabled={Boolean(busyAction)} onClick={() => void runPatrol()}>
                <ShieldCheck className="size-3.5" aria-hidden="true" />
                <span>{t('v1b3.wiki.patrolRunLintBtn')}</span>
              </V1Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] px-4 py-2.5">
            <label
              htmlFor={remoteInputId}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fg-secondary)]"
            >
              <Link2 className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
              <span>{t('know.wiki.remoteField')}</span>
            </label>
            <input
              id={remoteInputId}
              type="text"
              value={remoteDraft}
              onChange={(event) => setRemoteDraft(event.target.value)}
              placeholder="owner/repo"
              autoComplete="off"
              spellCheck={false}
              className="min-h-[var(--hit)] min-w-[200px] max-w-md flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] px-2.5 font-mono text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]"
            />
            <V1Button size="sm" variant="secondary" disabled={Boolean(busyAction)} onClick={() => void handleBindRemote()}>
              {vault.remote_url ? t('know.wiki.remoteRebindBtn') : t('know.wiki.remoteBindBtn')}
            </V1Button>
          </div>

          {hasSyncOrPushIssue ? (
            <div
              role="status"
              data-slot="v1-wiki-recovery-guide"
              className="flex flex-col gap-2 border-t border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-4 py-3.5 text-xs text-[var(--state-waiting)]"
            >
              <div className="flex items-center gap-2 font-semibold">
                <AlertTriangle className="size-4 flex-none" aria-hidden="true" />
                <span>{t((vault.sync_error ?? '').includes(WIKI_FORK_CONFLICT_MARK) ? 'v1b3.wiki.patrolRecoveryTitle' : 'w2.wiki.syncFailed')}</span>
              </div>
              {vault.sync_error ? <p className="font-mono text-[11.5px] wrap-anywhere">{humanizeDisplayPath(vault.sync_error)}</p> : null}
              {vault.push_error ? <p className="font-mono text-[11.5px] wrap-anywhere">{humanizeDisplayPath(vault.push_error)}</p> : null}
              {(vault.sync_error ?? '').includes(WIKI_FORK_CONFLICT_MARK) ? (
                <>
                  <p className="text-[var(--fg-primary)]">{t('v1b3.wiki.patrolRecoveryDesc')}</p>
                  <ol className="flex list-decimal flex-col gap-1 pl-4 text-[var(--fg-primary)]">
                    <li>{t('v1b3.wiki.patrolRecoveryStep1')}</li>
                    <li>{t('v1b3.wiki.patrolRecoveryStep2')}</li>
                  </ol>
                </>
              ) : null}
            </div>
          ) : null}
        </section>

        {/* Band 2: Full-width calm single-column lint report */}
        <section data-slot="v1-wiki-patrol-issues" className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <V1SectionLabel>{t('v1b3.wiki.patrolLintTitle')}</V1SectionLabel>
            {lint && lint.checked_pages > 0 && lint.issues.length > 0 ? (
              <span className="text-xs text-[var(--fg-secondary)] tabular-nums">
                {t('v1b3.wiki.patrolLintSummary', { checked: lint.checked_pages, count: lint.issues.length })}
              </span>
            ) : null}
          </div>

          {lintQuery.isPending ? (
            <p role="status" className="py-4 text-xs text-[var(--fg-tertiary)]">{t('common.loading')}</p>
          ) : lintQuery.error ? (
            <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
              {humanizeDisplayPath(lintQuery.error.message)}
            </p>
          ) : lint ? (
            lint.checked_pages === 0 ? (
              <p role="status" className="border-y border-[var(--border-subtle)] py-6 text-xs text-[var(--fg-secondary)]">
                {t('w2.wiki.unchecked')}
              </p>
            ) : lint.issues.length === 0 ? (
              <div className="flex items-center gap-2 border-y border-[var(--border-subtle)] py-5 text-xs text-[var(--state-success)]">
                <CheckCircle2 className="size-4 flex-none" aria-hidden="true" />
                <span>{t('v1b3.wiki.patrolLintClean', { checked: lint.checked_pages })}</span>
              </div>
            ) : (
              <ul className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                {lint.issues.map((issue, idx) => (
                  <li
                    key={`${issue.page_id}-${issue.code}-${idx}`}
                    className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-3 text-xs transition-[background-color] duration-150 hover:bg-[var(--bg-hover)] sm:flex-nowrap sm:px-2"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <V1Badge
                          tone={issue.severity === 'error' ? 'failed' : 'waiting'}
                          title={issue.code}
                          data-lint-code={issue.code}
                        >
                          {WIKI_LINT_CODE_KEY[issue.code] ? t(WIKI_LINT_CODE_KEY[issue.code]) : issue.code}
                        </V1Badge>
                        <span className="min-w-0 truncate font-mono text-[12px] font-medium text-[var(--fg-primary)]">
                          {humanizeDisplayPath(issue.path)}
                        </span>
                      </div>
                      <p className="max-w-4xl leading-relaxed text-[var(--fg-secondary)] wrap-anywhere">
                        {humanizeDisplayPath(issue.message)}
                      </p>
                    </div>
                    <V1Button
                      size="xs"
                      variant="ghost"
                      className="flex-none self-start sm:self-center"
                      onClick={() => onJumpToPage(issue.page_id)}
                    >
                      <span>{t('v1b3.wiki.patrolJumpPage')}</span>
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </V1Button>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </section>

        {/* Band 3: Remove registration footer */}
        <section
          data-slot="v1-wiki-patrol-danger"
          className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-5"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-xs font-medium text-[var(--fg-primary)]">{t('know.wiki.deleteVaultBtn')}</span>
            <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.wiki.patrolRemoveDesc')}</span>
          </div>
          <V1Button
            size="sm"
            variant="danger"
            disabled={Boolean(busyAction)}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span>{t('know.wiki.deleteVaultBtn')}</span>
          </V1Button>
        </section>
      </div>

      <V1ConfirmDialog
        open={confirmDeleteOpen}
        title={t('v1b3.wiki.patrolRemoveTitle', { name: vault.name })}
        description={t('v1b3.wiki.patrolRemoveDesc')}
        confirmLabel={t('v1b3.wiki.patrolRemoveConfirm')}
        destructive
        busy={busyAction === 'delete'}
        onConfirm={handleRemoveVault}
        onClose={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
}
