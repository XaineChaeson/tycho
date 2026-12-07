// The project's「上下文」tab, read-only: which Wiki pages and skills apply to this project, and —
// from the same fitting functions a round itself calls — what one role would actually be handed.
// Nothing here is a second store: every field is derived by the service from the Wiki, the
// dispatch scope and the machines at read time.
//
// The Wiki half answers the two questions a person actually asks of it: what knowledge does this
// project carry right now, and what rides along in every round. Every count carries the label of
// what it counts, a page shows its readable title and file name rather than a repository path,
// and the low-frequency configuration waits inside a disclosure until it is needed.
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { BookOpen } from 'lucide-react';
import type {
  ContextEffectiveMode, ContextPreview, ContextWikiPage, ProjectKnowledgeAccess, SkillNativeSync,
} from '@shared/collaboration.ts';
import {
  WIKI_LOADING_LABELS,
  WIKI_PAGE_STATUS_LABELS,
  parseWikiCitation,
  stripDuplicateLeadingH1,
  wikiPathRoom,
  type WikiPageStatus,
} from '@shared/wiki.ts';
import { Callout, Copyable, CopyButton, Details, Fact, Facts, Mono, Note, PRE, Problem, Rows, SectionTitle } from '@/components/bits';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Sheet, SheetContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { Markdown, type WikiLinkResolver } from '@/components/markdown';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, projectContextPreviewQuery, skillsQuery } from '@/lib/queries';
import type { WikiPageDetail } from '@/lib/types';
import { cn } from '@/lib/utils';
import { wikiPagePath } from '@/lib/wiki-path';

type Vault = ProjectKnowledgeAccess['wiki_vaults'][number];
type Skill = ProjectKnowledgeAccess['skills'][number];
type Lead = ProjectKnowledgeAccess['lead_wiki_prefixes'][number];
type Translate = ReturnType<typeof useI18n>['t'];
type SourceFilter = 'all' | 'own' | 'shared';
type OpenPage = { vault: Vault; page: ContextWikiPage };

// A deprecated page is history, not part of the working set: it leaves the lists and the counts
// below every one of them, and waits behind one disclosure per vault, where it can still be read.
function isLive(page: ContextWikiPage): boolean {
  return page.status !== 'deprecated';
}

const manageLink = 'text-xs font-medium text-link hover:underline';
const CARD = 'grid min-w-0 content-start gap-1.5 rounded-lg border px-3 py-2.5';
// A list of knowledge items, read on a wide window as columns rather than one narrow strip.
const CARD_GRID = 'grid min-w-0 gap-2 wide:grid-cols-2 xwide:grid-cols-3';

// A citation is the only place a lead's resolved page carries its vault and commit: parse it back
// to the reader's address so the link opens that page at the version the project reads it at.
function citePath(cite: string | null): string | null {
  if (!cite) return null;
  const parsed = parseWikiCitation(cite);
  return parsed ? wikiPagePath(parsed.vaultId, parsed.pageId, parsed.commit ?? null) : null;
}

// The three moves a fitted entry can take, said in the owner's words rather than the code's.
const MODE_KEYS: Record<ContextEffectiveMode, string> = {
  resident: 'proj.collab.modeResident',
  folded_to_catalog: 'proj.collab.modeFolded',
  catalog: 'proj.collab.modeCatalog',
  snapshot_file: 'proj.collab.modeSnapshot',
  native_synced: 'proj.collab.modeNative',
  clipped: 'proj.collab.modeClipped',
  dropped: 'proj.collab.modeDropped',
};

function modeLabel(mode: ContextEffectiveMode, t: Translate): string {
  return t(MODE_KEYS[mode]);
}

function modeTone(mode: ContextEffectiveMode): BadgeTone {
  if (mode === 'dropped') return 'failed';
  if (mode === 'clipped') return 'waiting';
  if (mode === 'catalog' || mode === 'folded_to_catalog') return 'plain';
  return 'success';
}

function nativeSyncLabel(state: SkillNativeSync['state'], t: Translate): string {
  return state === 'synced'
    ? t('proj.collab.nativeSynced')
    : state === 'skipped'
      ? t('proj.collab.nativeSkipped')
      : state === 'round' ? t('proj.collab.roundDelivery') : t('proj.collab.nativeUnknown');
}

function nativeSyncTone(state: SkillNativeSync['state']): BadgeTone {
  return state === 'synced' ? 'success' : state === 'skipped' ? 'waiting' : state === 'round' ? 'plain' : 'ended';
}

function limitLabel(label: string, t: Translate): string {
  if (label === 'router.materialKb') return t('proj.collab.limitRouter');
  if (label === 'wiki.briefLimitKb') return t('proj.collab.limitBrief');
  return label;
}

// Bytes as a person reads them. Local on purpose: this view is the only place in the console that
// says how big a page or a whole knowledge base is, and it must not pull in a formatting package.
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 10_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

// The last path segment: what a page is called on disk, without the repository path in front of
// it. The room is taken off structurally by `wikiPathRoom` wherever the room matters, never by
// pattern-matching the shape of a project id here.
function fileName(path: string): string {
  const segments = path.split('/');
  return segments[segments.length - 1] || path;
}

// Whether a page lives in this project's own room, derived from the path's structure.
function isOwnRoom(page: ContextWikiPage, projectId: string): boolean {
  return wikiPathRoom(page.path) === projectId;
}

// Today at the resolution `review_after` is written in, read at call time: a page that was fresh
// when the tab opened does not stay fresh.
function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function statusTone(status: WikiPageStatus): BadgeTone {
  if (status === 'deprecated') return 'ended';
  if (status === 'disputed') return 'waiting';
  return 'plain';
}

