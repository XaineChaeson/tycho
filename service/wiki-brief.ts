// Build one round's Wiki input from immutable Git objects. Authorization can change while Git is reading.
import { createHash } from 'node:crypto';
import { isGlobalWikiPage, normalizeWikiPathPrefixes, wikiCitation, wikiPathMatchesPrefixes, wikiProjectMatches } from '../shared/wiki.ts';
import type { KnowledgeLimits } from './knowledge.ts';
import type { WikiPageRef, WikiService } from './wiki.ts';

type WikiReader = Pick<WikiService, 'ensureDefaultVault' | 'projectVaultGrants' | 'pagesAtCommit' | 'readPageForSession'>;
type Grant = ReturnType<WikiReader['projectVaultGrants']>[number];
type Limits = Pick<KnowledgeLimits, 'entryBytes' | 'briefBytes' | 'snapshotBytes'>;

interface WikiScope {
  projectId: string;
  machineId?: string;
  pathPrefixes?: readonly string[];
  today?: string;
}

interface FrozenPage {
  ref: WikiPageRef;
  vault: Grant;
  global: boolean;
  projectOnly: boolean;
  overdue: boolean;
  body?: string;
  clipped?: boolean;
}

interface WikiFile {
  path: string;
  text: string;
  vault_id: string;
  page_id: string;
  commit_sha: string;
}

interface FittedWiki {
  pins: { vault_id: string; effective_commit: string }[];
  sections: string;
  files: WikiFile[];
  warning?: string;
}

const size = (text: string) => Buffer.byteLength(text, 'utf8');
const singleLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const cutoff = '…（Tycho 已截断）';

function prefix(text: string, bytes: number): string {
  if (bytes <= 0) return '';
  if (size(text) <= bytes) return text;
  const data = Buffer.from(text);
  let end = bytes;
  while (end > 0 && (data[end]! & 0xc0) === 0x80) end--;
  return data.subarray(0, end).toString('utf8');
}

function fitBody(text: string, bytes: number): string {
  if (size(text) <= bytes) return text;
  if (bytes <= size(cutoff)) return prefix(cutoff, bytes);
  return prefix(text, bytes - size(cutoff)) + cutoff;
}

function scoped(ref: WikiPageRef, vault: Grant, scope: WikiScope, leadPrefixes: readonly string[]) {
  return ref.status !== 'deprecated'
    && wikiPathMatchesPrefixes(ref.path, vault.effective_path_prefixes)
    && wikiPathMatchesPrefixes(ref.path, leadPrefixes)
    && wikiProjectMatches(ref.projects, scope.projectId)
    && (ref.machines === undefined || (scope.machineId !== undefined && ref.machines.includes(scope.machineId)));
}

export async function fitWikiForRound(wiki: WikiReader, scope: WikiScope, limits: Limits, hasWikiMcp: boolean): Promise<FittedWiki> {
  const leadPrefixes = normalizeWikiPathPrefixes(scope.pathPrefixes);
  wiki.ensureDefaultVault();
  const grants = wiki.projectVaultGrants(scope.projectId);
  const today = scope.today ?? new Date().toISOString().slice(0, 10);
  const pages: FrozenPage[] = [];

  for (const vault of grants) {
    const commit = vault.effective_commit;
    if (!commit) continue;
    for (const ref of await wiki.pagesAtCommit(vault.id, vault.repo_path, commit)) {
      if (!scoped(ref, vault, scope, leadPrefixes)) continue;
      const global = isGlobalWikiPage(ref.path, ref, vault);
      const projectOnly = !global && (ref.projects === undefined
        ? ref.path.startsWith('projects/' + scope.projectId + '/')
        : ref.projects.length === 1 && ref.projects[0] === scope.projectId);
      pages.push({ vault, ref, global, projectOnly, overdue: !!ref.review_after && ref.review_after < today });
    }
  }

  pages.sort((a, b) => Number(b.global) - Number(a.global) || a.vault.id.localeCompare(b.vault.id) || a.ref.path.localeCompare(b.ref.path));
  let snapshotBytes = limits.snapshotBytes;
  for (const page of pages) {
    const { ref, vault } = page;
    if (ref.loading !== 'resident' && (hasWikiMcp || !page.projectOnly || snapshotBytes <= 0)) continue;
    const blob = await wiki.readPageForSession(vault.id, ref.page_id, { projectId: scope.projectId, commit: ref.commit_sha });
    if (blob.path !== ref.path || blob.commit_sha !== ref.commit_sha) throw new Error('Wiki 页面与冻结的提交或路径不一致');
    const budget = ref.loading === 'resident' ? limits.entryBytes : Math.min(limits.entryBytes, snapshotBytes);
    page.body = fitBody(blob.body, budget);
    page.clipped = page.body !== blob.body;
    if (ref.loading !== 'resident') snapshotBytes -= page.clipped ? budget : size(page.body);
  }

  // A publication can advance without moving our snapshot. A revocation or a new pin applies immediately.
  const current = new Map(wiki.projectVaultGrants(scope.projectId).map((vault) => [vault.id, vault]));
  const pins: FittedWiki['pins'] = [];
  for (const vault of grants) {
    const now = current.get(vault.id);
    if (!now || !vault.effective_commit || (now.grant.pinned_commit && now.grant.pinned_commit !== vault.effective_commit)) continue;
    pins.push({ vault_id: vault.id, effective_commit: vault.effective_commit });
  }
  const allowed = new Set(pins.map((pin) => pin.vault_id));
  const ready = pages.filter(({ ref, vault }) => allowed.has(vault.id) && scoped(ref, current.get(vault.id)!, scope, leadPrefixes));
  return { pins, ...render(ready, limits, hasWikiMcp) };
}

