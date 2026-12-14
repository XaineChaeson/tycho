// Shared on-demand authorized reader for Lead public process snapshots and native tool outputs.
// Reused by both live `RouterActivity` and settled `RouterTrajectory` with `privateApi`
// (`Cache-Control: no-store`), `gcTime: 0`, and instant cache clearing on auth revocation (401/403/404).
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LeadProcessResultRead, LeadProcessSnapshot } from '@shared/lead-process.ts';
import { ApiError, messageOf, privateApi } from '@/lib/api';
import type { OnDemandToolOutputState, ToolOutputLoader } from './run-site';

export function isAuthDenial(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

export function useLeadProcessSnapshot(messageId: string, enabled: boolean, processing: boolean) {
  return useQuery({
    enabled,
    queryKey: ['lead-process', messageId],
    queryFn: ({ signal }) => privateApi<LeadProcessSnapshot>(`/api/messages/${encodeURIComponent(messageId)}/process`, { signal }),
    refetchInterval: (query) => (enabled && processing && !isAuthDenial(query.state.error) && !isNotFoundError(query.state.error) ? 1500 : false),
    refetchOnMount: 'always',
    retry: false,
    gcTime: 0,
  });
}

export interface LeadOutputLoaderHandle extends ToolOutputLoader {
  revoked: boolean;
}

export function useLeadOutputLoader(messageId: string, active: boolean): LeadOutputLoaderHandle {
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
