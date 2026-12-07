// Audit Feed tab for Console v1 Wiki:
// Each `wiki_commit` starts collapsed (`<details>`), lazily computes real LCS line-level diff via
// `console/src/lib/line-diff.ts` on expand, and supports native `<dialog>` one-click `revert` + one-time `Undo`.
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, GitCommitHorizontal, RotateCcw, Undo2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { formatTime, fullTime } from '@shared/time.ts';
import type { WikiCommit } from '@shared/wiki.ts';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, WIKI } from '@/lib/queries';
import type { WikiCommitsPage, WikiPageDetail, WikiVaultSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1Empty,
} from '../primitives.tsx';
import {
  computeLineDiffHunks,
  formatWikiPathForUi,
  type ComputedPageDiff,
} from './wiki-helpers.ts';

interface PathDiffEntry {
  path: string;
  status: 'modified' | 'added' | 'removed' | 'unchanged';
  diff: ComputedPageDiff;
}

async function fetchPageBodyAtCommit(vaultId: string, pagePath: string, commitSha: string): Promise<string | null> {
  try {
    const qs = new URLSearchParams({ page_id: pagePath, commit: commitSha });
    const detail = await api<WikiPageDetail>(
      `/api/wiki/vaults/${encodeURIComponent(vaultId)}/page?${qs.toString()}`,
    );
    return detail.body ?? '';
  } catch {
    return null;
  }
}

