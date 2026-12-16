// Compact Desktop device status control in V1Shell + native `<dialog>` for in-place
// local execution opt-in, 6-digit admission confirmation, retry, and disable.
// Zero secrets, zero raw internal IDs, and zero filesystem paths ever render here.
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Laptop,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { platformDisplayName, type DesktopBridgeState, type DesktopClientView } from '@shared/client-device.ts';
import { OPEN_DESKTOP_DIALOG_EVENT, safeName, useDesktopDeviceBridge } from '@/lib/desktop-device';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { V1Badge, V1Button, V1ConfirmDialog } from '../primitives.tsx';

const PREPARING_STAGES = new Set([
  'checking_runtime',
  'preparing_node',
  'preparing_runtime',
  'joining',
  'linking',
]);

type ResolvedViewStage =
  | 'candidate' | 'candidate_offline' | 'ambiguous' | 'invalid_node' | 'other_host' | 'pending_cli'
  | 'unsupported'
  | 'console_only'
  | 'checking_runtime'
  | 'preparing_node'
  | 'preparing_runtime'
  | 'joining'
  | 'awaiting_confirm'
  | 'linking'
  | 'ready'
  | 'offline'
  | 'revoked_or_superseded'
  | 'revoked'
  | 'rejected'
  | 'error';

function resolveDisplayStage(
  device: DesktopClientView | null,
  bridge: DesktopBridgeState | null,
  unsupported: boolean,
): ResolvedViewStage {
  if (unsupported) return 'unsupported';
  if (bridge && ['ambiguous', 'invalid_node', 'other_host', 'pending_cli', 'unsupported'].includes(bridge.stage)) {
    return bridge.stage as ResolvedViewStage;
  }
  if (bridge && (PREPARING_STAGES.has(bridge.stage) || bridge.stage === 'awaiting_confirm' || bridge.stage === 'rejected' || bridge.stage === 'revoked' || bridge.stage === 'error')) {
    return bridge.stage as ResolvedViewStage;
  }
  if (device) {
    if (device.execution_state === 'ready') return 'ready';
    if (device.execution_state === 'offline') return 'offline';
    if (device.execution_state === 'revoked_or_superseded') return 'revoked_or_superseded';
    if (bridge?.stage === 'candidate' || bridge?.stage === 'candidate_offline') return bridge.stage;
    return 'console_only';
  }
  return 'console_only';
}

function statusDotClass(stage: ResolvedViewStage): string {
  switch (stage) {
    case 'ready':
      return 'bg-[var(--state-success)]';
    case 'awaiting_confirm':
    case 'offline':
    case 'revoked_or_superseded':
    case 'rejected':
      return 'bg-[var(--state-waiting)]';
    case 'revoked':
    case 'error':
      return 'bg-[var(--state-failed)]';
    case 'checking_runtime':
    case 'preparing_node':
    case 'preparing_runtime':
    case 'joining':
    case 'linking':
      return 'bg-[var(--accent)] animate-pulse';
    default:
      return 'bg-[var(--fg-tertiary)]';
  }
}

function statusLabelKey(stage: ResolvedViewStage): string {
  switch (stage) {
    case 'candidate': return 'v1.desktop.candidate';
    case 'candidate_offline': return 'v1.desktop.statusOffline';
    case 'ambiguous': return 'v1.desktop.ambiguous';
    case 'invalid_node': return 'v1.desktop.statusRevoked';
    case 'other_host': return 'v1.desktop.otherHost';
    case 'pending_cli': return 'v1.desktop.statusAwaiting';
    case 'unsupported': return 'v1.desktop.statusUnsupported';
    case 'ready': return 'v1.desktop.statusReady';
    case 'offline': return 'v1.desktop.statusOffline';
    case 'revoked_or_superseded': return 'v1.desktop.statusRevoked';
    case 'revoked': return 'v1.desktop.statusDeviceRevoked';
    case 'awaiting_confirm': return 'v1.desktop.statusAwaiting';
    case 'rejected': return 'v1.desktop.statusRejected';
    case 'error': return 'v1.desktop.statusError';
    case 'checking_runtime':
    case 'preparing_node':
    case 'preparing_runtime':
    case 'joining':
    case 'linking':
      return 'v1.desktop.statusPreparing';
    default:
      return 'v1.desktop.statusConsoleOnly';
  }
}