function render(pages: FrozenPage[], limits: Limits, hasWikiMcp: boolean): Omit<FittedWiki, 'pins'> {
  const warning = '> Wiki 超出预算，部分正文或目录已缩短。';
  let adjusted = false;
  const rows = pages.map((page) => {
    const { vault, ref } = page;
    const cite = wikiCitation(vault.id, ref.page_id, ref.commit_sha);
    const label = singleLine(ref.title) + '（' + singleLine(cite) + '）' + (page.overdue ? ' [待复核]' : '');
    if (page.clipped) adjusted = true;
    return { page, label, body: page.body ?? '', resident: ref.loading === 'resident', line: '- ' + label + ' ' + singleLine(ref.summary) };
  });
  const headings = [...new Map(pages.map(({ vault }) => [vault.id, singleLine(vault.name) + ' @ ' + vault.effective_commit])).values()];
  const residentText = (row: typeof rows[number]) => '### ' + row.label + '\n' + row.body;
  const catalog = () => rows.filter((row) => !row.resident).map((row) => row.line);
  function groups() {
    const counts = new Map<string, { count: number; overdue: number }>();
    for (const { page, resident } of rows) {
      if (resident) continue;
      const { path } = page.ref;
      const directory = path.includes('/') ? path.slice(0, path.indexOf('/') + 1) : '/';
      const label = singleLine(page.vault.name) + ' / ' + singleLine(directory);
      const count = counts.get(label) ?? { count: 0, overdue: 0 };
      count.count++;
      if (page.overdue) count.overdue++;
      counts.set(label, count);
    }
    return [...counts].map(([label, { count, overdue }]) => '- ' + label + ' · ' + count + ' 页' + (overdue ? '（' + overdue + ' 页待复核）' : ''));
  }
  const parts = (lines: string[]) => [
    ...(adjusted ? [warning] : []), ...(headings.length ? ['## Wiki', ...headings] : []),
    ...rows.filter((row) => row.resident).map(residentText), ...lines,
  ];
  let folded = false;
  if (size(catalog().join('\n')) > limits.briefBytes) {
    folded = adjusted = true;
  }
  let used = size(parts(folded ? groups() : catalog()).join('\n'));
  if (used > limits.briefBytes) {
    if (!adjusted) used += size(warning) + 1;
    adjusted = true;
    const descending = rows.filter((row) => row.resident).sort((a, b) => size(b.body) - size(a.body));
    for (const row of descending) {
      if (used <= limits.briefBytes) break;
      row.resident = false;
      used += folded ? -size(residentText(row)) : size(row.line) - size(residentText(row));
    }
  }

  const files: WikiFile[] = [];
  let available = limits.snapshotBytes;
  for (const row of rows) {
    const { ref, vault } = row.page;
    if (hasWikiMcp || row.resident || !row.page.projectOnly) continue;
    if (!available || row.page.body === undefined || (!row.body && row.page.clipped) || (size(row.body) > available && available <= size(cutoff))) {
      adjusted = true;
      continue;
    }
    const text = fitBody(row.page.body, Math.min(available, limits.entryBytes));
    if (text !== row.page.body) adjusted = true;
    available -= size(text);
    // Page identifiers and Git paths are user-controlled; never use either as a local filename.
    const key = createHash('sha256').update(JSON.stringify([vault.id, ref.commit_sha, ref.path])).digest('hex');
    const path = 'wiki/' + key + '.md';
    files.push({ path, text, vault_id: vault.id, page_id: ref.page_id, commit_sha: ref.commit_sha });
    row.line += '（快照 ' + path + '）';
  }
  let blocks = parts(folded ? groups() : catalog());
  if (size(blocks.join('\n')) > limits.briefBytes) {
    adjusted = true;
    blocks = parts(groups());
  }
  // Never hand an executor half a citation, snapshot path, or commit.
  let remaining = limits.briefBytes;
  const kept: string[] = [];
  for (const block of blocks) {
    const cost = size(block) + (kept.length ? 1 : 0);
    if (cost > remaining) continue;
    kept.push(block);
    remaining -= cost;
  }
  return { sections: kept.join('\n'), files, ...(adjusted ? { warning } : {}) };
}

export function routerWiki(wiki: WikiReader, scope: WikiScope, limits: Limits): Promise<FittedWiki> {
  return fitWikiForRound(wiki, scope, limits, true);
}

