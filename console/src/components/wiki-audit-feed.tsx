// The knowledge base's Audit Feed: what actually landed in the vault, newest first, read from the
// vault's own commit index (`GET /api/wiki/vaults/:id/commits`, paged by `path`/`limit`/`cursor`,
// never bodies). One compact row per commit — when, where it came from, who made it, what it says
// it changed and which pages it touched — with one revert per row through the same route the write
// panel used (`POST /api/wiki/vaults/:id/revert`). A page path is shown by the room's name and the
// file it ends in, never by the 26-character room id; the whole path stays on hover and clicking a
// path narrows the feed to that page.
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { Undo2, UserRound } from 'lucide-react';
import { useState } from 'react';
import { wikiPathRoom, type WikiCommit } from '@shared/wiki.ts';
import { Empty, Mono, Note, Problem, Time } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Confirm } from '@/components/ui/dialog';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { WikiCommitsPage, WikiVaultSummary } from '@/lib/types';

// One page of the feed. Enough to see what has been moving without loading a vault's whole
// history; the next cursor is what asks for more, so the bound is the reader's, not a magic cut.
const FEED_PAGE_SIZE = 25;

function commitsPath(vaultId: string, path: string, cursor: string | null): string {
  const params = new URLSearchParams({ limit: String(FEED_PAGE_SIZE) });
  if (path !== '') params.set('path', path);
  if (cursor !== null) params.set('cursor', cursor);
  return `/api/wiki/vaults/${encodeURIComponent(vaultId)}/commits?${params.toString()}`;
}

// A touched page, named as the reader knows it: the project's own name for a room, the file's
// last segments for the rest. The raw path is the hover title and the filter value.
function pageLabel(path: string, roomName: (room: string) => string): { text: string; title: string } {
  const room = wikiPathRoom(path);
  if (room === null) return { text: path, title: path };
  const rest = path.slice(`projects/${room}/`.length);
  return { text: `${roomName(room)} / ${rest}`, title: path };
}

function CommitRow({ commit, roomName, busy, onRevert, onFilter }: {
  commit: WikiCommit;
  roomName: (room: string) => string;
  busy: boolean;
  onRevert: (commit: WikiCommit) => void;
  onFilter: (path: string) => void;
}) {
  const { t } = useI18n();
  const short = commit.commit_sha.slice(0, 8);
  // Two paths read out, the rest behind a count that still carries every one of them on hover:
  // a commit that touched forty pages must not set the row's height.
  const shown = commit.paths.slice(0, 2);
  const hidden = commit.paths.length - shown.length;
  return (
    // A compact list, not a card each: what the commit is, where it came from and which pages it
    // touched sit together, and the one action sits on the same edge for every row — so at 1920 the
    // eye runs down one line instead of travelling between two far-apart columns.
    <li
      data-slot="wiki-commit"
      className="grid gap-2 px-4 py-3 text-xs wide:grid-cols-[7.5rem_minmax(0,1fr)_auto] wide:items-start wide:gap-x-4"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground wide:pt-0.5">
        <Time at={commit.at} />
        <Mono className="text-[11px] text-faint" title={commit.commit_sha}>{short}</Mono>
      </div>

      <div className="grid min-w-0 gap-1">
        <p className="text-sm font-medium text-foreground wrap-anywhere">{commit.summary}</p>
        <p className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            <span className="sr-only">{t('know.wiki.auditOrigin')}</span>
            <Badge tone="plain">{commit.origin}</Badge>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1">
            <span className="sr-only">{t('know.wiki.auditActor')}</span>
            <UserRound className="size-3 flex-none text-faint" aria-hidden="true" />
            <span className="wrap-anywhere">{commit.actor_ref}</span>
          </span>
          {commit.reverts_sha ? (
            <span className="inline-flex items-center gap-1 text-waiting-foreground">
              <Undo2 className="size-3 flex-none" aria-hidden="true" />
              {t('know.wiki.auditReverts', { commit: commit.reverts_sha.slice(0, 8) })}
            </span>
          ) : null}
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="sr-only">{t('know.wiki.auditPaths')}</span>
          {commit.paths.length === 0 ? <span className="text-faint">—</span> : shown.map((path) => {
            const label = pageLabel(path, roomName);
            return (
              <button
                key={path}
                type="button"
                title={label.title}
                onClick={() => onFilter(path)}
                className="max-w-full truncate rounded-sm border border-border bg-background px-1.5 py-px font-mono text-[11px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
              >
                {label.text}
              </button>
            );
          })}
          {hidden > 0 ? <span className="text-[11px] text-faint" title={commit.paths.join('\n')}>{`+${hidden}`}</span> : null}
        </div>
      </div>

      <div className="flex items-center justify-end wide:pt-0.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          disabled={busy}
          onClick={() => onRevert(commit)}
        >
          <Undo2 className="size-3.5" aria-hidden="true" />
          {t('know.wiki.changeRevertBtn')}
        </Button>
      </div>
    </li>
  );
}

