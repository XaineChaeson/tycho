// Console client bridge & TanStack Query hooks for Tycho Desktop device binding and
// in-app local execution opt-in. Gracefully degrades on browsers and older Hosts (HTTP 404).
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopBridgeState, DesktopClientView } from '@shared/client-device.ts';
import { ApiError, messageOf, privateApi, privatePost } from './api';
import { isTychoDesktop } from './utils';

interface TychoDesktopDeviceWindow {
  __TYCHO_DESKTOP_DEVICE_STATE__?: DesktopBridgeState | null;
  __TYCHO_DESKTOP_SCAN__?: () => void;
  __TYCHO_DESKTOP_BIND__?: (ticket: string) => void;
  __TYCHO_DESKTOP_RESET_IDENTITY__?: (ticket: string) => void;
  __TYCHO_DESKTOP_ENABLE_EXECUTION__?: (ticket: string, mode: 'join' | 'reuse', bootstrapTicket?: string) => void;
  __TYCHO_DESKTOP_RETRY_EXECUTION__?: (ticket: string, bootstrapTicket?: string) => void;
  __TYCHO_DESKTOP_DISABLE_EXECUTION__?: () => void;
}

export const DESKTOP_DEVICE_EVENT = 'tycho-desktop-device';
export const OPEN_DESKTOP_DIALOG_EVENT = 'tycho-open-desktop-dialog';

export interface DesktopDeviceQueryResult {
  device: DesktopClientView | null;
  unsupported: boolean;
}

export interface DesktopDevicesListResult {
  devices: DesktopClientView[];
  unsupported: boolean;
}

function desktopWindow(): TychoDesktopDeviceWindow | null {
  return typeof window === 'undefined' ? null : (window as unknown as TychoDesktopDeviceWindow);
}

export function readDesktopBridgeState(): DesktopBridgeState | null {
  return desktopWindow()?.__TYCHO_DESKTOP_DEVICE_STATE__ ?? null;
}

export function triggerDesktopBind(ticket: string): void {
  const win = desktopWindow();
  if (!win) return;
  if (typeof win.__TYCHO_DESKTOP_BIND__ === 'function') {
    win.__TYCHO_DESKTOP_BIND__(ticket);
  } else {
    window.location.assign(`tycho-desktop://bind?ticket=${encodeURIComponent(ticket)}`);
  }
}

export function triggerDesktopResetIdentity(ticket: string): void {
  const win = desktopWindow();
  if (!win) return;
  if (typeof win.__TYCHO_DESKTOP_RESET_IDENTITY__ === 'function') {
    win.__TYCHO_DESKTOP_RESET_IDENTITY__(ticket);
  } else {
    window.location.assign(`tycho-desktop://reset-identity?ticket=${encodeURIComponent(ticket)}`);
  }
}

export function triggerDesktopEnableExecution(
  ticket: string,
  mode: 'join' | 'reuse',
  bootstrapTicket?: string,
): void {
  const win = desktopWindow();
  if (!win) return;
  if (typeof win.__TYCHO_DESKTOP_ENABLE_EXECUTION__ === 'function') {
    win.__TYCHO_DESKTOP_ENABLE_EXECUTION__(ticket, mode, bootstrapTicket);
  } else {
    const boot = bootstrapTicket ? `&bootstrap=${encodeURIComponent(bootstrapTicket)}` : '';
    window.location.assign(`tycho-desktop://enable-execution?ticket=${encodeURIComponent(ticket)}&mode=${mode}${boot}`);
  }
}

export function triggerDesktopRetryExecution(ticket: string, bootstrapTicket?: string): void {
  const win = desktopWindow();
  if (!win) return;
  if (typeof win.__TYCHO_DESKTOP_RETRY_EXECUTION__ === 'function') {
    win.__TYCHO_DESKTOP_RETRY_EXECUTION__(ticket, bootstrapTicket);
  } else {
    const boot = bootstrapTicket ? `&bootstrap=${encodeURIComponent(bootstrapTicket)}` : '';
    window.location.assign(`tycho-desktop://retry-execution?ticket=${encodeURIComponent(ticket)}${boot}`);
  }
}

