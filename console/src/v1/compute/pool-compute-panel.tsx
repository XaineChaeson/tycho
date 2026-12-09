import { useComputeCopy } from './copy';
// Wave 3B Compute-Pool Sleep / Wake / Reconcile Control Panel (`#/compute?tab=machines`).
// Consumes `GET /api/pools/:id/compute?include_park_eligibility=1` and
// `POST /api/pools/:id/compute/{park,wake,reconcile}`:
// - Displays redacted provider summary (kind, status, secret-bound indicator, config keys, capabilities).
// - Renders managed instance states (active / parked / unknown / destroyed), revision, inline park-gate
//   guard reasons, and open operations without exposing bare 26-char ULIDs or raw English errors.
// - Gates Park / Wake / Reconcile behind native `<dialog>` confirmation (initial focus on Cancel).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  KeyRound,
  Moon,
  RefreshCw,
  Sun,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { formatTime } from '@shared/time.ts';
import { ApiError, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { Machine, NodePool } from '@/lib/types';
import {
  V1Empty, humanizeDisplayPath,
  isBareUlid,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';
import { ActionExplanation } from './machine-action-button';
import { poolComputeQuery } from '../queries.ts';
import type {
  ComputeInstanceApiView,
  ComputeOperationApiView,
  ParkBlockReason,
} from '../types.ts';

type ConfirmIntent =
  | { kind: 'park'; instance: ComputeInstanceApiView; label: string }
  | { kind: 'wake'; instance: ComputeInstanceApiView; label: string }
  | { kind: 'reconcile_op'; operation: ComputeOperationApiView; label: string }
  | { kind: 'reconcile_pool'; label: string };

function safeResourceHandle(resourceUid: string): string | null {
  const trimmed = resourceUid.trim();
  if (!trimmed || isBareUlid(trimmed)) return null;
  const humanized = humanizeDisplayPath(trimmed);
  if (humanized.length <= 24) return humanized;
  return `${humanized.slice(0, 12)}…${humanized.slice(-8)}`;
}

function formatParkBlockReason(
  block: string,
  t: ReturnType<typeof useI18n>['t'],
  idleMs?: number | null,
  requiredIdleMs?: number | null,
): string {
  switch (block as ParkBlockReason) {
    case 'state_not_active':
      return t('v1.compute.pool3b.blockStateNotActive');
    case 'active_runs':
      return t('v1.compute.pool3b.blockActiveRuns');
    case 'unfinished_dependent_work':
      return t('v1.compute.pool3b.blockUnfinishedDependent');
    case 'pending_outputs':
      return t('v1.compute.pool3b.blockPendingOutputs');
    case 'scheduled_wake':
      return t('v1.compute.pool3b.blockScheduledWake');
    case 'open_operation':
      return t('v1.compute.pool3b.blockOpenOperation');
    case 'idle_too_short': {
      if (
        typeof idleMs === 'number'
        && Number.isFinite(idleMs)
        && typeof requiredIdleMs === 'number'
        && Number.isFinite(requiredIdleMs)
        && requiredIdleMs > 0
      ) {
        const idleMin = Math.max(0, Math.floor(idleMs / 60_000));
        const reqMin = Math.max(1, Math.ceil(requiredIdleMs / 60_000));
        return t('v1.compute.pool3b.blockIdleTooShort', { idle: idleMin, required: reqMin });
      }
      return t('v1.compute.pool3b.blockIdleTooShortGeneric');
    }
    case 'guard_facts_unavailable':
      return t('v1.compute.pool3b.blockGuardFactsUnavailable');
    default:
      return t('v1.compute.pool3b.blockUnknown');
  }
}

function formatComputePoolError(err: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (err instanceof ApiError) {
    const code = typeof err.body.code === 'string' ? err.body.code : '';
    const detail = err.body.detail && typeof err.body.detail === 'object' && !Array.isArray(err.body.detail)
      ? err.body.detail as Record<string, unknown>
      : {};
    switch (code) {
      case 'PARK_BLOCKED': {
        const rawBlocks = Array.isArray(detail.blocks)
          ? detail.blocks.filter((item): item is string => typeof item === 'string')
          : [];
        const idleMs = typeof detail.idleMs === 'number'
          ? detail.idleMs
          : (typeof detail.idle_ms === 'number' ? detail.idle_ms : null);
        const requiredIdleMs = typeof detail.requiredIdleMs === 'number'
          ? detail.requiredIdleMs
          : (typeof detail.required_idle_ms === 'number' ? detail.required_idle_ms : null);
        const reasons = rawBlocks.length > 0
          ? rawBlocks.map((b) => formatParkBlockReason(b, t, idleMs, requiredIdleMs)).join('、')
          : t('v1.compute.pool3b.blockUnknown');
        return t('v1.compute.pool3b.errParkBlocked', { reasons });
      }
      case 'PROVIDER_UNCONFIGURED':
        return t('v1.compute.pool3b.errProviderUnconfigured');
      case 'PROVIDER_UNSUPPORTED_ACTION':
        return t('v1.compute.pool3b.errProviderUnsupported');
      case 'REVISION_CONFLICT':
        return t('v1.compute.pool3b.errRevisionConflict');
      case 'OPERATION_IN_FLIGHT':
        return t('v1.compute.pool3b.errOperationInFlight');
      case 'OPERATION_CONFLICT':
        return t('v1.compute.pool3b.errOperationConflict');
      case 'RESOURCE_TERMINAL':
        return t('v1.compute.pool3b.errResourceTerminal');
      case 'RESOURCE_NOT_FOUND':
        return t('v1.compute.pool3b.errResourceNotFound');
      case 'DESTROY_FORBIDDEN':
        return t('v1.compute.pool3b.errDestroyForbidden');
      case 'INVALID_INPUT':
        return t('v1.compute.pool3b.errInvalidInput');
      default:
        return t('v1.compute.pool3b.errGeneric');
    }
  }
  return t('v1.compute.pool3b.errGeneric');
}

function localizedVerificationHint(
  reason: string | null | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const lowered = (reason ?? '').toLowerCase();
  if (lowered.includes('binding') || lowered.includes('config') || lowered.includes('secret')) {
    return t('v1.compute.pool3b.reasonBindingInvalid');
  }
  if (lowered.includes('unknown') || lowered.includes('timeout') || lowered.includes('unconfirmed')) {
    return t('v1.compute.pool3b.reasonProviderUnknown');
  }
  return t('v1.compute.pool3b.reasonUnverified');
}

function providerStatusBadge(
  status: string,
  t: ReturnType<typeof useI18n>['t'],
): { tone: 'success' | 'waiting' | 'failed' | 'neutral'; label: string } {
  switch (status) {
    case 'ready':
      return { tone: 'success', label: t('v1.compute.pool3b.providerReady') };
    case 'invalid_binding':
      return { tone: 'failed', label: t('v1.compute.pool3b.providerInvalid') };
    case 'unsupported_kind':
      return { tone: 'waiting', label: t('v1.compute.pool3b.providerUnsupported') };
    default:
      return { tone: 'neutral', label: t('v1.compute.pool3b.providerUnconfigured') };
  }
}

function instanceStateBadge(
  state: ComputeInstanceApiView['state'],
  t: ReturnType<typeof useI18n>['t'],
): { tone: 'success' | 'waiting' | 'ended'; label: string } {
  switch (state) {
    case 'active':
      return { tone: 'success', label: t('v1.compute.pool3b.stateActive') };
    case 'parked':
      return { tone: 'ended', label: t('v1.compute.pool3b.stateParked') };
    case 'destroyed':
      return { tone: 'ended', label: t('v1.compute.pool3b.stateDestroyed') };
    default:
      return { tone: 'waiting', label: t('v1.compute.pool3b.stateUnknown') };
  }
}

function opActionLabel(action: ComputeOperationApiView['action'], t: ReturnType<typeof useI18n>['t']): string {
  if (action === 'wake') return t('v1.compute.pool3b.opActionWake');
  if (action === 'sleep') return t('v1.compute.pool3b.opActionSleep');
  return t('v1.compute.pool3b.opActionDestroy');
}

function opStateBadge(
  state: ComputeOperationApiView['state'],
  t: ReturnType<typeof useI18n>['t'],
): { tone: 'running' | 'waiting' | 'success' | 'failed' | 'ended'; label: string } {
  switch (state) {
    case 'queued':
      return { tone: 'running', label: t('v1.compute.pool3b.opStateQueued') };
    case 'pending':
      return { tone: 'running', label: t('v1.compute.pool3b.opStatePending') };
    case 'confirmed':
      return { tone: 'success', label: t('v1.compute.pool3b.opStateConfirmed') };
    case 'refused':
      return { tone: 'failed', label: t('v1.compute.pool3b.opStateRefused') };
    case 'cancelled':
      return { tone: 'ended', label: t('v1.compute.pool3b.opStateCancelled') };
    default:
      return { tone: 'waiting', label: t('v1.compute.pool3b.opStateUnknown') };
  }
}

export function PoolComputePanel({
  pool,
  members,
  steadyBlocked,
}: {
  pool: NodePool;
  members: readonly Machine[];
  steadyBlocked: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();

  const copy = useComputeCopy();
  const summary = pool.compute;
  const shouldLoad = Boolean(
    (pool.provider && pool.provider.status !== 'unconfigured')
    || (summary && (summary.instances > 0 || summary.open_operations > 0)),
  );

  const computeQuery = useQuery({
    ...poolComputeQuery(pool.id),
    enabled: shouldLoad,
    retry: false,
  });

  const [intent, setIntent] = useState<ConfirmIntent | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);

  const machineByUid = useMemo(
    () => new Map(members.map((m) => [m.uid, m])),
    [members],
  );


  const data = computeQuery.data;
  const provider = data?.provider ?? pool.provider ?? null;
  const instances = data?.instances ?? [];
  const openOperations = data?.open_operations ?? [];

  const providerBadge = provider ? providerStatusBadge(provider.status, t) : null;
  const providerReady = provider?.status === 'ready';
  const canSleep = Boolean(providerReady && provider?.capabilities?.sleep);
  const canWake = Boolean(providerReady && provider?.capabilities?.wake);
  const hasNeedsVerify = instances.some((inst) => inst.needs_verification || inst.state === 'unknown')
    || (summary ? summary.needs_verification > 0 || summary.unknown > 0 : false);
  const hasOpenOps = openOperations.length > 0 || (summary ? summary.open_operations > 0 : false);

  function labelForInstance(inst: ComputeInstanceApiView, index: number): string {
    if (inst.machine_uid) {
      const matched = machineByUid.get(inst.machine_uid);
      if (matched) return matched.id;
    }
    const handle = safeResourceHandle(inst.resource_uid);
    if (handle) return handle;
    return t('v1.compute.pool3b.instanceFallback', { index: index + 1 });
  }

  function labelForResourceUid(resourceUid: string): string {
    const idx = instances.findIndex((i) => i.resource_uid === resourceUid);
    if (idx >= 0) return labelForInstance(instances[idx]!, idx);
    const handle = safeResourceHandle(resourceUid);
    if (handle) return handle;
    return t('v1.compute.pool3b.instanceFallback', { index: 1 });
  }

  async function refreshPoolState(): Promise<void> {
    await Promise.all([
      client.invalidateQueries({ queryKey: poolComputeQuery(pool.id).queryKey }),
      invalidateDomains(client, ['accounts', 'machines']),
    ]);
  }

  async function executeIntent(): Promise<void> {
    if (!intent || busy) return;
    setBusy(true);
    setDialogError(null);
    setPanelError(null);
    setPanelNotice(null);
    try {
      if (intent.kind === 'park') {
        await post(`/api/pools/${encodeURIComponent(pool.id)}/compute/park`, {
          resource_uid: intent.instance.resource_uid,
          expected_revision: intent.instance.revision,
        });
        setPanelNotice(t('v1.compute.pool3b.actionDonePark', { name: intent.label }));
      } else if (intent.kind === 'wake') {
        await post(`/api/pools/${encodeURIComponent(pool.id)}/compute/wake`, {
          resource_uid: intent.instance.resource_uid,
          expected_revision: intent.instance.revision,
        });
        setPanelNotice(t('v1.compute.pool3b.actionDoneWake', { name: intent.label }));
      } else if (intent.kind === 'reconcile_op') {
        const res = await post<{ outcomes?: unknown[] }>(
          `/api/pools/${encodeURIComponent(pool.id)}/compute/reconcile`,
          { operation_id: intent.operation.id },
        );
        const count = Array.isArray(res?.outcomes) ? res.outcomes.length : 1;
        setPanelNotice(t('v1.compute.pool3b.actionDoneReconcile', { count }));
      } else {
        const res = await post<{ outcomes?: unknown[] }>(
          `/api/pools/${encodeURIComponent(pool.id)}/compute/reconcile`,
          {},
        );
        const count = Array.isArray(res?.outcomes) ? res.outcomes.length : 0;
        setPanelNotice(
          count > 0
            ? t('v1.compute.pool3b.actionDoneReconcile', { count })
            : t('v1.compute.pool3b.actionDoneReconcileNone'),
        );
      }
      setIntent(null);
      await refreshPoolState();
    } catch (err) {
      const msg = formatComputePoolError(err, t);
      setDialogError(msg);
      setPanelError(msg);
      await refreshPoolState();
    } finally {
      setBusy(false);
    }
  }

  const dialogContent = useMemo(() => {
    if (!intent) return null;
    if (intent.kind === 'park') {
      const elig = intent.instance.park_eligibility;
      const baseDesc = t('v1.compute.pool3b.parkDialogDesc', { rev: intent.instance.revision });
      const blockedSuffix = elig && !elig.eligible && elig.blocks.length > 0
        ? ` ${t('v1.compute.pool3b.parkDialogBlockedHint', {
            reasons: elig.blocks
              .map((b) => formatParkBlockReason(b, t, elig.idle_ms, elig.required_idle_ms))
              .join('、'),
          })}`
        : '';
      return {
        title: t('v1.compute.pool3b.parkDialogTitle', { name: intent.label }),
        description: `${baseDesc}${blockedSuffix}`,
        confirmLabel: t('v1.compute.pool3b.parkConfirm'),
      };
    }
    if (intent.kind === 'wake') {
      return {
        title: t('v1.compute.pool3b.wakeDialogTitle', { name: intent.label }),
        description: t('v1.compute.pool3b.wakeDialogDesc', { rev: intent.instance.revision }),
        confirmLabel: t('v1.compute.pool3b.wakeConfirm'),
      };
    }
    return {
      title: t('v1.compute.pool3b.reconcileDialogTitle', { name: intent.label }),
      description: t('v1.compute.pool3b.reconcileDialogDesc'),
      confirmLabel: t('v1.compute.pool3b.reconcileConfirm'),
    };
  }, [intent, t]);

  if (!shouldLoad) return <p className="text-xs text-[var(--fg-secondary)]">{copy('compute.workspace.unmanaged')}</p>;

  return (
    <div
      data-slot="v1-pool-compute"
      data-pool-compute={pool.id}
      className="flex flex-col gap-2.5 pt-2"
    >
      {/* Redacted provider summary header */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <V1SectionLabel>{t('v1.compute.pool3b.sectionTitle')}</V1SectionLabel>
          {providerBadge ? (
            <V1Badge tone={providerBadge.tone}>{providerBadge.label}</V1Badge>
          ) : null}
          {provider && <details>
            <summary className="cursor-pointer text-[var(--fg-secondary)]">{t('mach.cli.viewDetails')}</summary>
            <div className="flex flex-wrap items-center gap-2 py-2">
              {provider.kind ? (
                <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                  {provider.kind}
                </span>
              ) : null}
              {provider.status !== 'unconfigured' ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--fg-tertiary)]">
                  <KeyRound className="size-3 flex-none" aria-hidden="true" />
                  <span>
                    {provider.has_secret
                      ? t('v1.compute.pool3b.providerSecretBound')
                      : t('v1.compute.pool3b.providerNoSecret')}
                  </span>
                </span>
              ) : null}
              {provider.capabilities?.sleep ? (
                <V1Badge tone="neutral">{t('v1.compute.pool3b.capSleep')}</V1Badge>
              ) : null}
              {provider.capabilities?.wake ? (
                <V1Badge tone="neutral">{t('v1.compute.pool3b.capWake')}</V1Badge>
              ) : null}
              {provider.config_keys.length > 0 ? (
                <span className="font-mono text-[10.5px] text-[var(--fg-faint)]">
                  {t('v1.compute.pool3b.providerConfigKeys', { keys: provider.config_keys.join(', ') })}
                </span>
              ) : null}
            </div>
          </details>}
        </div>

        {(hasOpenOps || hasNeedsVerify) ? (
          <V1Button
            size="xs"
            variant="secondary"
            disabled={busy || steadyBlocked || !providerReady}
            title={!providerReady ? t('v1.compute.pool3b.disabledProviderNotReady') : undefined}
            onClick={() => {
              setDialogError(null);
              setPanelError(null);
              setIntent({ kind: 'reconcile_pool', label: pool.name });
            }}
          >
            <RefreshCw className="size-3" aria-hidden="true" />
            <span>{t('v1.compute.pool3b.reconcilePoolBtn')}</span>
          </V1Button>
        ) : null}
      </div>

      {provider?.status === 'invalid_binding' ? (
        <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--state-failed)]">
          {t('v1.compute.pool3b.reasonBindingInvalid')}
        </p>
      ) : null}

      {panelError ? (
        <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--state-failed)]">
          {panelError}
        </p>
      ) : null}

      {panelNotice ? (
        <p role="status" className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[11.5px] text-[var(--fg-primary)]">
          {panelNotice}
        </p>
      ) : null}

      {/* Tracked compute instances */}
      {instances.length === 0 ? (
        <V1Empty className="py-4" title={t('v1.compute.pool3b.instancesEmpty')} />
      ) : (
        <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
          {instances.map((inst, index) => {
            const label = labelForInstance(inst, index);
            const handle = safeResourceHandle(inst.resource_uid);
            const showHandle = Boolean(handle && handle !== label);
            const stateBadge = instanceStateBadge(inst.state, t);
            const elig = inst.park_eligibility;
            const parkBlocks = elig && !elig.eligible ? elig.blocks : [];
            const activeOp = inst.open_operation;
            const lastConfirmed = inst.state === 'unknown'
              ? (data?.operations ?? []).filter(op => op.resource_uid === inst.resource_uid && op.state === 'confirmed')
                .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]
              : undefined;
            const parkDisabled = busy || steadyBlocked || !canSleep || Boolean(activeOp) || !elig?.eligible;
            const wakeDisabled = busy || steadyBlocked || !canWake || Boolean(activeOp);
            const reconcileDisabled = busy || steadyBlocked || !providerReady;

            const parkDisabledReason = !providerReady
              ? t('v1.compute.pool3b.disabledProviderNotReady')
              : !canSleep
                ? t('v1.compute.pool3b.disabledUnsupportedAction')
                : activeOp
                  ? t('v1.compute.pool3b.disabledOperationInFlight')
                  : undefined;

            const wakeDisabledReason = !providerReady
              ? t('v1.compute.pool3b.disabledProviderNotReady')
              : !canWake
                ? t('v1.compute.pool3b.disabledUnsupportedAction')
                : activeOp
                  ? t('v1.compute.pool3b.disabledOperationInFlight')
                  : undefined;

            return (
              <div
                key={inst.resource_uid}
                data-compute-instance={inst.resource_uid}
                data-instance-state={inst.state}
                className="flex flex-col gap-1.5 py-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-[var(--fg-primary)]">{label}</span>
                    {showHandle ? (
                      <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]">
                        {handle}
                      </span>
                    ) : null}
                    {(!activeOp || inst.state === 'unknown') && <V1Badge tone={stateBadge.tone}>{stateBadge.label}</V1Badge>}
                    {activeOp && <span>{t('w3b.compute.lastConfirmed', { state: inst.state === 'unknown'
                      ? lastConfirmed ? opActionLabel(lastConfirmed.action, t) : t('w3b.compute.noObservation')
                      : stateBadge.label })}</span>}
                    {activeOp?.action === 'wake' && <V1Badge tone="waiting">{t('w3b.compute.verifyWake')}</V1Badge>}
                    {inst.needs_verification && activeOp?.action !== 'wake' ? (
                      <V1Badge tone="waiting">
                        <AlertTriangle className="size-3" aria-hidden="true" />
                        <span>{t('v1.compute.pool3b.needsVerifyBadge')}</span>
                      </V1Badge>
                    ) : null}
                    <span className="font-mono text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                      {t('v1.compute.pool3b.revision', { rev: inst.revision })}
                    </span>
                    {inst.observed_at ? (
                      <span className="text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                        {t('v1.compute.pool3b.observedAt', { time: formatTime(inst.observed_at) })}
                      </span>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {inst.state === 'active' && parkBlocks.length > 0 ? (
                      <ActionExplanation label={t('v1.compute.pool3b.parkBtn')} disabled={busy}
                        hint={parkBlocks.map(block => formatParkBlockReason(block, t, elig?.idle_ms, elig?.required_idle_ms)).join('\n')}>
                        {parkDisabledReason && <p>{parkDisabledReason}</p>}
                        {parkBlocks.map(block => <p key={block}>{formatParkBlockReason(block, t, elig?.idle_ms, elig?.required_idle_ms)}</p>)}
                        {elig?.blocks.includes('idle_too_short') && elig.idle_ms !== null && elig.required_idle_ms > elig.idle_ms &&
                          <p>{t('w3b.compute.idle', { n: Math.ceil((elig.required_idle_ms - elig.idle_ms) / 60_000) })}</p>}
                        <V1Button size="xs" disabled={computeQuery.isFetching} onClick={() => void computeQuery.refetch()}>{t('w3b.compute.recheck')}</V1Button>
                      </ActionExplanation>
                    ) : inst.state === 'active' ? (
                      <V1Button
                        size="xs"
                        variant="secondary"
                        disabled={parkDisabled}
                        title={parkDisabledReason}
                        onClick={() => {
                          setDialogError(null);
                          setPanelError(null);
                          setIntent({ kind: 'park', instance: inst, label });
                        }}
                      >
                        <Moon className="size-3" aria-hidden="true" />
                        <span>{t('v1.compute.pool3b.parkBtn')}</span>
                      </V1Button>
                    ) : null}

                    {inst.state === 'parked' ? (
                      <V1Button
                        size="xs"
                        variant="primary"
                        disabled={wakeDisabled}
                        title={wakeDisabledReason}
                        onClick={() => {
                          setDialogError(null);
                          setPanelError(null);
                          setIntent({ kind: 'wake', instance: inst, label });
                        }}
                      >
                        <Sun className="size-3" aria-hidden="true" />
                        <span>{t('v1.compute.pool3b.wakeBtn')}</span>
                      </V1Button>
                    ) : null}

                    {(inst.state === 'unknown' || inst.needs_verification || activeOp) ? (
                      <V1Button
                        size="xs"
                        variant="secondary"
                        disabled={reconcileDisabled}
                        title={!providerReady ? t('v1.compute.pool3b.disabledProviderNotReady') : undefined}
                        onClick={() => {
                          setDialogError(null);
                          setPanelError(null);
                          if (activeOp) {
                            setIntent({ kind: 'reconcile_op', operation: activeOp, label });
                          } else {
                            setIntent({ kind: 'reconcile_pool', label });
                          }
                        }}
                      >
                        <RefreshCw className="size-3" aria-hidden="true" />
                        <span>{t('v1.compute.pool3b.reconcileBtn')}</span>
                      </V1Button>
                    ) : null}
                  </div>
                </div>

                {/* Inline verification hint when instance requires verification */}
                {inst.needs_verification ? (
                  <p className="text-[11.5px] text-[var(--state-waiting)]">
                    {localizedVerificationHint(inst.verification_reason, t)}
                  </p>
                ) : null}

              </div>
            );
          })}
        </div>
      )}

      {/* Open operations table */}
      {openOperations.length > 0 ? (
        <div data-slot="v1-pool-open-ops" className="flex flex-col gap-1.5 pt-1">
          <V1SectionLabel>{t('v1.compute.pool3b.openOpsHeading')}</V1SectionLabel>
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {openOperations.map((op) => {
              const targetLabel = labelForResourceUid(op.resource_uid);
              const opBadge = opStateBadge(op.state, t);
              return (
                <div
                  key={op.id}
                  data-compute-op={op.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-[var(--fg-primary)]">{targetLabel}</span>
                    <V1Badge tone="neutral">{opActionLabel(op.action, t)}</V1Badge>
                    <V1Badge tone={opBadge.tone}>{opBadge.label}</V1Badge>
                    <span className="font-mono text-[10.5px] text-[var(--fg-faint)] tabular-nums">
                      {t('v1.compute.pool3b.revision', { rev: op.expected_revision })}
                    </span>
                    {op.next_at ? (
                      <span className="text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                        {t('v1.compute.pool3b.opNextRetry', { time: formatTime(op.next_at) })}
                      </span>
                    ) : null}
                  </div>
                  <V1Button
                    size="xs"
                    variant="ghost"
                    disabled={busy || steadyBlocked || !providerReady}
                    onClick={() => {
                      setDialogError(null);
                      setPanelError(null);
                      setIntent({ kind: 'reconcile_op', operation: op, label: targetLabel });
                    }}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    <span>{t('v1.compute.pool3b.reconcileBtn')}</span>
                  </V1Button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <V1ConfirmDialog
        open={Boolean(intent)}
        title={dialogContent?.title ?? ''}
        description={dialogContent?.description ?? ''}
        confirmLabel={dialogContent?.confirmLabel ?? ''}
        busy={busy}
        error={dialogError}
        onConfirm={executeIntent}
        onClose={() => {
          setIntent(null);
          setDialogError(null);
        }}
      />
    </div>
  );
}
