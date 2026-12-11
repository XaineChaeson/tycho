// What one Task asks of placement (docs/design/roles-and-tiers.md): the logins a retired
// Router preference named first, and the executor the owner asks to try first. Neither is a
// pin: the project limits eligible logins, and disabled entries are always excluded.
// Referenced by ledger id; names belong only to the tool boundary and the pages.
export interface TaskRouteEntry { account: string; model?: string; effort?: string }

export interface TaskPrefer {
  route?: TaskRouteEntry[];
  // The retired Router list, kept as it was written. Read for display; the pick ignores it.
  login_ids: string[];
  reason: string;
  // The executor to try first across enabled slots. Absent: no executor preference.
  executor?: string;
}

// A stored preference as the service reads it. A value written by an older program, or one
// whose shape is not this one, says nothing: the Task falls back to the tier's order. An
// executor this program does not ship is not refused here either — it simply matches no login.
export function parseTaskPrefer(json: string | null | undefined): TaskPrefer | null {
  if (json === null || json === undefined || json === '') return null;
  try {
    const raw = JSON.parse(json) as { login_ids?: unknown; reason?: unknown; executor?: unknown; route?: unknown };
    const ids = raw.login_ids === undefined ? [] : readIds(raw.login_ids);
    if (ids === null) return null;
    const executor = typeof raw.executor === 'string' && raw.executor.trim() !== '' ? raw.executor.trim() : undefined;
    // Malformed route data is an empty allowlist, so damaged tasks cannot escape their route.
    const route = raw.route === undefined ? undefined : Array.isArray(raw.route) ? raw.route.filter((entry): entry is TaskRouteEntry =>
      entry !== null && typeof entry === 'object' && typeof entry.account === 'string'
      && (entry.model === undefined || typeof entry.model === 'string') && (entry.effort === undefined || typeof entry.effort === 'string')) : [];
    if (ids.length === 0 && executor === undefined && route === undefined) return null;
    return { ...(route === undefined ? {} : { route }), login_ids: ids, reason: typeof raw.reason === 'string' ? raw.reason : '', ...(executor === undefined ? {} : { executor }) };
  } catch {
    return null;
  }
}

// The login ids of a stored value, or null when the field is there but is not a list of them.
function readIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string' || id === '')) return null;
  return [...new Set(value as string[])];
}

// Which of the three groups placed a Run (roles-and-tiers.md). `same_executor` is a
// review's degraded fallback; it is not one of the ordinary groups.
export type PlacedBy = 'prefer' | 'spread' | 'order' | 'pinned' | 'same_executor';

export const preferredExecutorOf = (task: { prefer_json?: string | null }): string | undefined => parseTaskPrefer(task.prefer_json)?.executor;
