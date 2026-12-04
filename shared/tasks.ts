// What one Task asks of placement (docs/design/roles-and-tiers.md): the logins a retired
// Router preference named first, and the executor the owner asks to try first. Neither is a
// pin: the project's list still says which logins the Task may use, the tier's slots still say
// which slot wins, and a preference that matches nothing there is dropped in silence.
// Referenced by ledger id; names belong only to the tool boundary and the pages.
export interface TaskPrefer {
  // The retired Router list, kept as it was written. Read for display; the pick ignores it.
  login_ids: string[];
  reason: string;
  // The executor to try first inside the slot that already won. Absent: no executor preference.
  executor?: string;
}

// A stored preference as the service reads it. A value written by an older program, or one
// whose shape is not this one, says nothing: the Task falls back to the tier's order. An
// executor this program does not ship is not refused here either — it simply matches no login.
export function parseTaskPrefer(json: string | null | undefined): TaskPrefer | null {
  if (json === null || json === undefined || json === '') return null;
  try {
    const raw = JSON.parse(json) as { login_ids?: unknown; reason?: unknown; executor?: unknown };
    const ids = raw.login_ids === undefined ? [] : readIds(raw.login_ids);
    if (ids === null) return null;
    const executor = typeof raw.executor === 'string' && raw.executor.trim() !== '' ? raw.executor.trim() : undefined;
    if (ids.length === 0 && executor === undefined) return null;
    return { login_ids: ids, reason: typeof raw.reason === 'string' ? raw.reason : '', ...(executor === undefined ? {} : { executor }) };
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
