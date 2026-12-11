import { api, messageOf } from './api';
import { buildTurnChangesMap } from './conversation';
import type { Message, TurnChanges } from './types';

export const MAX_LIVE_MESSAGES = 200;

export interface MessagePage {
  messages: Message[];
  changes?: Record<string, TurnChanges>;
  has_more?: boolean;
}

type Rows = { messages: ReadonlyMap<string, Message>; changes: ReadonlyMap<string, TurnChanges> };
export const initialPaging = { hasEarlier: false, loadingEarlier: false, earlierError: null as string | null };
export type ApplyPage = (commit: () => void) => void;

// The server returns oldest first. Only a page response can supply a cursor:
// the shared stream can also contain acknowledgements or messages for another scope.
export function messagePages() {
  let cursor: string | undefined;
  let expanded = false;
  const pageIds = new Set<string>();
  const turnIds = new Set<string>();

  function merge(page: MessagePage, current: Rows, older: boolean) {
    const rows = new Map(page.messages.map(row => [row.id, row]));
    const turns = buildTurnChangesMap(page.messages, page.changes);
    if (older) {
      // A live update received while paging takes precedence over an overlapping older row.
      for (const [id, row] of current.messages) rows.set(id, row);
      for (const [id, facts] of current.changes) turns.set(id, facts);
    } else if (expanded) {
      for (const id of pageIds) {
        const row = current.messages.get(id);
        if (row && !rows.has(id)) rows.set(id, row);
      }
      for (const id of turnIds) {
        const facts = current.changes.get(id);
        if (facts && !turns.has(id)) turns.set(id, facts);
      }
    }

    if (!expanded || older) cursor = page.has_more ? page.messages[0]?.id : undefined;
    if (!expanded) {
      pageIds.clear();
      turnIds.clear();
    }
    for (const row of page.messages) {
      pageIds.add(row.id);
      turnIds.add(row.id);
      if (row.turn_message_id) turnIds.add(row.turn_message_id);
    }
    return { messages: rows, changes: turns, hasEarlier: Boolean(cursor) };
  }

  return {
    snapshot: (page: MessagePage, current: Rows) => merge(page, current, false),
    protectedIds: () => expanded ? pageIds : undefined,
    async earlier(
      url: string, get: () => Rows, set: (patch: Partial<Rows & typeof initialPaging>) => void,
      current: () => boolean, apply: ApplyPage,
    ) {
      if (!cursor) return;
      expanded = true;
      set({ loadingEarlier: true });
      try {
        const page = await api<MessagePage>(url + '&before=' + encodeURIComponent(cursor));
        if (current()) apply(() => set({ ...merge(page, get(), true), loadingEarlier: false, earlierError: null }));
      } catch (err) {
        if (current()) set({ loadingEarlier: false, earlierError: messageOf(err) });
      }
    },
  };
}

export function withBoundedMessage(
  map: ReadonlyMap<string, Message>, row: Message, activeProject: string | null, protectedIds?: ReadonlySet<string>,
) {
  const next = new Map(map).set(row.id, row);
  const limit = MAX_LIVE_MESSAGES + (protectedIds?.size ?? 0);
  if (next.size <= limit) return next;

  // Prefer evicting unrelated traffic. An expanded page stays readable until focus changes.
  for (const [id, msg] of next) {
    if (next.size <= limit) break;
    if (activeProject && msg.project_id && msg.project_id !== activeProject && !protectedIds?.has(id)) next.delete(id);
  }
  for (const id of next.keys()) {
    if (next.size <= limit) break;
    if (!protectedIds?.has(id)) next.delete(id);
  }
  return next;
}
