// Global and project Wiki readers share the authorized page detail and reading layout.
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  BookOpen,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Lock,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  stripDuplicateLeadingH1,
  wikiCitation,
  wikiPathRoom,
} from '@shared/wiki.ts';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { Markdown, type WikiLinkResolver } from '@/components/markdown';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
import type { WikiPageDetail, WikiSearchHit, WikiVaultSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
  V1Empty,
  V1ResizeHandle,
  V1SectionLabel,
} from '../primitives.tsx';
import { WikiReadingOutline } from './reading-outline';
import { groupWikiPages, type WikiTreePage } from './wiki-helpers.ts';
import { PrivatePageEditor } from './private-page-editor';
import './wiki-layout.css';

const TREE_WIDTH_KEY = 'tycho.v1.wikiTreeWidth';
const DEFAULT_TREE_WIDTH = 336;
const MIN_TREE_WIDTH = 220;
const MAX_TREE_WIDTH = 440;

function readTreeWidth(): number {
  try {
    const raw = localStorage.getItem(TREE_WIDTH_KEY);
    if (!raw) return DEFAULT_TREE_WIDTH;
    const n = Number(raw);
    if (!Number.isFinite(n)) return DEFAULT_TREE_WIDTH;
    return Math.max(MIN_TREE_WIDTH, Math.min(MAX_TREE_WIDTH, Math.round(n)));
  } catch {
    return DEFAULT_TREE_WIDTH;
  }
}

function writeTreeWidth(width: number): void {
  try {
    localStorage.setItem(TREE_WIDTH_KEY, String(width));
  } catch {
    // Ignore storage refusal.
  }
}