function preparingStepKey(stage: ResolvedViewStage): string {
  switch (stage) {
    case 'preparing_node': return 'v1.desktop.stepNode';
    case 'preparing_runtime': return 'v1.desktop.stepRuntime';
    case 'joining': return 'v1.desktop.stepJoining';
    case 'linking': return 'v1.desktop.stepLinking';
    default: return 'v1.desktop.stepChecking';
  }
}

export function DesktopDeviceSidebarTrigger({ onOpen }: { onOpen: (trigger: HTMLElement | null) => void }) {
  const { t } = useI18n();
  const { inDesktop, device, unsupported, bridge } = useDesktopDeviceBridge();
  if (!inDesktop && !device) return null;

  const stage = resolveDisplayStage(device, bridge, unsupported);
  const label = safeName(device?.device_label || bridge?.device_label) || t('v1.desktop.defaultName');

  return (
    <button
      type="button"
      data-slot="desktop-device-trigger"
      data-desktop-stage={stage}
      aria-haspopup="dialog"
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1.5 text-left text-xs transition-colors duration-[75ms] sm:min-h-8',
        'hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] pointer-coarse:min-h-11',
      )}
    >
      <span className="relative flex size-4 flex-none items-center justify-center text-[var(--fg-secondary)]">
        <Laptop className="size-3.5" strokeWidth={1.65} aria-hidden="true" />
        <span
          aria-hidden="true"
          className={cn(
            'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-2 ring-[var(--surface-subtle)]',
            statusDotClass(stage),
          )}
        />
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-[var(--fg-primary)]" title={label}>
        {label}
      </span>
      <span className="flex-none text-[11px] text-[var(--fg-tertiary)]">
        {t(statusLabelKey(stage))}
      </span>
    </button>
  );
}

