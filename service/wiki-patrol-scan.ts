// Wave 1B: the Wiki patrol's rule scan as a pure function over a narrow page index.
//
// `lintVault` (service/wiki.ts) reads every `wiki_page` row of a vault through the service's own
// connection and then walks the rules. Both halves are expensive on a large vault — `SELECT *`
// drags each page's body out of the overflow chain, and the rule walk is CPU-bound — so a patrol
// blocks the service's event loop. This module keeps the rule walk alone and nothing else: it
// takes the narrow fields the rules actually read, has no database, filesystem or network
// dependency, and returns the issues it found. `service/wiki-patrol-worker.ts` hands it the same
// fields read inside a read-only worker thread.
//
// The rules, their order, their severities, their message text and the report's counters are
// `lintVault`'s, rule for rule; `tests/wiki-patrol-worker.test.ts` asserts the two agree item by
// item against one ledger.
import { t } from '../shared/i18n.ts';
import {
  WIKI_BOUNDARY_FIELDS,
  wikiPathRoom,
  type WikiBoundaryField,
  type WikiLintIssue,
  type WikiLintMode,
  type WikiPageStatus,
} from '../shared/wiki.ts';

// One page, as the rules read it. Every field here has a consumer, and no rule reads anything
// else — in particular no rule reads `body`, `title` or `summary`, which is why the snapshot
// never carries them:
//   pageId        the `page_id` of every issue, and link resolution by page id
//   path          the `path` of every issue, `missing_frontmatter`'s shared-page test, and
//                 link resolution by path stem and by basename
//   owner, scope  `missing_frontmatter` (WIKI_BOUNDARY_FIELDS)
//   status        `disputed_page`, `stale_page`, `deprecated_without_replacement`
//   reviewAfter   `stale_page` (compared against the snapshot's own day)
//   supersededBy  `deprecated_without_replacement`
//   links         `broken_link`, and the 1-hop backlink expansion of a scoped run
export interface WikiPatrolPageInput {
  readonly pageId: string;
  readonly path: string;
  readonly owner: string;
  readonly scope: string;
  readonly status: WikiPageStatus;
  readonly reviewAfter: string | null;
  readonly supersededBy: string | null;
  readonly links: readonly string[];
}

// The whole input of one patrol: the index identity the result is answered under, the clock the
// date rules use, the language the messages are rendered in, and the pages themselves.
export interface WikiPatrolSnapshot {
  readonly vaultId: string;
  // The vault's published commit when the index was taken, echoed back in the result. It is an
  // identity, not a filter: `lintVault` reads the vault's whole page set whatever commit each row
  // was last written under, so filtering rows by it would drop pages from the report.
  readonly commit: string | null;
  // The caller's own fingerprint of the index these pages came from (any stable string). The
  // result echoes it, so a caller that has since synced a new commit can tell a late answer from
  // a current one (`WikiPatrolRunner.isStale`).
  readonly indexGeneration: string;
  // The instant the patrol runs at. `stale_page` compares `reviewAfter` against its first ten
  // characters, exactly as `lintVault` compares against `nowIso().slice(0, 10)`.
  readonly nowIso: string;
  // The locale the messages are rendered in. It is an input because `missing_frontmatter`'s text
  // comes from the i18n packs and the packs are process state: a worker thread starts at the
  // default locale, so a scan that read the thread's active locale would answer in a different
  // language than the main thread that asked for it.
  readonly locale: string;
  // Every page of the vault, in the order the vault's index lists it (`ORDER BY path`, as
  // `wiki_page_by_path` does). Order is part of the answer: issues come back in this order, and
  // two pages that resolve the same link name are decided by which one comes first.
  readonly pages: readonly WikiPatrolPageInput[];
  // When present and non-empty, the walk is scoped to these pages plus their 1-hop backlinks —
  // the incremental patrol `lintVault` runs after a sync. Link resolution still sees `pages`.
  readonly changedPageIds?: readonly string[];
}

export interface WikiPatrolStats {
  // Pages the rules were run over (scoped pages): `lintVault`'s `checked_pages`.
  readonly checked_pages: number;
  // Pages link resolution could reach, i.e. everything the snapshot carried.
  readonly scanned_pages: number;
  readonly errors: number;
  readonly warnings: number;
  // Only the codes that occurred; a code that did not occur is absent rather than zero.
  readonly issues_by_code: Readonly<Record<string, number>>;
}

export interface WikiPatrolResult {
  readonly vaultId: string;
  readonly commit: string | null;
  readonly indexGeneration: string;
  readonly mode: WikiLintMode;
  readonly issues: WikiLintIssue[];
  readonly stats: WikiPatrolStats;
}

// How often the walk looks at the signal. One check per page would be measurable on a large
// vault; the work between two checks is bounded by this many pages.
const SIGNAL_CHECK_EVERY = 64;

// `lintVault`'s shared-page test, verbatim: a project's own room, `raw/`, and the generated
// top-level files do not carry the owner/scope boundary.
function requiresWikiBoundary(path: string): boolean {
  return wikiPathRoom(path) === null && !path.startsWith('raw/') && !/(?:^|\/)(schema|index|log|readme)\.md$/i.test(path);
}

