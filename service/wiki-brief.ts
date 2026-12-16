// Build one round's Wiki input from immutable Git objects. Authorization can change while Git is reading.
import { createHash } from 'node:crypto';
import { isGlobalWikiPage, normalizeWikiPathPrefixes, wikiCitation, wikiPathMatchesPrefixes, wikiPageVisibleToProject } from '../shared/wiki.ts';
import type { ContextEffectiveMode, ContextFitDiagnostic, ContextFitDiagnostics } from '../shared/collaboration.ts';
import type { WikiLimits } from './wiki-limits.ts';
import type { WikiPageRef, WikiService } from './wiki.ts';

type WikiReader = Pick<WikiService, 'ensureDefaultVault' | 'projectVaultGrants' | 'pagesAtCommit' | 'readPageForSession'>;
type Grant = ReturnType<WikiReader['projectVaultGrants']>[number];
type Limits = WikiLimits;

interface WikiScope {
  projectId: string;
  machineId?: string;
  // A domain lead's own read scope. It is a priority boost, never a filter: a page the lead
  // named sorts first and survives a tight budget first, and a project's resident pages and the
  // shared `env/`/`playbooks/` pages stay visible whatever the lead asked for (P0-2).
  pathPrefixes?: readonly string[];
  today?: string;
  // Asked for by the console's context preview, which explains what was fitted and why. A round
  // itself never asks: the snapshot records what was delivered, not the budget it was fitted to.
  diagnostics?: boolean;
  readOnly?: boolean;
}

interface FrozenPage {
  ref: WikiPageRef;
  vault: Grant;
  global: boolean;
  projectOnly: boolean;
  overdue: boolean;
  // The lead's scope names this page: it goes to the front of its section.
  boosted: boolean;
  // A host round that filters by no machine still reads which machines a page is meant for.
  machineNote: string;
  body?: string;
  clipped?: boolean;
  // The page's whole body before Tycho's cut, for the preview's diagnostics only.
  rawBytes?: number;
}

interface WikiFile {
  path: string;
  text: string;
  vault_id: string;
  page_id: string;
  commit_sha: string;
}

// One page as the rendering carries it, with what the fitting did to it. `resident` is mutated by
// the fitting (a resident body folded to a catalog line), so a row is not a frozen value.
interface WikiRow {
  page: FrozenPage;
  label: string;
  body: string;
  resident: boolean;
  line: string;
  folded: boolean;
  snapshotBytes?: number;
  file?: WikiFile;
}

export interface PreviewPage {
  vault_id: string;
  path: string;
  title: string;
  commit: string;
  mode: 'resident' | 'catalog_index' | 'directory_count';
  body?: string;
  summary?: string;
  chars: number;
}

