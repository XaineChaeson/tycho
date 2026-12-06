// Structured domain knowledge: Git-backed LLM Wiki contracts (shared between service, MCP,
// Router tools, and Console UI).
import { localeMap, t } from './i18n.ts';

export const WIKI_PAGE_STATUSES = ['draft', 'active', 'disputed', 'deprecated'] as const;
export type WikiPageStatus = (typeof WIKI_PAGE_STATUSES)[number];
export const WIKI_PAGE_STATUS_LABELS: Readonly<Record<WikiPageStatus, string>> = localeMap({
  draft: 'sh.wiki.status.draft',
  active: 'sh.wiki.status.active',
  disputed: 'sh.wiki.status.disputed',
  deprecated: 'sh.wiki.status.deprecated',
});

export const WIKI_PROPOSAL_STATUSES = ['pending', 'applied', 'rejected', 'stale'] as const;
export type WikiProposalStatus = (typeof WIKI_PROPOSAL_STATUSES)[number];
export const WIKI_PROPOSAL_STATUS_LABELS: Readonly<Record<WikiProposalStatus, string>> = localeMap({
  pending: 'sh.wiki.proposalStatus.pending',
  applied: 'sh.wiki.proposalStatus.applied',
  rejected: 'sh.wiki.proposalStatus.rejected',
  stale: 'sh.wiki.proposalStatus.stale',
});

export const WIKI_DEFAULT_ACCESS_MODES = ['granted_only', 'all_projects'] as const;
export type WikiDefaultAccess = (typeof WIKI_DEFAULT_ACCESS_MODES)[number];
export const WIKI_DEFAULT_ACCESS_LABELS: Readonly<Record<WikiDefaultAccess, string>> = localeMap({
  granted_only: 'sh.wiki.defaultAccess.granted_only',
  all_projects: 'sh.wiki.defaultAccess.all_projects',
});

export type WikiWritePolicy = 'propose' | 'auto_commit';
// What a directory's policy means to the owner: a change waits for review, or lands at once.
export const WIKI_WRITE_POLICY_LABELS: Readonly<Record<WikiWritePolicy, string>> = localeMap({
  propose: 'sh.wiki.writePolicy.propose',
  auto_commit: 'sh.wiki.writePolicy.auto_commit',
});
export interface WikiWriteGovernance {
  defaultWritePolicy: WikiWritePolicy;
  writeRules: { prefix: string; policy: WikiWritePolicy }[];
}

// How a page reaches a round (§1): resident is its whole text wherever the page applies,
// on_demand only its title and when to use it, with the text read or sent as a file.
export const WIKI_LOADINGS = ['on_demand', 'resident'] as const;
export type WikiLoading = (typeof WIKI_LOADINGS)[number];
export const WIKI_LOADING_LABELS: Readonly<Record<WikiLoading, string>> = localeMap({
  resident: 'sh.wiki.loading.resident',
  on_demand: 'sh.wiki.loading.on_demand',
});

export interface WikiFrontmatter {
  loading?: WikiLoading;
  projects?: string[];
  machines?: string[];
  migrated_from?: string;
}

export function wikiProjectMatches(projects: readonly string[] | undefined, projectId: string): boolean {
  return projects === undefined || projects.includes('*') || projects.includes(projectId);
}

export function isGlobalWikiPage(path: string, page: Pick<WikiFrontmatter, 'projects'>,
  vault: Pick<WikiVault, 'default_access' | 'default_path_prefixes'>): boolean {
  if (path.startsWith('global/') || page.projects?.includes('*')) return true;
  if (page.projects || vault.default_access !== 'all_projects') return false;
  return !vault.default_path_prefixes.length || vault.default_path_prefixes.some(prefix =>
    !prefix.includes('{project_slug}') && wikiPathMatchesPrefixes(path, [prefix]));
}

