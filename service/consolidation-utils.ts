// Small pure readers shared by the two consolidation stores (the ledger's and the Wiki's): a
// stored JSON value read as an object, the first non-blank line of a text, and a string made safe
// as one path segment. They are here once so both stores tighten them the same way.
export function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function firstNonEmptyLine(text: string, maxLen = 200): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed.slice(0, maxLen);
  }
  return text.trim().slice(0, maxLen);
}

export function safePathSegment(id: string): string {
  const cleaned = id.normalize('NFC').replace(/[^A-Za-z0-9._-]/g, '_');
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return 'item';
  return cleaned;
}
