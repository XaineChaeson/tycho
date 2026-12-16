import type { SseDeltaPayload } from '@shared/contracts/sse.ts';
import { api, messageOf } from './api';
import { buildTurnChangesMap, pruneReplyDrafts } from './conversation';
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
    pruneReplyDrafts(rows);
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
  const existing = map.get(row.id);
  // A retry deletes its draft in the ledger; the next attempt gets a different row id.
  if (row.direction === 'in' && (row.state === 'received'
    || (existing && (row.attempt_seq ?? 0) > (existing.attempt_seq ?? 0)))) {
    for (const [id, reply] of next) {
      if (reply.direction === 'out' && reply.final === 0 && reply.external_id === 'reply:' + row.id) next.delete(id);
    }
  }
  if (row.direction === 'out' && !existing) pruneReplyDrafts(next);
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

// A draft says which request it answers, in which project, lead and segment: several projects'
// Routers and Domain Leads write at once, so nothing is guessed from whichever message is being handled.
export function draftFromDelta(messages: ReadonlyMap<string, Message>, { message_id: id, attempt_seq: attempt, text, reply_to: replyTo, project_id: project, segment_id: segment, lead_id: lead }: SseDeltaPayload): Message | undefined {
  if (!id) return;
  const request = replyTo && messages.get(replyTo);
  if (request && attempt !== undefined && request.attempt_seq !== undefined
    && (request.attempt_seq !== attempt || request.state !== 'processing')) return;
  const known = messages.get(id);
  if (known?.final === 1) return;
  // The first draft of a reply arrives before any row for it has been pushed.
  return known ? { ...known, text }
    : { id, direction: 'out', external_id: replyTo ? `reply:${replyTo}` : `out:${id}`, text, final: 0, state: null, project_id: project ?? null, segment_id: segment ?? null, lead_id: lead ?? null };
}