export interface WikiVault extends Partial<WikiWriteGovernance> {
  id: string;
  created_at: string;
  updated_at: string;
  name: string;
  description: string;
  repo_path: string;
  remote_url: string | null;
  branch: string;
  auto_push: boolean;
  default_access: WikiDefaultAccess;
  default_path_prefixes: string[];
  published_commit: string | null;
  last_synced_at: string | null;
  sync_error: string | null;
  last_pushed_commit: string | null;
  push_error: string | null;
  last_patrol_at: string | null;
  last_patrol_issues: number;
  last_patrol_summary: string | null;
  is_default: boolean;
}

export interface WikiGrant {
  vault_id: string;
  project_id: string;
  created_at: string;
  pinned_commit: string | null;
  can_propose: boolean;
  // What this project's context is built from: the shared directories it is granted plus its own
  // room. Since the read/context decoupling it is a *default* scope — the resident injection, the
  // default catalog, the default search, an external inbound turn's ceiling and every write — and
  // no longer a barrier on an explicit on-demand read (see `WikiReadScope`).
  path_prefixes: string[];
  granted_by: string;
}

export interface WikiPatrolVaultResult {
  vault_id: string;
  vault_name: string;
  synced: boolean;
  commit: string | null;
  checked_pages: number;
  issues: WikiLintIssue[];
  mode?: WikiLintMode;
  sync_error: string | null;
  push_error: string | null;
  patrolled_at: string;
}

export interface WikiPatrolReport {
  patrolled_at: string;
  total_issues: number;
  vaults: WikiPatrolVaultResult[];
}

export interface WikiPage extends WikiFrontmatter {
  vault_id: string;
  page_id: string;
  path: string;
  title: string;
  summary: string;
  body: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  review_after: string | null;
  superseded_by: string | null;
  search_phrases: string[];
  sources: string[];
  links: string[];
  locked_sections: string[];
  content_sha256: string;
  commit_sha: string;
  mutation_version: number;
  dirty: boolean;
  updated_at: string;
}

export interface WikiProposal {
  id: string;
  created_at: string;
  vault_id: string;
  project_id: string | null;
  page_id: string;
  path: string;
  proposed_by: string;
  source: string;
  base_commit: string;
  base_mutation_version: number;
  branch_name: string | null;
  title: string;
  summary: string;
  new_content: string;
  rationale: string;
  status: WikiProposalStatus;
  status_reason: string | null;
  decided_at: string | null;
  decided_by: string | null;
  applied_commit: string | null;
  warnings?: WikiWriteWarning[];
}

export const WIKI_BOUNDARY_FIELDS = ['owner', 'scope'] as const;
export type WikiBoundaryField = (typeof WIKI_BOUNDARY_FIELDS)[number];
export type WikiLintMode = 'full' | 'incremental';

export interface WikiWriteWarning {
  code: 'missing_frontmatter';
  missing_fields: WikiBoundaryField[];
  message: string;
}

export interface WikiLintIssue {
  severity: 'error' | 'warn';
  code: 'broken_link' | 'missing_frontmatter' | 'disputed_page' | 'guardrail_reconcile' | 'stale_page' | 'deprecated_without_replacement';
  page_id: string;
  path: string;
  message: string;
  target?: string;
  missing_fields?: WikiBoundaryField[];
}

export interface WikiLintReport {
  vault_id: string;
  commit_sha: string | null;
  mode?: WikiLintMode;
  checked_pages: number;
  issues: WikiLintIssue[];
}

export const WIKI_REF_PREFIX = 'wiki:';

// The word the service puts in a vault's `sync_error` when the local and the remote history
// diverged and no fast-forward is possible (service/wiki.ts). The console shows its own
// fork-conflict remedy for exactly that case, so the two say it the same way once. It is a
// marker, not copy.
export const WIKI_FORK_CONFLICT_MARK = '分叉'; // i18n-ignore

// The name the Wiki MCP is installed under on a machine (docs/deploy.md), by which a round
// tycho sends turns it off.
export const WIKI_MCP = 'tycho-wiki';