interface FittedWiki {
  projection?: { resident: string; catalog: string; pages: PreviewPage[] };
  pins: { vault_id: string; effective_commit: string }[];
  sections: string;
  files: WikiFile[];
  index?: string;
  warning?: string;
  diagnostics?: ContextFitDiagnostics;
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

// Cut a text to a UTF-8 byte budget on a character boundary, saying Tycho did it. One cut mark
// for everything a round's brief carries, whether the material is a page or a skill (§4.1).
export function fittedText(text: string, bytes: number): string {
  if (size(text) <= bytes) return text;
  if (bytes <= size(cutoff)) return prefix(cutoff, bytes);
  return prefix(text, bytes - size(cutoff)) + cutoff;
}

// Who may read a page at all. A lead's own prefixes are deliberately absent: they order the
// reading, they do not decide it. The room invariant is part of it: another project's
// `projects/<room>/` is out whatever the grant says (`wikiProjectReachesPath`).
function scoped(ref: WikiPageRef, vault: Grant, scope: WikiScope) {
  return wikiPageVisibleToProject(ref, scope.projectId, vault.effective_path_prefixes)
    // A round that runs on one machine sees only what that machine may run. The host's own
    // Router and Leads have no machine of their own: they see every page, and the machines a
    // page is meant for are written on its line so the boundary is not lost (P0-4).
    && (scope.machineId === undefined || ref.machines === undefined || ref.machines.includes(scope.machineId));
}

// The machines a page is meant for, said on the page's own line when the reader has no machine of
// its own — the host's Router and Leads (P0-4). A reader that is a machine gets nothing: the filter
// has already decided for it. One vocabulary, so the brief and the Router's material agree.
export function wikiMachineNote(machines: readonly string[] | undefined, machineId: string | undefined): string {
  if (machineId !== undefined || machines === undefined || machines.length === 0) return '';
  return ' [仅限机器: ' + machines.map(singleLine).join('、') + ']';
}

function machineNoteOf(ref: WikiPageRef, scope: WikiScope): string {
  return wikiMachineNote(ref.machines, scope.machineId);
}

export async function fitWikiForRound(wiki: WikiReader, scope: WikiScope, limits: Limits, hasWikiMcp: boolean): Promise<FittedWiki> {
  const leadPrefixes = normalizeWikiPathPrefixes(scope.pathPrefixes);
  if (!scope.readOnly) await wiki.ensureDefaultVault();
  const grants = wiki.projectVaultGrants(scope.projectId);
  const today = scope.today ?? new Date().toISOString().slice(0, 10);
  const pages: FrozenPage[] = [];

  for (const vault of grants) {
    const commit = vault.effective_commit;
    if (!commit) continue;
    for (const ref of await wiki.pagesAtCommit(vault.id, vault.repo_path, commit, scope.readOnly)) {
      if (!scoped(ref, vault, scope)) continue;
      const global = isGlobalWikiPage(ref.path, ref, vault);
      const projectOnly = !global && (ref.projects === undefined
        ? ref.path.startsWith('projects/' + scope.projectId + '/')
        : ref.projects.length === 1 && ref.projects[0] === scope.projectId);
      pages.push({
        vault, ref, global, projectOnly, overdue: !!ref.review_after && ref.review_after < today,
        boosted: leadPrefixes.length > 0 && wikiPathMatchesPrefixes(ref.path, leadPrefixes),
        machineNote: machineNoteOf(ref, scope),
      });
    }
  }

  pages.sort((a, b) => Number(b.boosted) - Number(a.boosted)
    || Number(b.global) - Number(a.global)
    || a.vault.id.localeCompare(b.vault.id) || a.ref.path.localeCompare(b.ref.path));
  let snapshotBytes = limits.snapshotBytes;
  for (const page of pages) {
    const { ref, vault } = page;
    if (ref.loading !== 'resident' && (hasWikiMcp || !page.projectOnly || snapshotBytes <= 0)) continue;
    const blob = await wiki.readPageForSession(vault.id, ref.page_id, { projectId: scope.projectId, commit: ref.commit_sha, readOnly: scope.readOnly === true });
    if (blob.path !== ref.path || blob.commit_sha !== ref.commit_sha) throw new Error('Wiki 页面与冻结的提交或路径不一致');
    const budget = ref.loading === 'resident' ? limits.entryBytes : Math.min(limits.entryBytes, snapshotBytes);
    page.rawBytes = size(blob.body);
    page.body = fittedText(blob.body, budget);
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
  const ready = pages.filter(({ ref, vault }) => allowed.has(vault.id) && scoped(ref, current.get(vault.id)!, scope));
  return { pins, ...render(ready, limits, hasWikiMcp, scope.diagnostics === true) };
}

function render(pages: FrozenPage[], limits: Limits, hasWikiMcp: boolean, diagnostics: boolean): Omit<FittedWiki, 'pins'> {
  const warning = '> Wiki 超出预算，部分正文或目录已缩短。';
  let adjusted = false;
  const rows: WikiRow[] = pages.map((page) => {
    const { vault, ref } = page;
    const cite = wikiCitation(vault.id, ref.page_id, ref.commit_sha);
    const label = singleLine(ref.title) + '（' + singleLine(cite) + '）' + (page.overdue ? ' [待复核]' : '') + page.machineNote;
    if (page.clipped) adjusted = true;
    return {
      page, label, body: page.body ?? '', resident: ref.loading === 'resident',
      line: '- ' + label + ' ' + singleLine(ref.summary),
      // How this row's text left the fitting, for the preview's own report.
      folded: false,
    };
  });
  const headings = [...new Map(pages.map(({ vault }) => [vault.id, singleLine(vault.name) + ' @ ' + vault.effective_commit])).values()];
  const residentText = (row: WikiRow) => '### ' + row.label + '\n' + row.body;
  const catalog = (): { rows: WikiRow[]; text: string }[] =>
    rows.filter((row) => !row.resident).map((row) => ({ rows: [row], text: row.line }));
  function groups(): { rows: WikiRow[]; text: string }[] {
    const counts = new Map<string, { rows: WikiRow[]; overdue: number }>();
    for (const row of rows) {
      if (row.resident) continue;
      const { path } = row.page.ref;
      const directory = path.includes('/') ? path.slice(0, path.indexOf('/') + 1) : '/';
      const label = singleLine(row.page.vault.name) + ' / ' + singleLine(directory);
      const count = counts.get(label) ?? { rows: [], overdue: 0 };
      count.rows.push(row);
      if (row.page.overdue) count.overdue++;
      counts.set(label, count);
    }
    return [...counts].map(([label, { rows: group, overdue }]) =>
      ({ rows: group, text: '- ' + label + ' · ' + group.length + ' 页' + (overdue ? '（' + overdue + ' 页待复核）' : '') }));
  }
  // Each entry is one block of the brief, and the rows it speaks for: the final cut keeps or drops
  // whole blocks, so a page's fate is exactly its block's — a group line speaks for every page it
  // counts, and a warning or a heading speaks for none.
  const blocksOf = (lines: { rows: WikiRow[]; text: string }[]): { rows: WikiRow[]; text: string }[] => [
    ...(adjusted ? [{ rows: [], text: warning }] : []),
    ...(headings.length ? ['## Wiki', ...headings].map((text) => ({ rows: [], text })) : []),
    ...rows.filter((row) => row.resident).map((row) => ({ rows: [row], text: residentText(row) })),
    ...lines,
  ];
  let folded = false;
  if (size(catalog().map((line) => line.text).join('\n')) > limits.briefBytes) {
    folded = adjusted = true;
  }
  let used = size(blocksOf(folded ? groups() : catalog()).map((block) => block.text).join('\n'));
  if (used > limits.briefBytes) {
    if (!adjusted) used += size(warning) + 1;
    adjusted = true;
    const descending = rows.filter((row) => row.resident).sort((a, b) => size(b.body) - size(a.body));
    for (const row of descending) {
      if (used <= limits.briefBytes) break;
      row.resident = false;
      row.folded = true;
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
    const text = fittedText(row.page.body, Math.min(available, limits.entryBytes));
    if (text !== row.page.body) adjusted = true;
    available -= size(text);
    // Page identifiers and Git paths are user-controlled; never use either as a local filename.
    const key = createHash('sha256').update(JSON.stringify([vault.id, ref.commit_sha, ref.path])).digest('hex');
    const path = 'wiki/' + key + '.md';
    row.file = { path, text, vault_id: vault.id, page_id: ref.page_id, commit_sha: ref.commit_sha };
    files.push(row.file);
    row.snapshotBytes = size(text);
    row.line += '（快照 ' + path + '）';
  }
  let blocks = blocksOf(folded ? groups() : catalog());
  if (size(blocks.map((block) => block.text).join('\n')) > limits.briefBytes) {
    adjusted = true;
    folded = true;
    blocks = blocksOf(groups());
  }
  // Never hand an executor half a citation, snapshot path, or commit.
  let remaining = limits.briefBytes;
  const kept: string[] = [];
  const projection = diagnostics ? { resident: '', catalog: '', pages: [] as PreviewPage[] } : undefined;
  const keptRows = new Set<WikiRow>();
  for (const block of blocks) {
    const cost = size(block.text) + (kept.length ? 1 : 0);
    if (cost > remaining) continue;
    if (projection) {
      const catalog = block.rows.length > 0 && !block.rows[0]!.resident;
      projection[catalog ? 'catalog' : 'resident'] += (kept.length ? '\n' : '') + block.text;
      for (const row of block.rows) {
        const { ref, vault } = row.page;
        projection.pages.push({ vault_id: vault.id, path: ref.path, title: ref.title, commit: ref.commit_sha,
          mode: row.resident ? 'resident' : folded ? 'directory_count' : 'catalog_index',
          chars: Array.from(row.resident ? row.body : block.text).length, ...(row.resident ? { body: row.body } : { summary: folded ? block.text : singleLine(ref.summary) }) });
      }
    }
    kept.push(block.text);
    remaining -= cost;
    for (const row of block.rows) keptRows.add(row);
  }
  // Group rows hide all filenames. Fit each page together with its index entry,
  // including UTF-8 escaping, brackets and commas, before giving skills the rest.
  const entries: string[] = [];
  if (folded) {
    files.length = 0;
    let remainingBytes = limits.snapshotBytes;
    for (const row of rows) {
      if (!row.file) continue;
      const { path, vault_id, page_id, commit_sha, text } = row.file;
      const entry = JSON.stringify({ vault_id, page_id, commit_sha, path });
      const overhead = size(entry) + (entries.length ? 1 : 2);
      const space = remainingBytes - overhead;
      if (size(text) > space) {
        if (space <= size(cutoff)) {
          delete row.snapshotBytes;
          continue;
        }
        row.file.text = fittedText(text, space);
        row.snapshotBytes = size(row.file.text);
        row.page.clipped = true;
      }
      remainingBytes -= overhead + size(row.file.text);
      entries.push(entry);
      files.push(row.file);
    }
  }
  const index = entries.length ? '[' + entries.join(',') + ']' : '';
  const sections = kept.join('\n');
  return {
    sections, files, ...(index ? { index } : {}), ...(projection ? { projection } : {}), ...(adjusted ? { warning } : {}),
    ...(diagnostics ? { diagnostics: wikiDiagnostics(rows, keptRows, sections, files, limits, hasWikiMcp, index) } : {}),
  };
}

// What each page of the scope became in this round's input, as the preview reports it. The byte
// counts are the authority; `effective_mode` says how the page reached the round at all.
function wikiDiagnostics(
  rows: readonly WikiRow[],
  keptRows: ReadonlySet<WikiRow>,
  sections: string,
  files: readonly WikiFile[],
  limits: Limits,
  hasWikiMcp: boolean, index: string,
): ContextFitDiagnostics {
  const entries: ContextFitDiagnostic[] = rows.map((row) => {
    const { ref } = row.page;
    const raw = row.page.rawBytes ?? size(row.page.body ?? '');
    let mode: ContextEffectiveMode;
    let reason: string | undefined;
    if (row.snapshotBytes !== undefined) {
      mode = row.page.clipped ? 'clipped' : 'snapshot_file';
      if (row.page.clipped) reason = '正文超出单条上限，已由 Tycho 截断后随快照送出';
    } else if (!keptRows.has(row)) {
      mode = 'dropped';
      reason = '说明预算不够，这一页没有进入本轮输入。' + (hasWikiMcp ? '可用 list_wiki/read_wiki 按需读。' : '未确认工具可用。');
    } else if (row.folded) {
      mode = 'folded_to_catalog';
      reason = '常驻正文超出说明上限，已转为目录行';
    } else if (row.page.clipped) {
      mode = 'clipped';
      reason = '正文超出单条上限，已由 Tycho 截断';
    } else {
      mode = row.resident ? 'resident' : 'catalog';
      if (!row.resident && !hasWikiMcp) reason = '只列目录，未附正文。须确认本轮有 Wiki 工具才可读取。';
    }
    const fitted = row.snapshotBytes !== undefined ? row.snapshotBytes
      : row.resident ? size(row.body) : keptRows.has(row) ? size(row.line) : 0;
    return {
      id: ref.page_id, kind: 'page', title: ref.title, loading: ref.loading ?? 'on_demand',
      effective_mode: mode, raw_bytes: raw, fitted_bytes: fitted, ...(reason === undefined ? {} : { reason }),
    };
  });
  return {
    brief_bytes: size(sections),
    brief_limit_bytes: limits.briefBytes,
    snapshot_bytes: files.reduce((sum, file) => sum + size(file.text), size(index)),
    snapshot_limit_bytes: limits.snapshotBytes,
    entries,
  };
}

export function routerWiki(wiki: WikiReader, scope: WikiScope, limits: Limits): Promise<FittedWiki> {
  return fitWikiForRound(wiki, scope, limits, true);
}

