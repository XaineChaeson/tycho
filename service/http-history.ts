// The two bounded history reads the console asks for: the inbox's own history (delivery
// failures and triage incidents) and the approval list. Both are paged here, in one place, so
// `service/http.ts` only delegates and the page default, the ceiling and the cursor shape stay
// the single declaration in `shared/history-page.ts`.
import type { ServerResponse } from 'node:http';
import { formatApprovalCard } from './inbox-review.ts';
import { InputError } from './errors.ts';
import { sendJson } from './http-response.ts';
import { historyLimit, isHistoryCursor } from '../shared/history-page.ts';
import type { Ledger } from './ledger.ts';

export interface HistoryHttpDeps {
  ledger: Pick<Ledger, 'outbox' | 'inboxIncidents' | 'listApprovalCards'>;
}

export interface ApprovalCardQuery {
  state?: string | null;
  projectId?: string | null;
  leadId?: string | null;
  limit?: number;
  newestFirst?: boolean;
  cursor?: string;
}

export function createHttpHistoryHandlers({ ledger }: HistoryHttpDeps) {
  // `?limit=` as every paged history read takes it: absent is the read's own default, a positive
  // integer is capped, and anything else is refused here rather than silently read as the default.
  function pageLimit(raw: string | null): number {
    const limit = historyLimit(raw);
    if (limit === null) throw new InputError('limit 要是不大于 0 的整数');
    return limit;
  }

  // One page of a history read. The caller asks for one row more than the page, so "is there
  // another page" costs no second query; the cursor is the id of the last row actually handed out,
  // which is what the next read is taken from. A stream that came back empty keeps the cursor it
  // was read from, so the other stream of the same page cannot make it restart from the top.
  function historyPage<T extends { id: string }>(
    rows: readonly T[],
    limit: number,
    from: string | null,
  ): { rows: T[]; hasMore: boolean; cursor: string | null } {
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : [...rows];
    return { rows: kept, hasMore, cursor: kept.length === 0 ? from : kept[kept.length - 1]!.id };
  }

  // The inbox history answers two list reads as one page, so its cursor names both positions:
  // `<outbox id>|<incident id>`, either half empty when that stream has nothing to continue from.
  function inboxHistoryCursors(raw: string | null): { outbox: string | null; incidents: string | null } {
    const text = raw === null ? '' : raw.trim();
    if (text === '') return { outbox: null, incidents: null };
    const [outbox = '', incidents = ''] = text.split('|');
    if ((outbox !== '' && !isHistoryCursor(outbox)) || (incidents !== '' && !isHistoryCursor(incidents))) {
      throw new InputError('历史游标格式不对，请从第一页重新读');
    }
    return { outbox: outbox === '' ? null : outbox, incidents: incidents === '' ? null : incidents };
  }

  // What the console's decision board reads: the cards of one state, in the order asked for.
  function approvalCards(state: string | null, opts: ApprovalCardQuery = {}) {
    return ledger.listApprovalCards({
      ...(state ? { state } : {}),
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      ...(opts.leadId !== undefined ? { leadId: opts.leadId } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.newestFirst !== undefined ? { newestFirst: opts.newestFirst } : {}),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
    }).map(formatApprovalCard);
  }

  return {
    approvalCards,

    inboxHistory(response: ServerResponse, url: URL): void {
      const limit = pageLimit(url.searchParams.get('limit'));
      const from = inboxHistoryCursors(url.searchParams.get('cursor'));
      // One row more than the page from each stream: the extra row is what says there is more.
      const failures = historyPage(
        ledger.outbox.listInboxFailures(true, { limit: limit + 1, ...(from.outbox === null ? {} : { cursor: from.outbox }) }),
        limit,
        from.outbox,
      );
      const incidents = historyPage(
        ledger.inboxIncidents(false, { limit: limit + 1, ...(from.incidents === null ? {} : { cursor: from.incidents }) }),
        limit,
        from.incidents,
      );
      const hasMore = failures.hasMore || incidents.hasMore;
      sendJson(response, 200, {
        outbox: failures.rows,
        incidents: incidents.rows,
        has_more: hasMore,
        next_cursor: hasMore ? `${failures.cursor ?? ''}|${incidents.cursor ?? ''}` : null,
      });
    },

    approvals(response: ServerResponse, url: URL): void {
      const state = url.searchParams.get('state');
      const projectId = url.searchParams.get('project_id');
      const rawLead = url.searchParams.get('lead_id');
      const leadId = rawLead === null ? undefined : (rawLead === 'root' || rawLead === '' ? null : rawLead);
      const limit = pageLimit(url.searchParams.get('limit'));
      const newestFirst = url.searchParams.get('order') === 'desc';
      const rawCursor = url.searchParams.get('cursor');
      if (rawCursor !== null && rawCursor !== '' && !isHistoryCursor(rawCursor)) {
        throw new InputError('历史游标格式不对，请从第一页重新读');
      }
      const cursor = rawCursor === null || rawCursor === '' ? null : rawCursor;
      const page = historyPage(
        approvalCards(state, {
          projectId,
          ...(leadId !== undefined ? { leadId } : {}),
          newestFirst,
          limit: limit + 1,
          ...(cursor === null ? {} : { cursor }),
        }),
        limit,
        cursor,
      );
      sendJson(response, 200, {
        approvals: page.rows,
        has_more: page.hasMore,
        next_cursor: page.hasMore ? page.cursor : null,
      });
    },
  };
}