// What a Wiki MCP token may do. Reading and writing are two grants (§4.3); a review round is
// given `read` alone.
export const WIKI_GRANTS = ['read', 'write'] as const;
export type WikiTokenGrant = (typeof WIKI_GRANTS)[number];

// The four tools, whatever is speaking them: the Router, a project's Lead, or the Worker's MCP.
export const WIKI_TOOL_NAMES = ['list_wiki', 'search_wiki', 'read_wiki', 'write_wiki'] as const;
export type WikiToolName = (typeof WIKI_TOOL_NAMES)[number];

export const wikiMcpInstructions = (): string => t('sh.wiki.mcp.instructions');

// What the tools say when there is nothing, so that "nothing here" is never mistaken for
// "the service did not answer" (§4.3).
export const notFoundInScope = (): string => t('sh.wiki.notFoundInScope');
export const serviceUnavailable = (): string => t('sh.wiki.serviceUnavailable');


export function wikiCitation(vaultId: string, pageId: string, commit?: string | null): string {
  const short = commit ? `@${commit.slice(0, 8)}` : '';
  return `${WIKI_REF_PREFIX}${vaultId}/${pageId}${short}`;
}

export function parseWikiCitation(raw: string): { vaultId: string; pageId: string; commit?: string } | null {
  if (!raw.startsWith(WIKI_REF_PREFIX)) return null;
  const rest = raw.slice(WIKI_REF_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  const vaultId = rest.slice(0, slash).trim();
  const tail = rest.slice(slash + 1).trim();
  if (!vaultId || !tail) return null;
  const at = tail.lastIndexOf('@');
  if (at > 0) {
    const pageId = tail.slice(0, at).trim();
    const commit = tail.slice(at + 1).trim();
    if (!pageId) return null;
    return { vaultId, pageId, ...(commit ? { commit } : {}) };
  }
  return { vaultId, pageId: tail };
}

export interface ParsedWikiMarkdown extends WikiFrontmatter {
  page_id: string;
  title: string;
  summary: string;
  body: string;
  owner: string;
  scope: string;
  status: WikiPageStatus;
  review_after: string | null;
  superseded_by: string | null;
  search_phrases: string[];
  sources: string[];
  links: string[];
  locked_sections: string[];
  has_frontmatter: boolean;
  raw_frontmatter: string;
  boundary_fields: WikiBoundaryField[];
}

const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:\.git)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Normalizes a user-supplied Wiki remote (`owner/repo`, HTTPS/SSH Git URL, or `file://` URL)
// while rejecting embedded credentials (`https://user:pass@...`) or control characters.
export function normalizeWikiRemoteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new Error(t('sh.wiki.remote.invalidChars'));
  }
  const shorthand = GITHUB_SHORTHAND_RE.exec(trimmed);
  if (shorthand) {
    return `https://github.com/${shorthand[1]}/${shorthand[2]}.git`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(t('sh.wiki.remote.invalidUrl', { url: trimmed }));
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error(t('sh.wiki.remote.embeddedCredentials'));
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath || cleanPath === '/') throw new Error(t('sh.wiki.remote.missingPath', { url: trimmed }));
    const suffix = parsed.hostname.toLowerCase() === 'github.com' && !cleanPath.endsWith('.git') ? '.git' : '';
    return `${parsed.protocol}//${parsed.host}${cleanPath}${suffix}`;
  }
  if (/^(?:git@[\w.-]+:[\w./-]+|ssh:\/\/[^\s]+|file:\/\/[^\s]+)$/i.test(trimmed)) {
    if (/^ssh:\/\/[^/]*:[^/]*@/i.test(trimmed)) {
      throw new Error(t('sh.wiki.remote.embeddedPassword'));
    }
    return trimmed;
  }
  throw new Error(t('sh.wiki.remote.unsupportedFormat'));
}

export function isGitHubHttpsUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com';
  } catch {
    return false;
  }
}

const MAX_WIKI_PATH_PREFIXES = 20;

