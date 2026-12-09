import type { Tone } from '@/components/bits';
import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { NodeIsolationMechanism, ParsedNodeTrustRecord } from '@shared/node-protocol.ts';
import { formatTime } from '@shared/time.ts';
import { useI18n } from '@/lib/i18n';
import type { Machine } from '@/lib/types';
import { V1Badge, V1Button, V1SectionLabel } from '../primitives';
import { truncateExternalId } from './machine-status';

type RealIsolationMechanism = Exclude<NodeIsolationMechanism, 'none'>;

const REAL_ISOLATION_MECHANISMS: readonly RealIsolationMechanism[] = [
  'linux_namespace',
  'macos_sandbox',
  'container',
];

function mechanismLabel(
  mechanism: string,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (
    mechanism === 'linux_namespace'
    || mechanism === 'macos_sandbox'
    || mechanism === 'container'
    || mechanism === 'none'
  ) {
    return t(`v1.compute.isolationMech.${mechanism}`);
  }
  return mechanism;
}

function isolationSummaryOf(
  machine: Machine,
  t: (key: string, params?: Record<string, string | number>) => string,
): { label: string; tone: Tone | 'neutral'; detail: string } | null {
  const node = machine.node;
  const report = node.isolation ?? null;
  const trust = node.isolation_trust ?? null;
  if (!report && !trust) return null;

  const probe = report?.startupProbe ?? null;
  const probeMechanism = probe?.mechanism ?? 'none';
  const probeOk = report?.supported && probe?.passed && probeMechanism !== 'none';

  if (trust?.trustedForExternalIsolation) {
    const bootMatches = Boolean(probe && probe.bootId === trust.expectedBootId);
    const mechAllowed = probeMechanism !== 'none' && trust.allowedMechanisms.includes(probeMechanism);
    if (probeOk && bootMatches && mechAllowed) {
      return {
        label: `${t('v1.compute.isolationTrusted')} · ${mechanismLabel(probeMechanism, t)}`,
        tone: 'success',
        detail: `${t('v1.compute.isolationBootId')}: ${truncateExternalId(probe.bootId)}`,
      };
    }
    return {
      label: t('v1.compute.isolationStale'),
      tone: 'waiting',
      detail: !report
        ? t('v1.compute.isolationReportNone')
        : !bootMatches
          ? t('v1.compute.isolationBootMismatch')
          : t('v1.compute.isolationProbeFailed'),
    };
  }

  if (probeOk) {
    return {
      label: `${t('v1.compute.isolationCapable')} · ${mechanismLabel(probeMechanism, t)}`,
      tone: 'neutral',
      detail: `${t('v1.compute.isolationBootId')}: ${truncateExternalId(probe.bootId)}`,
    };
  }

  return {
    label: t('v1.compute.isolationUnsupported'),
    tone: report?.defects?.length ? 'waiting' : 'neutral',
    detail: report?.defects?.length
      ? t('v1.compute.isolationDefects', { defects: report.defects.join(', ') })
      : t('v1.compute.isolationProbeFailed'),
  };
}

