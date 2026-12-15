// One cancellable snapshot per chat scope. A cursor is a row position, not a timestamp:
// oldest-first stays stable even if someone answers the cursor card while the next page loads.
import type { QueryClient } from '@tanstack/react-query';
import { isHistoryCursor } from '@shared/history-page';
import { t } from '@shared/i18n';
import { ApiError, privateApi } from './api';
import { approvalsQuery } from './queries';
import type { Approval } from './types';

interface ApprovalPage {
  approvals: Approval[];
  has_more: boolean;
  next_cursor: string | null;
}

export const isAccessDenied = (error: unknown) =>
  error instanceof ApiError && (error.status === 401 || error.status === 403);

const scopeKey = (project: string, lead: string | null) =>
  [...approvalsQuery.queryKey, 'chat', project, lead];

export function chatApprovalsQuery(project: string, lead: string | null, kind: 'open' | 'history') {
  return {
    queryKey: [...scopeKey(project, lead), kind],
    gcTime: 0,
    retry: false,
    async queryFn({ signal }: { signal: AbortSignal }): Promise<Approval[] | null> {
      const scope = { project_id: project, lead_id: lead ?? 'root' };
      const cards = new Map<string, Approval>();
      async function read(state: 'open' | 'answered' | 'closed') {
        const params = new URLSearchParams({ ...scope, state });
        if (kind === 'history') params.set('order', 'desc');
        const seen = new Set<string>();
        for (;;) {
          const page = await privateApi<ApprovalPage>('/api/approvals?' + params, { signal });
          signal.throwIfAborted();
          if (!Array.isArray(page?.approvals) || typeof page.has_more !== 'boolean') {
            throw new Error(t('core.api.unreadableResponse'));
          }
          for (const card of page.approvals) {
            if (card.project_id === project && (card.lead_id ?? null) === lead && card.state === state) {
              cards.set(card.id, card);
            }
          }
          if (kind === 'history' || !page.has_more) return;
          const next = page.next_cursor;
          if (!next || !isHistoryCursor(next) || seen.has(next) || next !== page.approvals.at(-1)?.id) {
            throw new Error(t('core.api.unreadableResponse'));
          }
          seen.add(next);
          params.set('cursor', next);
        }
      }
      try {
        if (kind === 'open') await read('open');
        else await Promise.all([read('answered'), read('closed')]);
        return [...cards.values()];
      } catch (error) {
        // Replace cached content on revocation, including a failure on a later page.
        if (isAccessDenied(error)) return null;
        throw error;
      }
    },
  };
}

export function updateChatApprovals(client: QueryClient, card: Approval, denied = false) {
  if (!card.project_id) return;
  const filter = { queryKey: scopeKey(card.project_id, card.lead_id ?? null) };
  // A response that started before this receipt cannot restore the form. Replace interrupted
  // reads only, so an ordinary connected submit still relies on the existing change stream.
  const reading = client.isFetching(filter);
  void client.cancelQueries(filter);
  client.setQueriesData<Approval[] | null>(filter, rows => denied ? null :
    rows?.map(row => row.id === card.id ? { ...row, ...card } : row) ?? rows);
  if (!denied && reading) void client.invalidateQueries(filter);
}
