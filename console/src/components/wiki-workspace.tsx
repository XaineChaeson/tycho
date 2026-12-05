// Git-backed Domain LLM Wiki workspace (Knowledge › Domain Wiki tab):
// Redesigned under editorial docs-architect ergonomics:
// - Compact top bar with multi-vault switcher + Host global patrol status (no empty left rail)
// - Unified single-frame workspace with sub-views (Docs / Access & Grants / Proposals / Patrol & Repo)
// - Two/three-pane documentation reader: semantic layered folder tree with CJK-safe hierarchy +
//   single-H1 editorial Markdown canvas + sticky in-page H2/H3 TOC + clickable wiki links/backlinks
// - Two-level visibility (vault-wide default read-only + optional directory path prefix scoping)
// - Built-in Host-level zero-token periodic patrol status & on-demand trigger
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronRight,
  Clock,
  CloudUpload,
  Copy,
  FileText,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  WIKI_DEFAULT_ACCESS_LABELS,
  WIKI_FORK_CONFLICT_MARK,
  WIKI_LOADING_LABELS,
  WIKI_PAGE_STATUS_LABELS,
  WIKI_PROPOSAL_STATUS_LABELS,
  extractWikiHeadings,
  stripDuplicateLeadingH1,
  wikiCitation,
  wikiPathRoom,
  type WikiApprovalResult,
  type WikiDefaultAccess,
  type WikiLintIssue,
  type WikiLintReport,
  type WikiPage,
  type WikiPatrolReport,
  type WikiProposal,
} from '@shared/wiki.ts';
import { Empty, Callout, Field, Mono, Note, PRE, Problem, Rows, Time } from '@/components/bits';
import { Markdown, type WikiLinkResolver } from '@/components/markdown';
import { VaultPolicyPanel } from '@/components/wiki-policy-panel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox, Choice } from '@/components/ui/checkbox';
import { Confirm, Sheet, SheetContent } from '@/components/ui/dialog';
import { Input, Textarea } from '@/components/ui/input';
import { Option, Select } from '@/components/ui/select';
import { Segmented } from '@/components/ui/segmented';
import { api, del, messageOf, patch, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, WIKI, wikiQuery } from '@/lib/queries';
import type { WikiPageDetail, WikiSearchHit, WikiVaultSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { wikiPagePath } from '@/lib/wiki-path';

type WorkspaceTab = 'docs' | 'policy' | 'access' | 'proposals' | 'patrol';

// The proposals view in two segments: what still waits for a decision, and what was decided.
type ProposalSegment = 'pending' | 'history';

// How many decided proposals the history segment shows, newest first. Like the write panel's
// change stream: enough to see what has been moving, bounded so a vault with years of traffic
// does not become one endless page. The count on the segment says how many there are in all.
const PROPOSAL_HISTORY_LIMIT = 30;

const STATUS_TONE: Record<string, 'success' | 'waiting' | 'failed' | 'plain' | 'ended'> = {
  active: 'success',
  draft: 'plain',
  disputed: 'waiting',
  deprecated: 'ended',
  pending: 'waiting',
  applied: 'success',
  rejected: 'ended',
  stale: 'failed',
};

interface FolderGroup {
  key: string;
  label: string;
  order: number;
  pages: WikiPage[];
}

type Translate = ReturnType<typeof useI18n>['t'];

const PROJECT_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
const OWNER_LABELS = new Map([
  ['router', 'know.wiki.ownerLead'],
  ['owner', 'know.wiki.ownerHuman'],
  ['console', 'know.wiki.ownerHuman'],
  ['system', 'know.wiki.ownerSystem'],
  ['migration', 'know.wiki.ownerMigration'],
]);

function lintIssueText(issue: WikiLintIssue, t: Translate): string {
  switch (issue.code) {
    case 'missing_frontmatter':
      return issue.missing_fields?.length
        ? t('know.wiki.lintMissingFrontmatter', { fields: issue.missing_fields.join(t('know.listSep')) })
        : issue.message;
    case 'broken_link':
      return issue.target ? t('know.wiki.lintBrokenLink', { target: issue.target }) : issue.message;
    case 'disputed_page':
      return t('know.wiki.lintDisputedPage');
    case 'stale_page':
      return issue.target ? t('know.wiki.lintStalePage', { target: issue.target }) : issue.message;
    case 'deprecated_without_replacement':
      return t('know.wiki.lintDeprecatedWithoutReplacement');
    default:
      return issue.message;
  }
}

function wikiScopeLabel(scope: string, projectNames: ReadonlyMap<string, string>, t: Translate): string {
  return scope.split(',').map((value) => {
    const label = value.trim();
    if (/^(global|shared)$/i.test(label)) return t('know.wiki.scopeGlobal');
    const projectName = projectNames.get(label);
    if (projectName !== undefined) return projectName;
    if (PROJECT_ID.test(label)) return projectNames.get(label.toUpperCase()) ?? t('know.wiki.unavailableProject');
    return label;
  }).join(t('know.listSep'));
}

function pageSlugName(path: string): string {
  const name = path.split('/').pop() ?? path;
  return name.replace(/\.md$/i, '');
}

function parsePrefixText(raw: string): string[] {
  return raw
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function togglePrefixInText(raw: string, prefix: string): string {
  const current = parsePrefixText(raw);
  const exists = current.includes(prefix);
  const next = exists ? current.filter((p) => p !== prefix) : [...current, prefix];
  return next.join(', ');
}

function detectFolderPrefixes(pages: readonly WikiPage[]): string[] {
  const set = new Set<string>();
  for (const p of pages) {
    const segs = p.path.split('/');
    if (segs.length <= 1) continue;
    if (segs[0] === 'domains' && segs.length >= 3) {
      set.add(`domains/${segs[1]}/`);
    } else {
      set.add(`${segs[0]}/`);
    }
  }
  return [...set].sort();
}

function groupPagesByLayer(
  pages: readonly WikiPage[],
  projectNames: ReadonlyMap<string, string>,
  t: Translate,
): FolderGroup[] {
  const buckets = new Map<string, FolderGroup>();
  const ensure = (key: string, label: string, order: number): FolderGroup => {
    let group = buckets.get(key);
    if (!group) {
      group = { key, label, order, pages: [] };
      buckets.set(key, group);
    }
    return group;
  };

  for (const page of pages) {
    const segs = page.path.split('/');
    const room = wikiPathRoom(page.path);
    if (segs.length <= 1) {
      ensure('__root__', t('know.wiki.groupOverview'), 0).pages.push(page);
    } else if (segs[0] === 'env') {
      ensure('env/', t('know.wiki.groupEnv'), 10).pages.push(page);
    } else if (segs[0] === 'playbooks') {
      ensure('playbooks/', t('know.wiki.groupPlaybooks'), 20).pages.push(page);
    } else if (segs[0] === 'domains' && segs.length >= 3) {
      const dir = `domains/${segs[1]}/`;
      ensure(dir, t('know.wiki.groupDomain', { dir }), 30).pages.push(page);
    } else if (room !== null) {
      const name = projectNames.get(room) ?? t('know.wiki.unavailableProject');
      ensure(`projects/${room}/`, t('know.wiki.groupProject', { name }), 50).pages.push(page);
    } else {
      const dir = `${segs[0]}/`;
      ensure(dir, t('know.wiki.groupFolder', { dir }), 40).pages.push(page);
    }
  }

  const rootRank = (path: string): number => {
    const low = path.toLowerCase();
    if (low === 'index.md') return 0;
    if (low === 'readme.md') return 1;
    if (low === 'schema.md') return 2;
    return 10;
  };

  const ordered = [...buckets.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  for (const g of ordered) {
    g.pages.sort((a, b) => {
      if (g.key === '__root__') {
        const diff = rootRank(a.path) - rootRank(b.path);
        if (diff !== 0) return diff;
      }
      if (wikiPathRoom(g.key) !== null) return a.title.localeCompare(b.title) || a.path.localeCompare(b.path);
      return a.path.localeCompare(b.path);
    });
  }
  return ordered;
}

function WikiFolder({ group, selectedPageId, divided, children }: {
  group: FolderGroup;
  selectedPageId: string | null;
  divided: boolean;
  children: ReactNode;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  const isRoom = wikiPathRoom(group.key) !== null;
  const containsSelection = group.pages.some((page) => page.page_id === selectedPageId);
  useEffect(() => {
    if (isRoom && containsSelection && disclosure.current) disclosure.current.open = true;
  }, [isRoom, containsSelection]);

  return (
    <details ref={disclosure} open={!isRoom} className={cn(divided && 'mt-1.5 border-t border-border/70 pt-2')}>
      <summary className="flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1.5 text-[13px] font-semibold text-foreground select-none hover:bg-hover/60">
        <ChevronRight
          data-slot="details-chevron"
          className="size-3.5 flex-none text-muted-foreground transition-transform duration-150"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate" title={group.label}>{group.label}</span>
        <span className="text-[11px] font-normal text-faint tabular-nums">{group.pages.length}</span>
      </summary>
      <ul className="mt-1 ml-2.5 grid gap-0.5 border-l border-border/85 pl-2.5">
        {children}
      </ul>
    </details>
  );
}

function resolvePageLink(target: string, pages: readonly WikiPage[]): WikiPage | undefined {
  const norm = target.replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+/, '');
  return (
    pages.find((p) => p.page_id === norm)
    ?? pages.find((p) => p.path.replace(/\.md$/i, '') === norm)
    ?? pages.find((p) => pageSlugName(p.path) === norm)
  );
}

// Whether a page's whole text rides in every round it reaches. The badge that says so is a claim
// about a round right now, so only an active page ever carries it: a draft, a disputed or a
// deprecated page must not read as currently injected (its status badge says what it is).
function pageIsInjected(page: Pick<WikiPage, 'loading' | 'status'>): boolean {
  return page.loading === 'resident' && page.status === 'active';
}

// One row of the tree, shared by the folders and by the deprecated section, so the badge rule
// above lives in exactly one place. `dimmed` is the deprecated section's quieter ink.
function WikiPageRow({ page, active, todayIso, dimmed = false, note, onSelect }: {
  page: WikiPage;
  active: boolean;
  todayIso: string;
  dimmed?: boolean;
  note?: ReactNode;
  onSelect: (pageId: string) => void;
}) {
  const { t } = useI18n();
  const overdue = page.status !== 'deprecated' && Boolean(page.review_after && page.review_after < todayIso);
  return (
    <li>
      <button
        type="button"
        title={page.path}
        aria-current={active ? 'true' : undefined}
        onClick={() => onSelect(page.page_id)}
        className={cn(
          'group flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors',
          active
            ? '-ml-[11px] rounded-l-none border-l-2 border-primary bg-brand-soft/65 pl-[17px] text-brand-foreground'
            : 'text-muted-foreground hover:bg-hover/65 hover:text-foreground',
        )}
      >
        <span className={cn(
          'line-clamp-2 text-[13px] leading-snug',
          active ? 'font-medium text-foreground' : dimmed ? 'text-muted-foreground' : 'text-foreground/90',
        )}
        >
          {page.title}
        </span>
        <span className="flex flex-wrap items-center gap-1.5 empty:hidden">
          {page.status !== 'active' ? (
            <span className="flex-none rounded bg-muted px-1 text-[10px] text-muted-foreground">
              {WIKI_PAGE_STATUS_LABELS[page.status] ?? page.status}
            </span>
          ) : null}
          {pageIsInjected(page) ? (
            <span className="flex-none rounded bg-brand-soft px-1 text-[10px] text-brand-foreground">
              {WIKI_LOADING_LABELS.resident}
            </span>
          ) : null}
          {page.machines && page.machines.length > 0 ? (
            <span className="flex-none rounded bg-waiting-soft px-1 text-[10px] text-waiting-foreground">
              {t('know.wiki.machinesBadge', { count: page.machines.length })}
            </span>
          ) : null}
          {overdue ? (
            <span className="flex-none rounded bg-waiting-soft px-1 text-[10px] text-waiting-foreground">
              {t('know.wiki.overdueBadge')}
            </span>
          ) : null}
        </span>
        {note}
      </button>
    </li>
  );
}

// Deprecated pages are history, not part of the working tree: they gather at the bottom behind
// one disclosure, still openable, each saying what replaced it. It stays open by itself while
// the page being read is one of them, or the reader would be looking at a row the tree hides.
// "Open" is derived rather than toggled so a page opened from an address is always visible.
function DeprecatedPages({ pages, allPages, selectedPageId, todayIso, open, onToggle, onSelect }: {
  pages: readonly WikiPage[];
  allPages: readonly WikiPage[];
  selectedPageId: string | null;
  todayIso: string;
  open: boolean;
  onToggle: () => void;
  onSelect: (pageId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mt-1.5 border-t border-border/70 pt-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-[13px] font-semibold text-muted-foreground transition-colors select-none hover:bg-hover/60 hover:text-foreground"
      >
        <ChevronRight
          className={cn('size-3.5 flex-none transition-transform duration-150', open && 'rotate-90')}
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate text-left">{t('know.wiki.deprecatedSection', { count: pages.length })}</span>
      </button>
      {open ? (
        <ul className="mt-1 ml-2.5 grid gap-0.5 border-l border-border/85 pl-2.5">
          {pages.map((page) => {
            const replacement = page.superseded_by ? resolvePageLink(page.superseded_by, allPages) : undefined;
            return (
              <WikiPageRow
                key={page.page_id}
                page={page}
                active={page.page_id === selectedPageId}
                todayIso={todayIso}
                dimmed
                onSelect={onSelect}
                // The raw frontmatter value stays on the row as its title, so a replacement the
                // page list cannot resolve is still readable exactly as it was written.
                note={page.superseded_by ? (
                  <span className="text-[11px] text-muted-foreground" title={page.superseded_by}>
                    {t('know.wiki.deprecatedReplacedBy', { title: replacement ? replacement.title : page.superseded_by })}
                  </span>
                ) : null}
              />
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function RegisterVaultSheet({ onCreated, onClose }: { onCreated: (vaultId: string) => void; onClose: () => void }) {
  const { t } = useI18n();
  const nameId = useId();
  const remoteId = useId();
  const pathId = useId();
  const branchId = useId();
  const descId = useId();
  const prefixId = useId();
  const [sourceMode, setSourceMode] = useState<'remote' | 'local'>('remote');
  const [name, setName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [autoPush, setAutoPush] = useState(true);
  const [branch, setBranch] = useState('main');
  const [defaultAccess, setDefaultAccess] = useState<WikiDefaultAccess>('granted_only');
  const [defaultPrefixes, setDefaultPrefixes] = useState('');
  const [description, setDescription] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameInvalid = submitted && name.trim() === '';
  const remoteInvalid = submitted && sourceMode === 'remote' && remoteUrl.trim() === '';
  const pathInvalid = submitted && sourceMode === 'local' && repoPath.trim() === '';

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    const missingRemote = sourceMode === 'remote' && !remoteUrl.trim();
    const missingPath = sourceMode === 'local' && !repoPath.trim();
    if (!name.trim() || missingRemote || missingPath) {
      setError(t('know.bits.missingFields', {
        fields: [
          ...(!name.trim() ? [t('know.wiki.fieldName')] : []),
          ...(missingRemote ? [t('know.wiki.fieldRemoteUrl')] : []),
          ...(missingPath ? [t('know.wiki.fieldRepoPath')] : []),
        ].join(t('know.listSep')),
      }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const answer = await post<{ vault: { id: string } }>('/api/wiki/vaults', {
        name: name.trim(),
        ...(sourceMode === 'remote'
          ? { remote_url: remoteUrl.trim(), auto_push: autoPush }
          : { repo_path: repoPath.trim() }),
        branch: branch.trim() || 'main',
        default_access: defaultAccess,
        ...(defaultAccess === 'all_projects' ? { default_path_prefixes: parsePrefixText(defaultPrefixes) } : {}),
        description: description.trim(),
      });
      onCreated(answer.vault.id);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <SheetContent
        title={t('know.wiki.createTitle')}
        description={t('know.wiki.createLead')}
        footer={(
          <>
            <Button type="submit" form="wiki-register-form" variant="primary" disabled={busy}>
              {busy ? t('know.wiki.creating') : t('know.wiki.createSubmit')}
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
          </>
        )}
      >
        <form id="wiki-register-form" noValidate onSubmit={(e) => void handleSubmit(e)} className="grid grid-cols-1 gap-4">
          <div role="tablist" aria-label={t('know.wiki.createTitle')} className="inline-flex rounded-lg border border-border bg-muted p-0.5 text-xs">
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'remote'}
              onClick={() => { setSourceMode('remote'); setError(null); }}
              className={cn(
                'flex-1 rounded-md px-3 py-1.5 font-medium transition-colors',
                sourceMode === 'remote' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t('know.wiki.sourceModeGithub')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'local'}
              onClick={() => { setSourceMode('local'); setError(null); }}
              className={cn(
                'flex-1 rounded-md px-3 py-1.5 font-medium transition-colors',
                sourceMode === 'local' ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {t('know.wiki.sourceModeLocal')}
            </button>
          </div>

          <Field label={t('know.wiki.fieldName')} htmlFor={nameId}>
            <Input
              id={nameId}
              required
              aria-invalid={nameInvalid ? 'true' : 'false'}
              placeholder={t('know.wiki.fieldNamePlaceholder')}
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          {sourceMode === 'remote' ? (
            <>
              <Field label={t('know.wiki.fieldRemoteUrl')} htmlFor={remoteId} hint={t('know.wiki.fieldRemoteHint')}>
                <Input
                  id={remoteId}
                  required
                  aria-invalid={remoteInvalid ? 'true' : 'false'}
                  placeholder={t('know.wiki.fieldRemoteUrlPlaceholder')}
                  value={remoteUrl}
                  disabled={busy}
                  onChange={(e) => setRemoteUrl(e.target.value)}
                />
              </Field>
              <Choice>
                <Checkbox checked={autoPush} disabled={busy} onChange={(e) => setAutoPush(e.target.checked)} />
                {t('know.wiki.fieldAutoPush')}
              </Choice>
            </>
          ) : (
            <Field label={t('know.wiki.fieldRepoPath')} htmlFor={pathId}>
              <Input
                id={pathId}
                required
                aria-invalid={pathInvalid ? 'true' : 'false'}
                placeholder={t('know.wiki.fieldRepoPathPlaceholder')}
                value={repoPath}
                disabled={busy}
                onChange={(e) => setRepoPath(e.target.value)}
              />
            </Field>
          )}

          <Field label={t('know.wiki.fieldBranch')} htmlFor={branchId}>
            <Input
              id={branchId}
              value={branch}
              disabled={busy}
              onChange={(e) => setBranch(e.target.value)}
            />
          </Field>

          <fieldset className="grid gap-2 rounded-lg border border-border bg-raised/40 p-3">
            <legend className="px-1 text-xs font-medium text-foreground">{t('know.wiki.accessPolicyTitle')}</legend>
            <div className="flex flex-wrap gap-3 text-xs">
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="create-wiki-default-access"
                  checked={defaultAccess === 'granted_only'}
                  disabled={busy}
                  onChange={() => setDefaultAccess('granted_only')}
                />
                <span>{t('know.wiki.accessModeGrantedOnly')}</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="create-wiki-default-access"
                  checked={defaultAccess === 'all_projects'}
                  disabled={busy}
                  onChange={() => setDefaultAccess('all_projects')}
                />
                <span>{t('know.wiki.accessModeAllProjects')}</span>
              </label>
            </div>
            {defaultAccess === 'all_projects' ? (
              <Field label={t('know.wiki.accessDefaultPrefixesLabel')} htmlFor={prefixId} hint={t('know.wiki.accessDefaultPrefixesHint')}>
                <Input
                  id={prefixId}
                  placeholder={t('know.wiki.accessDefaultPrefixesPlaceholder')}
                  value={defaultPrefixes}
                  disabled={busy}
                  onChange={(e) => setDefaultPrefixes(e.target.value)}
                />
              </Field>
            ) : null}
          </fieldset>

          <Field label={t('know.wiki.fieldDesc')} htmlFor={descId}>
            <Textarea
              id={descId}
              rows={3}
              placeholder={t('know.wiki.fieldDescPlaceholder')}
              value={description}
              disabled={busy}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          {error ? <Problem role="alert">{error}</Problem> : null}
        </form>
      </SheetContent>
    </Sheet>
  );
}

function VaultAccessPanel({
  vault,
  projects,
  detectedPrefixes,
  onChanged,
  onNotice,
}: {
  vault: WikiVaultSummary;
  projects: readonly { id: string; name: string }[];
  detectedPrefixes: readonly string[];
  onChanged: () => void;
  onNotice: (msg: string) => void;
}) {
  const { t } = useI18n();
  const defaultPrefixId = useId();
  const projectSelectId = useId();
  const grantPrefixId = useId();
  const commitInputId = useId();

  const [defaultAccess, setDefaultAccess] = useState<WikiDefaultAccess>(vault.default_access ?? 'granted_only');
  const [defaultPrefixes, setDefaultPrefixes] = useState((vault.default_path_prefixes ?? []).join(', '));
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const [projectId, setProjectId] = useState('');
  const [grantPrefixes, setGrantPrefixes] = useState('');
  const [pinnedCommit, setPinnedCommit] = useState('');
  const [canPropose, setCanPropose] = useState(false);
  const [readAllRooms, setReadAllRooms] = useState(false);
  const [grantScope, setGrantScope] = useState<'directory' | 'all_shared'>('directory');
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);

  useEffect(() => {
    setDefaultAccess(vault.default_access ?? 'granted_only');
    setDefaultPrefixes((vault.default_path_prefixes ?? []).join(', '));
    setPolicyError(null);
  }, [vault.id, vault.default_access, vault.default_path_prefixes]);

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? id;

  async function savePolicy(event: FormEvent): Promise<void> {
    event.preventDefault();
    setPolicyBusy(true);
    setPolicyError(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, {
        default_access: defaultAccess,
        default_path_prefixes: defaultAccess === 'all_projects' ? parsePrefixText(defaultPrefixes) : [],
      });
      onNotice(t('know.wiki.accessSavedNotice'));
      onChanged();
    } catch (err) {
      setPolicyError(messageOf(err));
    } finally {
      setPolicyBusy(false);
    }
  }

  async function saveGrant(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!projectId) {
      setGrantError(t('know.wiki.grantProjectPlaceholder'));
      return;
    }
    // An empty prefix list is only ever the explicit "whole shared vault" choice: typing nothing
    // must not silently widen a directory grant to every shared directory.
    const prefixes = parsePrefixText(grantPrefixes);
    if (grantScope === 'directory' && prefixes.length === 0) {
      setGrantError(t('know.wiki.grantScopeEmptyError'));
      return;
    }
    setGrantBusy(true);
    setGrantError(null);
    try {
      await post(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/grants`, {
        project_id: projectId,
        pinned_commit: pinnedCommit.trim() ? pinnedCommit.trim() : null,
        can_propose: canPropose,
        read_all_rooms: readAllRooms,
        path_prefixes: grantScope === 'all_shared' ? [] : prefixes,
      });
      setProjectId('');
      setGrantPrefixes('');
      setPinnedCommit('');
      setCanPropose(false);
      setReadAllRooms(false);
      setGrantScope('directory');
      onChanged();
    } catch (err) {
      setGrantError(messageOf(err));
    } finally {
      setGrantBusy(false);
    }
  }

  async function revoke(pid: string): Promise<void> {
    setGrantBusy(true);
    setGrantError(null);
    try {
      await del(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/grants/${encodeURIComponent(pid)}`);
      onChanged();
    } catch (err) {
      setGrantError(messageOf(err));
    } finally {
      setGrantBusy(false);
    }
  }

  return (
    <div className="grid max-w-4xl gap-8 p-5 sm:p-6">
      <section aria-label={t('know.wiki.accessPolicyTitle')} className="grid gap-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.accessPolicyTitle')}</h3>
          <Note className="mt-0.5 text-xs">{t('know.wiki.accessPolicyDesc')}</Note>
        </div>

        <form onSubmit={(e) => void savePolicy(e)} className="grid gap-3.5 rounded-lg border border-border bg-raised/35 p-4">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label
              className={cn(
                'flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-xs transition-colors',
                defaultAccess === 'granted_only'
                  ? 'border-brand-border bg-brand-soft/45'
                  : 'border-border bg-background hover:bg-hover/50',
              )}
            >
              <input
                type="radio"
                name="vault-default-access"
                className="mt-0.5"
                checked={defaultAccess === 'granted_only'}
                disabled={policyBusy}
                onChange={() => setDefaultAccess('granted_only')}
              />
              <span className="grid gap-0.5">
                <span className="font-semibold text-foreground">{t('know.wiki.accessModeGrantedOnly')}</span>
                <span className="text-muted-foreground">{t('know.wiki.grantsHint')}</span>
              </span>
            </label>
            <label
              className={cn(
                'flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-xs transition-colors',
                defaultAccess === 'all_projects'
                  ? 'border-brand-border bg-brand-soft/45'
                  : 'border-border bg-background hover:bg-hover/50',
              )}
            >
              <input
                type="radio"
                name="vault-default-access"
                className="mt-0.5"
                checked={defaultAccess === 'all_projects'}
                disabled={policyBusy}
                onChange={() => setDefaultAccess('all_projects')}
              />
              <span className="grid gap-0.5">
                <span className="font-semibold text-foreground">{t('know.wiki.accessModeAllProjects')}</span>
                <span className="text-muted-foreground">{t('know.wiki.accessDefaultPrefixesHint')}</span>
              </span>
            </label>
          </div>

          {defaultAccess === 'all_projects' ? (
            <div className="grid gap-2">
              <Field label={t('know.wiki.accessDefaultPrefixesLabel')} htmlFor={defaultPrefixId}>
                <Input
                  id={defaultPrefixId}
                  placeholder={t('know.wiki.accessDefaultPrefixesPlaceholder')}
                  value={defaultPrefixes}
                  disabled={policyBusy}
                  onChange={(e) => setDefaultPrefixes(e.target.value)}
                />
              </Field>
              {detectedPrefixes.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {detectedPrefixes.map((prefix) => {
                    const selected = parsePrefixText(defaultPrefixes).includes(prefix);
                    return (
                      <button
                        key={prefix}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setDefaultPrefixes((prev) => togglePrefixInText(prev, prefix))}
                        className={cn(
                          'rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors',
                          selected
                            ? 'border-brand-border bg-brand-soft text-brand-foreground'
                            : 'border-border bg-background text-muted-foreground hover:bg-hover/60 hover:text-foreground',
                        )}
                      >
                        {prefix}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-center justify-end">
            <Button type="submit" size="sm" variant="primary" disabled={policyBusy}>
              {t('know.wiki.accessSaveBtn')}
            </Button>
          </div>
          {policyError ? <Problem role="alert" className="text-xs">{policyError}</Problem> : null}
        </form>
      </section>

      <section aria-label={t('know.wiki.grantsTitle')} className="grid gap-3.5">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.grantsTitle')}</h3>
          <Note className="mt-0.5 text-xs">{t('know.wiki.grantPrefixesHint')}</Note>
        </div>

        {vault.grants.length > 0 ? (
          <Rows>
            <ul className="divide-y divide-border">
              {vault.grants.map((grant) => (
                <li key={grant.project_id} className="flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-xs">
                  <span className="font-semibold text-foreground">{projectName(grant.project_id)}</span>
                  <Badge tone={grant.can_propose ? 'waiting' : 'plain'}>
                    {grant.can_propose ? t('know.wiki.grantCanProposeBadge') : t('know.wiki.grantReadOnly')}
                  </Badge>
                  {grant.path_prefixes && grant.path_prefixes.length > 0 ? (
                    grant.path_prefixes.map((prefix) => (
                      <Mono key={prefix} className="text-[11px]">{prefix}</Mono>
                    ))
                  ) : (
                    <>
                      <Badge tone="failed">{t('know.wiki.grantWideBadge')}</Badge>
                      <span className="text-muted-foreground">{t('know.wiki.grantWideHint')}</span>
                    </>
                  )}
                  {grant.read_all_rooms ? <Badge tone="waiting">{t('know.wiki.grantReadAllRoomsBadge')}</Badge> : null}
                  {grant.pinned_commit ? (
                    <Mono className="text-[11px]">{`@${grant.pinned_commit.slice(0, 8)}`}</Mono>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="ml-auto h-7 text-xs"
                    disabled={grantBusy}
                    onClick={() => void revoke(grant.project_id)}
                  >
                    {t('know.wiki.grantRevoke')}
                  </Button>
                </li>
              ))}
            </ul>
          </Rows>
        ) : (
          <Note className="text-xs">{t('know.wiki.noGrants')}</Note>
        )}

        {projects.length > 0 ? (
          <form onSubmit={(e) => void saveGrant(e)} className="grid gap-3 rounded-lg border border-border bg-raised/35 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('know.wiki.grantProjectLabel')} htmlFor={projectSelectId}>
                <Select
                  id={projectSelectId}
                  wrapperClassName="flex"
                  value={projectId}
                  disabled={grantBusy}
                  onChange={(e) => {
                    const nextPid = e.target.value;
                    setProjectId(nextPid);
                    const existing = vault.grants.find((g) => g.project_id === nextPid);
                    if (existing) {
                      const existingPrefixes = existing.path_prefixes ?? [];
                      setGrantPrefixes(existingPrefixes.join(', '));
                      setPinnedCommit(existing.pinned_commit ?? '');
                      setCanPropose(existing.can_propose);
                      setReadAllRooms(Boolean(existing.read_all_rooms));
                      setGrantScope(existingPrefixes.length === 0 ? 'all_shared' : 'directory');
                    } else {
                      setGrantPrefixes('');
                      setPinnedCommit('');
                      setCanPropose(false);
                      setReadAllRooms(false);
                      setGrantScope('directory');
                    }
                  }}
                >
                  <Option value="">{t('know.wiki.grantProjectPlaceholder')}</Option>
                  {projects.map((p) => <Option key={p.id} value={p.id}>{p.name}</Option>)}
                </Select>
              </Field>
              <Field label={t('know.wiki.grantCommitLabel')} htmlFor={commitInputId}>
                <Input
                  id={commitInputId}
                  placeholder={t('know.wiki.grantCommitPlaceholder')}
                  value={pinnedCommit}
                  disabled={grantBusy}
                  onChange={(e) => setPinnedCommit(e.target.value)}
                />
              </Field>
            </div>
            <div className="grid gap-2">
              <Segmented
                label={t('know.wiki.grantScopeMode')}
                value={grantScope}
                disabled={grantBusy}
                options={[
                  { value: 'directory' as const, label: t('know.wiki.grantScopeByDir'), title: t('know.wiki.grantScopeByDirHint') },
                  { value: 'all_shared' as const, label: t('know.wiki.grantScopeWholeVault'), title: t('know.wiki.grantScopeWholeVaultHint') },
                ]}
                onChange={setGrantScope}
              />
              {grantScope === 'directory' ? (
                <>
                  <Field label={t('know.wiki.grantPrefixesLabel')} htmlFor={grantPrefixId} hint={t('know.wiki.grantScopeByDirHint')}>
                    <Input
                      id={grantPrefixId}
                      placeholder={t('know.wiki.grantPrefixesPlaceholder')}
                      value={grantPrefixes}
                      disabled={grantBusy}
                      onChange={(e) => setGrantPrefixes(e.target.value)}
                    />
                  </Field>
                  {detectedPrefixes.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      {detectedPrefixes.map((prefix) => {
                        const selected = parsePrefixText(grantPrefixes).includes(prefix);
                        return (
                          <button
                            key={prefix}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => setGrantPrefixes((prev) => togglePrefixInText(prev, prefix))}
                            className={cn(
                              'rounded-md border px-2 py-0.5 font-mono text-[11px] transition-colors',
                              selected
                                ? 'border-brand-border bg-brand-soft text-brand-foreground'
                                : 'border-border bg-background text-muted-foreground hover:bg-hover/60 hover:text-foreground',
                            )}
                          >
                            {prefix}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </>
              ) : (
                <Callout tone="waiting">{t('know.wiki.grantScopeWholeVaultHint')}</Callout>
              )}
            </div>
            <div className="grid gap-1 pt-1">
              <Choice>
                <Checkbox checked={canPropose} disabled={grantBusy} onChange={(e) => setCanPropose(e.target.checked)} />
                {t('know.wiki.grantCanPropose')}
              </Choice>
              <Choice className="items-start">
                <Checkbox checked={readAllRooms} disabled={grantBusy} onChange={(e) => setReadAllRooms(e.target.checked)} />
                <span className="grid gap-0.5">
                  <span>{t('know.wiki.grantReadAllRooms')}</span>
                  <span className="text-xs text-muted-foreground">{t('know.wiki.grantReadAllRoomsHint')}</span>
                </span>
              </Choice>
            </div>
            <div className="flex items-center justify-end">
              <Button type="submit" size="sm" variant="primary" disabled={grantBusy}>
                {t('know.wiki.grantSubmit')}
              </Button>
            </div>
            {grantError ? <Problem role="alert" className="text-xs">{grantError}</Problem> : null}
          </form>
        ) : null}
      </section>
    </div>
  );
}

function WikiProposalRow({
  proposal,
  onDecided,
}: {
  proposal: WikiProposal;
  onDecided: (notice: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  // The rejection reason is asked for after the owner says they are rejecting, so a pending card
  // stays a card and not a form. Nothing is sent until 确认驳回.
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shortPath = proposal.path.split('/').pop() ?? proposal.path;

  async function decide(action: 'approve' | 'reject'): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const answer = await post<{ proposal: WikiProposal; pushed?: boolean; push_error?: string }>(
        `/api/wiki/proposals/${encodeURIComponent(proposal.id)}/decide`,
        {
          action,
          ...(action === 'reject' && reason.trim() ? { reason: reason.trim() } : {}),
        },
      );
      const shortCommit = (answer.proposal.applied_commit ?? '').slice(0, 8);
      setRejecting(false);
      onDecided(
        action === 'approve'
          ? (answer.pushed
              ? t('know.wiki.proposalApprovedPushedNotice', { commit: shortCommit })
              : answer.push_error
                ? t('know.wiki.proposalApprovedPushWarnNotice', { commit: shortCommit, error: answer.push_error })
                : t('know.wiki.proposalApprovedNotice', { commit: shortCommit }))
          : t('know.wiki.proposalRejectedNotice'),
      );
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="grid gap-2 px-4 py-3.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={STATUS_TONE[proposal.status] ?? 'plain'}>
          {WIKI_PROPOSAL_STATUS_LABELS[proposal.status] ?? proposal.status}
        </Badge>
        <span className="text-sm font-semibold text-foreground wrap-anywhere">{proposal.title}</span>
        {/* The last path segment names the file; the whole vault/path stays on hover. */}
        <Mono className="text-[11px] text-muted-foreground" title={proposal.path}>{shortPath}</Mono>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="ml-auto h-7 text-xs"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? t('common.collapse') : t('common.expand')}
        </Button>
        {proposal.status === 'pending' ? (
          <>
            <Button type="button" size="sm" variant="primary" className="h-7 text-xs" disabled={busy} onClick={() => void decide('approve')}>
              <Check className="size-3.5" aria-hidden="true" />
              {t('know.wiki.proposalApprove')}
            </Button>
            {rejecting ? null : (
              <Button type="button" size="sm" variant="danger" className="h-7 text-xs" disabled={busy} onClick={() => setRejecting(true)}>
                {t('know.wiki.proposalReject')}
              </Button>
            )}
          </>
        ) : null}
      </div>
      {/* One muted line carries the provenance; the body and the rationale wait behind 展开. */}
      <p className="text-muted-foreground">
        {`${proposal.proposed_by} · `}
        {t('know.wiki.proposalBase', { commit: proposal.base_commit.slice(0, 8), version: proposal.base_mutation_version })}
        {proposal.applied_commit ? ` · ${t('know.wiki.proposalApplied', { commit: proposal.applied_commit.slice(0, 8) })}` : ''}
        {' · '}
        <Time at={proposal.created_at} />
      </p>
      {proposal.status_reason ? (
        <p className="text-waiting-foreground wrap-anywhere">{proposal.status_reason}</p>
      ) : null}
      {rejecting ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Input
            aria-label={t('know.wiki.proposalRejectReasonPlaceholder')}
            placeholder={t('know.wiki.proposalRejectReasonPlaceholder')}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            className="h-8 max-w-xs text-xs"
          />
          <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => void decide('reject')}>
            {t('know.wiki.proposalRejectConfirm')}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setRejecting(false); setReason(''); }}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : null}
      {expanded ? (
        <div className="grid gap-1.5">
          <p className="font-mono text-[11px] text-muted-foreground wrap-anywhere">{proposal.path}</p>
          {proposal.rationale ? (
            <p className="text-foreground wrap-anywhere">{`${t('know.wiki.proposalRationale')}: ${proposal.rationale}`}</p>
          ) : null}
          <pre className={cn(PRE, 'max-h-72 overflow-y-auto text-xs')}>{proposal.new_content}</pre>
        </div>
      ) : null}
      {error ? <Problem role="alert">{error}</Problem> : null}
    </li>
  );
}

// Binding a remote to a vault that already has local history, and what to do when the two
// histories have diverged: the service refuses a fast-forward it cannot make, so the owner is
// told the two ways out instead of being left with a red line and no next step.
function RemoteBinding({
  vault,
  onChanged,
  onNotice,
}: {
  vault: WikiVaultSummary;
  onChanged: () => void;
  onNotice: (message: string) => void;
}) {
  const { t } = useI18n();
  const inputId = useId();
  const [remoteUrl, setRemoteUrl] = useState(vault.remote_url ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setRemoteUrl(vault.remote_url ?? '');
    setError(null);
  }, [vault.id, vault.remote_url]);

  const diverged = (vault.sync_error ?? '').includes(WIKI_FORK_CONFLICT_MARK);

  async function bind(event: FormEvent): Promise<void> {
    event.preventDefault();
    const url = remoteUrl.trim();
    if (!url) return;
    setBusy(true);
    setError(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, { remote_url: url });
      onNotice(t('know.wiki.remoteBoundNotice'));
      onChanged();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label={t('know.wiki.remoteTitle')} className="grid gap-3">
      <div>
        <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.remoteTitle')}</h3>
        <Note className="mt-0.5 text-xs">{t('know.wiki.remoteDesc')}</Note>
      </div>

      <form onSubmit={(e) => void bind(e)} className="grid gap-2.5 rounded-lg border border-border bg-raised/35 p-4">
        <Field label={t('know.wiki.remoteField')} htmlFor={inputId} hint={t('know.wiki.remoteFieldHint')}>
          <Input
            id={inputId}
            placeholder={t('know.wiki.remotePlaceholder')}
            value={remoteUrl}
            disabled={busy}
            onChange={(event) => { setRemoteUrl(event.target.value); setError(null); }}
          />
        </Field>
        <div className="flex items-center justify-end">
          <Button type="submit" size="sm" variant="primary" disabled={busy || remoteUrl.trim() === '' || remoteUrl.trim() === (vault.remote_url ?? '')}>
            {busy ? t('know.wiki.remoteBinding') : vault.remote_url ? t('know.wiki.remoteRebindBtn') : t('know.wiki.remoteBindBtn')}
          </Button>
        </div>
        {error ? <Problem role="alert" className="text-xs">{error}</Problem> : null}
      </form>

      <div className="grid gap-2 rounded-lg border border-border bg-background p-4 text-xs">
        <p className="font-medium text-foreground">{t('know.wiki.upgradeTitle')}</p>
        <p className="text-muted-foreground">{t('know.wiki.upgradeDesc')}</p>
        {diverged ? (
          <div role="status" className="grid gap-1.5 rounded-lg border border-waiting-border bg-waiting-soft/50 px-3 py-2.5 text-waiting-foreground">
            <p className="font-semibold">{t('know.wiki.forkConflictTitle')}</p>
            <p>{t('know.wiki.forkConflictBody')}</p>
            <ul className="ml-4 list-disc">
              <li>{t('know.wiki.forkConflictStepMerge')}</li>
              <li>{t('know.wiki.forkConflictStepRebind')}</li>
            </ul>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function WikiWorkspace({ vaultId = null, pageId = null, commit = null }: { vaultId?: string | null; pageId?: string | null; commit?: string | null } = {}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const headingPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const { data, isPending, error } = useQuery(wikiQuery);
  const [selectedVaultId, setSelectedVaultId] = useState<string | null>(null);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<WorkspaceTab>('docs');
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<WikiVaultSummary | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [togglingPush, setTogglingPush] = useState(false);
  const [linting, setLinting] = useState(false);
  const [patrolling, setPatrolling] = useState(false);
  const [latestLint, setLintReport] = useState<WikiLintReport | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [searchHits, setSearchHits] = useState<WikiSearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [copiedCite, setCopiedCite] = useState(false);
  // A view filter, not a fact about the vault: deprecated pages fold back into their folders —
  // and every count with them — only while 含已废弃 is on.
  const [includeDeprecated, setIncludeDeprecated] = useState(false);
  const [deprecatedOpen, setDeprecatedOpen] = useState(false);
  const [proposalView, setProposalView] = useState<ProposalSegment>('pending');
  const [batchApproving, setBatchApproving] = useState(false);
  const [batchFailures, setBatchFailures] = useState<WikiApprovalResult[]>([]);

  const vaults = data?.vaults ?? [];
  const projects = data?.projects ?? [];
  const proposals = data?.proposals ?? [];
  const patrolConfig = data?.patrol;

  useEffect(() => {
    if (vaults.length === 0) {
      setSelectedVaultId(null);
      return;
    }
    if (!selectedVaultId || !vaults.some((v) => v.id === selectedVaultId)) {
      setSelectedVaultId(vaults[0]!.id);
    }
  }, [vaults, selectedVaultId]);

  // The address may name the vault and the page a message's reference points at. Each is
  // applied once, so opening the link — or refreshing on it — lands on that page, while the
  // owner browses on from there without the address pulling the reader back.
  const askedVault = useRef<string | null>(null);
  const askedPage = useRef<string | null>(null);
  useEffect(() => {
    if (vaultId === null || askedVault.current === vaultId) return;
    if (!vaults.some((v) => v.id === vaultId)) return;
    askedVault.current = vaultId;
    setSelectedVaultId(vaultId);
  }, [vaultId, vaults]);

  // The vault the address names stands in until the selection catches up, so the deep link
  // reads the page it names straight away rather than the first vault's.
  const activeVault = vaults.find((v) => v.id === selectedVaultId)
    ?? vaults.find((v) => v.id === vaultId)
    ?? vaults[0]
    ?? null;

  const lintReport = latestLint?.vault_id === activeVault?.id ? latestLint : null;
  const pagesQuery = useQuery({
    queryKey: [PAGE, 'wiki-pages', activeVault?.id],
    enabled: activeVault !== null,
    queryFn: () => api<{ pages: WikiPage[] }>(`/api/wiki/vaults/${encodeURIComponent(activeVault!.id)}/pages`),
  });
  const pages = pagesQuery.data?.pages ?? [];
  const projectNames = useMemo(() => new Map(data?.projects.map(({ id, name }) => [id, name])), [data?.projects]);
  const activePages = useMemo(() => pages.filter((page) => page.status !== 'deprecated'), [pages]);
  const deprecatedPages = useMemo(() => pages.filter((page) => page.status === 'deprecated'), [pages]);
  // The rule for every count in the reader: a number always describes the rows the tree is
  // showing, so 含已废弃 moves the deprecated pages into their folders and the counts with them.
  // With it off the folders count active pages only and the disclosure at the bottom owns the
  // deprecated ones; with it on there is nothing hidden, so the disclosure has nothing to own.
  const treePages = includeDeprecated ? pages : activePages;
  const folderGroups = useMemo(() => groupPagesByLayer(treePages, projectNames, t), [treePages, projectNames, t]);
  const detectedPrefixes = useMemo(() => detectFolderPrefixes(pages), [pages]);
  const pageById = useMemo(() => new Map(pages.map(page => [page.page_id, page])), [pages]);
  const pageByPath = useMemo(() => new Map(pages.map(page => [page.path, page])), [pages]);

  useEffect(() => {
    setLintReport(null);
    setSearchHits(null);
    setSearchInput('');
    setSelectedPageId(null);
    setSubTab('docs');
    setIncludeDeprecated(false);
    setDeprecatedOpen(false);
    setProposalView('pending');
    setBatchFailures([]);
  }, [activeVault?.id]);

  useEffect(() => {
    if (commit && activeVault?.id === vaultId && pageId && selectedPageId === pageId) return;
    if (pages.length === 0) {
      setSelectedPageId(null);
      return;
    }
    if (!selectedPageId || !pages.some((p) => p.page_id === selectedPageId)) {
      const firstOrdered = folderGroups[0]?.pages[0]?.page_id ?? pages[0]!.page_id;
      setSelectedPageId(firstOrdered);
    }
  }, [pages, folderGroups, selectedPageId, commit, activeVault?.id, vaultId, pageId]);

  // The page the address names, once the vault's list has arrived: the reader opens on it.
  useEffect(() => {
    const address = JSON.stringify([vaultId, pageId, commit]);
    if (pageId === null || activeVault?.id !== vaultId || askedPage.current === address) return;
    if (!commit && !pages.some((p) => p.page_id === pageId)) return;
    askedPage.current = address;
    setSelectedPageId(pageId);
    setSubTab('docs');
  }, [pageId, pages, vaultId, commit, activeVault?.id]);

  // The page the address named, read at the commit it named when it named one: a message's badge
  // carries the commit its project reads the page at, and opening or refreshing that address has
  // to show that version rather than whatever the index holds now. The commit is part of the
  // query's identity, so coming to the same page at another commit is another read.
  const detailCommit = activeVault?.id === vaultId && selectedPageId === pageId ? commit : null;
  const pageDetailQuery = useQuery({
    queryKey: [PAGE, 'wiki-page-detail', activeVault?.id, selectedPageId, detailCommit],
    enabled: activeVault !== null && selectedPageId !== null,
    queryFn: () => api<WikiPageDetail>(
      `/api/wiki/vaults/${encodeURIComponent(activeVault!.id)}/page?page_id=${encodeURIComponent(selectedPageId!)}${detailCommit ? `&commit=${encodeURIComponent(detailCommit)}` : ''}`,
    ),
  });

  const detail = pageDetailQuery.data ?? null;
  const ownerKey = detail ? OWNER_LABELS.get(detail.owner) : undefined;
  const displayBody = useMemo(
    () => (detail ? stripDuplicateLeadingH1(detail.title, detail.body) : ''),
    [detail],
  );
  const tocHeadings = useMemo(
    () => (displayBody ? extractWikiHeadings(displayBody) : []),
    [displayBody],
  );
  // A page with no H2/H3 has nothing to outline: the third column is not reserved, so the reading
  // column gets its width instead of a bordered strip of nothing.
  const hasToc = tocHeadings.length > 0;

  const vaultProposals = useMemo(
    () => (activeVault ? proposals.filter((p) => p.vault_id === activeVault.id) : proposals),
    [proposals, activeVault],
  );
  const pendingProposals = useMemo(
    () => vaultProposals.filter((p) => p.status === 'pending'),
    [vaultProposals],
  );
  const pendingProposalCount = pendingProposals.length;
  // 历史记录 is every proposal that is no longer pending, newest decision first. Bounded so a
  // vault with years of traffic does not become one endless page; the segment's own count and
  // the truncation note say so honestly.
  const historyProposals = useMemo(
    () => vaultProposals
      .filter((p) => p.status !== 'pending')
      .sort((a, b) => (b.decided_at ?? b.created_at).localeCompare(a.decided_at ?? a.created_at))
      .slice(0, PROPOSAL_HISTORY_LIMIT),
    [vaultProposals],
  );
  const historyProposalCount = vaultProposals.length - pendingProposals.length;

  // A `[[wikilink]]` in the body, resolved against the pages this vault has loaded. The label is
  // the alias when one was written and the page's own title otherwise; a target that is not
  // loaded stays the plain text it was typed as, not a link to nowhere. A deprecated target still
  // opens, but says so first, so nobody follows it believing it is current. The callback's
  // identity is the memo key of the whole body render, so the deps are exactly what it reads.
  const resolveWikiLink = useCallback<WikiLinkResolver>((link) => {
    const page = resolvePageLink(link.target, pages);
    if (!page) return { label: link.label, tone: 'missing' };
    const label = link.label === link.target ? page.title : link.label;
    const vaultId = activeVault?.id;
    const to = vaultId ? wikiPagePath(vaultId, page.page_id, null) : undefined;
    if (page.status !== 'deprecated') return { label, to };
    const replacement = page.superseded_by ? resolvePageLink(page.superseded_by, pages) : undefined;
    return {
      label,
      to,
      tone: 'deprecated',
      hint: replacement
        ? t('know.wiki.wikiLinkDeprecatedHint', { title: replacement.title })
        : t('know.wiki.wikiLinkDeprecatedNoReplacement'),
    };
  }, [pages, activeVault?.id, t]);

  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: WIKI });
    if (activeVault) {
      void queryClient.invalidateQueries({ queryKey: [PAGE, 'wiki-pages', activeVault.id] });
      void queryClient.invalidateQueries({ queryKey: [PAGE, 'wiki-page-detail', activeVault.id] });
    }
  };

  async function handleSync(vault: WikiVaultSummary): Promise<void> {
    setSyncing(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await post<{
        commit: string;
        indexed: number;
        added: string[];
        updated: string[];
        removed: string[];
        lint: WikiLintReport;
      }>(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/sync`, {});
      setLintReport(result.lint);
      setNotice(t('know.wiki.syncSuccess', {
        commit: result.commit.slice(0, 8),
        indexed: result.indexed,
        added: result.added.length,
        updated: result.updated.length,
        removed: result.removed.length,
      }));
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setSyncing(false);
    }
  }

  async function handlePush(vault: WikiVaultSummary): Promise<void> {
    setPushing(true);
    setActionError(null);
    setNotice(null);
    try {
      const result = await post<{ commit: string; pushed: boolean }>(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/push`, {});
      setNotice(t('know.wiki.pushSuccess', { commit: result.commit.slice(0, 8) }));
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
      refreshAll();
    } finally {
      setPushing(false);
    }
  }

  async function handleToggleAutoPush(vault: WikiVaultSummary): Promise<void> {
    setTogglingPush(true);
    setActionError(null);
    try {
      await patch(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`, { auto_push: !vault.auto_push });
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setTogglingPush(false);
    }
  }

  async function handleLint(vault: WikiVaultSummary): Promise<void> {
    setLinting(true);
    setActionError(null);
    try {
      const report = await api<WikiLintReport>(`/api/wiki/vaults/${encodeURIComponent(vault.id)}/lint`);
      setLintReport({ ...report, mode: report.mode ?? 'full' });
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setLinting(false);
    }
  }

  async function handlePatrol(vaultId?: string): Promise<void> {
    setPatrolling(true);
    setActionError(null);
    setNotice(null);
    try {
      const report = await post<WikiPatrolReport>('/api/wiki/patrol', vaultId ? { vault_id: vaultId } : {});
      if (activeVault) {
        const match = report.vaults.find((v) => v.vault_id === activeVault.id);
        if (match) {
          setLintReport({
            vault_id: match.vault_id,
            commit_sha: match.commit,
            checked_pages: match.checked_pages,
            issues: match.issues,
            mode: match.mode ?? 'full',
          });
        }
      }
      setNotice(
        report.total_issues === 0
          ? t('know.wiki.patrolDoneClean', { vaults: report.vaults.length })
          : t('know.wiki.patrolDoneIssues', { vaults: report.vaults.length, issues: report.total_issues }),
      );
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setPatrolling(false);
    }
  }

  async function handleSearch(event: FormEvent): Promise<void> {
    event.preventDefault();
    const q = searchInput.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    setActionError(null);
    try {
      const qs = new URLSearchParams({ q });
      if (activeVault) qs.set('vault_id', activeVault.id);
      const res = await api<{ hits: WikiSearchHit[] }>(`/api/wiki/search?${qs.toString()}`);
      setSearchHits(res.hits);
      setSubTab('docs');
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setSearching(false);
    }
  }

  // One request for every proposal waiting in the view: the service walks the same per-page CAS
  // path a single approval takes and reports each outcome, so one stale page never blocks the
  // rest. The outcomes the owner has to act on stay visible until the list is refreshed.
  async function handleApproveAll(): Promise<void> {
    const ids = pendingProposals.map((proposal) => proposal.id);
    if (!activeVault || ids.length < 2) return;
    setBatchApproving(true);
    setBatchFailures([]);
    setActionError(null);
    setNotice(null);
    try {
      const answer = await post<{ results: WikiApprovalResult[] }>(
        `/api/wiki/vaults/${encodeURIComponent(activeVault.id)}/proposals/approve`,
        { ids },
      );
      const failed = answer.results.filter((result) => result.outcome !== 'approved');
      if (failed.length === 0) {
        setNotice(t('know.wiki.proposalsApprovedAllNotice', { count: answer.results.length }));
      } else {
        setBatchFailures(failed);
      }
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBatchApproving(false);
    }
  }

  async function handleDeleteVault(vault: WikiVaultSummary): Promise<void> {
    setActionError(null);
    try {
      await del(`/api/wiki/vaults/${encodeURIComponent(vault.id)}`);
      setDeleteTarget(null);
      refreshAll();
    } catch (err) {
      setActionError(messageOf(err));
    }
  }

  function jumpToPage(pageId: string): void {
    setSelectedPageId(pageId);
    setSubTab('docs');
  }

  function handleCopyCitation(uri: string): void {
    void navigator.clipboard?.writeText(uri).then(() => {
      setCopiedCite(true);
      window.setTimeout(() => setCopiedCite(false), 1800);
    }).catch(() => {});
  }

  function patrolScheduleLabel(): string {
    const ms = patrolConfig?.interval_ms;
    if (ms === undefined) return t('know.wiki.patrolBarEveryHours', { hours: 6 });
    if (ms <= 0) return t('know.wiki.patrolBarOff');
    if (ms >= 3_600_000) return t('know.wiki.patrolBarEveryHours', { hours: Math.round(ms / 3_600_000) });
    return t('know.wiki.patrolBarEveryMinutes', { minutes: Math.max(1, Math.round(ms / 60_000)) });
  }

  if (isPending) {
    return <Note>{t('common.loading')}</Note>;
  }
  if (error) {
    return <Problem role="alert">{error.message}</Problem>;
  }

  const remoteIssueCount = Number(Boolean(activeVault?.sync_error)) + Number(Boolean(activeVault?.push_error));
  const activeIssueCount = lintReport
    ? lintReport.issues.length + remoteIssueCount
    : Math.max(activeVault?.last_patrol_issues ?? 0, remoteIssueCount);
  const healthLabel = activeIssueCount > 0
    ? t('know.wiki.healthIssues', { count: activeIssueCount })
    : t('know.wiki.healthClean');

  return (
    <div className="grid grid-cols-1 gap-4">
      {/* Compact single-row workspace toolbar: Vault switcher + Host global patrol + Add Vault */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {/* One vault says its name in the frame below: this row keeps only the switcher, so the
              page lead above is not said a second time (and does not wrap differently). */}
          {vaults.length > 1 ? (
            <nav aria-label={t('know.wiki.vaultsAria')} className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-raised/60 p-0.5">
              {vaults.map((vault) => {
                const active = activeVault?.id === vault.id;
                return (
                  <button
                    key={vault.id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => setSelectedVaultId(vault.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                      active
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <BookOpen className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="max-w-[20ch] truncate">{vault.name}</span>
                    <span className="text-[11px] text-faint tabular-nums">{vault.page_count}</span>
                    {vault.pending_proposals > 0 ? (
                      <span className="size-1.5 rounded-full bg-waiting" aria-hidden="true" />
                    ) : null}
                    {vault.last_patrol_issues > 0 ? (
                      <span className="size-1.5 rounded-full bg-failed" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </nav>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/settings"
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-raised/60 px-2.5 py-1 text-xs text-muted-foreground no-underline transition-colors hover:bg-hover/70 hover:text-foreground"
          >
            <Clock className="size-3.5" aria-hidden="true" />
            <span>{patrolScheduleLabel()}</span>
          </Link>
          {vaults.length > 0 ? (
            <Button type="button" size="sm" variant="ghost" disabled={patrolling} onClick={() => void handlePatrol()}>
              <ShieldCheck className={cn('size-3.5', patrolling && 'animate-pulse')} aria-hidden="true" />
              {patrolling ? t('know.wiki.patrolRunning') : t('know.wiki.patrolRunAllBtn')}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="primary" onClick={() => setCreating(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            {t('know.wiki.addVaultBtn')}
          </Button>
        </div>
      </div>

      {notice ? (
        <div role="status" aria-live="polite" className="flex items-start justify-between gap-2 rounded-lg border border-success-border bg-success-soft px-3.5 py-2 text-xs text-success-foreground">
          <span className="wrap-anywhere">{notice}</span>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={t('know.dismissNotice')} onClick={() => setNotice(null)}>
            <X className="size-3.5" />
          </Button>
        </div>
      ) : null}
      {actionError ? <Problem role="alert">{actionError}</Problem> : null}

      {vaults.length === 0 ? (
        <Empty icon={<BookOpen />} title={t('know.wiki.emptyTitle')}>
          {t('know.wiki.emptyBody')}
        </Empty>
      ) : activeVault ? (
        /* Unified single-frame Documentation Workspace Shell */
        <div className="overflow-hidden rounded-xl border border-border bg-background shadow-xs">
          {/* Workspace Header Strip */}
          <div className="border-b border-border bg-raised/55 px-4 pt-3.5 sm:px-5">
            <div className="flex flex-wrap items-start justify-between gap-3 pb-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">{activeVault.name}</h2>
                  <Badge tone={activeVault.default_access === 'all_projects' ? 'running' : 'plain'}>
                    {activeVault.default_access === 'all_projects' ? (
                      <Globe className="mr-1 size-3" aria-hidden="true" />
                    ) : null}
                    {WIKI_DEFAULT_ACCESS_LABELS[activeVault.default_access ?? 'granted_only']}
                  </Badge>
                  <button
                    type="button"
                    onClick={() => setSubTab('patrol')}
                    className="inline-flex items-center rounded-full focus-visible:outline-2"
                  >
                    <Badge tone={activeIssueCount > 0 ? 'waiting' : 'success'}>
                      {healthLabel}
                    </Badge>
                  </button>
                </div>
                {activeVault.description ? (
                  <p className="mt-1 text-xs text-muted-foreground">{activeVault.description}</p>
                ) : null}
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {activeVault.remote_url ? (
                    <span className="inline-flex items-center gap-1" title={activeVault.remote_url}>
                      <Mono className="text-[11px]">{activeVault.remote_url}</Mono>
                    </span>
                  ) : (
                    <Mono className="text-[11px]">{activeVault.repo_path}</Mono>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="size-3" aria-hidden="true" />
                    <span>{activeVault.branch}</span>
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <GitCommitHorizontal className="size-3.5" aria-hidden="true" />
                    <Mono className="text-[11px]">{activeVault.published_commit ? activeVault.published_commit.slice(0, 8) : t('know.wiki.unsynced')}</Mono>
                  </span>
                  {activeVault.default_access === 'all_projects' && activeVault.default_path_prefixes && activeVault.default_path_prefixes.length > 0 ? (
                    <span className="inline-flex items-center gap-1">
                      <Folder className="size-3" aria-hidden="true" />
                      <Mono className="text-[11px]">{activeVault.default_path_prefixes.join(', ')}</Mono>
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button type="button" size="sm" disabled={syncing} onClick={() => void handleSync(activeVault)}>
                  <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden="true" />
                  {syncing ? t('know.wiki.syncing') : t('know.wiki.syncBtn')}
                </Button>
                <Button type="button" size="sm" variant="ghost" disabled={linting} onClick={() => void handleLint(activeVault)}>
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  {linting ? t('know.wiki.linting') : t('know.wiki.lintBtn')}
                </Button>
                {activeVault.remote_url ? (
                  <>
                    <Button type="button" size="sm" variant="ghost" disabled={pushing} onClick={() => void handlePush(activeVault)}>
                      <CloudUpload className="size-3.5" aria-hidden="true" />
                      {pushing ? t('know.wiki.pushing') : t('know.wiki.pushBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-pressed={activeVault.auto_push}
                      disabled={togglingPush}
                      onClick={() => void handleToggleAutoPush(activeVault)}
                    >
                      {activeVault.auto_push ? t('know.wiki.autoPushOn') : t('know.wiki.autoPushOff')}
                    </Button>
                  </>
                ) : null}
              </div>
            </div>

            {activeVault.sync_error ? <Problem role="alert" className="mb-3 text-xs">{activeVault.sync_error}</Problem> : null}
            {activeVault.push_error ? <Problem role="alert" className="mb-3 text-xs">{activeVault.push_error}</Problem> : null}

            {lintReport ? (
              <div role="status" aria-live="polite" className="mb-3 grid gap-2 rounded-lg border border-border bg-background p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    {t(lintReport.mode === 'full' ? 'know.wiki.lintTitleFull'
                      : lintReport.mode === 'incremental' ? 'know.wiki.lintTitleIncremental' : 'know.wiki.lintTitle',
                    { checked: lintReport.checked_pages })}
                  </span>
                  <Button type="button" size="icon-sm" variant="ghost" aria-label={t('know.dismissNotice')} onClick={() => setLintReport(null)}>
                    <X className="size-3.5" />
                  </Button>
                </div>
                {lintReport.issues.length === 0 ? (
                  <p className="text-success-foreground">{t('know.wiki.lintClean')}</p>
                ) : (
                  <ul className="grid gap-1.5">
                    {lintReport.issues.map((issue, idx) => {
                      const page = pageById.get(issue.page_id) ?? pageByPath.get(issue.path);
                      const path = page?.path ?? issue.path;
                      const stem = path.replace(/\.md$/i, '');
                      const filename = stem.split('/').pop() ?? '';
                      const title = page?.title && page.title !== stem && !PROJECT_ID.test(page.title)
                        ? page.title : filename && !PROJECT_ID.test(filename) ? filename : t('know.wiki.lintUnavailablePage');
                      const room = wikiPathRoom(path);
                      const label = room === null ? title : `${projectNames.get(room) ?? t('know.wiki.unavailableProject')} / ${title}`;
                      return (
                        <li key={`${issue.page_id}:${issue.code}:${idx}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                          <Badge tone={issue.severity === 'error' ? 'failed' : 'waiting'}>
                            {issue.severity === 'error' ? t('know.wiki.lintSeverityError') : t('know.wiki.lintSeverityWarn')}
                          </Badge>
                          <button
                            type="button"
                            title={path}
                            onClick={() => jumpToPage(page?.page_id ?? issue.page_id)}
                            className="min-w-0 text-left font-medium text-link wrap-anywhere underline-offset-2 hover:underline focus-visible:underline"
                          >
                            {label}
                          </button>
                          <span className="text-foreground wrap-anywhere">{lintIssueText(issue, t)}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : null}

            {/* Clean Sub-Nav Bar inside the active Vault */}
            <nav aria-label={t('know.wiki.subnavAria')} className="-mb-px flex gap-1 overflow-x-auto border-t border-border/60 pt-1">
              {([
                { id: 'docs', label: t('know.wiki.tabDocs'), count: treePages.length, tone: 'plain' as const },
                { id: 'policy', label: t('know.wiki.tabPolicy'), count: (activeVault.writeRules ?? []).length, tone: 'plain' as const },
                { id: 'access', label: t('know.wiki.tabAccess'), count: activeVault.grants.length, tone: 'plain' as const },
                { id: 'proposals', label: t('know.wiki.tabProposals'), count: pendingProposalCount, tone: 'waiting' as const },
                { id: 'patrol', label: t('know.wiki.tabPatrol'), count: activeIssueCount, tone: 'waiting' as const },
              ] as const).map((item) => {
                const current = subTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={current ? 'page' : undefined}
                    onClick={() => setSubTab(item.id)}
                    className={cn(
                      'inline-flex min-h-9 flex-none items-center gap-1.5 border-b-2 px-2.5 text-xs font-medium transition-colors',
                      current
                        ? 'border-primary text-foreground'
                        : 'border-transparent text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span>{item.label}</span>
                    {item.count > 0 ? (
                      <span
                        className={cn(
                          'rounded-full px-1.5 text-[11px] leading-[17px] tabular-nums',
                          item.tone === 'waiting'
                            ? 'bg-waiting-soft font-medium text-waiting-foreground'
                            : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {item.count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </nav>
          </div>

          {/* Sub-View 1: Editorial Documentation Reader */}
          {subTab === 'docs' ? (
            /* Three panes only where three fit. The tree is sized as a share of the window (22vw,
               floored and capped) so the leftover width lands in the reader instead of beside it;
               the TOC joins at xwide, where the arithmetic still leaves the article its 62–80
               character measure. Between `wide` and `xwide` a third column would push the
               article under that measure, so the two panes share the whole width. */
            <div className={cn(
              'grid grid-cols-1 wide:grid-cols-[clamp(248px,22vw,320px)_minmax(0,1fr)]',
              hasToc && 'xwide:grid-cols-[clamp(248px,22vw,320px)_minmax(0,1fr)_224px]',
            )}>
              {/* Left Sticky Navigation Rail: Inline FTS5 Search + Layered Semantic Folder Tree */}
              <aside className="flex flex-col border-b border-border bg-raised/35 wide:border-r wide:border-b-0">
                <form
                  role="search"
                  aria-label={t('know.wiki.searchAria')}
                  onSubmit={(e) => void handleSearch(e)}
                  className="flex items-center gap-1.5 border-b border-border/70 p-3"
                >
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
                    <Input
                      type="search"
                      aria-label={t('know.wiki.searchAria')}
                      placeholder={t('know.wiki.searchPlaceholder')}
                      value={searchInput}
                      onChange={(e) => {
                        setSearchInput(e.target.value);
                        if (e.target.value.trim() === '') setSearchHits(null);
                      }}
                      className="h-8 pl-8 text-xs"
                    />
                  </div>
                  <Button type="submit" size="sm" className="h-8 px-2.5 text-xs" disabled={searching}>
                    {t('know.wiki.searchBtn')}
                  </Button>
                </form>

                {/* The only control that changes what the tree holds: it rides under the search
                    box so the counts in the tree and this switch are read together. It appears
                    only when there is something to include. */}
                {deprecatedPages.length > 0 ? (
                  <label className="flex cursor-pointer items-center gap-1.5 border-b border-border/70 px-3 py-1.5 text-[11px] text-muted-foreground select-none">
                    <Checkbox checked={includeDeprecated} onChange={(e) => setIncludeDeprecated(e.target.checked)} />
                    <span>{t('know.wiki.includeDeprecated')}</span>
                  </label>
                ) : null}

                {searchHits !== null ? (
                  <div className="grid gap-1.5 border-b border-border/70 bg-background/70 p-2.5 text-xs">
                    <div className="flex items-center justify-between px-1">
                      <span className="font-semibold text-foreground">{t('know.wiki.searchHits', { count: searchHits.length })}</span>
                      <button
                        type="button"
                        onClick={() => { setSearchInput(''); setSearchHits(null); }}
                        className="text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        {t('know.wiki.clearSearch')}
                      </button>
                    </div>
                    {searchHits.length === 0 ? (
                      <Note className="px-1 text-xs">{t('know.wiki.searchEmpty')}</Note>
                    ) : (
                      <ul className="grid max-h-64 gap-1 overflow-y-auto">
                        {searchHits.map((hit) => {
                          const active = hit.page_id === selectedPageId;
                          return (
                            <li key={`${hit.vault_id}:${hit.page_id}`}>
                              <button
                                type="button"
                                onClick={() => setSelectedPageId(hit.page_id)}
                                className={cn(
                                  'flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-hover/70',
                                  active && 'bg-brand-soft/65',
                                )}
                              >
                                <span className="line-clamp-2 font-medium text-foreground">{hit.title}</span>
                                <span className="truncate font-mono text-[11px] text-faint">{hit.path}</span>
                                {hit.summary ? (
                                  <span className="line-clamp-2 text-[11px] text-muted-foreground">{hit.summary}</span>
                                ) : null}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : null}

                <nav aria-label={t('know.wiki.pagesTitle')} className="wiki-tree flex-1 overflow-y-auto p-2.5 wide:max-h-[72vh]">
                  {pages.length === 0 ? (
                    <Note className="px-2 py-3 text-xs">{t('know.wiki.noPages')}</Note>
                  ) : (
                    <div className="grid gap-1">
                      {folderGroups.map((group, groupIndex) => (
                        <WikiFolder
                          key={`${activeVault.id}:${group.key}`}
                          group={group}
                          selectedPageId={selectedPageId}
                          divided={groupIndex > 0}
                        >
                          {group.pages.map((page) => (
                            <WikiPageRow
                              key={page.page_id}
                              page={page}
                              active={page.page_id === selectedPageId}
                              todayIso={todayIso}
                              onSelect={setSelectedPageId}
                            />
                          ))}
                        </WikiFolder>
                      ))}
                      {!includeDeprecated && deprecatedPages.length > 0 ? (
                        <DeprecatedPages
                          pages={deprecatedPages}
                          allPages={pages}
                          selectedPageId={selectedPageId}
                          todayIso={todayIso}
                          open={deprecatedOpen || deprecatedPages.some((page) => page.page_id === selectedPageId)}
                          onToggle={() => setDeprecatedOpen((open) => !open)}
                          onSelect={setSelectedPageId}
                        />
                      ) : null}
                    </div>
                  )}
                </nav>
              </aside>

              {/* Center Editorial Reading Canvas */}
              <article className="min-w-0 bg-background px-5 py-6 sm:px-8 sm:py-7">
                {detail ? (
                  <div className="mx-auto max-w-[74ch]">
                    {/* Breadcrumb & 1-click Wiki URI citation */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <div className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-[11px]">
                        <FileText className="size-3.5 flex-none text-faint" aria-hidden="true" />
                        {detail.path.split('/').map((seg, idx, arr) => (
                          <span key={`${seg}:${idx}`} className="inline-flex items-center gap-1">
                            {idx > 0 ? <span className="text-faint">/</span> : null}
                            <span className={idx === arr.length - 1 ? 'text-foreground' : undefined}>{seg}</span>
                          </span>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => handleCopyCitation(wikiCitation(activeVault.id, detail.page_id))}
                        className="inline-flex items-center gap-1 rounded-md border border-border bg-raised/50 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                        title={wikiCitation(activeVault.id, detail.page_id)}
                      >
                        {copiedCite ? <Check className="size-3 text-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                        <span>{copiedCite ? t('know.wiki.copiedCite') : t('know.wiki.copyCite')}</span>
                      </button>
                    </div>

                    {/* Single clean Article Title + Semantic Badges (duplicate H1 stripped from body) */}
                    <header className="mt-3 border-b border-border/80 pb-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-xl font-semibold tracking-tight text-foreground [text-wrap:balance]">
                          {detail.title}
                        </h3>
                        <Badge tone={STATUS_TONE[detail.status] ?? 'plain'}>
                          {WIKI_PAGE_STATUS_LABELS[detail.status] ?? detail.status}
                        </Badge>
                        {detail.locked_sections.length > 0 ? (
                          <Badge tone="waiting">
                            <Lock className="mr-1 size-3" aria-hidden="true" />
                            {t('know.wiki.lockedBadge', { count: detail.locked_sections.length })}
                          </Badge>
                        ) : null}
                        {/* Whether this page's whole text rides in every round it reaches — the
                            same rule as the tree's: only an active page is ever said to be
                            injected, so a deprecated page cannot read as current. */}
                        {detail.status === 'active' ? (
                          <Badge tone={detail.loading === 'resident' ? 'running' : 'plain'}>
                            {WIKI_LOADING_LABELS[detail.loading ?? 'on_demand']}
                          </Badge>
                        ) : null}
                      </div>

                      {/* Quiet structured Frontmatter Property Strip */}
                      <dl className="mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border/75 bg-raised/45 px-3.5 py-2 text-xs text-muted-foreground">
                        {detail.owner ? (
                          <div className="inline-flex items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaOwner')}:`}</dt>
                            <dd className="font-medium text-foreground">{ownerKey ? t(ownerKey) : detail.owner}</dd>
                          </div>
                        ) : null}
                        {detail.scope ? (
                          <div className="inline-flex items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaScope')}:`}</dt>
                            <dd className="font-medium text-foreground">{wikiScopeLabel(detail.scope, projectNames, t)}</dd>
                          </div>
                        ) : null}
                        {detail.review_after ? (
                          <div className="inline-flex items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaReviewAfter')}:`}</dt>
                            <dd className={cn(
                              'font-mono text-[11px]',
                              detail.status !== 'deprecated' && detail.review_after < todayIso
                                ? 'font-semibold text-waiting-foreground'
                                : 'text-foreground',
                            )}
                            >
                              {detail.review_after}
                            </dd>
                          </div>
                        ) : null}
                        {detail.superseded_by ? (
                          <div className="inline-flex items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaSupersededBy')}:`}</dt>
                            <dd className="font-mono text-[11px] text-foreground">{detail.superseded_by}</dd>
                          </div>
                        ) : null}
                        {/* A page bound to machines reaches only rounds on those machines. */}
                        {detail.machines && detail.machines.length > 0 ? (
                          <div className="inline-flex flex-wrap items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaMachines')}:`}</dt>
                            <dd className="flex flex-wrap items-center gap-1">
                              {detail.machines.map((machine) => (
                                <Mono key={machine} className="text-[11px] text-foreground">{machine}</Mono>
                              ))}
                              <span className="text-waiting-foreground">{t('know.wiki.machinesRestricted')}</span>
                            </dd>
                          </div>
                        ) : null}
                        {detail.mutation_version !== null ? (
                          <div className="inline-flex items-center gap-1">
                            <dt className="text-faint">{`${t('know.wiki.metaVersion')}:`}</dt>
                            <dd className="font-mono text-[11px] text-foreground">{`v${detail.mutation_version}`}</dd>
                          </div>
                        ) : null}
                        <div className="inline-flex items-center gap-1">
                          <dt className="text-faint">{`${t('know.wiki.commitLabel')}:`}</dt>
                          <dd className="font-mono text-[11px] text-foreground">{detail.commit_sha.slice(0, 8)}</dd>
                        </div>
                      </dl>
                    </header>

                    {/* Editorial Markdown Body */}
                    <div className="mt-6 min-w-0">
                      <Markdown text={displayBody} className="wiki-prose" headingAnchorPrefix={headingPrefix} wikiLink={resolveWikiLink} />
                    </div>

                    {/* Bidirectional Knowledge Graph Footer */}
                    {(detail.backlinks.length > 0 || detail.links.length > 0) ? (
                      <footer className="mt-8 grid gap-2.5 border-t border-border/80 pt-4 text-xs">
                        {detail.backlinks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
                            <span className="font-medium text-muted-foreground">
                              {t('know.wiki.backlinksTitle', { count: detail.backlinks.length })}:
                            </span>
                            {detail.backlinks.map((id) => {
                              const linked = pages.find((p) => p.page_id === id);
                              return (
                                <button
                                  key={id}
                                  type="button"
                                  title={id}
                                  onClick={() => setSelectedPageId(id)}
                                  className="inline-flex items-center rounded-md border border-border bg-raised/60 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-brand-border hover:bg-brand-soft/50 hover:text-brand-foreground"
                                >
                                  {linked ? linked.title : id}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}
                        {detail.links.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-muted-foreground">
                              {t('know.wiki.linksTitle', { count: detail.links.length })}:
                            </span>
                            {detail.links.map((link) => {
                              const target = resolvePageLink(link, pages);
                              return target ? (
                                <button
                                  key={link}
                                  type="button"
                                  title={target.path}
                                  onClick={() => setSelectedPageId(target.page_id)}
                                  className="inline-flex items-center rounded-md border border-border bg-raised/60 px-2 py-0.5 text-[11px] font-medium text-link transition-colors hover:border-brand-border hover:bg-brand-soft/50"
                                >
                                  {target.title}
                                </button>
                              ) : (
                                <span
                                  key={link}
                                  title={t('know.wiki.unresolvedLink')}
                                  className="inline-flex items-center rounded-md border border-dashed border-waiting-border bg-waiting-soft/50 px-2 py-0.5 font-mono text-[11px] text-waiting-foreground"
                                >
                                  {link}
                                </span>
                              );
                            })}
                          </div>
                        ) : null}
                      </footer>
                    ) : null}
                  </div>
                ) : (
                  <div className="py-12 text-center">
                    <Note className="text-xs">{t('know.wiki.readerEmpty')}</Note>
                  </div>
                )}
              </article>

              {/* Right Sticky In-Page TOC (H2 + H3, desktop xwide), only when the page has one */}
              {hasToc ? (
                <aside className="hidden border-l border-border/70 bg-background px-4 py-6 xwide:block">
                  <nav aria-label={t('know.wiki.tocAria')} className="sticky top-4 grid gap-2">
                    <div className="text-xs font-semibold text-foreground">{t('know.wiki.tocTitle')}</div>
                    <ul className="grid gap-1 border-l border-border/70 pl-2.5">
                      {tocHeadings.map((item) => (
                        <li key={item.slug}>
                          <button
                            type="button"
                            onClick={() => {
                              const el = document.getElementById(`${headingPrefix}-${item.slug}`);
                              el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                            }}
                            className={cn(
                              'block w-full text-left leading-snug transition-colors hover:text-foreground',
                              item.level === 2
                                ? 'py-0.5 text-xs font-medium text-foreground/80'
                                : 'py-0.5 pl-2.5 text-[11px] text-muted-foreground',
                            )}
                          >
                            {item.text}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </nav>
                </aside>
              ) : null}
            </div>
          ) : null}

          {/* Sub-View: Directory write policy and the changes it committed */}
          {subTab === 'policy' ? (
            <VaultPolicyPanel
              vault={activeVault}
              proposals={vaultProposals}
              onChanged={refreshAll}
              onNotice={setNotice}
            />
          ) : null}

          {/* Sub-View 2: Access Policy & Project Grants */}
          {subTab === 'access' ? (
            <VaultAccessPanel
              vault={activeVault}
              projects={projects}
              detectedPrefixes={detectedPrefixes}
              onChanged={refreshAll}
              onNotice={setNotice}
            />
          ) : null}

          {/* Sub-View 3: Pending & Historical Proposals */}
          {subTab === 'proposals' ? (
            <section aria-label={t('know.wiki.proposalsTitle')} className="grid max-w-5xl gap-3.5 p-5 sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.proposalsTitle')}</h3>
                <div className="flex flex-wrap items-center gap-2">
                  {/* A queue-level action, on the row that names the queue: it belongs to the queue
                      view, not to the history beside it. */}
                  {proposalView === 'pending' && pendingProposals.length > 1 ? (
                    <Button type="button" size="sm" variant="primary" disabled={batchApproving} onClick={() => void handleApproveAll()}>
                      <Check className="size-3.5" aria-hidden="true" />
                      {batchApproving
                        ? t('know.wiki.proposalsApprovingAll')
                        : t('know.wiki.proposalsApproveAll', { count: pendingProposals.length })}
                    </Button>
                  ) : null}
                  {/* Segmented, the same two-way switch the write panel uses: this is a view inside
                      one sub-view, so the sub-nav's own tab affordance belongs to the level above. */}
                  <Segmented
                    label={t('know.wiki.proposalsViewAria')}
                    value={proposalView}
                    options={[
                      { value: 'pending' as const, label: t('know.wiki.proposalsPendingTab', { count: pendingProposalCount }) },
                      { value: 'history' as const, label: t('know.wiki.proposalsHistoryTab', { count: historyProposalCount }) },
                    ]}
                    onChange={setProposalView}
                  />
                </div>
              </div>

              {proposalView === 'pending' ? (
                <>
                  {/* A batch that could not take every proposal says which ones were left behind
                      and why; the lists below have already been refreshed. */}
                  {batchFailures.length > 0 ? (
                    <Callout tone="failed" title={t('know.wiki.proposalsBatchFailed', { count: batchFailures.length })}>
                      <ul className="mt-1 grid gap-0.5 text-xs">
                        {batchFailures.map((result) => (
                          <li key={result.id}>
                            <span className="font-medium text-foreground">{result.title}</span>
                            {': '}
                            <span>{result.reason ?? t('know.wiki.proposalsBatchFailedUnknown')}</span>
                          </li>
                        ))}
                      </ul>
                    </Callout>
                  ) : null}
                  {pendingProposals.length === 0 ? (
                    <Note className="text-xs">{t('know.wiki.proposalsEmpty')}</Note>
                  ) : (
                    <Rows>
                      <ul className="divide-y divide-border">
                        {pendingProposals.map((proposal) => (
                          <WikiProposalRow
                            key={proposal.id}
                            proposal={proposal}
                            onDecided={(msg) => {
                              setNotice(msg);
                              refreshAll();
                            }}
                          />
                        ))}
                      </ul>
                    </Rows>
                  )}
                </>
              ) : historyProposals.length === 0 ? (
                <Note className="text-xs">{t('know.wiki.proposalsHistoryEmpty')}</Note>
              ) : (
                <>
                  <Rows>
                    <ul className="divide-y divide-border">
                      {historyProposals.map((proposal) => (
                        <WikiProposalRow
                          key={proposal.id}
                          proposal={proposal}
                          onDecided={(msg) => {
                            setNotice(msg);
                            refreshAll();
                          }}
                        />
                      ))}
                    </ul>
                  </Rows>
                  {historyProposalCount > PROPOSAL_HISTORY_LIMIT ? (
                    <Note className="text-xs">{t('know.wiki.proposalsTruncated', { limit: PROPOSAL_HISTORY_LIMIT })}</Note>
                  ) : null}
                </>
              )}
            </section>
          ) : null}

          {/* Sub-View 4: Built-in Host Patrol, Repository Config & Danger Zone */}
          {subTab === 'patrol' ? (
            <div className="grid max-w-4xl gap-8 p-5 sm:p-6">
              <section aria-label={t('know.wiki.patrolTitle')} className="grid gap-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.patrolTitle')}</h3>
                    <Note className="mt-0.5 text-xs">{t('know.wiki.patrolDesc')}</Note>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button type="button" size="sm" variant="primary" disabled={patrolling} onClick={() => void handlePatrol(activeVault.id)}>
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                      {patrolling ? t('know.wiki.patrolRunning') : t('know.wiki.patrolRunOneBtn')}
                    </Button>
                    <Button type="button" size="sm" variant="ghost" asChild>
                      <Link to="/settings">
                        <Settings2 className="size-3.5" aria-hidden="true" />
                        {t('know.wiki.patrolSettingsLink')}
                      </Link>
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border bg-raised/40 px-4 py-3 text-xs">
                  <Badge tone={activeIssueCount > 0 ? 'waiting' : 'success'}>
                    {activeIssueCount > 0 ? (
                      <AlertTriangle className="mr-1 size-3" aria-hidden="true" />
                    ) : null}
                    {healthLabel}
                  </Badge>
                  <span className="text-muted-foreground">{patrolScheduleLabel()}</span>
                  <span className="text-muted-foreground">
                    {patrolConfig?.sync_remote !== false ? t('know.wiki.patrolRemoteSyncOn') : t('know.wiki.patrolRemoteSyncOff')}
                  </span>
                  <span className="text-muted-foreground">
                    {activeVault.last_patrol_at ? (
                      <>
                        {t('know.wiki.patrolLastRun')}
                        <Time at={activeVault.last_patrol_at} />
                      </>
                    ) : t('know.wiki.patrolNever')}
                  </span>
                </div>
              </section>

              <RemoteBinding vault={activeVault} onChanged={refreshAll} onNotice={setNotice} />

              <section aria-label={t('know.wiki.repoSectionTitle')} className="grid gap-3">
                <h3 className="text-sm font-semibold text-foreground">{t('know.wiki.repoSectionTitle')}</h3>
                <dl className="grid gap-2 rounded-lg border border-border bg-raised/35 p-4 text-xs">
                  {activeVault.remote_url ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('know.wiki.remoteLabel')}</dt>
                      <dd><Mono className="text-[11px]">{activeVault.remote_url}</Mono></dd>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('know.wiki.fieldRepoPath')}</dt>
                    <dd><Mono className="text-[11px]">{activeVault.repo_path}</Mono></dd>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('know.wiki.branchLabel')}</dt>
                    <dd className="font-mono text-[11px] text-foreground">{activeVault.branch}</dd>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('know.wiki.commitLabel')}</dt>
                    <dd><Mono className="text-[11px]">{activeVault.published_commit ?? t('know.wiki.unsynced')}</Mono></dd>
                  </div>
                  {activeVault.last_pushed_commit ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('know.wiki.pushedCommitLabel')}</dt>
                      <dd><Mono className="text-[11px]">{activeVault.last_pushed_commit}</Mono></dd>
                    </div>
                  ) : null}
                </dl>
              </section>

              <section aria-label={t('know.wiki.dangerSectionTitle')} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-failed-border/70 bg-failed-soft/30 px-4 py-3">
                <div className="grid gap-0.5 text-xs">
                  <span className="font-semibold text-foreground">{t('know.wiki.deleteVaultBtn')}</span>
                  <span className="text-muted-foreground">{t('know.wiki.deleteConfirmDesc')}</span>
                </div>
                <Button type="button" size="sm" variant="danger" onClick={() => setDeleteTarget(activeVault)}>
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {t('know.wiki.deleteVaultBtn')}
                </Button>
              </section>
            </div>
          ) : null}
        </div>
      ) : null}

      {creating ? (
        <RegisterVaultSheet
          onCreated={(vaultId) => {
            setCreating(false);
            setSelectedVaultId(vaultId);
            refreshAll();
          }}
          onClose={() => setCreating(false)}
        />
      ) : null}

      <Confirm
        open={deleteTarget !== null}
        title={deleteTarget ? t('know.wiki.deleteConfirmTitle', { name: deleteTarget.name }) : ''}
        description={t('know.wiki.deleteConfirmDesc')}
        confirm={t('know.wiki.deleteConfirmBtn')}
        danger
        onConfirm={() => { if (deleteTarget) void handleDeleteVault(deleteTarget); }}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
