import type { QueryClient } from '@tanstack/react-query';
import type { Tone } from '@/components/bits';
// Shared helpers and view model types for Global Inbox (`#/v1/inbox`).
import { useSyncExternalStore } from 'react';
import {
  decisionAttribution,
  type DecisionAttribution,
} from '@shared/task-semantics.ts';
import type { Approval, ConfigProposalRecord, Message, OutboxFailure, Overview, PendingJoin, Task } from '@/lib/types';
import { humanizeDisplayPath, isBareUlid } from '../primitives.tsx';
import type { OutboxFailureWithMeta } from '../types.ts';

export type InboxItemKind = InboxSelection['kind'];

export type OperationSelection =
  | { kind: 'join'; id: string; join: PendingJoin }
  | { kind: 'proposal'; id: string; proposal: ConfigProposalRecord };

export type InboxFilterKind = 'all' | 'decisions' | 'delivery' | 'outbox' | 'unassigned' | 'ai_unreviewed' | 'overridden' | 'history';

export type InboxSelection =
  | {kind: 'action_card'; id: string; card: import('@shared/config-parity.ts').ActionCardRecord}
  | OperationSelection
  | { kind: 'device'; id: string; device: NonNullable<Overview['pending_devices']>[number] }
  | { kind: 'incident'; id: string; incident: NonNullable<Overview['active_breakers']>[number] }
  | { kind: 'decision'; id: string; card: Approval }
  | { kind: 'delivery'; id: string; task: Task }
  | { kind: 'outbox'; id: string; failure: OutboxFailure }
  | { kind: 'unassigned'; id: string; message: Message };

// Matches service/outbox.ts uncertain delivery markers (Wave 2E-8 `unknown` outcome).
// i18n-ignore
export const UNCERTAIN_DELIVERY_RE = /未确认|结果未知|uncertain|indeterminate|unknown/i;

export function isUncertainDelivery(error: string | null | undefined): boolean {
  return Boolean(error && UNCERTAIN_DELIVERY_RE.test(error));
}

export interface ParsedOutboxPayload {
  taskId: string | null;
  label: string;
  channel: string | null;
  kind: string | null;
  deliveryTier: 'interrupt' | 'digest' | null;
  tries: number | null;
  isBreakerAlert: boolean;
}

export function parseOutboxPayload(failure: OutboxFailure, fallbackLabel: string): ParsedOutboxPayload {
  const extended = failure as OutboxFailureWithMeta;
  let taskId: string | null = null;
  let candidate = failure.task_title?.trim() || '';
  let deliveryTier: 'interrupt' | 'digest' | null = null;
  try {
    const parsed = JSON.parse(failure.payload_json) as Record<string, unknown>;
    if (typeof parsed.task_id === 'string' && parsed.task_id.trim()) taskId = parsed.task_id.trim();
    if (!candidate && typeof parsed.task_title === 'string' && parsed.task_title.trim()) {
      candidate = parsed.task_title.trim();
    }
    if (!candidate && typeof parsed.title === 'string' && parsed.title.trim()) {
      candidate = parsed.title.trim();
    }
    if (!candidate && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      candidate = parsed.summary.trim();
    }
    if (parsed.delivery_tier === 'interrupt' || parsed.delivery_tier === 'digest') {
      deliveryTier = parsed.delivery_tier;
    } else if (typeof parsed.batch_key === 'string' && parsed.batch_key.trim()) {
      deliveryTier = 'digest';
    }
  } catch {
    // Non-JSON payload falls back cleanly.
  }
  const clean = candidate ? humanizeDisplayPath(candidate) : '';
  const kind = typeof extended.kind === 'string' && extended.kind.trim() ? extended.kind.trim() : null;
  return {
    taskId,
    label: clean && !isBareUlid(clean) ? clean : fallbackLabel,
    channel: typeof extended.channel === 'string' && extended.channel.trim() ? extended.channel.trim() : null,
    kind,
    deliveryTier,
    tries: typeof extended.tries === 'number' && Number.isFinite(extended.tries) ? extended.tries : null,
    isBreakerAlert: kind === 'breaker_open',
  };
}

export function formatCountdownLabel(
  autoProceedAt: string | null | undefined,
  nowMs: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string | null {
  if (!autoProceedAt) return null;
  const target = Date.parse(autoProceedAt);
  if (!Number.isFinite(target)) return null;
  const minutes = Math.ceil((target - nowMs) / 60_000);
  if (minutes <= 0) return t('v1b3.inbox.countdownSoon');
  return t('v1b3.inbox.countdownMin', { minutes });
}

export function attributionBadgeOf(
  attr: DecisionAttribution,
  t: (key: string) => string,
): { label: string; tone: Tone } {
  switch (attr) {
    case 'overridden':
      return { label: t('v1b3.inbox.attrOverridden'), tone: 'success' };
    case 'timeout':
      return { label: t('v1b3.inbox.attrTimeout'), tone: 'waiting' };
    case 'ai':
      return { label: t('v1b3.inbox.attrAi'), tone: 'running' };
    case 'owner':
      return { label: t('v1b3.inbox.attrOwner'), tone: 'success' };
  }
}

export function priorAttributionOf(card: Approval): DecisionAttribution {
  return decisionAttribution({
    answered_by: card.prior_answered_by ?? null,
    answered_via: card.prior_answered_via ?? null,
    prior_answers: null,
  });
}

// Individual decisions lock their ID. Batch reviews and undo share the console lifetime.
type SubmitKey = string | QueryClient;
const submittingIds = new Set<SubmitKey>();
const listeners = new Set<() => void>();

function emitSubmitting(): void {
  for (const listener of listeners) listener();
}

export function beginCardSubmit(id: SubmitKey): boolean {
  if (submittingIds.has(id)) return false;
  submittingIds.add(id);
  emitSubmitting();
  return true;
}

export function endCardSubmit(id: SubmitKey): void {
  if (!submittingIds.delete(id)) return;
  emitSubmitting();
}

export function useCardSubmitting(id: SubmitKey): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => { listeners.delete(onStoreChange); };
    },
    () => submittingIds.has(id),
    () => false,
  );
}

export function selectionParamKey(kind: InboxItemKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseSelectionParam(raw: string | null): { kind: InboxItemKind; id: string } | null {
  if (!raw) return null;
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const kind = raw.slice(0, colon) as InboxItemKind;
  const id = raw.slice(colon + 1);
  if (!id) return null;
  if (kind !== 'decision' && kind !== 'delivery' && kind !== 'outbox' && kind !== 'unassigned' && kind !== 'join' && kind !== 'proposal' && kind !== 'action_card' && kind !== 'device' && kind !== 'incident') return null;
  return { kind, id };
}