export function normalizeWikiDefaultAccess(raw: unknown, fallback: WikiDefaultAccess = 'granted_only'): WikiDefaultAccess {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === 'granted_only' || raw === 'all_projects') return raw;
  throw new Error(t('sh.wiki.defaultAccess.invalid', { value: String(raw) }));
}

// Normalizes optional directory/file prefixes (`env/`, `domains/cluster/`, `index.md`) used to
// scope a Wiki vault's global default access or an explicit per-project grant.
export function normalizeWikiPathPrefixes(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const items: string[] = Array.isArray(raw)
    ? raw.map((item) => (typeof item === 'string' ? item : String(item)))
    : typeof raw === 'string'
      ? raw.split(/[,\n;]+/)
      : (() => { throw new Error(t('sh.wiki.prefix.invalid', { prefix: String(raw) })); })();
  const out = new Set<string>();
  for (const part of items) {
    const trimmed = part.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    if (!trimmed) continue;
    if (trimmed === '*' || trimmed === './' || trimmed === '.') return [];
    if (trimmed.includes('..') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new Error(t('sh.wiki.prefix.invalid', { prefix: part.trim() }));
    }
    const normalized = /\.md$/i.test(trimmed) ? trimmed : (trimmed.endsWith('/') ? trimmed : `${trimmed}/`);
    if (normalized.length > 160) {
      throw new Error(t('sh.wiki.prefix.invalid', { prefix: part.trim() }));
    }
    out.add(normalized);
    if (out.size > MAX_WIKI_PATH_PREFIXES) {
      throw new Error(t('sh.wiki.prefix.tooMany', { max: MAX_WIKI_PATH_PREFIXES }));
    }
  }
  return [...out].sort();
}

export function wikiPathMatchesPrefixes(path: string, prefixes: readonly string[]): boolean {
  if (prefixes.length === 0) return true;
  const normPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
  return prefixes.some((prefix) => (prefix.endsWith('/') ? normPath.startsWith(prefix) : normPath === prefix));
}

// The room a path belongs to: `projects/<project>/...` is one project's own room inside a shared
// vault (the vault's write rules name `projects/{project_slug}/`). Everything else — `global/`,
// `env/`, `playbooks/`, `domains/`, `index.md`, `SCHEMA.md`, and a file sitting directly under
// `projects/` — is shared and belongs to no room.
export function wikiPathRoom(path: string): string | null {
  const normPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
  const match = /^projects\/([^/]+)\//.exec(normPath);
  return match ? match[1]! : null;
}

// What a caller may reach inside one mounted Wiki vault. It is not a grant field and not a tool
// argument: the entrance decides it from the ledger's own inbound batch (`projectMessageOriginOf`,
// the Host's stamp) and hands it to the read paths, so nothing a model sends can widen it.
//
//   `project` — an external, untrusted inbound turn (a colleague `@`-ing the bot in a bound group
//               chat, an external webhook, or a turn that inherited `external` through
//               `message_project`): reads stay inside the grant's own directories and this
//               project's room, and a request that names anything else is refused outright.
//   `vault`   — every other turn (owner and internal turns, the Worker's own per-round MCP): the
//               mounted vault is readable on demand. Only the default injection, the default
//               catalog and the default search stay at the project's own scope, which is what
//               keeps the context signal-to-noise ratio (and the KV cache) where it was.
//
// The physical boundary is the vault: a Wiki repository this project is not mounted on stays
// unreadable, unsarchable and unwritable whatever the scope says.
export type WikiReadScope = 'vault' | 'project';

// Whether one project's grant reaches a path: the grant's own directory prefixes, minus the one
// invariant no grant can widen. An empty prefix list means every path of the vault — and never
// another project's room, which the default scope keeps out of the context and out of an external
// turn's reach.
//
// `scope: 'vault'` is the on-demand read of the whole mounted vault that a trusted turn gets: it is
// passed only where a caller explicitly names one page, one directory or a wider search — never by
// anything that injects knowledge by default.
export function wikiProjectReachesPath(
  path: string,
  projectId: string,
  prefixes: readonly string[],
  opts: { readScope?: WikiReadScope } = {},
): boolean {
  if (opts.readScope === 'vault') return true;
  const room = wikiPathRoom(path);
  if (room !== null && room !== projectId) return false;
  return wikiPathMatchesPrefixes(path, prefixes);
}

