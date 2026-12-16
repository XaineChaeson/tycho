// Bound Desktop installations management in System Settings -> Security.
// Displays friendly device labels, platform, execution link status, and remote revoke.
import { fullTime } from '@shared/time.ts';
import { platformDisplayName, type DesktopClientView } from '@shared/client-device.ts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Laptop, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Problem } from '@/components/bits';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { messageOf, privatePost } from '@/lib/api';
import { desktopDevicesListQuery, safeName } from '@/lib/desktop-device';
import { useI18n } from '@/lib/i18n';
import { V1ConfirmDialog } from '../primitives.tsx';

export function BoundDesktopDevicesSection() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data, error, isPending, isFetching, refetch } = useQuery(desktopDevicesListQuery);
  const [revokeTarget, setRevokeTarget] = useState<DesktopClientView | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (data?.unsupported) return null;

  async function confirmRevoke(): Promise<void> {
    if (!revokeTarget || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await privatePost(`/api/desktop/devices/${encodeURIComponent(revokeTarget.install_id)}/revoke`, {});
      setRevokeTarget(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['desktop-devices'] }),
        client.invalidateQueries({ queryKey: ['desktop-device'] }),
      ]);
    } catch (err) {
      setActionError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const devices = data?.devices ?? [];

  return (
    <section
      data-slot="bound-desktop-devices"
      aria-label={t('v1.desktop.securitySectionTitle')}
      className="grid min-w-0 gap-3 border-t border-border pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-semibold">{t('v1.desktop.securitySectionTitle')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('v1.desktop.securitySectionDesc')}</p>
        </div>
        <Button variant="ghost" size="sm" disabled={isFetching || busy} onClick={() => { void refetch(); }}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          {t('v1.desktop.securityRefresh')}
        </Button>
      </div>

      {error ? <Problem role="alert">{messageOf(error)}</Problem> : null}
      {actionError && !revokeTarget ? <Problem role="alert">{actionError}</Problem> : null}
      {!isPending && devices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('v1.desktop.securityEmpty')}</p>
      ) : null}

      {devices.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border">
          {devices.map((dev) => {
            const label = safeName(dev.device_label) || t('v1.desktop.defaultName');
            const machine = safeName(dev.machine_id) || label;
            const plat = platformDisplayName(dev.platform);
            const stateText = dev.execution_state === 'ready' && dev.machine_id
              ? t('v1.desktop.securityLinked', { machine })
              : dev.execution_state === 'offline' && dev.machine_id
                ? `${t('v1.desktop.statusOffline')} · ${machine}`
                : dev.execution_state === 'revoked_or_superseded'
                  ? t('v1.desktop.statusRevoked')
                  : t('v1.desktop.statusConsoleOnly');
            return (
              <li
                key={dev.install_id}
                data-desktop-client-row={label}
                className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Laptop className="size-3.5 flex-none text-muted-foreground" strokeWidth={1.65} aria-hidden="true" />
                    <span className="font-medium text-foreground wrap-anywhere">{label}</span>
                    {dev.current ? <Badge tone="plain">{t('v1.desktop.securityCurrent')}</Badge> : null}
                    <Badge tone={dev.execution_state === 'ready' ? 'success' : 'plain'}>{stateText}</Badge>
                  </div>
                  <p className="mt-1 text-muted-foreground tabular-nums">
                    {dev.arch && dev.arch !== 'unknown' ? `${plat} · ${dev.arch}` : plat}
                    {dev.app_version ? ` · v${dev.app_version}` : ''}
                    {` · ${fullTime(dev.last_seen_at)}`}
                  </p>
                </div>
                <Button size="sm" variant="ghost" className="min-h-10 sm:min-h-7" disabled={busy} onClick={() => setRevokeTarget(dev)}>
                  {t('v1.desktop.securityRevoke')}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <V1ConfirmDialog
        open={revokeTarget !== null}
        destructive
        busy={busy}
        error={revokeTarget ? actionError : null}
        title={t('v1.desktop.securityRevokeTitle', { name: safeName(revokeTarget?.device_label) || t('v1.desktop.defaultName') })}
        description={t('v1.desktop.securityRevokeDesc')}
        confirmLabel={t('v1.desktop.securityRevokeConfirm')}
        onClose={() => {
          setRevokeTarget(null);
          setActionError(null);
        }}
        onConfirm={confirmRevoke}
      />
    </section>
  );
}
