// Canonical Markdown-to-plain-preview helper shared by chat capsules, cross-agent summaries,
// round stream cards, and history evidence lists. Strips Markdown syntax cleanly without
// corrupting underscores inside snake_case identifiers (e.g. `dm_research_market.dmob_10`).
import { humanizeDisplayPath } from '@/v1/primitives';
import { normalizeEscapedProse } from '@/v1/work/task-input-parser';

export function stripMarkdownToPreview(raw: string): string {
  const normalized = normalizeEscapedProse(raw);
  const plain = normalized
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/(^|[^\w])\*([^*\n]+)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1$2')
    .replace(/\*\*|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return humanizeDisplayPath(plain);
}