export function IsolationTrustDialog({
  machine,
  busy,
  readOnly,
  error,
  onSave,
  onClose,
}: {
  machine: Machine | null;
  busy: boolean;
  readOnly: boolean;
  error: string | null;
  onSave: (trust: ParsedNodeTrustRecord | null) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const bootInputId = useId();
  const ageInputId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  const node = machine?.node;
  const report = node?.isolation ?? null;
  const existingTrust = node?.isolation_trust ?? null;

  const [trusted, setTrusted] = useState(false);
  const [mechanisms, setMechanisms] = useState<RealIsolationMechanism[]>([]);
  const expectedBootId = report?.startupProbe.bootId ?? '';
  const [maxAgeMin, setMaxAgeMin] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!machine) return;
    const currentNode = machine.node;
    const curReport = currentNode.isolation ?? null;
    const curTrust = currentNode.isolation_trust ?? null;
    const reportedReal = (curReport?.mechanisms ?? []).filter(
      (m): m is RealIsolationMechanism => m !== 'none',
    );
    setTrusted(curTrust ? curTrust.trustedForExternalIsolation : Boolean(curReport?.supported && curReport.startupProbe.passed));
    setMechanisms(
      curTrust?.allowedMechanisms.length
        ? [...curTrust.allowedMechanisms]
        : reportedReal.length > 0
          ? reportedReal
          : ['linux_namespace'],
    );
    setMaxAgeMin(
      typeof curTrust?.maxProbeAgeMs === 'number' && curTrust.maxProbeAgeMs > 0
        ? String(curTrust.maxProbeAgeMs / 60_000)
        : '',
    );
    setValidationError(null);
  }, [machine]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (machine) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [machine]);

  function toggleMechanism(mech: RealIsolationMechanism): void {
    setMechanisms((prev) => (prev.includes(mech) ? prev.filter((item) => item !== mech) : [...prev, mech]));
    setValidationError(null);
  }

  function handleSubmit(): void {
    if (!machine || busy || readOnly) return;
    if (mechanisms.length === 0) {
      setValidationError(t('v1.compute.isolationNeedMechanism'));
      return;
    }
    const cleanBoot = expectedBootId.trim();
    if (!cleanBoot) {
      setValidationError(t('v1.compute.isolationNeedBootId'));
      return;
    }
    const parsedMin = maxAgeMin.trim() === '' ? undefined : Number(maxAgeMin.trim());
    const maxProbeAgeMs = parsedMin !== undefined && Number.isFinite(parsedMin) && parsedMin >= 0
      ? Math.round(parsedMin * 60_000)
      : undefined;
    setValidationError(null);
    void onSave({
      nodeId: machine.node.node_id,
      trustedForExternalIsolation: trusted,
      allowedMechanisms: mechanisms,
      expectedBootId: cleanBoot,
      ...(maxProbeAgeMs !== undefined ? { maxProbeAgeMs } : {}),
    });
  }

  const summary = machine && isolationSummaryOf(machine, t);
  const bootMismatch = Boolean(
    report?.startupProbe.bootId
    && existingTrust && report.startupProbe.bootId !== existingTrust.expectedBootId,
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (machine) onClose();
      }}
    >
      <div className="flex flex-col gap-4 p-5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
            {t('v1.compute.isolationDialogTitle', { name: machine?.id ?? '' })}
          </h2>
          <V1Button size="icon" variant="ghost" className="size-6" aria-label={t('common.close')} disabled={busy} onClick={onClose}>
            <X className="size-3.5" aria-hidden="true" />
          </V1Button>
        </div>

        {/* Read-only Node v7 Isolation Self-Report */}
        <section className="flex flex-col gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3">
          <V1SectionLabel>{t('v1.compute.isolationReportHeading')}</V1SectionLabel>
          {summary && <V1Badge tone={summary.tone} title={summary.detail}>{summary.label}</V1Badge>}
          {!report ? (
            <p className="text-[var(--fg-tertiary)]">{t('v1.compute.isolationReportNone')}</p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <V1Badge tone={report.supported && report.startupProbe.passed ? 'success' : 'waiting'}>
                  {report.startupProbe.passed ? t('v1.compute.isolationProbePassed') : t('v1.compute.isolationProbeFailed')}
                </V1Badge>
                <span className="font-mono text-[11px] text-[var(--fg-secondary)]">
                  {mechanismLabel(report.startupProbe.mechanism, t)}
                </span>
                <span className="ml-auto font-mono text-[10.5px] text-[var(--fg-tertiary)] tabular-nums">
                  {t('v1.compute.isolationProbedAt')}: {formatTime(report.startupProbe.probedAt)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--fg-secondary)]">
                <span>
                  {t('v1.compute.isolationBootId')}:{' '}
                  <code className="font-mono text-[var(--fg-primary)]">{truncateExternalId(report.startupProbe.bootId)}</code>
                </span>
                <span>
                  {t('v1.compute.isolationMechanisms')}:{' '}
                  {report.mechanisms.map((m) => mechanismLabel(m, t)).join(', ')}
                </span>
              </div>
              {report.defects && report.defects.length > 0 ? (
                <p className="text-[11px] text-[var(--state-waiting)] wrap-anywhere">
                  {t('v1.compute.isolationDefects', { defects: report.defects.join(', ') })}
                </p>
              ) : null}
            </div>
          )}
        </section>

        {/* Host-Owned Trust Configuration (`PUT /api/machines/:id`) */}
        <section className="flex flex-col gap-3">
          <V1SectionLabel>{t('v1.compute.isolationTrustHeading')}</V1SectionLabel>

          <label className="flex cursor-pointer items-start gap-2 text-[var(--fg-primary)]">
            <input
              type="checkbox"
              checked={trusted}
              disabled={busy || readOnly}
              onChange={(event) => setTrusted(event.target.checked)}
              className="mt-0.5 accent-[var(--cta-bg)]"
            />
            <span>{t('v1.compute.isolationTrustToggle')}</span>
          </label>

          <fieldset className="flex flex-col gap-1.5 border-0 p-0">
            <legend className="mb-1 text-[11px] font-medium text-[var(--fg-secondary)]">
              {t('v1.compute.isolationAllowedMechanisms')}
            </legend>
            <div className="flex flex-wrap items-center gap-3">
              {REAL_ISOLATION_MECHANISMS.map((mech) => (
                <label key={mech} className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--fg-primary)]">
                  <input
                    type="checkbox"
                    checked={mechanisms.includes(mech)}
                    disabled={busy || readOnly}
                    onChange={() => toggleMechanism(mech)}
                    className="accent-[var(--cta-bg)]"
                  />
                  <span>{mechanismLabel(mech, t)}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={bootInputId} className="text-[11px] font-medium text-[var(--fg-secondary)]">
                {t('v1.compute.isolationExpectedBootId')}
              </label>
            </div>
            <output id={bootInputId} className="text-xs">{expectedBootId || t('w3b.compute.probeMissing')}</output>
            {bootMismatch ? (
              <p className="text-[11px] text-[var(--state-waiting)]">{t('v1.compute.isolationBootMismatch')}</p>
            ) : null}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor={ageInputId} className="text-[11px] font-medium text-[var(--fg-secondary)]">
              {t('v1.compute.isolationMaxProbeAge')}
            </label>
            <input
              id={ageInputId}
              type="number"
              min={0}
              step="any"
              value={maxAgeMin}
              disabled={busy || readOnly}
              onChange={(event) => setMaxAgeMin(event.target.value)}
              className="h-7 w-40 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)] tabular-nums"
            />
          </div>
        </section>

        {(validationError || error) ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)] wrap-anywhere">
            {validationError ?? error}
          </p>
        ) : null}

        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          {existingTrust ? (
            <V1Button
              size="sm"
              variant="danger"
              disabled={busy || readOnly}
              onClick={() => void onSave(null)}
            >
              {t('v1.compute.isolationRevoke')}
            </V1Button>
          ) : <span />}
          <div className="flex items-center gap-2">
            <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </V1Button>
            <V1Button size="sm" variant="primary" disabled={busy || readOnly || !expectedBootId} onClick={handleSubmit}>
              {busy ? t('common.saving') : t('v1.compute.isolationSave')}
            </V1Button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
