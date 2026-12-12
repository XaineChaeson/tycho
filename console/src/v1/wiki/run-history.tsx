// The same disclosure is used for deterministic maintenance and a schedule's actual tool calls.
import { useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { fullTime } from '@shared/time.ts';
import type { WikiRun, WikiRunDiff, WikiRunOperation, WikiRunPage } from '@shared/wiki-runs.ts';
import { api, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, WIKI } from '@/lib/queries';
import { humanizeDisplayPath, V1Button, V1ConfirmDialog } from '../primitives.tsx';
import { WikiDiffEntries } from './audit-feed.tsx';
import { computeLineDiffHunks } from './wiki-helpers.ts';

const summaryStyle = 'cursor-pointer py-2.5 text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:ring-2';
const vaultUrl = (vault: string) => '/api/wiki/vaults/' + encodeURIComponent(vault);

function RunDiff({
  vault,
  commit,
  project,
  inverse,
}: {
  vault: string;
  commit: string;
  project?: string;
  inverse: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: [PAGE, 'wiki-run-diff', vault, project, commit],
    enabled: open,
    retry: false,
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({ commit });
      if (project) qs.set('project_id', project);
      const { before, after } = await api<WikiRunDiff>(vaultUrl(vault) + '/run-diff?' + qs, { signal });
      const diff = computeLineDiffHunks(before ?? '', after ?? '');
      for (const row of diff.rows) if (row.type === 'line') row.text = humanizeDisplayPath(row.text);
      return {
        diff,
        status: before === null ? ('added' as const) : after === null ? ('removed' as const) : ('modified' as const),
      };
    },
  });
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)} className="min-w-0">
      <summary className={summaryStyle}>
        <span>{t(inverse ? 'know.run.inverse' : 'know.run.diff')}</span>
        <code className="ml-2">{commit.slice(0, 8)}</code>
      </summary>
      {open &&
        (query.isError ? (
          <p role="alert">
            {t('know.memory.diffUnknown')}{' '}
            <V1Button size="xs" onClick={() => void query.refetch()}>
              {t('common.retry')}
            </V1Button>
          </p>
        ) : query.data ? (
          <WikiDiffEntries agentNames={new Map()} entries={[{ path: commit.slice(0, 8), ...query.data }]} />
        ) : (
          <p role="status">{t('common.loading')}</p>
        ))}
    </details>
  );
}

function Operation({ op, project }: { op: WikiRunOperation; project?: string }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { vault, commit, reversals = [] } = op;
  async function revert() {
    if (!vault || !commit || busy) return;
    setBusy(true);
    setError(null);
    try {
      await post(vaultUrl(vault) + '/revert', { commit });
      setConfirm(false);
      await Promise.all(
        [
          WIKI,
          [PAGE, 'wiki-runs'],
          [PAGE, 'wiki-commits', vault],
          [PAGE, 'v1-wiki-pages', vault],
          [PAGE, 'v1-wiki-page', vault],
          [PAGE, 'v1-wiki-lint', vault],
        ].map((queryKey) => client.invalidateQueries({ queryKey })),
      );
    } catch {
      await client.invalidateQueries({ queryKey: [PAGE, 'wiki-runs'] });
      setError(t('know.run.revertFailed'));
    } finally {
      setBusy(false);
    }
  }
  const status = reversals.length ? (reversals.length % 2 ? 'reverted' : 'restored') : op.status;
  return (
    <li className="min-w-0 border-t border-[var(--border-subtle)] py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {op.scope && <span>{t('know.run.' + op.scope)}</span>}
        {op.kind && <span>{t('know.run.' + op.kind)}</span>}
        {op.evidence !== undefined && <span>{t('know.run.evidence', { count: op.evidence })}</span>}
        <strong className="font-medium text-[var(--fg-primary)]">{t('know.run.' + status)}</strong>
        {vault && commit && !reversals.length && (
          <V1Button
            className="ml-auto"
            size="xs"
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setError(null);
              setConfirm(true);
            }}
          >
            {t('v1b3.wiki.auditRevertBtn')}
          </V1Button>
        )}
      </div>
      {op.revert_issue && (
        <p role="status" className="text-[var(--state-failed)]">
          {t('know.run.lastRefusal')} · {t('know.run.' + op.revert_issue)}
        </p>
      )}
      {vault && commit && (
        <>
          <RunDiff vault={vault} project={project} commit={commit} inverse={false} />
          {reversals.map((sha) => (
            <RunDiff key={sha} vault={vault} project={project} commit={sha} inverse />
          ))}
          {confirm && (
            <V1ConfirmDialog
              open
              title={t('v1b3.wiki.auditRevertTitle', { commit: commit.slice(0, 8) })}
              description={t('v1b3.wiki.auditRevertDesc')}
              confirmLabel={t('v1b3.wiki.auditRevertConfirm')}
              destructive
              busy={busy}
              error={error}
              onConfirm={revert}
              onClose={() => {
                if (!busy) setConfirm(false);
              }}
            />
          )}
        </>
      )}
    </li>
  );
}

