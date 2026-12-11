import type { ActionCardRecord } from '@shared/config-parity';
import type { ConfigProposalRecord, Segment } from './types';

export type ConversationCard = { key: string; at?: string } & (
  | { kind: 'proposal'; proposal: ConfigProposalRecord }
  | { kind: 'action'; action: ActionCardRecord }
);

export function conversationCardRows(
  project: string, lead: string | null, segment: Segment | undefined, oldestMessage: string | undefined,
  proposals: readonly ConfigProposalRecord[], actions: readonly ActionCardRecord[],
  reveals: ReadonlyMap<string, {card: ActionCardRecord}> = new Map(),
): ConversationCard[] {
  if (!segment) return [];
  const rows: ConversationCard[] = [];
  const start = Date.parse(segment.created_at);
  const end = segment.closed_at ? Date.parse(segment.closed_at) : Infinity;
  const { id, seq } = segment;
  function include(record: ConfigProposalRecord | ActionCardRecord, at?: string) {
    if (record.project_id !== project || (record.lead_id ?? null) !== lead) return false;
    if (record.segment_id ? record.segment_id !== id : seq !== 1) return false;
    if (!at) return true;
    // Unbound legacy rows only have the first topic and the loaded message window as evidence.
    const lower = !record.segment_id && oldestMessage ? Math.max(start, Date.parse(oldestMessage)) : start;
    const settled = Date.parse(at);
    return settled >= lower && settled <= end;
  }
  for (const proposal of proposals) {
    const at = proposal.status === 'pending' ? undefined : proposal.reverted_at ?? proposal.decided_at ?? proposal.created_at;
    if (include(proposal, at)) rows.push({key:'proposal:' + proposal.id, kind:'proposal', proposal, at});
  }
  const current = new Map(actions.map(action => [action.id, action]));
  for (const [id, reveal] of reveals) current.set(id, reveal.card);
  for (const action of current.values()) {
    const active = action.status === 'open' || action.status === 'in_progress';
    const at = active || reveals.has(action.id) ? undefined : action.completed_at ?? (action.status === 'expired' ? action.expires_at : action.created_at);
    if (include(action, at)) rows.push({key:'action:' + action.id, kind:'action', action, at});
  }
  return rows;
}