// The strict half, for what the context is built from and for what an external turn may read: the
// page's own `projects` whitelist still decides inside the project's scope. Kept as its own name so
// a default-injection path cannot accidentally ask the widened question.
export function wikiPageVisibleToProject(page: { path: string; status: string; projects?: string[] },
  projectId: string, prefixes: readonly string[]): boolean {
  return page.status !== 'deprecated' && wikiPageReadableByProject(page, projectId, prefixes);
}

// The same question without the status half: may this project read this page at all. Deprecation is
// not an authorization fact (reading one page by its id answers with it, `service/wiki.ts`), so a
// list and a read agree. An explicit ask that leaves the project's own scope — a citation of
// another project's room, a `path_prefix` beyond it, `include_other_rooms` — lifts the page's own
// `projects` whitelist with it, because "read this page" is exactly what naming it means; inside
// the project's own scope the whitelist still decides.
export function wikiPageReadableByProject(
  page: { path: string; projects?: string[] },
  projectId: string,
  prefixes: readonly string[],
  opts: { readScope?: WikiReadScope } = {},
): boolean {
  if (opts.readScope === 'vault') return true;
  return wikiProjectReachesPath(page.path, projectId, prefixes) && wikiProjectMatches(page.projects, projectId);
}

// Strips a leading Markdown `# H1` heading when it duplicates the page's canonical title so
// editorial readers render a single clean document header without double-stacked titles.
export function stripDuplicateLeadingH1(title: string, body: string): string {
  const norm = normalizeLineEndings(body);
  const match = /^\s*#\s+([^\n]+)(?:\n+|$)/.exec(norm);
  if (!match) return body;
  const clean = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  if (clean(match[1]!) !== clean(title)) return body;
  return norm.slice(match[0].length);
}

export interface WikiHeadingItem {
  level: 2 | 3;
  text: string;
  slug: string;
}

export function slugifyWikiHeading(text: string): string {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'section';
}

// Extracts top-level H2/H3 outline entries outside fenced code blocks for sticky in-page TOC.
export function extractWikiHeadings(body: string): WikiHeadingItem[] {
  const lines = normalizeLineEndings(body).split('\n');
  const items: WikiHeadingItem[] = [];
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length as 2 | 3;
    const text = match[2]!.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/`([^`]+)`/g, '$1').trim();
    if (!text) continue;
    const base = slugifyWikiHeading(text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    items.push({ level, text, slug: seen === 0 ? base : `${base}-${seen + 1}` });
  }
  return items;
}

const HUMAN_LOCKED_BLOCK_RE = /<!--\s*tycho:human-locked(?::[a-zA-Z0-9_.-]+)?\s*-->[\s\S]*?(?:<!--\s*\/tycho:human-locked\s*-->|$)/g;
const MY_NOTES_HEADING_RE = /^##[ \t]+My Notes[ \t]*$/gim;
const WIKILINK_RE = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

// Extracts protected human-authored blocks (`## My Notes` section and explicit
// `<!-- tycho:human-locked -->...<!-- /tycho:human-locked -->` regions) so automated
// proposals can never silently mutate or drop owner notes (ADR-006 / ADR-043 pattern).
export function extractHumanLockedSections(markdown: string): string[] {
  const text = normalizeLineEndings(markdown);
  const sections: string[] = [];

  for (const match of text.matchAll(HUMAN_LOCKED_BLOCK_RE)) {
    sections.push(match[0].trim());
  }

  for (const notesMatch of text.matchAll(MY_NOTES_HEADING_RE)) {
    const start = notesMatch.index;
    const afterHeading = text.slice(start + notesMatch[0].length);
    const nextH2 = /\n##\s+/.exec(afterHeading);
    const end = nextH2 ? start + notesMatch[0].length + nextH2.index : text.length;
    sections.push(text.slice(start, end).trim());
  }

  return sections;
}