interface MissingFrontmatter {
  readonly code: 'missing_frontmatter';
  readonly missing_fields: WikiBoundaryField[];
  readonly message: string;
}

function missingWikiFrontmatter(
  path: string,
  page: WikiPatrolPageInput,
  locale: string,
): MissingFrontmatter | undefined {
  if (!requiresWikiBoundary(path)) return;
  const missing_fields = WIKI_BOUNDARY_FIELDS.filter((key) => !page[key].trim());
  if (missing_fields.length === 0) return;
  return {
    code: 'missing_frontmatter',
    missing_fields,
    message: t('know.wiki.lintMissingFrontmatter',
      { fields: missing_fields.join(t('know.listSep', undefined, locale)) }, locale),
  };
}

// The rules, in `lintVault`'s order and with its exact text. Only `missing_frontmatter` comes from
// the i18n packs; the rest are written once here as they are written once there.
export function analyseWiki(snapshot: WikiPatrolSnapshot, signal?: AbortSignal): WikiPatrolResult {
  signal?.throwIfAborted();
  const { pages } = snapshot;
  const byId = new Map<string, WikiPatrolPageInput>();
  const byPathStem = new Map<string, WikiPatrolPageInput>();
  const byBasename = new Map<string, WikiPatrolPageInput>();
  for (let index = 0; index < pages.length; index += 1) {
    if (index % SIGNAL_CHECK_EVERY === 0) signal?.throwIfAborted();
    const page = pages[index]!;
    byId.set(page.pageId, page);
    byPathStem.set(page.path.replace(/\.md$/i, ''), page);
    const base = page.path.split('/').pop()?.replace(/\.md$/i, '') ?? page.pageId;
    if (!byBasename.has(base)) byBasename.set(base, page);
  }

  const resolveLink = (target: string): WikiPatrolPageInput | undefined => {
    const norm = target.replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+/, '');
    return byId.get(norm) ?? byPathStem.get(norm) ?? byBasename.get(norm);
  };

  // Scope: the changed pages plus every page that links to one of them, or the whole vault.
  const incremental = snapshot.changedPageIds !== undefined && snapshot.changedPageIds.length > 0;
  let scope: readonly WikiPatrolPageInput[];
  if (incremental) {
    const targetSet = new Set(snapshot.changedPageIds);
    const selected = new Set<string>(snapshot.changedPageIds);
    for (let index = 0; index < pages.length; index += 1) {
      if (index % SIGNAL_CHECK_EVERY === 0) signal?.throwIfAborted();
      const page = pages[index]!;
      if (page.links.some((link) => {
        const resolved = resolveLink(link);
        return resolved !== undefined && targetSet.has(resolved.pageId);
      })) {
        selected.add(page.pageId);
      }
    }
    scope = pages.filter((page) => selected.has(page.pageId));
  } else {
    scope = pages;
  }

  const today = snapshot.nowIso.slice(0, 10);
  const issues: WikiLintIssue[] = [];
  for (let index = 0; index < scope.length; index += 1) {
    if (index % SIGNAL_CHECK_EVERY === 0) signal?.throwIfAborted();
    const page = scope[index]!;
    const warning = missingWikiFrontmatter(page.path, page, snapshot.locale);
    if (warning) issues.push({ ...warning, severity: 'warn', page_id: page.pageId, path: page.path });
    if (page.status === 'disputed') {
      issues.push({
        severity: 'warn',
        code: 'disputed_page',
        page_id: page.pageId,
        path: page.path,
        message: '页面处于争议待裁决状态（status: disputed），引用时需核对口径',
      });
    }
    if (page.status !== 'deprecated' && page.reviewAfter && page.reviewAfter < today) {
      issues.push({
        severity: 'warn',
        code: 'stale_page',
        page_id: page.pageId,
        path: page.path,
        target: page.reviewAfter,
        message: `页面已超过复核期限（review_after: ${page.reviewAfter}），建议核查是否仍有效或标记 deprecated`,
      });
    }
    if (page.status === 'deprecated' && !page.supersededBy) {
      issues.push({
        severity: 'warn',
        code: 'deprecated_without_replacement',
        page_id: page.pageId,
        path: page.path,
        message: '已废弃页面未填写 superseded_by 指向替代页面或说明',
      });
    }
    for (const link of page.links) {
      if (!resolveLink(link)) {
        issues.push({
          severity: 'error',
          code: 'broken_link',
          page_id: page.pageId,
          path: page.path,
          target: link,
          message: `悬空双向链接 [[${link}]] 未命中任何页面`,
        });
      }
    }
  }

  const issues_by_code: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    issues_by_code[issue.code] = (issues_by_code[issue.code] ?? 0) + 1;
    if (issue.severity === 'error') errors += 1;
    else warnings += 1;
  }

  return {
    vaultId: snapshot.vaultId,
    commit: snapshot.commit,
    indexGeneration: snapshot.indexGeneration,
    mode: incremental ? 'incremental' : 'full',
    issues,
    stats: {
      checked_pages: scope.length,
      scanned_pages: pages.length,
      errors,
      warnings,
      issues_by_code,
    },
  };
}
