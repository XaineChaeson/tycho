import { useEffect, useId, useRef } from 'react';
import { useI18n } from '@/lib/i18n';
import type { HostUpdateStatus } from '@/lib/types';
import { V1Button } from '../primitives';

export interface MigrationStep2 {
  version: string;
  current_ledger: number;
  target_ledger: number;
  basis: string | null;
  sha256: string;
}

export function HostUpgradeDialog({
  open,
  status,
  step2,
  busy,
  error,
  onRunStep1,
  onRunStep2,
  onClose,
}: {
  open: boolean;
  status: HostUpdateStatus;
  step2: MigrationStep2 | null;
  busy: boolean;
  error: string | null;
  onRunStep1: () => Promise<void>;
  onRunStep2: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open, step2]);

  const targetVersion = step2?.version ?? status.latest?.version ?? '';
  const delta = step2 ? Math.max(0, step2.target_ledger - step2.current_ledger) : 0;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="flex flex-col gap-3.5 p-5">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {step2
            ? t('v1b3.system.upgradeStep2Title', { from: step2.current_ledger, to: step2.target_ledger })
            : t('v1b3.system.upgradeStep1Title', { from: status.current_version, to: targetVersion })}
        </h2>

        <p className="text-xs leading-5 text-[var(--fg-secondary)]">
          {step2
            ? t('v1b3.system.upgradeStep2Desc', { delta })
            : t('v1b3.system.upgradeStep1Desc')}
        </p>

        {step2?.basis ? (
          <div className="rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)] wrap-anywhere">
            {step2.basis}
          </div>
        ) : null}

        {(step2?.sha256 || status.latest?.sha256) ? (
          <p className="truncate font-mono text-[11px] text-[var(--fg-tertiary)]">
            SHA-256: {step2?.sha256 ?? status.latest?.sha256}
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          {step2 ? (
            <V1Button size="sm" variant="danger-solid" disabled={busy} onClick={() => void onRunStep2()}>
              {busy ? t('common.sending') : t('v1b3.system.upgradeStep2Confirm')}
            </V1Button>
          ) : (
            <V1Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunStep1()}>
              {busy ? t('common.sending') : t('v1b3.system.upgradeStep1Confirm')}
            </V1Button>
          )}
        </div>
      </div>
    </dialog>
  );
}