// Returns the first missing or altered locked section if an automated update violated it.
export function findViolatedHumanLockedSection(originalMarkdown: string, proposedMarkdown: string): string | null {
  const original = extractHumanLockedSections(originalMarkdown);
  if (original.length === 0) return null;
  const proposed = extractHumanLockedSections(proposedMarkdown);
  for (const block of original) {
    const at = proposed.indexOf(block);
    if (at === -1) return block;
    proposed.splice(at, 1);
  }
  return null;
}

const YAML_KEY = /^(?:("(?:\\.|[^"\\\r\n])*"|'(?:''|[^'\r\n])*'|(?![-?:](?:[ \t]|$))[^\s#"'{}\[\],&*!|>%@`][^\r\n]*?)[ \t]*:(?=[ \t\r\n]|$)|([\w-]+)[ \t]*:)/;
const YAML_FIELDS = new RegExp(YAML_KEY.source, 'gm');

function yamlKey(match: RegExpExecArray): string {
  const key = (match[1] ?? match[2]!).trimEnd();
  if (key.startsWith("'")) return key.slice(1, -1).replaceAll("''", "'").toLowerCase();
  return (key.startsWith('"') ? yamlScalar(key) : key).toLowerCase();
}

function stripYamlComment(raw: string): string {
  const text = raw.trim();
  const quoted = /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')(?=[ \t]+#|$)/.exec(text);
  if (quoted) return quoted[0];
  return (text.startsWith('[') ? text.replace(/(\])[ \t]+#.*$/, '$1') : text.replace(/(?:^|[ \t]+)#.*$/, '')).trimEnd();
}

function yamlScalar(raw: string): string {
  const text = stripYamlComment(raw);
  if (/^(?:null|~)$/i.test(text)) return '';
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text) as string; } catch { /* Legacy YAML also accepts non-JSON escapes. */ }
  }
  return text.replace(/^['"]|['"]$/g, '');
}

function parseSimpleYamlList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    try {
      const list: unknown = JSON.parse(trimmed);
      if (Array.isArray(list) && list.every(item => typeof item === 'string')) return list;
    } catch { /* Unquoted YAML list items are allowed. */ }
    return trimmed
      .slice(1, -1)
      .split(',')
      .map(yamlScalar)
      .filter(Boolean);
  }
  return trimmed ? [yamlScalar(trimmed)] : [];
}

function frontmatterHeader(text: string) {
  const match = /^---[ \t]*(\r\n?|\n)([\s\S]*?)^---[ \t]*(?=\r|\n|$)/m.exec(text);
  if (!match || match.index !== 0) return null;
  const eol = match[1]!;
  const header = match[2]!;
  const end = match[0].length;
  const start = text.indexOf(eol) + eol.length;
  return { eol, header, start, end };
}

function frontmatterEntries(header: string) {
  const matches = [...header.matchAll(YAML_FIELDS)];
  return matches.map((match, i) => ({ key: yamlKey(match), start: match.index, end: matches[i + 1]?.index ?? header.length }));
}

// Inherit source slices, since the parsed fields do not represent arbitrary YAML values.
export function inheritWikiFrontmatter(raw: string, previousHeader: string): string {
  if (!previousHeader) return raw;
  const block = frontmatterHeader(raw);
  if (!block) {
    const eol = previousHeader.match(/\r\n?|\n/)?.[0] ?? '\n';
    return '---' + eol + previousHeader + '---' + eol + raw;
  }
  const positions = new Map(frontmatterEntries(block.header).map(entry => [entry.key, entry.start]));
  const insertions = new Map<number, string>();
  // Use the next shared field as the insertion point so inherited YAML aliases stay after
  // their anchors when an adjacent field is edited.
  let offset = block.header.length;
  for (const { key, start, end } of frontmatterEntries(previousHeader).toReversed()) {
    const present = positions.get(key);
    if (present !== undefined) offset = present;
    else insertions.set(offset, previousHeader.slice(start, end) + (insertions.get(offset) ?? ''));
  }
  let result = '';
  let start = 0;
  for (const [at, inherited] of [...insertions].sort(([a], [b]) => a - b)) {
    result += block.header.slice(start, at) + inherited;
    start = at;
  }
  return raw.slice(0, block.start) + result + raw.slice(block.start + start);
}