export function WikiDocsPane({
  vault,
  pages,
  selectedPageId,
  commit,
  agentId,
  agentNames,
  onSelectPage,
}: {
  vault: Pick<WikiVaultSummary, 'id' | 'name'> & {effective_commit?: string | null};
  pages: readonly WikiTreePage[];
  selectedPageId: string | null;
  commit: string | null;
  agentId?: string | null;
  agentNames: ReadonlyMap<string, string>;
  onSelectPage: (pageId: string, fromDirectory?: boolean) => void;
}) {
  const { t } = useI18n();
  const [treeWidth, setTreeWidth] = useState<number>(readTreeWidth);
  const [searchInput, setSearchInput] = useState('');
  const [copyResult, setCopyResult] = useState<{ citation: string; copied: boolean } | null>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const scrollPosition = useRef(0);
  const body = useRef<HTMLDivElement>(null);
  const directoryScroll = useRef<HTMLDivElement>(null);

  function changeDirectory(open: boolean): void {
    if (!open && directoryScroll.current) scrollPosition.current = directoryScroll.current.scrollTop;
    setDirectoryOpen(open);
  }

  const trimmedQuery = searchInput.trim();
  const searchQuery = useQuery({
    queryKey: [PAGE, 'v1-wiki-search', vault.id, agentId ?? '', trimmedQuery],
    queryFn: async ({ signal }) => {
      const qs = new URLSearchParams({ q: trimmedQuery, vault_id: vault.id });
      if (agentId) qs.set('project_id', agentId);

      const res = await api<{ hits: WikiSearchHit[] }>(`/api/wiki/search?${qs.toString()}`, { signal });
      return res.hits;
    },
    enabled: trimmedQuery.length > 0,
    retry: false,
  });

  const searchHits = useMemo(() => {
    if (!agentId) return searchQuery.data;
    // The full-text index describes HEAD. Resolve its matching identities against the
    // authorized projection and include metadata matches that exist only at the grant's pin.
    const rankedIds = new Set(searchQuery.data?.filter(hit => !commit || hit.commit_sha.startsWith(commit)).map(hit => hit.page_id));
    const word = trimmedQuery.toLocaleLowerCase();
    return pages.filter(page => rankedIds.has(page.page_id) || [page.title, page.summary, page.path].some(value => value.toLocaleLowerCase().includes(word)));
  }, [agentId, commit, pages, searchQuery.data, trimmedQuery]);
  const activePages = useMemo(() => pages.filter((p) => p.status !== 'deprecated'), [pages]);
  const deprecatedPages = useMemo(() => pages.filter((p) => p.status === 'deprecated'), [pages]);

  const pageById = useMemo(() => {
    const map = new Map<string, WikiTreePage>();
    for (const p of pages) {
      map.set(p.page_id, p);
      map.set(p.path, p);
    }
    return map;
  }, [pages]);

  const groups = useMemo(
    () => groupWikiPages(activePages, agentNames, t, agentId),
    [activePages, agentNames, t, agentId],
  );

  const effectivePageId = useMemo(() => {
    if (selectedPageId) return commit ? selectedPageId : pageById.get(selectedPageId)?.page_id ?? selectedPageId;
    // In agent mode, prefer first page in agent's own private room if available.
    const ownGroup = groups.find((g) => g.isCurrentRoom);
    if (ownGroup?.pages[0]) return ownGroup.pages[0].page_id;
    return activePages[0]?.page_id ?? deprecatedPages[0]?.page_id ?? null;
  }, [selectedPageId, commit, pageById, groups, activePages, deprecatedPages]);

  const selectedIsDeprecated = Boolean(
    effectivePageId && deprecatedPages.some((p) => p.page_id === effectivePageId),
  );

  const [deprecatedOpen, setDeprecatedOpen] = useState(selectedIsDeprecated);
  useEffect(() => {
    if (selectedIsDeprecated) setDeprecatedOpen(true);
  }, [selectedIsDeprecated]);

  const pageDetailQuery = useQuery({
    queryKey: [PAGE, 'v1-wiki-page', vault.id, agentId ?? '', effectivePageId ?? '', commit ?? ''],
    queryFn: ({ signal }) =>
      api<WikiPageDetail>(
        `/api/wiki/vaults/${encodeURIComponent(vault.id)}/page?page_id=${encodeURIComponent(effectivePageId!)}${commit ? '&commit=' + encodeURIComponent(commit) : ''}${agentId ? '&project_id=' + encodeURIComponent(agentId) : ''}`,
        { signal },
      ),
    enabled: Boolean(effectivePageId),
    retry: false,
  });

  const detail = pageDetailQuery.data;
  const markdown = detail ? stripDuplicateLeadingH1(detail.title, detail.body) : '';
  const roomId = detail && wikiPathRoom(detail.path);
  const roomName = roomId === agentId && roomId ? t('v1b3.wiki.groupCurrentRoom')
    : roomId ? agentNames.get(roomId) ?? t('v1b3.wiki.scopeGlobal') : t('v1b3.wiki.scopeGlobal');
  const todayIso = new Date().toISOString().slice(0, 10);
  const isOverdue = Boolean(
    detail && detail.status !== 'deprecated' && detail.review_after && detail.review_after < todayIso,
  );
  const historical = Boolean(commit && !vault.effective_commit?.startsWith(commit));
  const visibleLinks = detail?.links.filter(id => historical || !agentId || pageById.has(id)) ?? [];
  const replacementPage = !historical && detail?.superseded_by ? pageById.get(detail.superseded_by) : undefined;
  const replacementId = historical ? detail?.superseded_by : replacementPage?.page_id;
  const citation = detail ? wikiCitation(vault.id, detail.page_id, detail.commit_sha) : '';

  const resolveWikiLink: WikiLinkResolver = useMemo(() => {
    return ({ target, label }) => {
      // The index describes HEAD. At a pinned revision the page endpoint resolves its own IDs and paths.
      const found = historical ? undefined : pageById.get(target) ?? pages.find((p) => p.title === target);
      if (!found && !historical) {
        return { label: label || humanizeDisplayPath(target), tone: 'missing' };
      }
      const base = agentId
        ? `/agents/${encodeURIComponent(agentId)}/wiki`
        : '/wiki';
      const to = `${base}?vault=${encodeURIComponent(vault.id)}&page=${encodeURIComponent(found?.page_id ?? target)}${commit ? '&commit=' + encodeURIComponent(commit) : ''}`;
      const rep = found?.superseded_by ? pageById.get(found.superseded_by) : null;
      return {
        label: label || found?.title || target,
        to,
        tone: found?.status === 'deprecated' ? 'deprecated' : undefined,
        hint: found?.status === 'deprecated'
          ? (rep
            ? t('v1b3.wiki.deprecatedBanner', { target: rep.title })
            : t('v1b3.wiki.deprecatedNoReplacement'))
          : undefined,
      };
    };
  }, [pageById, pages, agentId, vault.id, t, commit, historical]);

  const copiedCite = Boolean(copyResult?.copied && copyResult.citation === citation);
  async function handleCopyCite(): Promise<void> {
    if (!citation) return;
    try {
      await navigator.clipboard.writeText(citation);
      setCopyResult({ citation, copied: true });
    } catch {
      setCopyResult({ citation, copied: false });
    }
  }

  function selectFromDirectory(pageId: string): void {
    onSelectPage(pageId, true);
    changeDirectory(false);
  }

  function ownerDisplayLabel(rawOwner: string): string {
    if (rawOwner === 'human' || rawOwner === 'owner') return t('v1b3.wiki.ownerHuman');
    if (rawOwner === 'system') return t('v1b3.wiki.ownerSystem');
    if (rawOwner === 'lead' || rawOwner === 'router') return t('v1b3.wiki.ownerLead');
    return humanizeDisplayPath(rawOwner);
  }

  function scopeDisplayLabel(rawScope: string): string {
    if (rawScope === 'global' || rawScope === 'shared') return t('v1b3.wiki.scopeGlobal');
    const named = agentNames.get(rawScope);
    return named ?? humanizeDisplayPath(rawScope);
  }

  const directory = (inSheet: boolean) => (
    <>
        <div className="flex h-10 flex-none items-center gap-1.5 border-b border-[var(--border-subtle)] px-2.5">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--fg-tertiary)]"
              strokeWidth={1.65}
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t('v1b3.wiki.searchPlaceholder')}
              aria-label={t('v1b3.wiki.searchAria')}
              autoComplete="off"
              className="h-7 w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-primary)] pr-6 pl-7 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
            />
            {trimmedQuery ? (
              <button
                type="button"
                aria-label={t('w2.clear')}
                onClick={() => setSearchInput('')}
                className="absolute top-1/2 right-1.5 inline-flex size-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-[var(--fg-tertiary)] hover:text-[var(--fg-primary)]"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        <div
          data-slot="wiki-directory-scroll"
          ref={inSheet ? directoryScroll : undefined}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable] px-2 py-2.5">
          {trimmedQuery ? (
            <div className="flex flex-col gap-1">
              <div className="px-2 pb-1">
                <V1SectionLabel>
                  {searchQuery.error ? [searchQuery.data && t('w2.stale'), searchQuery.error.message].filter(Boolean).join(' · ') : !agentId && searchQuery.isPending
                    ? t('common.loading')
                    : t('v1b3.wiki.searchHits', { count: searchHits?.length ?? 0 })}
                </V1SectionLabel>
              </div>
              {searchHits && searchHits.length === 0 ? (
                <div className="grid justify-items-start gap-2 px-2 py-3 text-xs">
                  <p>{t('v1b3.wiki.searchEmpty')}</p>
                  <button type="button" className="underline" onClick={() => setSearchInput('')}>{t('w2.clear')}</button>
                </div>
              ) : null}
              {(searchHits ?? []).map((hit) => {
                const active = hit.page_id === effectivePageId;
                return (
                  <button
                    key={hit.page_id}
                    type="button"
                    onClick={() => selectFromDirectory(hit.page_id)}
                    className={cn(
                      'flex w-full cursor-pointer flex-col gap-0.5 rounded-[var(--radius-v1-sm)] px-2 py-1.5 text-left transition-[background-color] duration-[75ms]',
                      active ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]' : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                    )}
                  >
                    <span className="line-clamp-2 wrap-anywhere text-xs font-medium">{hit.title}</span>
                    {hit.summary ? (
                      <span className="truncate text-[11px] text-[var(--fg-tertiary)]">{hit.summary}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-1 flex-col gap-3">
              {groups.map((group) => (
                <section key={group.key} className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between px-2 pb-0.5">
                    <V1SectionLabel>{group.label}</V1SectionLabel>
                    <span className="font-mono text-[10px] text-[var(--fg-faint)] tabular-nums">
                      {group.pages.length}
                    </span>
                  </div>
                  {group.pages.map((page) => {
                    const active = page.page_id === effectivePageId;
                    const resident = page.loading === 'resident' && page.status === 'active';
                    const pageOverdue = Boolean(page.review_after && page.review_after < todayIso);
                    return (
                      <button
                        key={page.page_id}
                        type="button"
                        onClick={() => selectFromDirectory(page.page_id)}
                        title={page.title}
                        className={cn(
                          'flex min-h-7 w-full cursor-pointer items-center gap-1.5 py-1 rounded-[var(--radius-v1-sm)] px-2 text-left text-[12.5px] transition-[background-color,color] duration-[75ms]',
                          active
                            ? 'bg-[var(--bg-active)] font-medium text-[var(--fg-primary)]'
                            : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]',
                        )}
                      >
                        <FileText className="size-3.5 flex-none opacity-65" strokeWidth={1.6} aria-hidden="true" />
                        <span className="min-w-0 flex-1 line-clamp-2 wrap-anywhere">{page.title}</span>
                        {resident ? (
                          <span className="flex-none rounded-[3px] bg-[var(--surface-muted)] px-1 text-[10px] text-[var(--fg-tertiary)]">
                            {t('v1b3.wiki.residentBadge')}
                          </span>
                        ) : null}
                        {pageOverdue ? (
                          <span
                            aria-label={t('v1b3.wiki.overdueBanner', { date: page.review_after ?? '' })}
                            className="size-1.5 flex-none rounded-full bg-[var(--state-waiting)]"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </section>
              ))}

              {/* Deprecated pages folded cleanly at bottom of tree via native <details> */}
              {deprecatedPages.length > 0 ? (
                <details
                  data-slot="v1-wiki-deprecated-group"
                  open={deprecatedOpen}
                  onToggle={(event) => setDeprecatedOpen(event.currentTarget.open)}
                  className="mt-auto border-t border-[var(--border-subtle)] pt-2"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 py-1 text-[11px] font-medium text-[var(--fg-tertiary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      className={cn('size-3 flex-none transition-transform duration-150', deprecatedOpen && 'rotate-90')}
                      aria-hidden="true"
                    />
                    <Archive className="size-3 flex-none" aria-hidden="true" />
                    <span className="truncate">{t('v1b3.wiki.deprecatedGroup', { count: deprecatedPages.length })}</span>
                  </summary>
                  <div className="mt-1 flex flex-col gap-0.5 pl-2">
                    {deprecatedPages.map((page) => {
                      const active = page.page_id === effectivePageId;
                      return (
                        <button
                          key={page.page_id}
                          type="button"
                          onClick={() => selectFromDirectory(page.page_id)}
                          className={cn(
                            'flex min-h-7 w-full cursor-pointer items-center gap-1.5 py-1 rounded-[var(--radius-v1-sm)] px-2 text-left text-xs transition-[background-color,color] duration-[75ms]',
                            active
                              ? 'bg-[var(--bg-active)] text-[var(--fg-primary)]'
                              : 'text-[var(--fg-tertiary)] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-secondary)]',
                          )}
                        >
                          <span className="min-w-0 flex-1 line-clamp-2 wrap-anywhere line-through">{page.title}</span>
                        </button>
                      );
                    })}
                  </div>
                </details>
              ) : null}
            </div>
          )}
        </div>
    </>
  );

  return (
    <div data-slot="v1-wiki-docs" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip shell:flex-row">
      <div className="flex h-9 shrink-0 items-center border-b border-[var(--border-subtle)] px-3 shell:hidden">
        <Sheet open={directoryOpen} onOpenChange={changeDirectory}>
          <SheetTrigger asChild><V1Button size="xs"><BookOpen className="size-3" />{t('know.memory.directory')}</V1Button></SheetTrigger>
          <SheetContent side="left" title={t('know.memory.directory')} bodyClassName="flex flex-col overflow-hidden p-0"
            onOpenAutoFocus={() => { if (directoryScroll.current) directoryScroll.current.scrollTop = scrollPosition.current; }}>
            {directory(true)}
          </SheetContent>
        </Sheet>
      </div>
      <aside data-slot="v1-wiki-tree" style={{ width: treeWidth }}
        className="hidden min-h-0 flex-none flex-col overflow-clip bg-[var(--surface-subtle)] shell:flex">
        {directory(false)}
      </aside>

      <div className="hidden shell:flex"><V1ResizeHandle
        side="right"
        value={treeWidth}
        min={MIN_TREE_WIDTH}
        max={MAX_TREE_WIDTH}
        label={t('v1b3.wiki.resizeTree')}
        onResize={(next) => {
          setTreeWidth(next);
          writeTreeWidth(next);
        }}
        onReset={() => {
          setTreeWidth(DEFAULT_TREE_WIDTH);
          writeTreeWidth(DEFAULT_TREE_WIDTH);
        }}
      /></div>

      <section
        data-slot="v1-wiki-reader"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]"
      >
        {pageDetailQuery.error && <p role="alert" className="p-3 text-xs">{t(detail ? 'w2.stale' : 'w2.loadError')} · {pageDetailQuery.error.message}</p>}
        {!effectivePageId ? (
          <V1Empty
            icon={<BookOpen className="size-7" strokeWidth={1.4} />}
            title={t('v1b3.wiki.readerEmptyTitle')}
            description={t('v1b3.wiki.readerEmptyDesc')}
            className="my-auto"
          />
        ) : pageDetailQuery.isPending ? (
          <div role="status" className="w-full px-6 shell:px-8 py-8 text-xs text-[var(--fg-tertiary)]">
            {t('common.loading')}
          </div>
        ) : detail ? (
          <div className="wiki-reader-layout">
          <article data-slot="wiki-article" className="wide-reading flex min-w-0 flex-col gap-5">
            {/* Deprecated banner (`已废弃 · 替代`) */}
            {detail.status === 'deprecated' ? (
              <div
                role="status"
                data-slot="v1-wiki-deprecated-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2.5 text-xs text-[var(--state-waiting)]"
              >
                <span className="inline-flex items-center gap-2 font-medium">
                  <Archive className="size-3.5 flex-none" aria-hidden="true" />
                  <span>
                    {detail.superseded_by
                      ? t('v1b3.wiki.deprecatedBanner', {
                        target: replacementPage ? replacementPage.title : humanizeDisplayPath(detail.superseded_by),
                      })
                      : t('v1b3.wiki.deprecatedNoReplacement')}
                  </span>
                </span>
                {replacementId ? (
                  <V1Button
                    size="xs"
                    variant="secondary"
                    onClick={() => onSelectPage(replacementId)}
                  >
                    <span>{t('v1b3.wiki.jumpReplacement')}</span>
                    <ArrowRight className="size-3" aria-hidden="true" />
                  </V1Button>
                ) : null}
              </div>
            ) : null}

            {/* Overdue review banner */}
            {isOverdue && detail.review_after ? (
              <div
                role="status"
                data-slot="v1-wiki-overdue-banner"
                className="flex items-center gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2 text-xs text-[var(--state-waiting)]"
              >
                <AlertTriangle className="size-3.5 flex-none" aria-hidden="true" />
                <span className="tabular-nums">{t('v1b3.wiki.overdueBanner', { date: detail.review_after })}</span>
              </div>
            ) : null}
            <header className="flex flex-col gap-3 border-b border-[var(--border-subtle)] pb-5">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-col gap-1">
                  <h2 className="wrap-anywhere text-[20px] leading-snug font-semibold tracking-[-0.02em] text-[var(--fg-primary)] text-balance">
                    {detail.title}
                  </h2>
                  <p className="font-mono text-[11.5px] text-[var(--fg-tertiary)] truncate">
                    {roomName} · {detail.commit_sha.slice(0, 8)}
                  </p>
                </div>

                <div className="flex flex-wrap justify-end gap-2">
                  {agentId && roomId === agentId && <PrivatePageEditor page={detail} agentId={agentId}/>}
                  <V1Button size="xs" variant="secondary" onClick={() => void handleCopyCite()}>
                  {copiedCite ? <Check className="size-3 text-[var(--state-success)]" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                  <span>{copiedCite ? t('v1b3.wiki.copiedCite') : t('v1b3.wiki.copyCite')}</span>
                </V1Button></div>
              </div>

              {copyResult && !copyResult.copied && copyResult.citation === citation && <label className="grid gap-1 text-xs" role="status">
                {t('know.memory.copyFallback')}
                <input readOnly value={citation} onFocus={event => event.target.select()} className="w-full rounded border p-1 font-mono" />
              </label>}

            </header>
            <div ref={body} className="v1-doc-prose min-w-0">
              <Markdown
                text={markdown}
                projectId={agentId ?? undefined}
                wikiLink={resolveWikiLink}
              />
            </div>
          </article>
          <aside data-slot="wiki-reading-rail" aria-label={t('know.wiki.pageDetails')} className="wiki-reading-rail">
            <WikiReadingOutline body={body} markdown={markdown} page={detail.page_id} vault={vault.id} />
            <section>
              <V1SectionLabel>{t('know.wiki.pageDetails')}</V1SectionLabel>
              <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs text-[var(--fg-secondary)]">
                <dt>{t('know.wiki.pageVault')}</dt><dd>{vault.name}</dd>
                {detail.owner && <><dt>{t('v1b3.wiki.metaOwner')}</dt><dd>{ownerDisplayLabel(detail.owner)}</dd></>}
                {detail.scope && <><dt>{t('v1b3.wiki.metaScope')}</dt><dd>{scopeDisplayLabel(detail.scope)}</dd></>}
                {detail.review_after && <><dt>{t('v1b3.wiki.metaReview')}</dt><dd className="tabular-nums">{detail.review_after}</dd></>}
              </dl>
              {(detail.loading === 'resident' && detail.status === 'active' || detail.locked_sections.length > 0) &&
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {detail.loading === 'resident' && detail.status === 'active' && <V1Badge tone="success">{t('v1b3.wiki.residentBadge')}</V1Badge>}
                  {detail.locked_sections.length > 0 && <V1Badge tone="neutral"><Lock className="size-2.5" aria-hidden="true" />
                    {t('v1b3.wiki.metaLocked', { count: detail.locked_sections.length })}</V1Badge>}
                </div>}
            </section>
            {(detail.backlinks.length > 0 || visibleLinks.length > 0) ? (
              <footer className="flex flex-col gap-4 text-xs">
                {detail.backlinks.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <V1SectionLabel>{t('v1b3.wiki.backlinks', { count: detail.backlinks.length })}</V1SectionLabel>
                    <div className="flex flex-wrap gap-1.5">
                      {detail.backlinks.map((refId) => {
                        const target = historical ? undefined : pageById.get(refId);
                        return (
                          <button
                            key={refId}
                            type="button"
                            onClick={() => onSelectPage(target?.page_id ?? refId)}
                            className="cursor-pointer rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-1 text-xs text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                          >
                            {target?.title ?? humanizeDisplayPath(refId)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {visibleLinks.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    <V1SectionLabel>{t('v1b3.wiki.outlinks', { count: visibleLinks.length })}</V1SectionLabel>
                    <div className="flex flex-wrap gap-1.5">
                      {visibleLinks.map((refId) => {
                        const target = historical ? undefined : pageById.get(refId);
                        return historical || target ? (
                          <button
                            key={refId}
                            type="button"
                            onClick={() => onSelectPage(target?.page_id ?? refId)}
                            className="cursor-pointer rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-1 text-xs text-[var(--fg-secondary)] transition-[background-color,color] duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)]"
                          >
                            {target?.title ?? humanizeDisplayPath(refId)}
                          </button>
                        ) : (
                          <span
                            key={refId}
                            className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2 py-1 text-xs text-[var(--fg-tertiary)]"
                          >
                            {humanizeDisplayPath(refId)}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </footer>
            ) : null}
          </aside>
          </div>
        ) : null}
      </section>
    </div>
  );
}
