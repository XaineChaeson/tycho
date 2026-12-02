// Unified Version & Update Center modal opened directly from the top-left sidebar version pill
// or the Settings header. Consolidates Host (Tycho primary version), Execution Nodes (sync status),
// and Desktop Thin-Shell (runtime status / unified release downloads) in one top-layer native
// `<dialog>` built per modern-web-guidance (`dialog` + `light-dismiss-a-dialog`).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Laptop,
  RefreshCw,
  Server,
  Settings2,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { HostUpdateCard } from '@/components/host-update-card';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isActiveMachine } from '@/lib/machines';
import { accountsQuery, PAGE, hostUpdateQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import {
  isTychoDesktop,
  triggerTychoDesktopUpdate,
  tychoDesktopUpdateState,
  tychoDesktopVersion,
  type DesktopUpdateBridgeState,
} from '@/lib/utils';

const RELEASES_LATEST_URL = 'https://github.com/XaineChaeson/tycho/releases/latest';

function isNewerShellVersion(candidate: string | null | undefined, current: string | null | undefined): boolean {
  if (!candidate || !current) return false;
  const pa = candidate.split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10));
  const pb = current.split('-')[0]!.split('.').map((n) => Number.parseInt(n, 10));
  if (pa.length !== 3 || pb.length !== 3 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]!;
  }
  return false;
}