// Only named top-level fields are replaced. Keep the raw header and body slices so Git input
// outside those fields, including line endings in human notes, survives unchanged.
export function withWikiFrontmatter(raw: string, fields: Readonly<Record<string, string>>): string {
  const entries = Object.entries(fields);
  if (entries.length === 0) return raw;
  const block = frontmatterHeader(raw);
  const eol = block?.eol ?? raw.match(/\r\n?|\n/)?.[0] ?? '\n';
  const added = entries.map(([key, value]) => key + ': ' + JSON.stringify(value)).join(eol) + eol;
  if (!block) return '---' + eol + added + '---' + eol + raw;

  const replaced = frontmatterEntries(block.header).filter(entry => Object.hasOwn(fields, entry.key));
  let result = '';
  let start = 0;
  for (const entry of replaced) {
    result += block.header.slice(start, entry.start);
    start = entry.end;
  }
  return raw.slice(0, block.start) + result + block.header.slice(start) + added + raw.slice(block.start + block.header.length);
}

function parseFrontmatter(text: string) {
  const block = frontmatterHeader(text);
  const meta: Record<string, string | string[]> = Object.create(null);
  if (!block) return { meta, body: normalizeLineEndings(text), hasFrontmatter: false, rawFrontmatter: '' };

  const lines = normalizeLineEndings(block.header).split('\n');
  let currentListKey: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^[ \t]*(?:#|$)/.test(line)) continue;
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && currentListKey) {
      const val = yamlScalar(listItem[1]!);
      if (val) (meta[currentListKey] as string[]).push(val);
      continue;
    }
    const kv = YAML_KEY.exec(line);
    currentListKey = null;
    if (!kv) continue;
    const key = yamlKey(kv);
    const rawVal = stripYamlComment(line.slice(kv[0].length));
    if (rawVal === '') {
      meta[key] = [];
      currentListKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      meta[key] = parseSimpleYamlList(rawVal);
    } else if (/^[|>]-?$/.test(rawVal)) {
      const content: string[] = [];
      while (i + 1 < lines.length && /^[ \t]|^$/.test(lines[i + 1]!)) {
        content.push(lines[++i]!.trimStart());
      }
      meta[key] = content.join(rawVal.startsWith('|') ? '\n' : ' ').trim();
    } else {
      meta[key] = yamlScalar(rawVal);
    }
  }
  return { meta, body: normalizeLineEndings(text.slice(block.end)).replace(/^\n/, ''), hasFrontmatter: true, rawFrontmatter: block.header };
}

function defaultPageIdFromPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+/, '');
}

function extractTitle(body: string, fallback: string): string {
  const m = /^#\s+(.+)$/m.exec(body);
  return m ? m[1]!.trim() : fallback;
}

