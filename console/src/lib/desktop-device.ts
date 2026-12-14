// Console client bridge & TanStack Query hooks for Tycho Desktop device binding and
// in-app local execution opt-in. Gracefully degrades on browsers and older Hosts (HTTP 404).
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type { DesktopBridgeState, DesktopClientView } from '@shared/client-device.ts';
import { ApiError, messageOf, privateApi, privatePost } from './api';
import { isTychoDesktop } from './utils';

interface TychoDesktopDeviceWindow {
  __TYCHO_DESKTOP_DEVICE_STATE__?: DesktopBridgeState | null;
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

export function desktopDeviceQuery(projectId?: string) {
  return queryOptions<DesktopDeviceQueryResult>({
    queryKey: ['desktop-device', projectId ?? null] as const,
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

// Tracks auto-bind attempts per document lifecycle so multiple components mounting the hook
// never fire duplicate bind challenges concurrently.
let autoBindAttempted = false;

export function resetDesktopBindAttemptForTests(): void {
  autoBindAttempted = false;
}

export function useDesktopDeviceBridge(projectId?: string) {
  const client = useQueryClient();
  const inDesktop = isTychoDesktop();
  const [bridge, setBridge] = useState<DesktopBridgeState | null>(() => readDesktopBridgeState());
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const query = useQuery({
    ...desktopDeviceQuery(projectId),
    enabled: inDesktop || bridge !== null,
  });

  useEffect(() => {
    const onBridge = (event: Event) => {
      const detail = (event as CustomEvent<DesktopBridgeState | null>).detail ?? null;
      setBridge(detail);
      if (detail && ['console_only', 'ready', 'offline', 'rejected', 'revoked', 'error'].includes(detail.stage)) {
        void client.invalidateQueries({ queryKey: ['desktop-device'] });
        void client.invalidateQueries({ queryKey: ['desktop-devices'] });
      }
    };
    window.addEventListener(DESKTOP_DEVICE_EVENT, onBridge);
    // Sync initial state in case Desktop pushed before React hydrated.
    setBridge(readDesktopBridgeState());
    return () => window.removeEventListener(DESKTOP_DEVICE_EVENT, onBridge);
  }, [client]);

  // Automatic silent device identification on first Desktop login (strictly console-only!).
  useEffect(() => {
    if (!inDesktop || autoBindAttempted || query.isPending) return;
    if (query.data?.unsupported || query.data?.device) return;
    autoBindAttempted = true;
    void privatePost<{ ticket: string }>('/api/desktop/bind/challenge', {})
      .then((res) => {
        if (typeof res.ticket === 'string' && res.ticket.length === 64) {
          triggerDesktopBind(res.ticket);
        }
      })
      .catch((err) => {
        // Older Host 404 or transient offline error: keep console working silently.
        if (!(err instanceof ApiError && err.status === 404)) {
          autoBindAttempted = false;
        }
      });
  }, [inDesktop, query.isPending, query.data]);

  const mintExecutionTickets = useCallback(async () => {
    const [enableRes, bootRes] = await Promise.all([
      privatePost<{ ticket: string }>('/api/desktop/device/action-ticket', { action: 'enable_execution' }),
      privatePost<{ ticket: string }>('/api/desktop/device/action-ticket', { action: 'runtime_bootstrap' }),
    ]);
    return { enableTicket: enableRes.ticket, bootstrapTicket: bootRes.ticket };
  }, []);

  const enableExecution = useCallback(async (mode: 'join' | 'reuse') => {
    setActionBusy(true);
    setActionError(null);
    try {
      const { enableTicket, bootstrapTicket } = await mintExecutionTickets();
      triggerDesktopEnableExecution(enableTicket, mode, bootstrapTicket);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }, [mintExecutionTickets]);

  const retryExecution = useCallback(async () => {
    setActionBusy(true);
    setActionError(null);
    try {
      const { enableTicket, bootstrapTicket } = await mintExecutionTickets();
      triggerDesktopRetryExecution(enableTicket, bootstrapTicket);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setActionBusy(false);
    }
  }, [mintExecutionTickets]);

  const approveAdmission = useCallback(async (code: string) => {
    setActionBusy(true);
    setActionError(null);
    try {
      await privatePost('/api/admissions/approve', { kind: 'machine', code });
      void client.invalidateQueries({ queryKey: ['desktop-device'] });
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
      void client.invalidateQueries({ queryKey: ['desktop-device'] });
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
        client.invalidateQueries({ queryKey: ['desktop-device'] }),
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
    bridge,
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