export function triggerDesktopDisableExecution(): void {
  const win = desktopWindow();
  if (!win) return;
  if (typeof win.__TYCHO_DESKTOP_DISABLE_EXECUTION__ === 'function') {
    win.__TYCHO_DESKTOP_DISABLE_EXECUTION__();
  } else {
    window.location.assign('tycho-desktop://disable-execution');
  }
}

export function openDesktopExecutionDialog(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(OPEN_DESKTOP_DIALOG_EVENT));
}

export const desktopDeviceKey = ['desktop-device'] as const;

export function desktopDeviceQuery(projectId?: string) {
  return queryOptions<DesktopDeviceQueryResult>({
    queryKey: [...desktopDeviceKey, projectId ?? null] as const,
    queryFn: async ({ signal }) => {
      const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
      try {
        const res = await privateApi<{ device?: DesktopClientView | null }>(`/api/desktop/device${qs}`, { signal });
        return { device: res.device ?? null, unsupported: false };
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return { device: null, unsupported: true };
        }
        throw err;
      }
    },
    staleTime: 10_000,
    refetchInterval: 10_000,
    retry: false,
  });
}

export const desktopDevicesListQuery = queryOptions<DesktopDevicesListResult>({
  queryKey: ['desktop-devices'] as const,
  queryFn: async ({ signal }) => {
    try {
      const res = await privateApi<{ devices?: DesktopClientView[] }>('/api/desktop/devices', { signal });
      return { devices: Array.isArray(res.devices) ? res.devices : [], unsupported: false };
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        return { devices: [], unsupported: true };
      }
      throw err;
    }
  },
  staleTime: 10_000,
  retry: false,
});

const inProgress = new Set(['checking_runtime', 'preparing_node', 'preparing_runtime', 'joining', 'linking', 'awaiting_confirm']);
let autoBindAttempted = false;
let binding = false;
export function resetDesktopBindAttemptForTests(): void {
  autoBindAttempted = false;
  binding = false;
}

async function identify() {
  if (binding) return;
  binding = true;
  autoBindAttempted = true;
  try {
    const { ticket } = await privatePost<{ ticket: string }>('/api/desktop/bind/challenge', {}, AbortSignal.timeout(15_000));
    triggerDesktopBind(ticket);
  } catch (err) {
    autoBindAttempted = false;
    throw err;
  } finally {
    binding = false;
  }
}

