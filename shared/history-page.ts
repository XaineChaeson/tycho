// One page of any history read: the same default and ceiling wherever the console asks for one.
export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 200;
// The audit reads feed analysis (counts over a task's or a message's whole history) rather than a
// browsable page, so a browser-sized ceiling would silently undercount them.
export const DEFAULT_AUDIT_LIMIT = 500;
export const MAX_AUDIT_LIMIT = 2000;

// `?limit=` as the history routes read it. Absent or blank is the default; a positive integer is
// capped at MAX_HISTORY_LIMIT; anything else is refused by the caller (`null`).
export function historyLimit(raw: string | null | undefined): number | null {
  return cappedLimit(raw, DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT);
}

// `?limit=` for the task/message audit reads: absent or blank is DEFAULT_AUDIT_LIMIT, a positive
// integer is capped at MAX_AUDIT_LIMIT, anything else is refused by the caller (`null`).
export function auditLimit(raw: string | null | undefined): number | null {
  return cappedLimit(raw, DEFAULT_AUDIT_LIMIT, MAX_AUDIT_LIMIT);
}

function cappedLimit(raw: string | null | undefined, fallback: number, ceiling: number): number | null {
  const text = raw?.trim() ?? '';
  if (text === '') return fallback;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(value, ceiling);
}

// The console hands back the id it was given, so this is the looser shape `service/http.ts`
// already accepts for an opaque ULID; Crockford's stricter alphabet would refuse ids in the wild.
const HISTORY_CURSOR_RE = /^[0-9A-Z]{26}$/;

export function isHistoryCursor(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && HISTORY_CURSOR_RE.test(raw);
}
