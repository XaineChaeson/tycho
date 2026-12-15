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

test('held tasks enter pending owner inbox only when hold_kind is needs_owner_approval', () => {
  const now = Date.now();
  const data = {
    approvals: [],
    tasks: [
      { id: 'held-owner-paused', state: 'held', hold_kind: 'owner_paused', attention_owner: 'none' },
      { id: 'held-env-waiting', state: 'held', hold_kind: 'env_waiting', attention_owner: 'none' },
      { id: 'held-tech-blocked', state: 'held', hold_kind: 'technical_blocked', attention_owner: 'none' },
      { id: 'held-needs-owner', state: 'held', hold_kind: 'needs_owner_approval', attention_owner: 'owner' },
    ] as Task[],
    proposals: [],
    joins: [],
    failures: [],
    resolved: [],
    devices: [],
    incidents: [],
    archived: new Set<string>(),
  };
  const projection = projectInbox(data, {}, now);
  expect(projection.pending.map((item) => item.id)).toEqual(['held-needs-owner']);
});

test('ambiguous holds stay out and one open approval does not create a duplicate delivery', () => {
  const result = projectInbox({
    approvals: [{ id: 'card', state: 'open', task_id: 'confirm' }] as Approval[],
    tasks: [
      { id: 'legacy', state: 'held' },
      { id: 'paused', state: 'held', attention_owner: 'owner', hold_kind: 'owner_paused' },
      { id: 'confirm', state: 'held', hold_kind: 'needs_owner_approval', attention_owner: 'owner' },
      { id: 'timer', state: 'waiting_timer', attention_owner: 'none' },
    ] as Task[],
    proposals: [], joins: [], failures: [], resolved: [], devices: [], incidents: [], archived: new Set(),
  }, {}, Date.now());
  expect(result.pending.map(item => item.id)).toEqual(['card']);
});