export function DesktopExecutionDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);

  const {
    inDesktop,
    device,
    unsupported,
    bridge,
    actionBusy,
    actionError,
    clearActionError,
    enableExecution,
    retryExecution,
    resetIdentity,
    approveAdmission,
    rejectAdmission,
    disableExecution,
  } = useDesktopDeviceBridge(undefined, true);

  const stage = resolveDisplayStage(device, bridge, unsupported);
  const busy = actionBusy || PREPARING_STAGES.has(stage);
  const deviceLabel = safeName(device?.device_label || bridge?.device_label) || t('v1.desktop.defaultName');
  const platformName = platformDisplayName(device?.platform ?? bridge?.platform ?? 'unknown');
  const arch = device?.arch ?? bridge?.arch ?? '';
  const machineName = safeName(device?.machine_id ?? bridge?.machine_id) || deviceLabel;
  const existingDetected = bridge?.existing_node_detected === true;
  const joinCode = bridge?.join_code ?? null;
  const errorText = actionError ? t('v1.desktop.unknownResult') : null;

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') {
          el.showModal();
        } else {
          el.setAttribute('open', '');
        }
      }
      if (!el.contains(document.activeElement)) {
        closeBtnRef.current?.focus();
      }
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open, stage]);

  if (!inDesktop && !device && !open) return null;

  return (
    <>
      <dialog
        ref={dialogRef}
        data-slot="desktop-execution-dialog"
        aria-labelledby={titleId}
        className="v1-dialog"
        onClick={(event) => {
          if (event.target === event.currentTarget && !actionBusy) {
            clearActionError();
            onClose();
          }
        }}
        onCancel={(event) => {
          if (actionBusy) {
            event.preventDefault();
            return;
          }
          clearActionError();
          onClose();
        }}
        onClose={(event) => {
          event.currentTarget.returnValue = '';
          if (open && !event.currentTarget.open) onClose();
        }}
      >
        <div className="flex flex-col gap-4 p-5">
          {/* Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex size-8 flex-none items-center justify-center rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] text-[var(--fg-primary)]">
                <Laptop className="size-4" strokeWidth={1.65} aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2 id={titleId} className="truncate text-sm font-semibold text-[var(--fg-primary)]">
                  {deviceLabel}
                </h2>
                <div aria-live="polite" className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-tertiary)]">
                  <span>{arch && arch !== 'unknown' ? `${platformName} · ${arch}` : platformName}</span>
                  <V1Badge
                    tone={
                      stage === 'ready'
                        ? 'success'
                        : stage === 'error' || stage === 'revoked'
                          ? 'failed'
                          : stage === 'awaiting_confirm' || stage === 'offline' || stage === 'revoked_or_superseded' || stage === 'rejected'
                            ? 'waiting'
                            : 'neutral'
                    }
                  >
                    {t(statusLabelKey(stage))}
                  </V1Badge>
                </div>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              aria-label={t('common.close')}
              disabled={actionBusy}
              onClick={() => {
                clearActionError();
                onClose();
              }}
              className="inline-flex size-11 flex-none cursor-pointer items-center justify-center rounded-[var(--radius-v1-sm)] text-[var(--fg-tertiary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] sm:size-8"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>

          {/* Body by state */}
          {stage === 'unsupported' ? (
            <p className="text-xs leading-5 text-[var(--fg-secondary)]">
              {t('v1.desktop.unsupportedDesc')}
            </p>
          ) : null}

          {['ambiguous', 'other_host', 'invalid_node', 'pending_cli'].includes(stage) ? (
            <div className="flex flex-col gap-3 text-xs leading-5 text-[var(--fg-secondary)]">
              <p role="status">{t(`v1.desktop.${stage}Desc`)}</p>
              <div className="flex flex-wrap justify-end gap-2">
                {device?.execution_opt_in ? (
                  <V1Button size="sm" variant="secondary" className="min-h-10" onClick={() => setConfirmDisable(true)}>
                    {t('v1.desktop.disableBtn')}
                  </V1Button>
                ) : null}
                <V1Button size="sm" className="min-h-10" onClick={() => void retryExecution()}>
                  {t('v1.desktop.retryBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {['console_only', 'candidate', 'candidate_offline'].includes(stage) ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm leading-6 text-[var(--fg-primary)]">
                {t(stage === 'candidate_offline' ? 'v1.desktop.candidateOfflineDesc'
                  : existingDetected ? 'v1.desktop.existingDetected' : 'v1.desktop.consoleOnlyDesc')}
              </p>
              <p className="flex items-start gap-2 text-xs leading-5 text-[var(--fg-secondary)]">
                <ShieldCheck className="mt-0.5 size-4 flex-none" strokeWidth={1.65} aria-hidden="true" />
                {t('v1.desktop.securityNote')}
              </p>
              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <V1Button size="sm" variant="secondary" className="min-h-10" onClick={onClose}>
                  {t('v1.desktop.manageOnly')}
                </V1Button>
                <V1Button size="sm" variant="primary" className="min-h-10" data-slot={existingDetected ? "link-existing" : "join-node"} disabled={busy || !device || !bridge?.bound}
                  onClick={() => void enableExecution(existingDetected ? 'reuse' : 'join')}>
                  {t(existingDetected ? 'v1.desktop.reuseBtn' : 'v1.desktop.enableBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {PREPARING_STAGES.has(stage) ? (
            <div className="flex items-center gap-2.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3.5 py-3 text-xs text-[var(--fg-primary)]">
              <Loader2 className="size-4 flex-none animate-spin text-[var(--accent)]" aria-hidden="true" />
              <span role="status">{t(preparingStepKey(stage))}</span>
            </div>
          ) : null}

          {stage === 'awaiting_confirm' ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs font-medium text-[var(--fg-primary)]">
                {t('v1.desktop.awaitingTitle')}
              </p>
              <p className="text-xs leading-5 text-[var(--fg-secondary)]">
                {t('v1.desktop.awaitingDesc')}
              </p>
              {joinCode ? (
                <div
                  data-slot="desktop-join-code"
                  className="flex flex-col items-center gap-1 rounded-[var(--radius-v1-md)] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-4 py-3"
                >
                  <span className="font-mono text-2xl font-semibold tracking-[0.22em] text-[var(--fg-primary)] tabular-nums">
                    {joinCode}
                  </span>
                  {safeName(bridge?.join_machine_name) ? (
                    <span className="wrap-anywhere text-[11px] text-[var(--fg-tertiary)]">
                      {safeName(bridge?.join_machine_name)}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <V1Button
                  size="sm"
                  variant="secondary"
                  className="min-h-10 min-w-11 sm:min-h-7"
                  disabled={actionBusy || !joinCode}
                  onClick={() => { if (joinCode) void rejectAdmission(joinCode); }}
                >
                  {t('v1.desktop.rejectBtn')}
                </V1Button>
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy || !joinCode}
                  onClick={() => { if (joinCode) void approveAdmission(joinCode); }}
                >
                  {t('v1.desktop.approveBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'rejected' ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs leading-5 text-[var(--fg-secondary)]">
                {t('v1.desktop.rejectedDesc')}
              </p>
              <div className="flex justify-end gap-2">
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => void retryExecution()}
                >
                  {t('v1.desktop.reenableBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'ready' ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-start gap-2 text-xs leading-5 text-[var(--fg-secondary)]">
                <CheckCircle2 className="mt-0.5 size-4 flex-none text-[var(--state-success)]" strokeWidth={1.75} aria-hidden="true" />
                <span>{t('v1.desktop.readyDesc', { machine: machineName })}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Link
                  to={`/compute?tab=machines&machine=${encodeURIComponent(machineName)}`}
                  onClick={onClose}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)] no-underline hover:underline"
                >
                  <span>{t('v1.desktop.openCompute')}</span>
                  <ExternalLink className="size-3" aria-hidden="true" />
                </Link>
                <V1Button
                  size="sm"
                  variant="secondary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => setConfirmDisable(true)}
                >
                  {t('v1.desktop.disableBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'offline' ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs leading-5 text-[var(--fg-secondary)]">
                {t('v1.desktop.offlineDesc', { machine: machineName })}
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <V1Button
                  size="sm"
                  variant="secondary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => setConfirmDisable(true)}
                >
                  {t('v1.desktop.disableBtn')}
                </V1Button>
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => void retryExecution()}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{t('v1.desktop.retryBtn')}</span>
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'revoked_or_superseded' ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs leading-5 text-[var(--fg-secondary)]">
                {t('v1.desktop.revokedDesc')}
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <V1Button
                  size="sm"
                  variant="secondary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => setConfirmDisable(true)}
                >
                  {t('v1.desktop.disableBtn')}
                </V1Button>
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => void retryExecution()}
                >
                  {t('v1.desktop.reenableBtn')}
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'revoked' ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2.5 text-xs leading-5 text-[var(--state-failed)]">
                <AlertCircle className="mt-0.5 size-4 flex-none" aria-hidden="true" />
                <span role="alert" className="wrap-anywhere">
                  {t('v1.desktop.deviceRevokedDesc')}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => void resetIdentity()}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{t('v1.desktop.resetIdentityBtn')}</span>
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage === 'error' ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs leading-5 text-[var(--state-failed)]">
                <AlertCircle className="mt-0.5 size-4 flex-none" aria-hidden="true" />
                <span role="alert" className="wrap-anywhere">{errorText || t('v1.desktop.unknownResult')}</span>
              </div>
              <div className="flex justify-end gap-2">
                <V1Button
                  size="sm"
                  variant="primary"
                  className="min-h-10 sm:min-h-7"
                  disabled={actionBusy}
                  onClick={() => void retryExecution()}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>{t('v1.desktop.retryBtn')}</span>
                </V1Button>
              </div>
            </div>
          ) : null}

          {stage !== 'error' && errorText ? (
            <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
              {errorText}
            </p>
          ) : null}
        </div>
      </dialog>

      <V1ConfirmDialog
        open={confirmDisable}
        destructive
        busy={actionBusy}
        title={t('v1.desktop.disableConfirmTitle')}
        description={t('v1.desktop.disableConfirmDesc')}
        confirmLabel={t('v1.desktop.disableConfirmBtn')}
        onClose={() => setConfirmDisable(false)}
        onConfirm={async () => {
          const ok = await disableExecution();
          if (ok) setConfirmDisable(false);
        }}
      />
    </>
  );
}

/** Listens for cross-component open requests (e.g. from Chat Composer inline CTA). */
export function useDesktopDialogTrigger(onOpen: () => void): void {
  useEffect(() => {
    const handler = () => onOpen();
    window.addEventListener(OPEN_DESKTOP_DIALOG_EVENT, handler);
    return () => window.removeEventListener(OPEN_DESKTOP_DIALOG_EVENT, handler);
  }, [onOpen]);
}
