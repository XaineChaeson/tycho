// Prevents stale tasks, AI answers, delegated acceptance and sleeping items from inflating the sidebar.
import { expect, test } from 'vitest';
import { projectInbox } from './inbox-projection';
import type { Approval, ConfigProposalRecord, PendingJoin, Task } from '@/lib/types';

test('only outstanding owner actions count and snoozed work returns at the boundary', () => {
  const now = Date.now();
  const decision = (id: string, fields: Partial<Approval>) => ({ id, state: 'open', ...fields } as Approval);
  const data = {
    approvals: [decision('open', {}), decision('zombie', { task_id: 'ended', task_state: 'running' }),
      decision('answered', { state: 'answered', answered_via: 'router', decided_at: new Date(now).toISOString() })],
    tasks: [{ id: 'ended', state: 'done' }, { id: 'ready', state: 'ready', attention_owner: 'owner', owner_accept_required: 1 },
      { id: 'fallback', state: 'ready', acceptance_handoff: 'owner', owner_accept_required: 0 },
      { id: 'auto', state: 'ready', attention_owner: 'lead' }] as Task[],
    proposals: [{ id: 'configuration', status: 'pending' }] as ConfigProposalRecord[],
    joins: [{ code: 'joining' }] as PendingJoin[],
    failures: [{ id: 'disabled', channel_disabled: 1 as const, created_at: '', payload_json: '{}' }, { id: 'stale-notice', created_at: '', payload_json: '{"task_id":"ended"}' }],
    resolved: [], devices: [], incidents: [], archived: new Set<string>(),
  };
  const marks = { 'decision:open': { until: now + 500 } };
  const projection = projectInbox(data, marks, now);
  expect(projection.pending.map(item => item.id).sort()).toEqual(['configuration', 'joining', 'ready']);
  expect(projection.ai.map(item => item.id)).toEqual(['answered']);
  expect(projection.history.map(item => item.id)).toEqual(expect.arrayContaining(['stale-notice', 'zombie', 'disabled']));
  expect(projectInbox(data, marks, now + 500).pending.map(item => item.id)).toContain('open');
});
