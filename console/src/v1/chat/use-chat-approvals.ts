import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { decisionInboxLane } from '@shared/task-semantics';
import { chatApprovalsQuery, isAccessDenied } from '@/lib/chat-approvals';
import { overviewQuery } from '@/lib/queries';
import type { Approval, Task } from '@/lib/types';

export function useChatApprovals(project: string, lead: string | null, tasks: Map<string, Task>,
  enabled: boolean, hasMessages: boolean) {
  const open = useQuery({ ...chatApprovalsQuery(enabled ? project : '', lead, 'open'), enabled });
  const history = useQuery({ ...chatApprovalsQuery(enabled && hasMessages ? project : '', lead, 'history'), enabled: enabled && hasMessages });
  // Shell already reads all open cards for Inbox. Subscribe without starting a second clock.
  const overview = useQuery({ ...overviewQuery, enabled: false, refetchInterval: false });
  const denied = open.data === null || history.data === null || isAccessDenied(overview.error);
  const available = enabled && !denied;
  const result = useMemo(() => {
    const scopedApprovals: Approval[] = [];
    const pendingByLead = new Map<string | null, number>();
    const pending: Approval[] = [];
    function projectCard(row: Approval, scoped: boolean) {
      const task = row.task_id && tasks.get(row.task_id);
      const card = task && task.state !== row.task_state ? { ...row, task_state: task.state } : row;
      const owner = card.lead_id ?? null;
      if (scoped) scopedApprovals.push(card);
      if (decisionInboxLane(card, Date.now()) !== 'pending') return;
      pendingByLead.set(owner, (pendingByLead.get(owner) ?? 0) + 1);
      if (scoped) pending.push(card);
    }
    if (!denied) {
      for (const card of overview.data?.approvals ?? []) {
        if (card.project_id === project && ((card.lead_id ?? null) !== lead || !open.data || !enabled)) {
          projectCard(card, false);
        }
      }
    }
    if (available && !open.error) {
      const merged = new Map((open.data ?? []).map(card => [card.id, card]));
      // An explicit settlement wins over a pending row from an overlapping snapshot.
      if (hasMessages) for (const card of history.data ?? []) merged.set(card.id, card);
      for (const card of merged.values()) projectCard(card, true);
    }
    const total = available && overview.data && !overview.error && open.data && !open.error
      ? [...pendingByLead.values()].reduce((sum, n) => sum + n, 0) : undefined;
    return { scopedApprovals, pendingByLead, pending, total };
  }, [project, lead, tasks, open.data, open.error, history.data, overview.data, overview.error, denied, enabled, available, hasMessages]);
  return {
    ...result,
    denied, loading: open.isPending, failed: open.isError, historyFailed: hasMessages && history.isError,
    retry() {
      if (denied || open.isError || open.isPaused) void open.refetch();
      if (hasMessages && (denied || history.isError)) void history.refetch();
    },
  };
}

export function jumpToDecision(id: string, readTranscript: (() => void) | null) {
  const target = document.getElementById('approval-' + id);
  if (!target) return;
  readTranscript?.();
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'start' });
}
