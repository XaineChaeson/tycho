// Shared pure helpers for Console v1 Wiki (global `#/v1/wiki` and agent `#/v1/agents/:id/wiki`).
import { wikiPathRoom, type WikiPage } from '@shared/wiki.ts';
import { diffLines, type DiffLine } from '@/lib/line-diff';
import { humanizeDisplayPath } from '../primitives.tsx';

export type WikiTreePage = Pick<WikiPage, 'page_id' | 'path' | 'status' | 'loading' | 'review_after' | 'title' | 'summary'>
  & Partial<Pick<WikiPage, 'superseded_by'>>;
export interface WikiTreeGroup {
  key: string;
  label: string;
  isCurrentRoom: boolean;
  pages: WikiTreePage[];
}

export function formatWikiPathForUi(
  rawPath: string,
  agentNames: ReadonlyMap<string, string>,
  currentAgentId?: string | null,
  currentRoomLabel?: string,
): string {
  const room = wikiPathRoom(rawPath);
  if (room) {
    const rest = humanizeDisplayPath(rawPath.slice(`projects/${room}/`.length));
    if (currentAgentId && room === currentAgentId && currentRoomLabel) {
      return rest ? `${currentRoomLabel} / ${rest}` : currentRoomLabel;
    }
    const name = agentNames.get(room);
    if (name) return rest ? `${name} / ${rest}` : name;
  }
  return humanizeDisplayPath(rawPath);
}

export function groupWikiPages(
  pages: readonly WikiTreePage[],
  agentNames: ReadonlyMap<string, string>,
  t: (key: string, params?: Record<string, string | number>) => string,
  currentAgentId?: string | null,
): WikiTreeGroup[] {
  const buckets = new Map<string, WikiTreeGroup>();
  const ensure = (key: string, label: string, isCurrentRoom = false): WikiTreeGroup => {
    let existing = buckets.get(key);
    if (!existing) {
      existing = { key, label, isCurrentRoom, pages: [] };
      buckets.set(key, existing);
    }
    return existing;
  };

  for (const page of pages) {
    const clean = page.path.replace(/^\/+/, '');
    const room = wikiPathRoom(clean);
    if (room) {
      if (currentAgentId && room === currentAgentId) {
        ensure(`room:${room}`, t('v1b3.wiki.groupCurrentRoom'), true).pages.push(page);
      } else {
        const name = agentNames.get(room) ?? `#${room.slice(-4).toLowerCase()}`;
        ensure(`room:${room}`, t('v1b3.wiki.groupAgentRoom', { name }), false).pages.push(page);
      }
      continue;
    }
    if (!clean.includes('/')) {
      ensure('__root__', t('v1b3.wiki.groupSharedRoot')).pages.push(page);
      continue;
    }
    if (clean.startsWith('env/')) {
      ensure('env', t('v1b3.wiki.groupEnv')).pages.push(page);
      continue;
    }
    if (clean.startsWith('playbooks/')) {
      ensure('playbooks', t('v1b3.wiki.groupPlaybooks')).pages.push(page);
      continue;
    }
    if (clean.startsWith('domains/')) {
      const seg = clean.split('/')[1] || 'domains';
      ensure(`domain:${seg}`, t('v1b3.wiki.groupDomain', { dir: seg })).pages.push(page);
      continue;
    }
    const top = clean.split('/')[0] || 'other';
    ensure(`dir:${top}`, t('v1b3.wiki.groupFolder', { dir: top })).pages.push(page);
  }

  const orderRank = (key: string): number => {
    if (currentAgentId && key === `room:${currentAgentId}`) return 0;
    if (key === '__root__') return 1;
    if (key === 'env') return 2;
    if (key === 'playbooks') return 3;
    if (key.startsWith('domain:')) return 4;
    if (key.startsWith('dir:')) return 5;
    if (key.startsWith('room:')) return 6;
    return 7;
  };

  return [...buckets.values()]
    .map((group) => ({
      ...group,
      pages: [...group.pages].sort((a, b) => a.title.localeCompare(b.title)),
    }))
    .sort((a, b) => {
      const diff = orderRank(a.key) - orderRank(b.key);
      return diff !== 0 ? diff : a.label.localeCompare(b.label);
    });
}

export function parsePrefixInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim().replace(/^\/+/, '');
    if (!trimmed) continue;
    const normalized = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KiB`;
  return `${(kb / 1024).toFixed(2)} MiB`;
}

export type RenderedDiffRow =
  | { type: 'line'; kind: DiffLine['kind']; text: string; oldLine: number | null; newLine: number | null }
  | { type: 'skip'; count: number };

export interface ComputedPageDiff {
  rows: RenderedDiffRow[];
  added: number;
  removed: number;
}

// Compute real LCS line diff via `console/src/lib/line-diff.ts` and collapse long unchanged runs
// outside a 3-line context window so diffs stay crisp and scannable.
export function computeLineDiffHunks(before: string, after: string, context = 3): ComputedPageDiff {
  const raw = diffLines(before, after);
  let added = 0;
  let removed = 0;
  let oldLine = 1;
  let newLine = 1;

  const numbered: Array<{ kind: DiffLine['kind']; text: string; oldLine: number | null; newLine: number | null }> = [];
  for (const line of raw) {
    if (line.kind === 'added') {
      added += 1;
      numbered.push({ kind: 'added', text: line.text, oldLine: null, newLine });
      newLine += 1;
    } else if (line.kind === 'removed') {
      removed += 1;
      numbered.push({ kind: 'removed', text: line.text, oldLine, newLine: null });
      oldLine += 1;
    } else {
      numbered.push({ kind: 'same', text: line.text, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }

  if (added === 0 && removed === 0) {
    return { rows: [], added: 0, removed: 0 };
  }

  const keep = new Array<boolean>(numbered.length).fill(false);
  for (let i = 0; i < numbered.length; i += 1) {
    if (numbered[i]!.kind !== 'same') {
      const start = Math.max(0, i - context);
      const end = Math.min(numbered.length - 1, i + context);
      for (let j = start; j <= end; j += 1) keep[j] = true;
    }
  }

  const rows: RenderedDiffRow[] = [];
  let idx = 0;
  while (idx < numbered.length) {
    if (keep[idx]) {
      const item = numbered[idx]!;
      rows.push({ type: 'line', kind: item.kind, text: item.text, oldLine: item.oldLine, newLine: item.newLine });
      idx += 1;
    } else {
      let skip = 0;
      while (idx < numbered.length && !keep[idx]) {
        skip += 1;
        idx += 1;
      }
      rows.push({ type: 'skip', count: skip });
    }
  }

  return { rows, added, removed };
}