export function VersionUpdateDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const client = useQueryClient();
  const { data: hostUpdate } = useQuery(hostUpdateQuery);
  const { data: machinesPage } = useQuery({
    queryKey: [PAGE, 'update-center-machines'],
    queryFn: () => api<{ machines: Machine[] }>('/api/machines'),
    initialData: () => {
      if (!open) return undefined;
      const cached = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
      return cached ? { machines: cached.machines } : undefined;
    },
    enabled: open,
    retry: false,
  });

  const inDesktop = isTychoDesktop();
  const currentShell = tychoDesktopVersion();
  const [desktopState, setDesktopState] = useState<DesktopUpdateBridgeState | null>(() => tychoDesktopUpdateState());

  useEffect(() => {
    if (!inDesktop) return;
    const onDesktopUpdate = (event: Event) => {
      const custom = event as CustomEvent<DesktopUpdateBridgeState | null>;
      setDesktopState(custom.detail ?? tychoDesktopUpdateState());
    };
    window.addEventListener('tycho-desktop-update', onDesktopUpdate);
    return () => window.removeEventListener('tycho-desktop-update', onDesktopUpdate);
  }, [inDesktop]);

  // Synchronize React `open` state with native `<dialog>` top-layer modal lifecycle.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
    } else if (el.open) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);

  // Reset `dialog.returnValue` on close so stale button values never leak across openings, and
  // provide the coordinate-bounds light-dismiss fallback when `closedby="any"` is unsupported.
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    const handleClose = () => {
      el.returnValue = '';
      onOpenChange(false);
    };
    el.addEventListener('close', handleClose);

    let cleanupFallback: (() => void) | undefined;
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = el.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      const onDown = (e: PointerEvent) => { pressedOutside = outside(e); };
      const onUp = (e: PointerEvent) => {
        if (pressedOutside && outside(e) && el.open) el.close();
        pressedOutside = false;
      };
      el.addEventListener('pointerdown', onDown);
      el.addEventListener('pointerup', onUp);
      cleanupFallback = () => {
        el.removeEventListener('pointerdown', onDown);
        el.removeEventListener('pointerup', onUp);
      };
    }

    return () => {
      el.removeEventListener('close', handleClose);
      cleanupFallback?.();
    };
  }, [onOpenChange]);

  const closeDialog = () => {
    const el = dialogRef.current;
    if (el?.open && typeof el.close === 'function') {
      el.close();
    } else {
      onOpenChange(false);
    }
  };

  // Execution Nodes sync summary against Host primary version.
  const hostVersion = hostUpdate?.current_version ?? null;
  const machines = (machinesPage?.machines ?? []).filter(isActiveMachine);
  const onlineMachines = machines.filter((m) => Boolean(m.node?.connected));
  const failedNodes = machines.filter((m) => m.node?.release?.upgrade?.state === 'failed');
  const laggingOnlineNodes = onlineMachines.filter((m) => {
    const rel = m.node?.release;
    if (!rel) return true;
    if (rel.upgrade?.state === 'waiting') return true;
    return hostVersion !== null && rel.version !== hostVersion;
  });

  // Desktop thin-shell status & download links from unified release metadata.
  const desktopMeta = hostUpdate?.desktop ?? null;
  const publishedShell = desktopMeta?.shell_version ?? null;
  const shellTarget = desktopState?.version ?? (isNewerShellVersion(publishedShell, currentShell) ? publishedShell : null);
  const shellInstalling = desktopState?.status === 'installing';
  const shellError = desktopState?.status === 'error' ? (desktopState.message ?? '') : null;

  const downloadItems: { key: string; label: string; url: string }[] = [];
  if (desktopMeta?.assets.windows_portable) {
    downloadItems.push({ key: 'win-p', label: t('updates.desktopWinPortable'), url: desktopMeta.assets.windows_portable.url });
  }
  if (desktopMeta?.assets.windows_setup) {
    downloadItems.push({ key: 'win-s', label: t('updates.desktopWinSetup'), url: desktopMeta.assets.windows_setup.url });
  }
  if (desktopMeta?.assets.macos_dmg) {
    downloadItems.push({ key: 'mac', label: t('updates.desktopMacDmg'), url: desktopMeta.assets.macos_dmg.url });
  }
  if (desktopMeta?.assets.linux_appimage) {
    downloadItems.push({ key: 'lin-a', label: t('updates.desktopLinuxAppImage'), url: desktopMeta.assets.linux_appimage.url });
  }
  if (desktopMeta?.assets.linux_deb) {
    downloadItems.push({ key: 'lin-d', label: t('updates.desktopLinuxDeb'), url: desktopMeta.assets.linux_deb.url });
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="tycho-native-dialog text-sm wrap-anywhere"
      {...({ closedby: 'any' } as Record<string, unknown>)}
    >
      <header className="flex flex-none items-start justify-between gap-4 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={titleId} className="text-base font-semibold text-foreground">
              {t('updates.title')}
            </h2>
            {hostVersion ? (
              <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-2xs font-medium text-muted-foreground">
                v{hostVersion}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t('updates.subtitle')}</p>
        </div>
        <form method="dialog">
          <Button type="submit" value="close" variant="ghost" size="icon-sm" aria-label={t('common.close')} className="-mr-1.5 flex-none">
            <X className="size-4" aria-hidden="true" />
          </Button>
        </form>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {/* 1. Host (Single Primary Version) */}
        <HostUpdateCard embedded />

        {/* 2. Execution Nodes */}
        <section aria-label={t('updates.nodesTitle')} className="rounded-xl border border-border bg-muted/25 p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Server className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-foreground">{t('updates.nodesTitle')}</h3>
                {machines.length > 0 ? (
                  failedNodes.length > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-failed-soft px-2 py-0.5 text-2xs font-medium text-destructive">
                      <AlertTriangle className="size-3" aria-hidden="true" />
                      {t('updates.nodesFailed', { count: failedNodes.length })}
                    </span>
                  ) : laggingOnlineNodes.length > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-waiting-soft px-2 py-0.5 text-2xs font-medium text-waiting-foreground">
                      <RefreshCw className="size-3" aria-hidden="true" />
                      {t('updates.nodesLagging', { count: laggingOnlineNodes.length })}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-done-soft px-2 py-0.5 text-2xs font-medium text-done-foreground">
                      <CheckCircle2 className="size-3" aria-hidden="true" />
                      {t('updates.nodesAllSynced', { online: onlineMachines.length, total: machines.length })}
                    </span>
                  )
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">{t('updates.nodesDesc')}</p>
            </div>
            <Link
              to="/machines"
              onClick={closeDialog}
              className="inline-flex flex-none items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground no-underline transition-colors hover:bg-hover"
            >
              {t('updates.manageMachines')}
            </Link>
          </div>

          {machines.length === 0 ? (
            <p className="mt-2.5 text-xs text-faint">{t('updates.nodesEmpty')}</p>
          ) : (
            <ul className="mt-3 divide-y divide-border/70 rounded-lg border border-border/80 bg-raised text-xs">
              {machines.map((machine) => {
                const connected = Boolean(machine.node?.connected);
                const rel = machine.node?.release ?? null;
                const upg = rel?.upgrade ?? null;
                const synced = connected && rel !== null && hostVersion !== null && rel.version === hostVersion && !upg;
                return (
                  <li key={machine.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`size-2 flex-none rounded-full ${
                          upg?.state === 'failed'
                            ? 'bg-destructive'
                            : synced
                              ? 'bg-done'
                              : connected
                                ? 'bg-waiting'
                                : 'bg-faint/50'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate font-medium text-foreground">{machine.id}</span>
                      <span className="font-mono text-2xs text-muted-foreground">
                        {rel ? `v${rel.version}` : t('updates.nodeVersionUnknown')}
                      </span>
                    </div>
                    <span
                      className={`text-2xs ${
                        upg?.state === 'failed'
                          ? 'text-destructive'
                          : synced
                            ? 'text-done-foreground'
                            : connected
                              ? 'text-waiting-foreground'
                              : 'text-faint'
                      }`}
                    >
                      {!connected
                        ? t('updates.nodeStatusOffline')
                        : upg?.state === 'failed'
                          ? t('updates.nodeStatusFailed', { detail: upg.detail })
                          : upg?.state === 'waiting'
                            ? t('updates.nodeStatusWaiting', { target: upg.target })
                            : synced
                              ? t('updates.nodeStatusSynced')
                              : t('updates.nodeStatusBehind')}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 3. Desktop Thin-Shell Client */}
        <section aria-label={t('updates.desktopTitle')} className="rounded-xl border border-border bg-muted/25 p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Laptop className="size-3.5 text-muted-foreground" aria-hidden="true" />
                <h3 className="text-sm font-semibold text-foreground">{t('updates.desktopTitle')}</h3>
                {inDesktop ? (
                  shellInstalling && shellTarget ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-0.5 text-2xs font-semibold text-brand-foreground">
                      <RefreshCw className="size-3 animate-spin" aria-hidden="true" />
                      {t('updates.desktopShellInstalling', { version: shellTarget })}
                    </span>
                  ) : shellTarget ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-waiting-soft px-2 py-0.5 text-2xs font-semibold text-waiting-foreground">
                      <ArrowUpCircle className="size-3" aria-hidden="true" />
                      {t('updates.desktopShellAvailable', { version: shellTarget })}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-done-soft px-2 py-0.5 text-2xs font-medium text-done-foreground">
                      <CheckCircle2 className="size-3" aria-hidden="true" />
                      {t('updates.desktopShellUpToDate')}
                    </span>
                  )
                ) : publishedShell ? (
                  <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                    v{publishedShell}
                  </span>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {inDesktop && currentShell
                  ? `${t('updates.desktopShellRunning', { version: currentShell })} · ${t('updates.desktopDesc')}`
                  : t('updates.desktopDesc')}
              </p>
            </div>

            {inDesktop ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={shellInstalling}
                  onClick={() => triggerTychoDesktopUpdate('check')}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  {t('updates.desktopCheckBtn')}
                </Button>
                {shellTarget ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={shellInstalling}
                    onClick={() => triggerTychoDesktopUpdate('install')}
                  >
                    <ArrowUpCircle className="size-3.5" aria-hidden="true" />
                    {t('updates.desktopInstallBtn')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          {shellError ? (
            <p role="alert" className="mt-2.5 rounded-lg border border-failed-border bg-failed-soft/50 px-3 py-2 text-xs text-destructive">
              {t('updates.desktopShellError', { message: shellError })}
            </p>
          ) : null}

          {!inDesktop ? (
            <div className="mt-3 space-y-2 border-t border-border/70 pt-2.5 text-xs">
              <p className="text-muted-foreground">
                {publishedShell
                  ? t('updates.desktopBrowserNote', { version: publishedShell })
                  : t('updates.desktopBrowserFallback')}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {downloadItems.map((item) => (
                  <a
                    key={item.key}
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-raised px-2.5 py-1 text-xs font-medium text-foreground no-underline transition-colors hover:border-border-strong hover:bg-hover"
                  >
                    <Download className="size-3 text-primary" aria-hidden="true" />
                    <span>{item.label}</span>
                  </a>
                ))}
                <a
                  href={desktopMeta?.release_url ?? RELEASES_LATEST_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-primary no-underline hover:underline"
                >
                  <span>{t('updates.desktopOpenReleases')}</span>
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      <footer className="flex flex-none flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3 text-xs">
        <Link
          to="/settings/%E4%B8%8A%E7%BA%BF"
          onClick={closeDialog}
          className="inline-flex items-center gap-1 text-muted-foreground no-underline hover:text-foreground"
        >
          <Settings2 className="size-3.5" aria-hidden="true" />
          <span>{t('updates.openReleaseSettings')}</span>
        </Link>
        <form method="dialog">
          <Button type="submit" value="close" size="sm" variant="ghost">
            {t('common.close')}
          </Button>
        </form>
      </footer>
    </dialog>
  );
}