function extractSummary(body: string): string {
  const stripped = body
    .replace(/^#.*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim();
  const firstPara = stripped.split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
  return firstPara.slice(0, 240);
}

export function extractWikiLinks(body: string): string[] {
  const links = new Set<string>();
  for (const match of body.matchAll(WIKILINK_RE)) {
    const target = match[1]?.trim();
    if (target) links.add(target);
  }
  return [...links].sort();
}

// A `[[target]]` or `[[target|alias]]` as plain text, split so a reader can turn it into
// something clickable. The scan is the same pattern `extractWikiLinks` reads, so "this page
// links to X" and "the reader can click X" can never drift apart. Only text nodes are ever
// passed in, so brackets inside a fenced block or an inline code span are left alone.
export type WikiLinkSegment = { text: string } | { target: string; label: string };

export function splitWikiLinks(text: string): WikiLinkSegment[] {
  const segments: WikiLinkSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(WIKILINK_RE)) {
    const at = match.index;
    const parts = match[0].slice(2, -2).split('|');
    const target = (parts[0] ?? '').split('#')[0]!.trim();
    if (!target) continue;
    const alias = parts.slice(1).join('|').trim();
    if (at > last) segments.push({ text: text.slice(last, at) });
    segments.push({ target, label: alias === '' ? target : alias });
    last = at + match[0].length;
  }
  if (segments.length === 0) return [{ text }];
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments;
}

// One batch approval's outcome for one proposal. `stale` is the page having moved under the
// proposal (service/wiki.ts's own `stale_snapshot`); `failed` is anything else, with the reason
// kept so the owner sees which proposal was left behind and why.
export interface WikiApprovalResult {
  id: string;
  page_id: string;
  path: string;
  title: string;
  outcome: 'approved' | 'stale' | 'failed';
  reason?: string;
  commit?: string | null;
  pushed?: boolean;
  push_error?: string;
}

export function parseWikiMarkdown(path: string, rawContent: string): ParsedWikiMarkdown {
  const { meta, body, hasFrontmatter, rawFrontmatter } = parseFrontmatter(rawContent);
  const strOf = (key: string): string => {
    const v = meta[key];
    return typeof v === 'string' ? v.trim() : Array.isArray(v) ? v.join(', ').trim() : '';
  };
  const listOf = (key: string): string[] => {
    const v = meta[key];
    if (Array.isArray(v)) return v.map((s) => s.trim()).filter(Boolean);
    if (typeof v === 'string' && v.trim()) return v.startsWith('[') && v.endsWith(']') ? parseSimpleYamlList(v) : [v.trim()];
    return [];
  };
  const fallbackId = defaultPageIdFromPath(path);
  const pageId = strOf('id') || fallbackId;
  const title = strOf('title') || extractTitle(body, pageId);
  const summary = strOf('summary') || strOf('when_to_use') || extractSummary(body);
  const rawStatus = strOf('status').toLowerCase();
  const status: WikiPageStatus = (WIKI_PAGE_STATUSES as readonly string[]).includes(rawStatus)
    ? (rawStatus as WikiPageStatus)
    : 'active';

  const rawReviewAfter = strOf('review_after');
  const reviewAfter = ISO_DATE_RE.test(rawReviewAfter) ? rawReviewAfter : null;
  const supersededBy = strOf('superseded_by') || null;

  return {
    page_id: pageId,
    title,
    summary,
    body,
    owner: strOf('owner'),
    scope: strOf('scope'),
    status,
    review_after: reviewAfter,
    superseded_by: supersededBy,
    // As many phrases as the page's own frontmatter holds: this is the metadata the index, the
    // read and the write round-trip are all built from, so any limit here would be a loss every
    // one of them inherits (a display that needs one sets its own, in the display).
    search_phrases: listOf('search_phrases'),
    sources: listOf('sources'),
    links: extractWikiLinks(body),
    locked_sections: extractHumanLockedSections(rawContent),
    loading: strOf('loading') === 'resident' ? 'resident' : 'on_demand',
    ...(meta.projects !== undefined ? { projects: [...new Set(listOf('projects'))] } : {}),
    ...(meta.machines !== undefined ? { machines: [...new Set(listOf('machines'))] } : {}),
    ...(strOf('migrated_from') ? { migrated_from: strOf('migrated_from') } : {}),
    has_frontmatter: hasFrontmatter,
    raw_frontmatter: rawFrontmatter,
    boundary_fields: WIKI_BOUNDARY_FIELDS.filter(key => Object.hasOwn(meta, key)),
  };
}