function CommitLineDiffPanel({
  vaultId,
  commit,
  agentNames,
  agentId,
  open,
}: {
  vaultId: string;
  commit: WikiCommit;
  agentNames: ReadonlyMap<string, string>;
  agentId?: string | null;
  open: boolean;
}) {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<PathDiffEntry[] | null>(null);

  useEffect(() => {
    if (!open || entries !== null) return undefined;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const targetPaths = commit.paths.slice(0, 6);
      const computed: PathDiffEntry[] = [];
      for (const path of targetPaths) {
        const [before, after] = await Promise.all([
          commit.parent_sha ? fetchPageBodyAtCommit(vaultId, path, commit.parent_sha) : Promise.resolve(null),
          fetchPageBodyAtCommit(vaultId, path, commit.commit_sha),
        ]);
        if (cancelled) return;
        if (before === null && after === null) {
          computed.push({ path, status: 'unchanged', diff: { rows: [], added: 0, removed: 0 } });
        } else if (before === null && after !== null) {
          computed.push({ path, status: 'added', diff: computeLineDiffHunks('', after) });
        } else if (before !== null && after === null) {
          computed.push({ path, status: 'removed', diff: computeLineDiffHunks(before, '') });
        } else {
          const diff = computeLineDiffHunks(before ?? '', after ?? '');
          computed.push({
            path,
            status: diff.added === 0 && diff.removed === 0 ? 'unchanged' : 'modified',
            diff,
          });
        }
      }
      if (!cancelled) {
        setEntries(computed);
        setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, entries, vaultId, commit.commit_sha, commit.parent_sha, commit.paths]);

  if (!open) return null;

  if (loading || entries === null) {
    return (
      <div role="status" className="px-4 py-3 text-xs text-[var(--fg-tertiary)]">
        {t('v1b3.wiki.auditLoadingDiff')}
      </div>
    );
  }

  const visible = entries.filter((e) => e.diff.rows.length > 0);
  if (visible.length === 0) {
    return (
      <p className="px-4 py-3 text-xs text-[var(--fg-tertiary)]">
        {t('v1b3.wiki.auditNoTextDiff')}
      </p>
    );
  }

  return (
    <div data-slot="v1-wiki-commit-diff" className="flex flex-col gap-3 px-4 py-3">
      {visible.map((entry) => (
        <div
          key={entry.path}
          className="overflow-hidden rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-primary)]"
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs">
            <span className="truncate font-mono text-[11.5px] text-[var(--fg-primary)]">
              {formatWikiPathForUi(entry.path, agentNames, agentId, t('v1b3.wiki.groupCurrentRoom'))}
            </span>
            <div className="flex flex-none items-center gap-2">
              {entry.status === 'added' ? <V1Badge tone="success">{t('v1b3.wiki.auditNewPage')}</V1Badge> : null}
              {entry.status === 'removed' ? <V1Badge tone="failed">{t('v1b3.wiki.auditRemovedPage')}</V1Badge> : null}
              <span className="font-mono text-[11px] tabular-nums">
                <span className="text-[var(--state-success)]">+{entry.diff.added}</span>
                {' / '}
                <span className="text-[var(--state-failed)]">-{entry.diff.removed}</span>
              </span>
            </div>
          </div>

          <div className="overflow-x-auto font-mono text-[11.5px] leading-5">
            {entry.diff.rows.map((row, rowIdx) => {
              if (row.type === 'skip') {
                return (
                  <div
                    key={`skip-${rowIdx}`}
                    className="border-y border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-0.5 text-[10.5px] text-[var(--fg-tertiary)] select-none"
                  >
                    ⋯ {row.count}
                  </div>
                );
              }
              return (
                <div
                  key={`line-${rowIdx}`}
                  data-diff-kind={row.kind}
                  className={cn(
                    'flex items-stretch whitespace-pre',
                    row.kind === 'added' && 'bg-[var(--state-success-soft)] text-[var(--fg-primary)]',
                    row.kind === 'removed' && 'bg-[var(--state-failed-soft)] text-[var(--fg-primary)]',
                    row.kind === 'same' && 'text-[var(--fg-secondary)]',
                  )}
                >
                  <span className="w-10 flex-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums select-none">
                    {row.oldLine ?? ''}
                  </span>
                  <span className="w-10 flex-none border-r border-[var(--border-subtle)] px-1.5 text-right text-[10.5px] text-[var(--fg-faint)] tabular-nums select-none">
                    {row.newLine ?? ''}
                  </span>
                  <span
                    className={cn(
                      'w-5 flex-none text-center font-semibold select-none',
                      row.kind === 'added' && 'text-[var(--state-success)]',
                      row.kind === 'removed' && 'text-[var(--state-failed)]',
                      row.kind === 'same' && 'text-[var(--fg-faint)]',
                    )}
                  >
                    {row.kind === 'added' ? '+' : row.kind === 'removed' ? '-' : ' '}
                  </span>
                  <span className="min-w-0 flex-1 pr-3">{row.text || ' '}</span>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function WikiAuditFeedPane({
  vault,
  agentId,
  agentNames,
  onMutated,
}: {
  vault: WikiVaultSummary;
  agentId?: string | null;
  agentNames: ReadonlyMap<string, string>;
  onMutated: () => Promise<void>;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [pathFilter, setPathFilter] = useState<string | null>(null);
  const [expandedShas, setExpandedShas] = useState<ReadonlySet<string>>(() => new Set());
  const [revertTarget, setRevertTarget] = useState<WikiCommit | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);
  const [revertError, setRevertError] = useState<string | null>(null);
  const [undoState, setUndoState] = useState<{ targetSha: string; revertSha: string } | null>(null);
  const [undoNotice, setUndoNotice] = useState<string | null>(null);

  const commitsQuery = useInfiniteQuery({
    queryKey: [PAGE, 'wiki-commits', vault.id, pathFilter ?? ''],
    initialPageParam: '' as string,
    queryFn: ({ pageParam, signal }) => {
      const qs = new URLSearchParams({ limit: '25' });
      if (pathFilter) qs.set('path', pathFilter);
      if (pageParam) qs.set('cursor', pageParam);
      return api<WikiCommitsPage>(
        `/api/wiki/vaults/${encodeURIComponent(vault.id)}/commits?${qs.toString()}`,
        { signal },
      );
    },
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });

  const commits = commitsQuery.data?.pages.flatMap((p) => p.commits) ?? [];

  async function refreshCommits(): Promise<void> {
    await Promise.all([
      client.invalidateQueries({ queryKey: [PAGE, 'wiki-commits', vault.id] }),
      client.invalidateQueries({ queryKey: WIKI }),
      onMutated(),
    ]);
  }

  async function handleConfirmRevert(): Promise<void> {
    if (!revertTarget || revertBusy) return;
    setRevertBusy(true);
    setRevertError(null);
    setUndoNotice(null);
    try {
      const res = await post<{ commit: string }>(
        `/api/wiki/vaults/${encodeURIComponent(vault.id)}/revert`,
        { commit: revertTarget.commit_sha },
      );
      setUndoState({ targetSha: revertTarget.commit_sha, revertSha: res.commit });
      setRevertTarget(null);
      await refreshCommits();
    } catch (err) {
      setRevertError(messageOf(err));
    } finally {
      setRevertBusy(false);
    }
  }

  async function handleOneTimeUndo(): Promise<void> {
    if (!undoState || revertBusy) return;
    setRevertBusy(true);
    setRevertError(null);
    try {
      await post(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/revert`, { commit: undoState.revertSha });
      setUndoState(null);
      setUndoNotice(t('v1b3.wiki.auditUndoneNotice'));
      await refreshCommits();
    } catch (err) {
      setRevertError(messageOf(err));
    } finally {
      setRevertBusy(false);
    }
  }

  return (
    <div data-slot="v1-wiki-audit" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[920px] flex-col gap-5 px-6 py-7">
        <header className="flex flex-col gap-1 border-b border-[var(--border-subtle)] pb-4">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.wiki.auditTitle')}</h2>
          <p className="text-xs text-[var(--fg-secondary)]">{t('v1b3.wiki.auditDesc')}</p>
        </header>

        {/* Active path filter chip */}
        {pathFilter ? (
          <div className="flex items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs">
            <span className="truncate font-mono text-[var(--fg-primary)]">
              {t('v1b3.wiki.auditFilterActive', {
                path: formatWikiPathForUi(pathFilter, agentNames, agentId, t('v1b3.wiki.groupCurrentRoom')),
              })}
            </span>
            <V1Button size="xs" variant="ghost" onClick={() => setPathFilter(null)}>
              <X className="size-3" aria-hidden="true" />
              <span>{t('v1b3.wiki.auditFilterClear')}</span>
            </V1Button>
          </div>
        ) : null}

        {/* One-time Undo banner after a successful revert */}
        {undoState ? (
          <div
            role="status"
            data-slot="v1-wiki-undo-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3.5 py-2.5 text-xs"
          >
            <span className="text-[var(--fg-primary)]">
              {t('v1b3.wiki.auditUndoBanner', {
                target: undoState.targetSha.slice(0, 7),
                commit: undoState.revertSha.slice(0, 7),
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <V1Button
                size="xs"
                variant="primary"
                disabled={revertBusy}
                onClick={() => void handleOneTimeUndo()}
              >
                <Undo2 className="size-3" aria-hidden="true" />
                <span>{t('v1b3.wiki.auditUndoBtn')}</span>
              </V1Button>
              <V1Button
                size="icon"
                variant="ghost"
                className="size-6"
                aria-label={t('common.cancel')}
                onClick={() => setUndoState(null)}
              >
                <X className="size-3.5" aria-hidden="true" />
              </V1Button>
            </div>
          </div>
        ) : null}

        {undoNotice ? (
          <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
            {undoNotice}
          </p>
        ) : null}

        {revertError ? (
          <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {revertError}
          </p>
        ) : null}

        {commitsQuery.isPending ? (
          <div role="status" className="py-8 text-xs text-[var(--fg-tertiary)]">{t('common.loading')}</div>
        ) : commits.length === 0 ? (
          <V1Empty
            icon={<GitCommitHorizontal className="size-6" strokeWidth={1.4} />}
            title={t('v1b3.wiki.auditEmpty')}
          />
        ) : (
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {commits.map((commit) => {
              const isOpen = expandedShas.has(commit.commit_sha);
              return (
                <details
                  key={commit.commit_sha}
                  data-slot="v1-wiki-commit-row"
                  open={isOpen}
                  onToggle={(event) => {
                    const nextOpen = event.currentTarget.open;
                    setExpandedShas((prev) => {
                      const copy = new Set(prev);
                      if (nextOpen) copy.add(commit.commit_sha);
                      else copy.delete(commit.commit_sha);
                      return copy;
                    });
                  }}
                  className="group bg-[var(--surface-primary)]"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-3 px-2 py-2.5 transition-[background-color] duration-[75ms] hover:bg-[var(--bg-hover)] [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className={cn('size-3.5 flex-none text-[var(--fg-tertiary)] transition-transform duration-150', isOpen && 'rotate-90')}
                      aria-hidden="true"
                    />
                    <span className="flex-none font-mono text-[11.5px] text-[var(--fg-tertiary)] tabular-nums">
                      {commit.commit_sha.slice(0, 7)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--fg-primary)]">
                      {humanizeDisplayPath(commit.summary || commit.paths[0] || commit.commit_sha.slice(0, 7))}
                    </span>
                    {commit.reverts_sha ? (
                      <V1Badge tone="waiting" className="font-mono">
                        {t('v1b3.wiki.auditRevertsTag', { commit: commit.reverts_sha.slice(0, 7) })}
                      </V1Badge>
                    ) : null}
                    <span className="hidden flex-none text-[11px] text-[var(--fg-tertiary)] sm:inline">
                      {humanizeDisplayPath(commit.actor_ref)} · {commit.origin}
                    </span>
                    <time
                      dateTime={commit.at}
                      title={fullTime(commit.at)}
                      className="flex-none font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums"
                    >
                      {formatTime(commit.at)}
                    </time>
                    <V1Button
                      size="xs"
                      variant="ghost"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        setRevertError(null);
                        setRevertTarget(commit);
                      }}
                    >
                      <RotateCcw className="size-3" aria-hidden="true" />
                      <span>{t('v1b3.wiki.auditRevertBtn')}</span>
                    </V1Button>
                  </summary>

                  <div className="border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)] pb-2">
                    {commit.paths.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5">
                        {commit.paths.map((p) => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => setPathFilter(p)}
                            className="cursor-pointer rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] px-2 py-0.5 font-mono text-[11px] text-[var(--fg-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--fg-primary)]"
                          >
                            {formatWikiPathForUi(p, agentNames, agentId, t('v1b3.wiki.groupCurrentRoom'))}
                          </button>
                        ))}
                      </div>
                    ) : null}

                    <CommitLineDiffPanel
                      vaultId={vault.id}
                      commit={commit}
                      agentNames={agentNames}
                      agentId={agentId}
                      open={isOpen}
                    />
                  </div>
                </details>
              );
            })}
          </div>
        )}

        {commitsQuery.hasNextPage ? (
          <div className="flex justify-center pt-2">
            <V1Button
              size="sm"
              variant="secondary"
              disabled={commitsQuery.isFetchingNextPage}
              onClick={() => void commitsQuery.fetchNextPage()}
            >
              {commitsQuery.isFetchingNextPage ? t('common.loading') : t('v1b3.wiki.auditLoadMore')}
            </V1Button>
          </div>
        ) : null}
      </div>

      <V1ConfirmDialog
        open={Boolean(revertTarget)}
        title={t('v1b3.wiki.auditRevertTitle', { commit: revertTarget?.commit_sha.slice(0, 7) ?? '' })}
        description={t('v1b3.wiki.auditRevertDesc')}
        confirmLabel={t('v1b3.wiki.auditRevertConfirm')}
        destructive
        busy={revertBusy}
        error={revertError}
        onConfirm={handleConfirmRevert}
        onClose={() => { if (!revertBusy) setRevertTarget(null); }}
      />
    </div>
  );
}
