// Shared on-demand authorized reader for Lead public process snapshots and native tool outputs.
// Reused by both live `RouterActivity` and settled `RouterTrajectory` with `privateApi`
// (`Cache-Control: no-store`), `gcTime: 0`, incremental `?after=<seq>&attempt=<attempt>` cursors,
// and instant cache clearing on auth revocation (401/403/404).
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LeadProcessEvent, LeadProcessResultRead, LeadProcessSnapshot } from '@shared/lead-process.ts';
import { ApiError, messageOf, privateApi } from '@/lib/api';
import type { OnDemandToolOutputState, ToolOutputLoader } from './run-site';

export function isAuthDenial(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

function mergeIncrementalSnapshot(
  prev: LeadProcessSnapshot | undefined,
  delta: LeadProcessSnapshot,
  sentAfter: number | undefined,
): LeadProcessSnapshot {
  if (!prev || !prev.available || !delta.available || sentAfter === undefined) return delta;
  const prevAttempt = prev.attempt_seq ?? 1;
  const nextAttempt = delta.attempt_seq ?? 1;
  // Reset cleanly on attempt boundary advance or when the server ring moved past our cursor.
  if (nextAttempt !== prevAttempt || delta.first_seq > sentAfter + 1) return delta;

  const bySeq = new Map<number, LeadProcessEvent>();
  for (const item of prev.events) {
    if (item.seq >= delta.first_seq) bySeq.set(item.seq, item);
  }
  for (const item of delta.events) {
    bySeq.set(item.seq, item);
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const lastSeq = delta.last_seq ?? (events.length > 0 ? events[events.length - 1]!.seq : prev.last_seq);
  return {
    ...delta,
    ...(lastSeq === undefined ? {} : { last_seq: lastSeq }),
    events,
  };
}

export function useLeadProcessSnapshot(
  messageId: string,
  enabled: boolean,
  processing: boolean,
  opts?: { onRevoked?: () => void },
) {
  const onRevokedRef = useRef(opts?.onRevoked);
  onRevokedRef.current = opts?.onRevoked;
  const cursorRef = useRef<{ messageId: string; snapshot?: LeadProcessSnapshot }>({ messageId });

  useEffect(() => {
    if (!enabled || cursorRef.current.messageId !== messageId) {
      cursorRef.current = { messageId };
    }
  }, [enabled, messageId]);

  return useQuery({
    enabled,
    queryKey: ['lead-process', messageId],
    queryFn: async ({ signal }) => {
      const held = cursorRef.current.messageId === messageId ? cursorRef.current.snapshot : undefined;
      let after: number | undefined;
      const params = new URLSearchParams();
      if (processing && held && held.available && !held.ended) {
        const lastSeq = held.last_seq ?? held.events.at(-1)?.seq;
        if (lastSeq !== undefined && Number.isSafeInteger(lastSeq) && lastSeq >= 0) {
          after = lastSeq;
          params.set('after', String(lastSeq));
          if (held.attempt_seq !== undefined && held.attempt_seq >= 1) params.set('attempt', String(held.attempt_seq));
        }
      }
      const queryStr = params.toString();
      const path = `/api/messages/${encodeURIComponent(messageId)}/process${queryStr ? `?${queryStr}` : ''}`;
      try {
        const res = await privateApi<LeadProcessSnapshot>(path, { signal });
        const merged = mergeIncrementalSnapshot(held, res, after);
        cursorRef.current = { messageId, snapshot: merged };
        return merged;
      } catch (err) {
        if (isAuthDenial(err)) {
          cursorRef.current = { messageId };
          onRevokedRef.current?.();
        }
        throw err;
      }
    },
    refetchInterval: (query) => (enabled && processing && !isAuthDenial(query.state.error) && !isNotFoundError(query.state.error) ? 1500 : false),
    refetchOnMount: 'always',
    retry: false,
    gcTime: 0,
  });
}

export interface LeadOutputLoaderHandle extends ToolOutputLoader {
  revoked: boolean;
}

export function useLeadOutputLoader(
  messageId: string,
  active: boolean,
  opts?: { onRevoked?: () => void },
): LeadOutputLoaderHandle {
  const onRevokedRef = useRef(opts?.onRevoked);
  onRevokedRef.current = opts?.onRevoked;
  const [entries, setEntries] = useState<ReadonlyMap<string, OnDemandToolOutputState>>(() => new Map());
  const [revoked, setRevoked] = useState(false);
  const inFlight = useRef(new Map<string, AbortController>());

  // Clear cached native tool output bodies when switching turns, closing, or revoking access.
  useEffect(() => {
    if (!active) {
      for (const ctrl of inFlight.current.values()) ctrl.abort();
      inFlight.current.clear();
      setEntries(new Map());
      setRevoked(false);
    }
  }, [active, messageId]);

  useEffect(() => () => {
    for (const ctrl of inFlight.current.values()) ctrl.abort();
    inFlight.current.clear();
  }, []);

  const load = useCallback((callId: string) => {
    const prev = inFlight.current.get(callId);
    if (prev) prev.abort();
    const ctrl = new AbortController();
    inFlight.current.set(callId, ctrl);
    setEntries((cur) => new Map(cur).set(callId, { status: 'loading' }));
    void privateApi<LeadProcessResultRead>(
      `/api/messages/${encodeURIComponent(messageId)}/process?call=${encodeURIComponent(callId)}`,
      { signal: ctrl.signal },
    ).then(
      (res) => {
        if (ctrl.signal.aborted) return;
        inFlight.current.delete(callId);
        setEntries((cur) => new Map(cur).set(callId, {
          status: 'loaded',
          ...(res.output ? { output: res.output } : {}),
          ...(res.reason_text ? { reasonText: res.reason_text } : {}),
          ...(!res.available && res.reason ? { missingReason: res.reason } : {}),
        }));
      },
      (err: unknown) => {
        if (ctrl.signal.aborted) return;
        inFlight.current.delete(callId);
        if (isAuthDenial(err)) {
          for (const pending of inFlight.current.values()) pending.abort();
          inFlight.current.clear();
          setEntries(new Map());
          setRevoked(true);
          onRevokedRef.current?.();
          return;
        }
        setEntries((cur) => new Map(cur).set(callId, { status: 'error', error: messageOf(err) }));
      },
    );
  }, [messageId]);

  return useMemo<LeadOutputLoaderHandle>(() => ({
    revoked,
    read: (callId) => (revoked ? { status: 'revoked' } : entries.get(callId) ?? { status: 'idle' }),
    load,
  }), [entries, load, revoked]);
}