export function WikiAuditFeed({ vault, roomName, onChanged, onNotice }: {
  vault: WikiVaultSummary;
  roomName: (room: string) => string;
  onChanged: () => void;
  onNotice: (message: string) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [path, setPath] = useState('');
  const [reverting, setReverting] = useState<WikiCommit | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);
  const [revertError, setRevertError] = useState<string | null>(null);

  const feed = useInfiniteQuery({
    queryKey: [PAGE, 'wiki-commits', vault.id, path],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api<WikiCommitsPage>(commitsPath(vault.id, path, pageParam)),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const commits = feed.data?.pages.flatMap((page) => page.commits ?? []) ?? [];

  async function revert(): Promise<void> {
    if (!reverting) return;
    setRevertBusy(true);
    setRevertError(null);
    try {
      await post(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/revert`, { commit: reverting.commit_sha });
      onNotice(t('know.wiki.changeRevertedNotice', { commit: reverting.commit_sha.slice(0, 8) }));
      setReverting(null);
      await queryClient.invalidateQueries({ queryKey: [PAGE, 'wiki-commits', vault.id] });
      onChanged();
    } catch (err) {
      setRevertError(messageOf(err));
    } finally {
      setRevertBusy(false);
    }
  }

  return (
    <section aria-label={t('know.wiki.auditTitle')} className="grid gap-3 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.auditTitle')}</h3>
          <Note className="mt-0.5 max-w-[92ch] text-xs">{t('know.wiki.auditLead')}</Note>
        </div>
        {/* A filter is a place the reader put the feed in, so it stays in sight with the way out. */}
        {path === '' ? null : (
          <div className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-raised/50 px-2.5 py-1 text-xs">
            <span className="text-muted-foreground">{t('know.wiki.auditPaths')}</span>
            <Mono className="min-w-0 truncate text-[11px]" title={path}>{pageLabel(path, roomName).text}</Mono>
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => setPath('')}>
              {t('know.wiki.clearSearch')}
            </Button>
          </div>
        )}
      </div>

      {feed.isPending ? <Note>{t('common.loading')}</Note> : null}
      {feed.error ? <Problem role="alert">{feed.error.message}</Problem> : null}
      {feed.isSuccess && commits.length === 0 ? <Empty title={t('know.wiki.auditEmpty')} /> : null}

      {commits.length > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
          {commits.map((commit) => (
            <CommitRow
              key={commit.commit_sha}
              commit={commit}
              roomName={roomName}
              busy={revertBusy}
              onRevert={(target) => { setRevertError(null); setReverting(target); }}
              onFilter={setPath}
            />
          ))}
        </ul>
      ) : null}

      {feed.hasNextPage ? (
        <Button
          type="button"
          className="justify-self-start"
          size="sm"
          disabled={feed.isFetchingNextPage}
          onClick={() => void feed.fetchNextPage()}
        >
          {t('know.wiki.auditMore')}
        </Button>
      ) : null}

      <Confirm
        open={reverting !== null}
        title={reverting ? t('know.wiki.changeRevertConfirmTitle', { commit: reverting.commit_sha.slice(0, 8), title: reverting.summary }) : ''}
        description={t('know.wiki.changeRevertConfirmDesc')}
        confirm={t('know.wiki.changeRevertConfirmBtn')}
        danger
        busy={revertBusy}
        error={reverting ? revertError : null}
        onConfirm={() => void revert()}
        onCancel={() => { setReverting(null); setRevertError(null); }}
      />
    </section>
  );
}