// Whether a `[[target]]` names this page: the ways a person writes a link are its page id, its
// repository path with or without `.md`, and its bare file name. Nothing wider is guessed.
function matchesWikiTarget(page: ContextWikiPage, target: string): boolean {
  const raw = target.trim().replace(/^\/+/, '');
  if (raw === '') return false;
  const bare = raw.replace(/\.md$/i, '');
  const path = page.path.replace(/^\/+/, '');
  const base = fileName(path).replace(/\.md$/i, '');
  return raw === page.page_id
    || bare === page.page_id
    || raw === path
    || bare === path.replace(/\.md$/i, '')
    || bare === base;
}

// Whether a lead's preferred prefixes reach a path. The service resolved each prefix against the
// frozen tree, so a directory prefix ends in `/` and matches a subtree and a page prefix matches
// its one path; a lead whose prefixes resolved to nothing covers nothing.
function leadCovers(lead: Lead | undefined, path: string): boolean {
  if (!lead) return false;
  return lead.pages.some((entry) => (entry.path.endsWith('/') ? path.startsWith(entry.path) : path === entry.path));
}

// One label/value pair in the summary band. The label says what is counted, so a count of bases
// and a count of pages can never be read as the same kind of number.
function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span data-slot="stat" className="inline-flex items-baseline gap-1.5">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums text-foreground">{children}</span>
    </span>
  );
}

// What the Wiki half holds, in the order a person asks it: how many knowledge bases this project
// reads, how many pages they carry, how many of those are injected every round, how much text
// that is, how many skills sit beside it. A quiet row of pairs — no hero number, no accent, no
// icon per figure.
function SummaryBand({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  // The preview section's own answer, read from the cache and never asked for here: the band may
  // show the resident total against the budget that section already paid for, and adds nothing
  // when no preview has been read yet.
  const { data: preview } = useQuery({ ...projectContextPreviewQuery(projectId, { role: 'router' }), enabled: false });
  const vaults = access.wiki_vaults;
  // Every count here counts live pages, the way the lists under it do: a deprecated page is
  // history and owns its own disclosure inside the vault, never a working-set figure.
  const pages = vaults.reduce(
    (total, vault) => total + vault.resident.filter(isLive).length + vault.on_demand_pages.filter(isLive).length,
    0,
  );
  const resident = vaults.reduce((total, vault) => total + vault.resident.filter(isLive).length, 0);
  const bytes = vaults.reduce((total, vault) => total + vault.resident.filter(isLive).reduce((sum, page) => sum + page.bytes, 0), 0);
  const limit = preview?.limit_bytes ?? 0;
  const percent = limit > 0 ? Math.min(100, Math.round((bytes / limit) * 100)) : null;
  return (
    <div data-slot="wiki-summary" className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1.5 text-xs">
        <Stat label={t('proj.collab.summaryBases')}>{vaults.length}</Stat>
        <Stat label={t('proj.collab.summaryPages')}>{pages}</Stat>
        <Stat label={t('proj.collab.summaryResident')}>{resident}</Stat>
        <Stat label={t('proj.collab.summaryResidentBytes')}>{formatBytes(bytes)}</Stat>
        <Stat label={t('proj.collab.summarySkills')}>{access.skills.length}</Stat>
      </div>
      {percent === null ? null : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <div
            role="progressbar"
            aria-label={t('proj.collab.summaryBudget')}
            aria-valuenow={bytes}
            aria-valuemin={0}
            aria-valuemax={limit}
            className="h-1 w-full max-w-64 overflow-hidden rounded-full bg-hover"
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
          </div>
          <span className="tabular-nums">{t('proj.collab.summaryBudgetShare', { percent })}</span>
        </div>
      )}
    </div>
  );
}

// One page as an item of knowledge: what it is called, what it says in a line, where it comes
// from, how big it is and whether it is still fresh. No repository path and no id: the full path
// is one hover away and lives in the preview drawer. The title is a link; opening the text is a
// sibling button, so no interactive thing sits inside another.
function WikiPageCard({ page, vault, projectId, strong, onOpen }: {
  page: ContextWikiPage;
  vault: Vault;
  projectId: string;
  strong: boolean;
  onOpen: (page: ContextWikiPage) => void;
}) {
  const { t } = useI18n();
  const overdue = page.review_after !== null && page.status !== 'deprecated' && page.review_after < todayIso();
  return (
    <li
      data-slot="wiki-page-card"
      className={cn(CARD, strong ? 'border-border-strong bg-raised' : 'border-border bg-raised/40')}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
        <Link
          to={wikiPagePath(vault.id, page.page_id, vault.effective_commit)}
          title={page.path}
          className="min-w-0 font-medium text-link wrap-anywhere hover:underline"
        >
          {page.title}
        </Link>
        <Badge tone="plain">{isOwnRoom(page, projectId) ? t('proj.collab.sourceOwn') : t('proj.collab.sourceShared')}</Badge>
        {page.status === 'active' ? null : <Badge tone={statusTone(page.status)}>{WIKI_PAGE_STATUS_LABELS[page.status]}</Badge>}
      </div>
      {/* Three lines at most: a page whose summary is a pasted table must not set the card's
          height, and the whole text is one click away in the drawer. */}
      {page.summary && <Note className="line-clamp-3 text-xs">{page.summary}</Note>}
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Mono title={page.path} className="text-muted-foreground">{fileName(page.path)}</Mono>
        <span className="tabular-nums">{formatBytes(page.bytes)}</span>
        {page.review_after === null ? null : overdue
          ? <span className="text-waiting-foreground">{t('proj.collab.reviewOverdue', { date: page.review_after })}</span>
          : <span>{t('proj.collab.reviewDue', { date: page.review_after })}</span>}
        <button
          type="button"
          aria-label={t('proj.collab.pagePreviewNamed', { title: page.title })}
          onClick={() => onOpen(page)}
          className="inline-flex flex-none items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs transition-colors duration-100 hover:bg-hover hover:text-foreground sm:ml-auto"
        >
          <BookOpen className="size-3.5" aria-hidden="true" />
          {t('proj.collab.pagePreview')}
        </button>
      </div>
    </li>
  );
}