function RunDetail({ run }: { run: WikiRun }) {
  const { t } = useI18n();
  return (
    <div
      data-slot="wiki-run-detail"
      className="min-w-0 bg-[var(--surface-subtle)] px-3 py-2 text-xs leading-5 text-[var(--fg-secondary)] wrap-anywhere"
    >
      <div className="flex flex-wrap gap-x-4 gap-y-1 pb-1">
        <span>{run.rule === null ? t('know.run.legacy') : t('know.run.rule', { number: run.rule })}</span>
        {run.snapshot && <span>{t('know.run.snapshot', { sha: run.snapshot.slice(0, 8) })}</span>}
        {run.checked != null && <span>{t('know.run.checked', { count: run.checked })}</span>}
        {run.sync !== undefined && <span>{t(run.sync ? 'know.run.sync' : 'know.run.local')}</span>}
        {(run.source === 'timer' || run.source === 'manual') && <span>{t('know.run.readOnly')}</span>}
        {run.limit !== undefined && <span>{t('know.run.limit', { count: run.limit })}</span>}
        {run.project && run.source !== 'schedule' && <span>{t(run.lead ? 'know.run.lead' : 'know.run.room')}</span>}
        {run.source.startsWith('pre_') && <span>{t('know.run.thread')}</span>}
        <span>{t('know.run.' + run.status)}</span>
      </div>
      {run.shared && <p>{t('know.run.shared')}</p>}
      {Object.entries(run.findings ?? {}).map(([code, n]) => (
        <p key={code}>
          {t('v1b3.wiki.lintCode.' + code)} · {n}
        </p>
      ))}
      <ul>
        {run.operations.map((op, i) => (
          <Operation key={op.commit ?? i} op={op} project={run.source === 'schedule' ? run.project : undefined} />
        ))}
      </ul>
    </div>
  );
}

export function ScheduledWikiRun({ project, fire }: { project: string; fire: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: [PAGE, 'wiki-runs', 'schedule', project, fire],
    enabled: open,
    retry: false,
    queryFn: ({ signal }) =>
      api<WikiRun>('/api/projects/' + encodeURIComponent(project) + '/wiki-runs/' + encodeURIComponent(fire), {
        signal,
      }),
  });
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className={summaryStyle}>{t('know.run.schedule')}</summary>
      {open &&
        (query.isError ? (
          <p role="alert">
            {t('know.run.loadFailed')}{' '}
            <V1Button size="xs" onClick={() => void query.refetch()}>
              {t('common.retry')}
            </V1Button>
          </p>
        ) : query.data ? (
          <RunDetail run={query.data} />
        ) : (
          <p role="status">{t('common.loading')}</p>
        ))}
    </details>
  );
}

export function WikiRunHistory({ vault, agentNames }: { vault: string; agentNames: ReadonlyMap<string, string> }) {
  const { t } = useI18n();
  const query = useInfiniteQuery({
    queryKey: [PAGE, 'wiki-runs', vault],
    initialPageParam: '',
    retry: false,
    queryFn: ({ pageParam, signal }) =>
      api<WikiRunPage>(vaultUrl(vault) + '/runs' + (pageParam ? '?cursor=' + encodeURIComponent(pageParam) : ''), {
        signal,
      }),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const runs = query.data?.pages.flatMap((p) => p.runs) ?? [];
  return (
    <section data-slot="wiki-runs" className="min-w-0 text-xs">
      <header className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-semibold">{t('know.run.title')}</h2>
        <V1Button size="xs" variant="ghost" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {t('know.run.refresh')}
        </V1Button>
      </header>
      {query.isError ? (
        <p role="alert">{t('know.run.loadFailed')}</p>
      ) : query.isPending ? (
        <p role="status">{t('common.loading')}</p>
      ) : (
        !runs.length && <p className="text-[var(--fg-secondary)]">{t('know.run.emptyList')}</p>
      )}
      <div className="divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
        {runs.map((run) => {
          const count = run.operations.filter((op) => op.commit).length;
          const name = run.project && agentNames.get(run.project);
          const outcome = count
            ? t('know.run.changes', { count })
            : run.issues == null
              ? t('know.run.' + run.status)
              : run.issues
                ? t('know.run.issues', { count: run.issues })
                : t('know.run.clean');
          return (
            <details key={run.id}>
              <summary className={summaryStyle}>
                <span className="inline-flex w-[calc(100%-1.5rem)] flex-wrap items-center gap-x-3 gap-y-1 align-middle">
                  <strong className="font-medium">{t('know.run.' + run.source)}</strong>
                  {name && <span className="min-w-0 truncate">{humanizeDisplayPath(name)}</span>}
                  <span className="text-[var(--fg-secondary)]">{outcome}</span>
                  <time className="ml-auto text-[var(--fg-secondary)] tabular-nums" dateTime={run.at}>
                    {fullTime(run.at)}
                  </time>
                </span>
              </summary>
              <RunDetail run={run} />
            </details>
          );
        })}
      </div>
      {query.hasNextPage && (
        <V1Button size="sm" disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
          {t('know.run.more')}
        </V1Button>
      )}
    </section>
  );
}
