import { AI_SPOT_CHECK_MS, decisionInboxLane, isTaskReadyForOwner, isTaskReviewHeld, isTerminalTaskState } from '@shared/task-semantics.ts';
import type { Approval, ConfigProposalRecord, InboxIncident, OutboxFailure, PendingDevice, PendingJoin, Task } from '@/lib/types';
import { parseOutboxPayload, selectionParamKey, type InboxSelection } from './inbox-model';

interface InboxSources {
  actionCards?: import('@shared/config-parity.ts').ActionCardRecord[];
  approvals: Approval[];
  tasks: Task[];
  proposals: ConfigProposalRecord[];
  joins: PendingJoin[];
  failures: OutboxFailure[];
  resolved: OutboxFailure[];
  devices: PendingDevice[];
  incidents: InboxIncident[];
  archived: Set<string>;
}

type Marks = Readonly<Record<string, { until: number }>>;
type Lane = 'ai' | 'pending' | 'history';

export function projectInbox(data: InboxSources, marks: Marks, now: number) {
  const lanes: Record<Lane, InboxSelection[]> = { pending: [], ai: [], history: [] };
  const dates = new Map<InboxSelection, number>();
  let nextChange = Infinity;
  const watch = (ms: number) => { if (ms > now) nextChange = Math.min(nextChange, ms); };
  function add(item: InboxSelection, lane: Lane, project: string | null | undefined, date: string | number | undefined) {
    if (project && data.archived.has(project)) lane = 'history';
    const mark = marks[selectionParamKey(item.kind, item.id)];
    if (lane !== 'history' && mark?.until && mark.until > now) {
      watch(mark.until);
      return;
    }
    dates.set(item, (typeof date === 'number' ? date : Date.parse(date ?? '')) || 0);
    lanes[lane].push(item);
  }

  const tasks = new Map(data.tasks.map(task => [task.id, task]));
  for (const card of data.approvals) {
    const task = card.task_id ? tasks.get(card.task_id) : null;
    const lane = decisionInboxLane({ ...card, task_state: task?.state ?? card.task_state }, now);
    if (lane === 'ai') watch(Date.parse(card.decided_at ?? card.created_at ?? '') + AI_SPOT_CHECK_MS);
    add({ kind: 'decision', id: card.id, card }, lane, card.project_id, card.decided_at ?? card.created_at);
  }

  const heldReviews = new Set(data.tasks.map(task => task.review_gate?.kind === 'review_held' && task.review_gate.review_task_id));
  for (const task of tasks.values()) {
    if (task.summary?.leaf === false || heldReviews.has(task.id)) continue;
    const ownerDelivery = task.owner_accept_required === 1 && isTaskReadyForOwner(task);
    // Only held tasks that genuinely need owner approval enter the owner attention lane;
    // owner_paused, env_waiting, and technical_blocked stay out of "待主人处理".
    const ownerHeld = task.state === 'held'
      && (task.attention_owner === 'owner'
        || task.hold_kind === 'needs_owner_approval'
        || (task.attention_owner === undefined && task.hold_kind === undefined));
    if (ownerDelivery || ownerHeld || isTaskReviewHeld(task)) {
      add({ kind: 'delivery', id: task.id, task }, 'pending', task.project_id, task.updated_at ?? task.created_at);
    }
  }

  for (const card of data.actionCards ?? []) {
    const active = card.status === 'open' || card.status === 'in_progress';
    add({kind:'action_card', id:card.id, card}, active ? 'pending' : 'history', card.project_id, card.completed_at ?? card.created_at);
  }
  for (const proposal of data.proposals) {
    add({ kind: 'proposal', id: proposal.id, proposal }, proposal.status === 'pending' ? 'pending' : 'history',
      proposal.project_id, proposal.decided_at ?? proposal.created_at);
  }
  for (const join of data.joins) {
    const expiry = Date.parse(join.expires_at);
    if (expiry <= now) continue;
    watch(expiry);
    add({ kind: 'join', id: join.code, join }, 'pending', null, join.created_at);
  }
  for (const device of data.devices) {
    if (device.expires_at <= now) continue;
    watch(device.expires_at);
    add({ kind: 'device', id: device.id, device }, 'pending', null, device.created_at);
  }
  for (const incident of data.incidents) {
    add({ kind: 'incident', id: incident.id, incident }, incident.active ? 'pending' : 'history', incident.project_id, incident.at);
  }

  const active = new Set(data.failures.map(row => row.id));
  for (const failure of [...data.failures, ...data.resolved.filter(row => !active.has(row.id))]) {
    const taskId = parseOutboxPayload(failure, '').taskId;
    const task = taskId ? tasks.get(taskId) : null;
    const taskState = task?.state ?? failure.task_state;
    const pending = active.has(failure.id) && !failure.channel_disabled && !(taskState && isTerminalTaskState(taskState));
    add({ kind: 'outbox', id: failure.id, failure }, pending ? 'pending' : 'history', failure.project_id ?? task?.project_id,
      failure.first_failed_at ?? failure.created_at);
  }
  for (const items of Object.values(lanes)) items.sort((a, b) => dates.get(b)! - dates.get(a)!);
  return { ...lanes, nextChange };
}
