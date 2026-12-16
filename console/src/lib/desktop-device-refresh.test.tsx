// A revoked bridge can be the only notification. Late GETs must not restore stale permissions.
import { matchQuery, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { deferred, holdClock, pass, serve } from '@/test/harness';
import { ComposerOriginHint } from '@/v1/desktop-device/origin-hint';
import { DESKTOP_DEVICE_EVENT, desktopDeviceQuery, desktopDevicesListQuery, useDesktopDeviceBridge } from './desktop-device';
import { collectDomainQueryKeys, invalidateDomains, refreshLiveQueries } from './query-bus';

const allowed = {
  install_id: 'test-device', device_label: 'Test', platform: 'test', arch: 'test', app_version: '1',
  execution_opt_in: true, machine_uid: 'uid-test', machine_id: 'test', machine_connected: true,
  execution_state: 'ready', project_state: 'ready', project_authorized: true,
  created_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-01T00:00:00Z', revoked_at: null,
} as const;
const revoked = { ...allowed, project_authorized: false, project_state: 'unauthorized_project' };
const path = (project: string) => '/api/desktop/device?project_id=' + project;
const list = '/api/desktop/devices';

function DeviceReadings({ project }: { project: string }) {
  const { bridge, device } = useDesktopDeviceBridge(project);
  const devices = useQuery(desktopDevicesListQuery);
  return (
    <>
      <ComposerOriginHint agentId={project} />
      <output>{[bridge?.stage, device?.project_authorized, devices.data?.devices.length].join('/')}</output>
    </>
  );
}

test.each(['bridge only', 'later event', 'project switch', 'cached', 'bridge + live', 'live + bridge', 'bridge + save', 'bridge + scoped save'])(
  '%s keeps the revoked hint and both device reads consistent across listeners', async mode => {
    holdClock();
    vi.stubGlobal('__TYCHO_DESKTOP__', true);
    vi.stubGlobal('__TYCHO_DESKTOP_DEVICE_STATE__', { stage: 'ready', bound: true });
    const client = new QueryClient();
    const project = mode === 'project switch' ? 'p2' : 'p1';
    const key = desktopDeviceQuery(project).queryKey;
    const listKey = desktopDevicesListQuery.queryKey;
    const old = deferred();
    const untouched = deferred();
    const counts = new Map<string, number>();
    const service = serve(({ method, path: url }) => {
      if (method !== 'GET') throw Error('unexpected write');
      const n = (counts.get(url) ?? 0) + 1;
      counts.set(url, n);
      if (n === 1) return old.promise;
      return url === list ? { devices: [] } : { device: revoked };
    });
    if (mode === 'cached') {
      client.setQueryData(key, { device: allowed, unsupported: false });
      client.setQueryData(listKey, { devices: [allowed], unsupported: false });
    }
    const unrelated = vi.fn(() => untouched.promise);
    function App({ id }: { id: string }) {
      useQuery({ queryKey: ['desktop-device-other'], queryFn: unrelated });
      return <DeviceReadings project={id} />;
    }
    const view = (id: string) => <QueryClientProvider client={client}><App id={id} /></QueryClientProvider>;
    const { unmount, rerender } = render(view('p1'));
    try {
      if (project === 'p2') rerender(view(project));
      if (mode === 'cached') {
        void client.refetchQueries({ queryKey: key });
        void client.refetchQueries({ queryKey: listKey });
      }
      const reads = () => [counts.get(path(project)), counts.get(list)];
      expect(reads()).toEqual([1, 1]);
      const machineKeys = collectDomainQueryKeys(['machines']);
      const live = () => refreshLiveQueries(client, q => machineKeys.some(queryKey => matchQuery({ queryKey }, q)));
      const revoke = () => {
        window.dispatchEvent(new CustomEvent(DESKTOP_DEVICE_EVENT, { detail: { stage: 'revoked', bound: false } }));
      };
      act(() => {
        if (mode === 'live + bridge') live();
        revoke();
        if (mode === 'bridge + live') live();
        if (mode === 'bridge + scoped save') void invalidateDomains(client, ['projects'], { projectId: project });
        if (mode === 'bridge + save') void invalidateDomains(client, ['machines']);
      });
      await pass();
      const snapshot = () => ({
        reads: reads(),
        authorized: client.getQueryData<{ device: typeof revoked }>(key)?.device.project_authorized,
        devices: client.getQueryData(listKey)?.devices.length,
        observed: screen.getByRole('status').textContent,
      });
      const expected = { reads: [2, 2], authorized: false, devices: 0, observed: 'revoked/false/0' };
      expect.soft(snapshot()).toEqual(expected);
      expect(screen.getByRole('button', { name: /设备已撤销/ })).toBeVisible();
      old.resolve({ device: allowed, devices: [allowed] });
      untouched.resolve('kept');
      await pass();
      expect(snapshot()).toEqual(expected);
      expect(screen.getByRole('button', { name: /设备已撤销/ })).toBeVisible();
      expect(service.waiting()).toBe(0);
      expect(counts.get(path('p1'))).toBe(project === 'p1' ? 2 : 1);
      expect(unrelated).toHaveBeenCalledTimes(1);
      expect(client.getQueryData(['desktop-device-other'])).toBe('kept');
      if (mode === 'later event') {
        act(revoke);
        await pass();
        expect(reads()).toEqual([3, 3]);
      }
      expect(service.calls).toEqual([]);
    } finally {
      unmount();
      client.clear();
      vi.unstubAllGlobals();
    }
  },
);