// The on-demand catalogue, filtered by what the owner types and by where a page comes from (or
// whose remit covers it). Every row is a page, so a filter never hides one behind a page of
// results.
function OnDemandGroup({ vault, projectId, leads, onOpen }: {
  vault: Vault;
  projectId: string;
  leads: Lead[];
  onOpen: (page: ContextWikiPage) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [source, setSource] = useState<SourceFilter>('all');
  const [leadId, setLeadId] = useState('');
  const sourceSelectId = `project-wiki-source-${vault.id}`;
  const leadSelectId = `project-wiki-lead-${vault.id}`;
  const needle = query.trim().toLowerCase();
  const lead = leadId === '' ? undefined : leads.find((entry) => entry.id === leadId);
  // The catalogue holds live pages only: the vault's deprecated ones wait behind that vault's own
  // disclosure, so a filter here never has to hide one behind a page of results either.
  const live = vault.on_demand_pages.filter(isLive);
  const pages = live.filter((page) => {
    if (source === 'own' && !isOwnRoom(page, projectId)) return false;
    if (source === 'shared' && isOwnRoom(page, projectId)) return false;
    if (leadId !== '' && !leadCovers(lead, page.path)) return false;
    return needle === '' || `${page.title} ${page.path} ${page.summary}`.toLowerCase().includes(needle);
  });
  return (
    <div className="grid min-w-0 gap-2">
      <h4 className="text-xs font-semibold text-muted-foreground">
        {t('proj.collab.onDemandPages', { count: live.length })}
      </h4>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Input
          type="search"
          aria-label={t('proj.collab.onDemandSearch')}
          placeholder={t('proj.collab.onDemandSearch')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-8 w-full max-w-56 text-xs"
        />
        <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" htmlFor={sourceSelectId}>
          <span>{t('proj.collab.filterSource')}</span>
          <Select
            id={sourceSelectId}
            value={source}
            onChange={(event) => setSource(event.target.value as SourceFilter)}
            className="h-8 text-xs"
          >
            <Option value="all">{t('proj.collab.filterAll')}</Option>
            <Option value="own">{t('proj.collab.sourceOwn')}</Option>
            <Option value="shared">{t('proj.collab.sourceShared')}</Option>
          </Select>
        </label>
        {leads.length === 0 ? null : (
          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground" htmlFor={leadSelectId}>
            <span>{t('proj.collab.filterLead')}</span>
            <Select
              id={leadSelectId}
              value={leadId}
              onChange={(event) => setLeadId(event.target.value)}
              className="h-8 text-xs"
            >
              <Option value="">{t('proj.collab.filterAll')}</Option>
              {leads.map((entry) => <Option key={entry.id} value={entry.id}>{entry.name}</Option>)}
            </Select>
          </label>
        )}
      </div>
      {pages.length === 0 ? (
        <Note className="text-xs">{t('proj.collab.onDemandSearchEmpty')}</Note>
      ) : (
        <ul className={CARD_GRID}>
          {pages.map((page) => (
            <WikiPageCard key={page.page_id} page={page} vault={vault} projectId={projectId} strong={false} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </div>
  );
}

// One vault this project reads: what it is, what rides along every round, what is on demand, and —
// folded away — how it is authorized and written to. Nothing is nested inside a card: the vault is
// a block, and the pages are the bordered items.
function VaultBlock({ vault, projectId, leads, onOpen }: {
  vault: Vault;
  projectId: string;
  leads: Lead[];
  onOpen: (page: ContextWikiPage) => void;
}) {
  const { t } = useI18n();
  const failed = vault.sync_error || vault.push_error;
  const residentPages = vault.resident.filter(isLive);
  const onDemandPages = vault.on_demand_pages.filter(isLive);
  // Deprecated pages gather at the bottom, still readable, each saying what replaced it: the same
  // one-disclosure rule the reader's tree uses, so a count here and a count there agree.
  const deprecatedPages = [...vault.resident, ...vault.on_demand_pages].filter((page) => !isLive(page));
  const writePrefixes = vault.write_path_prefixes;
  return (
    <section aria-label={vault.name} className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-sm font-semibold wrap-anywhere">{vault.name}</h3>
        {vault.is_default && <Badge tone="plain">{t('proj.collab.defaultVault')}</Badge>}
        {vault.sync_error && <Badge tone="failed">{t('proj.collab.syncError')}</Badge>}
        {vault.push_error && <Badge tone="failed">{t('proj.collab.pushError')}</Badge>}
        {!vault.effective_commit && <Badge tone="waiting">{t('know.wiki.unsynced')}</Badge>}
        {/* The per-vault breakdown, counted from the lists below it and never from a second
            source: total is exactly 常驻 + 按需, so the two numbers cannot read as a contradiction. */}
        <span className="text-xs text-muted-foreground sm:ml-auto">
          {t('proj.collab.pageCounts', {
            total: residentPages.length + onDemandPages.length,
            resident: residentPages.length,
            demand: onDemandPages.length,
          })}
        </span>
      </div>

      {/* What is injected every round, first and never folded: the owner has to see it at a glance. */}
      <div className="grid min-w-0 gap-2">
        <h4 className="text-sm font-semibold text-foreground">{t('proj.collab.residentPages', { count: residentPages.length })}</h4>
        {residentPages.length === 0 ? (
          <Note className="text-xs">{t('proj.collab.residentEmpty')}</Note>
        ) : (
          <ul className={CARD_GRID}>
            {residentPages.map((page) => (
              <WikiPageCard key={page.page_id} page={page} vault={vault} projectId={projectId} strong onOpen={onOpen} />
            ))}
          </ul>
        )}
      </div>

      {onDemandPages.length > 0 && <OnDemandGroup vault={vault} projectId={projectId} leads={leads} onOpen={onOpen} />}

      {deprecatedPages.length > 0 ? (
        <Details id={`project-wiki-deprecated-${projectId}-${vault.id}`} lazy title={t('know.wiki.deprecatedSection', { count: deprecatedPages.length })}>
          <ul className="mt-1 grid gap-1 border-t border-border pt-2 text-xs">
            {deprecatedPages.map((page) => (
              <li key={page.page_id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <button
                  type="button"
                  title={page.path}
                  onClick={() => onOpen(page)}
                  className="min-w-0 text-left font-medium text-link wrap-anywhere hover:underline"
                >
                  {page.title}
                </button>
                <Badge tone="ended">{WIKI_PAGE_STATUS_LABELS.deprecated}</Badge>
              </li>
            ))}
          </ul>
        </Details>
      ) : null}

      {/* Read/write facts are read once and then not again, so they wait here. A vault that failed
          to sync or push opens itself and says so in the header: silent failure is what was wrong. */}
      <Details
        id={`project-wiki-access-${projectId}-${vault.id}`}
        defaultOpen={failed}
        lazy
        title={(
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">{t('proj.collab.authTitle')}</span>
            {vault.sync_error && <Badge tone="failed">{t('proj.collab.syncError')}</Badge>}
            {vault.push_error && <Badge tone="failed">{t('proj.collab.pushError')}</Badge>}
          </span>
        )}
      >
        <Facts className="border-t border-border pt-2 text-xs">
          <Fact label={t('proj.collab.readPrefixes')}>
            <ReadPrefixes vault={vault} projectId={projectId}>
              {vault.access_source === 'default_all' && <Badge tone="plain">{t('know.wiki.accessDefaultAllBadge')}</Badge>}
            </ReadPrefixes>
          </Fact>
          {/* What the default scope above does *not* mean: a turn that names a page itself reaches
              the whole vault, and an external inbound turn is the one held back to the scope. */}
          <Fact label={t('proj.collab.readReach')}>{t('proj.collab.readReachValue')}</Fact>
          {/* The write grant: the grant's own prefix list, with this project's room tagged rather
              than printed as its id. Empty means read-only beyond the project's own room. */}
          <Fact label={t('know.wiki.writePrefixesLabel')}>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              {writePrefixes.length === 0 ? (
                <>
                  <Badge tone="plain">{t('know.wiki.grantReadOnly')}</Badge>
                  {vault.own_room_writable && <span>{t('proj.collab.ownRoom')}</span>}
                </>
              ) : writePrefixes.map((prefix) => (
                prefix.replace(/\/+$/, '') === `projects/${projectId}`
                  ? <Badge key={prefix} tone="plain" title={prefix}>{t('proj.collab.projectRoomTag')}</Badge>
                  : <Mono key={prefix} title={prefix}>{prefix}</Mono>
              ))}
            </div>
          </Fact>
          <Fact label={t('proj.collab.syncCommit')}>
            {vault.effective_commit
              ? <Copyable value={vault.effective_commit} />
              : <Badge tone="waiting">{t('know.wiki.unsynced')}</Badge>}
          </Fact>
        </Facts>
      </Details>
    </section>
  );
}

// A vault's effective readable paths. The project's own room is the one path the owner should not
// have to read as an id: it is tagged, with the raw path kept on hover.
function ReadPrefixes({ vault, projectId, children }: { vault: Vault; projectId: string; children?: ReactNode }) {
  const { t } = useI18n();
  const ownRoom = `projects/${projectId}`;
  const prefixes = vault.effective_path_prefixes;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {prefixes.length === 0 ? (
        <span>{vault.all_shared_paths ? t('proj.collab.allVisiblePaths') : t('proj.collab.noVisiblePaths')}</span>
      ) : prefixes.map((prefix) => (
        prefix.replace(/\/+$/, '') === ownRoom
          ? <Badge key={prefix} tone="plain" title={prefix}>{t('proj.collab.projectRoomTag')}</Badge>
          : <Mono key={prefix} title={prefix}>{prefix}</Mono>
      ))}
      {children}
    </div>
  );
}

// The one page read left open: its rendered text, resolved `[[wikilinks]]` that switch the drawer
// in place, and the facts that are too long for a card (the repository path, the machines).
function DrawerBody({ vault, page, machineName, onOpen }: {
  vault: Vault;
  page: ContextWikiPage;
  machineName: (id: string) => string;
  onOpen: (page: ContextWikiPage) => void;
}) {
  const { t } = useI18n();
  const commit = vault.effective_commit;
  // The very address and query key the knowledge base reads this page under: one page is read
  // once, whichever surface asked for it.
  const detail = useQuery({
    queryKey: [PAGE, 'wiki-page-detail', vault.id, page.page_id, commit],
    queryFn: () => api<WikiPageDetail>(
      `/api/wiki/vaults/${encodeURIComponent(vault.id)}/page?page_id=${encodeURIComponent(page.page_id)}${commit ? `&commit=${encodeURIComponent(commit)}` : ''}`,
    ),
  });
  // The pages this drawer may switch to: everything the payload already holds for this vault.
  const pages = useMemo(() => [...vault.resident, ...vault.on_demand_pages], [vault.resident, vault.on_demand_pages]);
  const openPage = useCallback((target: ContextWikiPage) => onOpen(target), [onOpen]);
  // The resolver is memoized on its identity: `Markdown` keeps its render context on this function.
  const resolveLink = useCallback<WikiLinkResolver>(({ target, label }) => {
    const hit = pages.find((candidate) => matchesWikiTarget(candidate, target));
    if (!hit) return { label, tone: 'missing', hint: t('proj.collab.linkMissing') };
    const text = label === target ? hit.title : label;
    if (hit.status === 'deprecated') {
      return { label: text, tone: 'deprecated', hint: t('proj.collab.linkDeprecated'), onOpen: () => openPage(hit) };
    }
    return { label: text, onOpen: () => openPage(hit) };
  }, [pages, openPage, t]);

  const body = detail.data ? stripDuplicateLeadingH1(detail.data.title, detail.data.body) : '';
  return (
    <SheetContent title={page.title} side="right" className="w-[min(680px,100%)]">
      <div className="grid min-w-0 gap-4">
        {detail.isPending ? <Note>{t('common.loading')}</Note> : null}
        {detail.error ? <Problem role="alert">{detail.error.message}</Problem> : null}
        {detail.data ? (
          <div className="grid min-w-0 gap-3">
            {detail.data.locked_sections.length > 0 && (
              <Callout tone="plain" title={t('know.wiki.lockedBadge', { count: detail.data.locked_sections.length })}>
                <ul className="grid gap-0.5">
                  {detail.data.locked_sections.map((section) => <li key={section}><Mono>{section}</Mono></li>)}
                </ul>
              </Callout>
            )}
            {body.trim() === ''
              ? <Note className="text-xs">{t('proj.collab.drawerEmpty')}</Note>
              : <Markdown text={body} className="wiki-prose" wikiLink={resolveLink} />}
          </div>
        ) : null}
        <Facts className="border-t border-border pt-3 text-xs">
          <Fact label={t('proj.collab.drawerSize')}><span className="tabular-nums">{formatBytes(page.bytes)}</span></Fact>
          <Fact label={t('proj.collab.drawerPath')}><Copyable value={page.path} /></Fact>
          {page.machines && page.machines.length > 0 ? (
            <Fact label={t('proj.collab.drawerMachines')}>
              <span>{page.machines.map(machineName).join(t('know.listSep'))}</span>
            </Fact>
          ) : null}
        </Facts>
        <Link to={wikiPagePath(vault.id, page.page_id, vault.effective_commit)} className={cn(manageLink, 'w-fit')}>
          {t('proj.collab.drawerOpen')}
        </Link>
      </div>
    </SheetContent>
  );
}

// A drawer, not a window: the list stays in sight behind it and the owner keeps reading.
function WikiPageDrawer({ open, machineName, onOpen, onClose }: {
  open: OpenPage | null;
  machineName: (id: string) => string;
  onOpen: (page: ContextWikiPage) => void;
  onClose: () => void;
}) {
  return (
    <Sheet open={open !== null} onOpenChange={(next) => { if (!next) onClose(); }}>
      {open && (
        <DrawerBody
          key={`${open.vault.id}:${open.page.page_id}`}
          vault={open.vault}
          page={open.page}
          machineName={machineName}
          onOpen={onOpen}
        />
      )}
    </Sheet>
  );
}

// A lead's preferred prefix, resolved by the service against the frozen tree. A prefix that names
// one readable page is a titled link; a directory keeps the raw string, with the raw prefix on
// hover so nothing is lost.
function LeadPrefixes({ leads }: { leads: Lead[] }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 gap-2">
      <h3 className="text-sm font-semibold">{t('proj.collab.leadPrefixes')}</h3>
      <ul className="grid min-w-0 gap-2 wide:grid-cols-2 xwide:grid-cols-3">
        {leads.map((lead) => (
          <li key={lead.id} className={cn(CARD, 'border-border bg-raised/40 text-xs')}>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="text-sm font-medium wrap-anywhere">{lead.name}</span>
              <span className="text-muted-foreground">{lead.state === 'dormant' ? t('proj.leads.stateDormant') : t('proj.leads.stateActive')}</span>
            </div>
            {lead.pages.length === 0 ? (
              lead.wiki_prefixes.length
                ? (
                  <ul className="grid gap-1">
                    {lead.wiki_prefixes.map((prefix) => <li key={prefix}><Mono title={prefix}>{prefix}</Mono></li>)}
                  </ul>
                )
                : <span className="text-muted-foreground">{t('proj.collab.noPreference')}</span>
            ) : (
              <ul className="grid gap-1">
                {lead.pages.map((page) => {
                  const href = citePath(page.cite);
                  return (
                    <li key={page.prefix} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                      {href && page.title
                        ? <Link to={href} title={page.path} className="font-medium text-link wrap-anywhere hover:underline">{page.title}</Link>
                        : <Mono title={page.prefix}>{page.prefix}</Mono>}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// The one read of a `SKILL.md` body: the host's own catalogue (`GET /api/skills`), found by slug.
// The collaboration payload never carries the text, and the body is only read when a row is opened.
function SkillPreview({ slug }: { slug: string }) {
  const { t } = useI18n();
  const { data, isPending, error } = useQuery(skillsQuery);
  if (isPending) return <Note className="text-xs">{t('common.loading')}</Note>;
  if (error) return <Problem role="alert">{error.message}</Problem>;
  const skill = data.skills.find((entry) => entry.slug === slug);
  if (!skill) return <Note className="text-xs">{t('proj.collab.skillMissing')}</Note>;
  return (
    <div className="grid gap-1.5">
      <Mono className="text-muted-foreground">{skill.rel_path}</Mono>
      <pre className={cn(PRE, 'max-h-80 overflow-y-auto')}>{skill.body}</pre>
    </div>
  );
}

function SkillRow({ skill, projectId, machineName }: { skill: Skill; projectId: string; machineName: (id: string) => string }) {
  const { t } = useI18n();
  const skipped = skill.native_sync.filter((entry) => entry.state === 'skipped');
  const title = (
    <div className="grid min-w-0 gap-1 py-0.5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-sm font-medium text-foreground wrap-anywhere">{skill.name}</span>
        <Mono className="text-muted-foreground">{skill.slug}</Mono>
        <Badge tone="plain">{skill.scope === 'project' ? t('proj.collab.roundDelivery') : t('proj.collab.nativeDelivery')}</Badge>
        <Badge tone="plain">{skill.source === 'managed' ? t('proj.collab.managedSource') : t('proj.collab.directorySource')}</Badge>
        <Badge tone={skill.enabled ? 'success' : 'ended'}>{skill.enabled ? t('common.enabled') : t('common.disabled')}</Badge>
      </div>
      {skill.description && <Note className="text-xs">{skill.description}</Note>}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{skill.scope === 'global' ? t('know.skills.scopeGlobal') : t('proj.collab.projectScope')}</span>
        <span>{t('proj.collab.skillBytes', { bytes: skill.bytes })}</span>
        <span>
          {skill.machine_ids === null
            ? t('proj.collab.authorizedMachines')
            : t('proj.collab.skillMachines', { hosts: skill.machine_ids.map(machineName).join(t('know.listSep')) })}
        </span>
      </div>
      {skill.scope === 'global' && skill.native_sync.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          {skill.native_sync.map((entry) => (
            <span key={entry.machine_id} className="inline-flex items-center gap-1">
              <Badge tone={nativeSyncTone(entry.state)} title={entry.reason ?? undefined}>{nativeSyncLabel(entry.state, t)}</Badge>
              <span className="text-muted-foreground">{entry.host}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
  return (
    <li className="px-3.5">
      <Details id={`project-skill-${projectId}-${skill.id}`} lazy className="py-1" title={title}>
        <div className="grid gap-2 border-t border-border pt-2 pb-2">
          <span className="text-xs text-muted-foreground">{t('proj.collab.skillPreview')}</span>
          {skipped.some((entry) => entry.reason) && (
            <ul className="grid gap-0.5">
              {skipped.filter((entry) => entry.reason).map((entry) => (
                <li key={entry.machine_id}>
                  <Note className="text-xs">{`${entry.host} · ${entry.reason ?? ''}`}</Note>
                </li>
              ))}
            </ul>
          )}
          <SkillPreview slug={skill.slug} />
        </div>
      </Details>
    </li>
  );
}

// What the machines' own executors load from their native skill directories. Tycho neither
// injects it into the brief nor into the snapshot, so the copy says so where they are listed.
function LocalSkills({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 gap-1.5">
      <h3 className="text-sm font-medium">{t('proj.collab.localSkills')}</h3>
      <Note className="text-xs">{t('proj.collab.localSkillsNote')}</Note>
      {access.local_skills.length ? (
        <Rows>
          {access.local_skills.map((machine) => {
            const title = (
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-medium text-foreground wrap-anywhere">{machine.host}</span>
                <Badge tone={machine.connected ? 'success' : 'ended'}>{machine.connected ? t('know.skills.machineOnline') : t('know.skills.machineOffline')}</Badge>
                <span>{t('proj.collab.skillCount', { count: machine.skills.length })}</span>
              </span>
            );
            if (machine.skills.length === 0) {
              return <div key={machine.machine_id} className="px-3.5 py-2 text-sm text-muted-foreground">{title}</div>;
            }
            return (
              <Details key={machine.machine_id} id={`project-local-skills-${projectId}-${machine.machine_id}`} className="px-3.5" lazy title={title}>
                <ul className="divide-y divide-border border-t border-border">
                  {machine.skills.map((skill) => (
                    <li key={skill.slug} className="grid gap-1 py-2 text-xs">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-medium wrap-anywhere">{skill.name}</span>
                        <Mono className="text-muted-foreground">{skill.slug}</Mono>
                        {skill.conflicts_managed && <Badge tone="waiting">{t('proj.collab.localConflict')}</Badge>}
                      </div>
                      {skill.description && <Note className="text-xs">{skill.description}</Note>}
                    </li>
                  ))}
                </ul>
              </Details>
            );
          })}
        </Rows>
      ) : <Note className="text-xs">{t('proj.collab.noLocalSkills')}</Note>}
    </div>
  );
}

function SkillsSection({ access, projectId, machineName }: { access: ProjectKnowledgeAccess; projectId: string; machineName: (id: string) => string }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const skills = needle
    ? access.skills.filter((skill) => `${skill.name} ${skill.slug} ${skill.description}`.toLowerCase().includes(needle))
    : access.skills;
  return (
    <section aria-label={t('proj.collab.skillsTitle')} className="grid min-w-0 gap-3">
      <SectionTitle count={access.skills.length} action={<Link to="/skills" className={manageLink}>{t('proj.collab.skillsManageLink')}</Link>}>
        {t('proj.collab.skillsTitle')}
      </SectionTitle>
      <Note className="text-xs">{t('proj.collab.skillsHint')}</Note>
      {access.skills.length ? (
        <div className="grid gap-2">
          <Input
            type="search"
            aria-label={t('proj.collab.skillSearch')}
            placeholder={t('proj.collab.skillSearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 max-w-xs text-xs"
          />
          {skills.length === 0 ? (
            <Note className="text-xs">{t('proj.collab.skillSearchEmpty')}</Note>
          ) : (
            <Rows>
              <ul className="divide-y divide-border">
                {skills.map((skill) => <SkillRow key={skill.id} skill={skill} projectId={projectId} machineName={machineName} />)}
              </ul>
            </Rows>
          )}
        </div>
      ) : (
        <div>
          <h3 className="text-sm font-medium">{t('proj.collab.directorySkills')}</h3>
          <Note className="mt-1 text-xs">{t('proj.collab.noDirectorySkills')}</Note>
        </div>
      )}
      <LocalSkills access={access} projectId={projectId} />
    </section>
  );
}

// What one role would actually be handed: the budget, the per-entry fitting decisions and the very
// text, straight from the service's own fitting functions.
function PreviewResult({ data, vaults, projectId }: { data: ContextPreview; vaults: Vault[]; projectId: string }) {
  const { t } = useI18n();
  const displayText = vaults.reduce((text, vault) => text.replaceAll('wiki:' + vault.id + '/', () => 'wiki:' + vault.name + '/'), data.text)
    .replaceAll('/projects/' + projectId + '/', () => '/' + t('proj.collab.ownRoom') + '/');
  const entries = data.diagnostics.flatMap((surface) => surface.entries);
  const percent = data.limit_bytes > 0 ? Math.min(100, Math.round((data.total.bytes / data.limit_bytes) * 100)) : 100;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span className="font-medium text-foreground">{limitLabel(data.limit_label, t)}</span>
          <span className="text-muted-foreground">{t('proj.collab.previewUsed', { used: data.total.bytes, limit: data.limit_bytes })}</span>
          <span className="text-muted-foreground">{t('proj.collab.previewTokens', { tokens: data.total.tokens })}</span>
        </div>
        <div
          role="progressbar"
          aria-label={t('proj.collab.previewBudget')}
          aria-valuenow={data.total.bytes}
          aria-valuemin={0}
          aria-valuemax={data.limit_bytes}
          className="h-1.5 w-full overflow-hidden rounded-full bg-hover"
        >
          <div className={cn('h-full rounded-full', data.total.over_limit ? 'bg-failed' : 'bg-primary')} style={{ width: `${percent}%` }} />
        </div>
      </div>
      {data.total.over_limit && <Callout tone="failed">{t('proj.collab.previewOverLimit')}</Callout>}
      {data.warning ? <Callout tone="waiting" title={t('proj.collab.previewWarning')}>{data.warning}</Callout> : null}
      {data.blocks.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {data.blocks.map((block) => (
            <span key={block.id} className="text-muted-foreground">
              <span className="text-foreground">{block.label}</span>
              {' · '}
              {t('proj.collab.previewBlockBytes', { bytes: block.bytes, tokens: block.tokens })}
            </span>
          ))}
        </div>
      )}
      <div className="grid gap-1.5">
        <h4 className="text-xs font-semibold">{t('proj.collab.previewDiagnostics')}</h4>
        {entries.length === 0 ? <Note className="text-xs">{t('proj.collab.previewDiagnosticsEmpty')}</Note> : (
          <div className="overflow-x-auto rounded-lg border border-border/80">
            <table className="w-full min-w-[640px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/70">
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnItem')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnKind')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnLoading')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnMode')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnBytes')}</th>
                  <th className="px-3 py-1.5 font-semibold text-muted-foreground">{t('proj.collab.previewColumnReason')}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={`${entry.kind}:${entry.id}`} className="border-b border-border/60 align-top last:border-0">
                    <td className="px-3 py-1.5">
                      <span className="font-medium text-foreground wrap-anywhere">{entry.title}</span>
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground">{entry.kind === 'page' ? t('proj.collab.previewKindPage') : t('proj.collab.previewKindSkill')}</td>
                    <td className="px-3 py-1.5 text-muted-foreground">{WIKI_LOADING_LABELS[entry.loading]}</td>
                    <td className="px-3 py-1.5">
                      <Badge tone={modeTone(entry.effective_mode)}>{modeLabel(entry.effective_mode, t)}</Badge>
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground tabular-nums">
                      {t('proj.collab.previewBytesPair', { raw: entry.raw_bytes, fitted: entry.fitted_bytes })}
                    </td>
                    <td className="px-3 py-1.5 text-muted-foreground wrap-anywhere">{entry.reason ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {data.native_sync.length > 0 && (
        <div className="grid gap-1.5">
          <h4 className="text-xs font-semibold">{t('proj.collab.previewNativeSync')}</h4>
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
            {data.native_sync.map((entry) => (
              <li key={entry.machine_id} className="inline-flex items-center gap-1.5">
                <span className="text-muted-foreground">{entry.host}</span>
                <Badge tone={nativeSyncTone(entry.state)} title={entry.reason ?? undefined}>{nativeSyncLabel(entry.state, t)}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="grid gap-1.5">
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-semibold">{t('proj.collab.previewText')}</h4>
          {data.text !== '' && <CopyButton value={data.text} label={t('proj.collab.previewCopy')} />}
        </div>
        {data.text === ''
          ? <Note className="text-xs">{t('proj.collab.previewTextEmpty')}</Note>
          : <pre className={cn(PRE, 'max-h-96 overflow-y-auto')}>{displayText}</pre>}
      </div>
    </div>
  );
}

function InjectionPreview({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  const roleId = 'context-preview-role';
  const leadSelectId = 'context-preview-lead';
  const machineSelectId = 'context-preview-machine';
  const [role, setRole] = useState<'router' | 'lead' | 'worker'>('router');
  const [leadId, setLeadId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [executor, setExecutor] = useState('');

  const leads = access.lead_wiki_prefixes;
  const effectiveLead = leadId || leads[0]?.id || '';
  const effectiveMachine = machineId || access.machines[0]?.id || '';
  const canPreview = role === 'router'
    || (role === 'lead' && effectiveLead !== '')
    || (role === 'worker' && effectiveMachine !== '');

  const preview = useQuery(projectContextPreviewQuery(projectId, {
    role,
    leadId: role === 'lead' ? effectiveLead : null,
    machineId: role === 'worker' ? effectiveMachine : null,
    ...(role === 'worker' && executor ? { executor } : {}),
  }));

  return (
    <section aria-label={t('proj.collab.previewTitle')} className="grid min-w-0 gap-3">
      <SectionTitle>{t('proj.collab.previewTitle')}</SectionTitle>
      <Note className="text-xs">{t('proj.collab.previewHint')}</Note>
      {/* The controls read as one row of fields on a wide window rather than a narrow column
          that leaves the right half of the page empty. */}
      <div className="grid gap-3 rounded-lg border border-border bg-raised/40 p-4 wide:grid-cols-2">
        <label className="grid content-start gap-1.5" htmlFor={roleId}>
          <span className="text-sm font-medium">{t('proj.collab.previewRole')}</span>
          <Select id={roleId} value={role} onChange={(event) => setRole(event.target.value as 'router' | 'lead' | 'worker')}>
            <Option value="router">{t('proj.collab.roleRouter')}</Option>
            <Option value="lead">{t('proj.collab.roleLead')}</Option>
            <Option value="worker">{t('proj.collab.roleWorker')}</Option>
          </Select>
        </label>
        {role === 'lead' && (
          leads.length ? (
            <label className="grid content-start gap-1.5" htmlFor={leadSelectId}>
              <span className="text-sm font-medium">{t('proj.collab.previewLead')}</span>
              <Select id={leadSelectId} value={effectiveLead} onChange={(event) => setLeadId(event.target.value)}>
                {leads.map((lead) => <Option key={lead.id} value={lead.id}>{lead.name}</Option>)}
              </Select>
            </label>
          ) : <Note className="text-xs">{t('proj.collab.previewNoLeads')}</Note>
        )}
        {role === 'worker' && (
          <>
            {access.machines.length ? (
              <label className="grid content-start gap-1.5" htmlFor={machineSelectId}>
                <span className="text-sm font-medium">{t('proj.collab.previewMachine')}</span>
                <Select id={machineSelectId} value={effectiveMachine} onChange={(event) => setMachineId(event.target.value)}>
                  {access.machines.map((machine) => <Option key={machine.id} value={machine.id}>{machine.host}</Option>)}
                </Select>
              </label>
            ) : <Note className="text-xs">{t('proj.collab.previewNoMachines')}</Note>}
            <label className="grid content-start gap-1.5">
              <span className="text-sm font-medium">{t('proj.collab.previewExecutor')}</span>
              <Select value={executor} onChange={(event) => setExecutor(event.target.value)}>
                <Option value="">{t('proj.collab.previewFallback')}</Option>
                <Option value="claude">Claude</Option>
                <Option value="codex">Codex</Option>
                <Option value="gemini">Gemini</Option>
                <Option value="dsh">DeepSeek Harness</Option>
              </Select>
            </label>
          </>
        )}
      </div>
      {!canPreview ? (
        <Note className="text-xs">{t('proj.collab.previewUnavailable')}</Note>
      ) : preview.isPending ? (
        <Note>{t('common.loading')}</Note>
      ) : preview.error ? (
        <Problem role="alert">{preview.error.message}</Problem>
      ) : preview.data ? (
        <PreviewResult data={preview.data} vaults={access.wiki_vaults} projectId={projectId} />
      ) : null}
    </section>
  );
}

export function ProjectKnowledge({ access, projectId }: { access: ProjectKnowledgeAccess; projectId: string }) {
  const { t } = useI18n();
  const machineNames = useMemo(() => new Map(access.machines.map((machine) => [machine.id, machine.host])), [access.machines]);
  const machineName = useCallback((id: string): string => machineNames.get(id) ?? t('proj.collab.unknownMachine'), [machineNames, t]);
  const [openPage, setOpenPage] = useState<OpenPage | null>(null);
  const openPreview = useCallback((vault: Vault, page: ContextWikiPage) => setOpenPage({ vault, page }), []);
  const openLinked = useCallback(
    (page: ContextWikiPage) => setOpenPage((current) => (current ? { vault: current.vault, page } : current)),
    [],
  );
  const closePreview = useCallback(() => setOpenPage(null), []);

  return (
    <>
      <section aria-label={t('proj.collab.wikiTitle')} className="grid min-w-0 gap-3">
        <SectionTitle action={<Link to="/wiki" className={manageLink}>{t('proj.collab.wikiManageLink')}</Link>}>
          {t('proj.collab.wikiTitle')}
        </SectionTitle>
        <Note className="text-xs">{t('proj.collab.wikiHint')}</Note>
        {access.wiki_vaults.length === 0 ? <Note>{t('proj.collab.wikiEmpty')}</Note> : (
          <>
            <SummaryBand access={access} projectId={projectId} />
            <div className="grid min-w-0 gap-6">
              {access.wiki_vaults.map((vault) => (
                <VaultBlock
                  key={vault.id}
                  vault={vault}
                  projectId={projectId}
                  leads={access.lead_wiki_prefixes}
                  onOpen={(page) => openPreview(vault, page)}
                />
              ))}
            </div>
            {access.lead_wiki_prefixes.length > 0 && <LeadPrefixes leads={access.lead_wiki_prefixes} />}
          </>
        )}
      </section>
      <SkillsSection access={access} projectId={projectId} machineName={machineName} />
      <InjectionPreview access={access} projectId={projectId} />
      <WikiPageDrawer open={openPage} machineName={machineName} onOpen={openLinked} onClose={closePreview} />
    </>
  );
}