export function useDesktopDeviceBridge(projectId?: string, monitor = false) {
  const client = useQueryClient();
  const inDesktop = isTychoDesktop();
  const [bridge, setBridge] = useState<DesktopBridgeState | null>(() => readDesktopBridgeState());
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const [failed, setFailed] = useState(false);
  const query = useQuery({
    ...desktopDeviceQuery(projectId),
    enabled: inDesktop || bridge !== null,
  });

  useEffect(() => {
    const onBridge = (event: Event) => {
      const detail = (event as CustomEvent<DesktopBridgeState | null>).detail ?? null;
      setFailed(false);
      setBridge(detail);
      if (detail && !inProgress.has(detail.stage)) {
        void client.invalidateQueries({ queryKey: desktopDeviceKey });
        void client.invalidateQueries({ queryKey: ['desktop-devices'] });
      }
    };
    window.addEventListener(DESKTOP_DEVICE_EVENT, onBridge);
    // Sync initial state in case Desktop pushed before React hydrated.
    setBridge(readDesktopBridgeState());
    return () => window.removeEventListener(DESKTOP_DEVICE_EVENT, onBridge);
  }, [client]);

  // One monitor per shell. A scan only reads local state. Changes require a fresh Host challenge.
  const retryExecution = useCallback(async () => {
    setFailed(false);
    try {
      await identify();
    } catch {
      setFailed(true);
    }
  }, []);
  const blocked = bridge && (inProgress.has(bridge.stage) || bridge.stage === 'revoked');
  useEffect(() => {
    if (!inDesktop || query.isPending || query.data?.unsupported || blocked) return;
    if (!autoBindAttempted && (!query.data?.device || desktopWindow()?.__TYCHO_DESKTOP_SCAN__)) {
      void retryExecution();
    }
  }, [inDesktop, query.isPending, query.data, blocked, retryExecution]);

  useEffect(() => {
    if (!monitor || !inDesktop || blocked || query.data?.unsupported || actionBusy) return;
    const scan = desktopWindow()?.__TYCHO_DESKTOP_SCAN__;
    if (!scan) return;
    const check = () => {
      if (document.visibilityState === 'hidden') return;
      if (!bridge || bridge.stage === 'error' || bridge.stage === 'candidate_offline') void retryExecution();
      else scan();
    };
    const refresh = () => void retryExecution();
    const timer = window.setInterval(check, 15_000);
    window.addEventListener('online', refresh);
    window.addEventListener('tycho-desktop-rescan', refresh);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
      window.removeEventListener('tycho-desktop-rescan', refresh);
      document.removeEventListener('visibilitychange', check);
    };
  }, [monitor, inDesktop, blocked, bridge, query.data?.unsupported, retryExecution, actionBusy]);

  const submitting = useRef(false);
  const enableExecution = useCallback(async (mode: 'join' | 'reuse') => {
    if (submitting.current) return;
    submitting.current = true;
    setActionBusy(true);
    setActionError(null);
    try {
      const mint = (action: string) => privatePost<{ ticket: string }>(
        '/api/desktop/device/action-ticket', { action }, AbortSignal.timeout(15_000));
      const [enable, boot] = await Promise.all([
        mint('enable_execution'), mode === 'join' ? mint('runtime_bootstrap') : undefined,
      ]);
      triggerDesktopEnableExecution(enable.ticket, mode, boot?.ticket);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      submitting.current = false;
      setActionBusy(false);
    }
  }, []);

  const approveAdmission = useCallback(async (code: string) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await privatePost('/api/admissions/approve', { kind: 'machine', code });
      void client.invalidateQueries({ queryKey: desktopDeviceKey });
      void client.invalidateQueries({ queryKey: ['desktop-devices'] });
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }, [client]);

  const rejectAdmission = useCallback(async (code: string) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await privatePost('/api/admissions/reject', { kind: 'machine', code });
      void client.invalidateQueries({ queryKey: desktopDeviceKey });
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }, [client]);

  const resetIdentity = useCallback(async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      const res = await privatePost<{ ticket: string }>('/api/desktop/bind/challenge', {});
      if (typeof res.ticket === 'string' && res.ticket.length === 64) {
        triggerDesktopResetIdentity(res.ticket);
      }
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }, []);

  const disableExecution = useCallback(async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      await privatePost('/api/desktop/device/disable', {});
      triggerDesktopDisableExecution();
      await Promise.all([
        client.invalidateQueries({ queryKey: desktopDeviceKey }),
        client.invalidateQueries({ queryKey: ['desktop-devices'] }),
      ]);
      return true;
    } catch (err) {
      setActionError(messageOf(err));
      return false;
    } finally {
      setActionBusy(false);
    }
  }, [client]);

  return {
    inDesktop,
    device: query.data?.device ?? null,
    unsupported: query.data?.unsupported ?? false,
    isPending: query.isPending,
    bridge: (failed || query.isError) && !blocked
      ? { stage: 'error' as const, bound: false } : bridge,
    actionBusy,
    actionError,
    clearActionError: () => setActionError(null),
    refetch: query.refetch,
    enableExecution,
    retryExecution,
    resetIdentity,
    approveAdmission,
    rejectAdmission,
    disableExecution,
  };
}

const privateLabel = /[\\/]|[0-9a-hjkmnp-tv-z]{26}|[a-f0-9]{24,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i;
export function safeName(value: string | null | undefined): string {
  return value && !privateLabel.test(value) ? value : '';
}
