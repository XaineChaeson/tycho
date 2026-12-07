// Machines & Compute Pools tab inside Compute & Models (`#/v1/compute?tab=machines`):
// - Recovery verification states (Confirmed / Partial / Unknown count) with 0 destructive write actions when unverified
// - Pending node joins (`/api/node/joins`) with approve/reject
// - Online machines & concurrency, `executorAuthState()` (NEVER `.logged_in`), `bounded_output` + unknown-run gating + blocking links
// - Pool nodes with truncated `external_id`, `已退池 · 外部实例已保留` vs `已销毁`, retire `<dialog>` with `keep_external`
// - Executor fleet upgrade status (`GET /api/executors/updates`)
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Cpu,
  Lock,
  PowerOff,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { cliReference, isVersionBehind } from '@shared/executor-updates.ts';
import { executorAuthState } from '@shared/node-protocol.ts';
import { formatTime } from '@shared/time.ts';
import { del, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { executorUpdatesQuery, nodeJoinsQuery, stateQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, UnfinishedTaskRef } from '@/lib/types';
import {
  humanizeDisplayPath,
  middleTruncateFilename,
  V1Badge,
  V1Button,
  V1ConfirmDialog,
  V1SectionLabel,
} from '../primitives.tsx';

function truncateExternalId(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 24) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-8)}`;
}

function blockingReasonsForMachine(machine: Machine): {
  boundedBlocked: boolean;
  unknownSources: number;
  unverifiedRuns: number;
  unfinishedTasks: readonly UnfinishedTaskRef[];
} {
  const unknownSources = machine.node.output?.unknown_sources ?? 0;
  const reservedBytes = machine.node.output?.capacity?.reserved_bytes ?? 0;
  const unverifiedRuns = machine.node.reported_unknown ?? 0;
  const unfinishedTasks = machine.unfinished_tasks ?? [];
  const boundedBlocked = unknownSources > 0 || reservedBytes > 0;
  return { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks };
}

function RetirePoolNodeDialog({
  machine,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  machine: Machine | null;
  busy: boolean;
  error: string | null;
  onConfirm: (keepExternal: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [keepExternal, setKeepExternal] = useState(false);

  useEffect(() => {
    setKeepExternal(false);
  }, [machine?.id]);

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
      <div className="flex flex-col gap-3.5 p-5">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {t('v1b3.compute.poolRetireTitle', { name: machine?.id ?? '' })}
        </h2>
        <p className="text-xs leading-5 text-[var(--fg-secondary)]">
          {t('v1b3.compute.poolRetireDesc')}
        </p>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 text-xs text-[var(--fg-primary)]">
          <input
            type="checkbox"
            checked={keepExternal}
            disabled={busy}
            onChange={(event) => setKeepExternal(event.target.checked)}
            className="mt-0.5 accent-[var(--cta-bg)]"
          />
          <span>{t('v1b3.compute.poolRetireKeepExternal')}</span>
        </label>

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button size="sm" variant="danger-solid" disabled={busy} onClick={() => void onConfirm(keepExternal)}>
            {busy ? t('common.sending') : t('v1b3.compute.poolRetireConfirm')}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

export function ComputeMachinesTab({
  accountsPage,
}: {
  accountsPage: AccountsAndMachines | undefined;
}) {
  const { t } = useI18n();
  const client = useQueryClient();

  const { data: service } = useQuery(stateQuery);
  const { data: joins = [] } = useQuery({ ...nodeJoinsQuery, retry: false });
  const { data: fleet } = useQuery({ ...executorUpdatesQuery, retry: false });

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removeMachine, setRemoveMachine] = useState<Machine | null>(null);
  const [retireNode, setRetireNode] = useState<Machine | null>(null);
  const [destroyNode, setDestroyNode] = useState<Machine | null>(null);
  const [upgradeExecutor, setUpgradeExecutor] = useState<string | null>(null);

  const machines = accountsPage?.machines ?? [];
  const pools = accountsPage?.pools ?? [];

  const permanentMachines = useMemo(() => machines.filter((m) => !m.pool_id), [machines]);
  const poolMachinesByPool = useMemo(() => {
    const map = new Map<string, Machine[]>();
    for (const m of machines) {
      if (!m.pool_id) continue;
      const list = map.get(m.pool_id) ?? [];
      list.push(m);
      map.set(m.pool_id, list);
    }
    return map;
  }, [machines]);

  // Recovery verification assessment: Confirmed / Partial / Unknown count.
  const recoveryState = useMemo(() => {
    const restore = service?.restore ?? null;
    const recovering = Boolean(service?.dispatch?.recovering);
    const unknownMachines = machines.filter((m) => (m.node.reported_unknown ?? 0) > 0);
    const totalUnknownRuns = unknownMachines.reduce((sum, m) => sum + (m.node.reported_unknown ?? 0), 0);
    const orphanReports = restore?.orphan_runs ?? [];
    const unknownOrphans = orphanReports.filter((r) => r.runs === null);
    const knownOrphans = orphanReports.filter((r) => r.runs !== null);
    const heldCount = restore?.held_tasks.length ?? 0;

    if (!recovering && !restore && totalUnknownRuns === 0) {
      return { kind: 'confirmed' as const, unverified: false, totalUnknownRuns: 0, heldCount: 0 };
    }
    if ((unknownOrphans.length > 0 && knownOrphans.length === 0) || (recovering && knownOrphans.length === 0 && totalUnknownRuns === 0)) {
      return { kind: 'unknown' as const, unverified: true, totalUnknownRuns, heldCount };
    }
    if (unknownOrphans.length > 0 || totalUnknownRuns > 0 || heldCount > 0 || recovering) {
      return { kind: 'partial' as const, unverified: true, totalUnknownRuns, heldCount };
    }
    return { kind: 'confirmed' as const, unverified: false, totalUnknownRuns: 0, heldCount: 0 };
  }, [service, machines]);

  async function refreshAll(): Promise<void> {
    await invalidateDomains(client, ['machines', 'accounts', 'state', 'overview']);
  }

  async function handleJoinDecision(code: string, action: 'approve' | 'reject'): Promise<void> {
    if (busyKey) return;
    setBusyKey(`join:${code}`);
    setError(null);
    try {
      await post(`/api/admissions/${action}`, { kind: 'machine', code });
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCheckMachine(id: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`check:${id}`);
    setError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(id)}/check`, {});
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRemoveMachine(): Promise<void> {
    if (!removeMachine || busyKey) return;
    setBusyKey(`del:${removeMachine.id}`);
    setError(null);
    try {
      await del(`/api/machines/${encodeURIComponent(removeMachine.id)}`);
      setRemoveMachine(null);
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRetire(keepExternal: boolean): Promise<void> {
    if (!retireNode || busyKey) return;
    setBusyKey(`retire:${retireNode.id}`);
    setError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(retireNode.id)}/retire`, {
        keep_external: keepExternal,
      });
      setRetireNode(null);
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmRetained(machineId: string): Promise<void> {
    if (busyKey) return;
    setBusyKey(`retained:${machineId}`);
    setError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(machineId)}/retained`, {});
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmDestroyed(): Promise<void> {
    if (!destroyNode || busyKey) return;
    setBusyKey(`destroyed:${destroyNode.id}`);
    setError(null);
    try {
      await post(`/api/machines/${encodeURIComponent(destroyNode.id)}/destroyed`, {});
      setDestroyNode(null);
      await refreshAll();
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCheckFleet(): Promise<void> {
    if (busyKey) return;
    setBusyKey('fleet:check');
    setError(null);
    try {
      await post('/api/executors/updates/check', {});
      await invalidateDomains(client, ['machines']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRunFleetUpgrade(): Promise<void> {
    if (!upgradeExecutor || busyKey) return;
    setBusyKey(`fleet:run:${upgradeExecutor}`);
    setError(null);
    try {
      await post('/api/executors/updates/run', { executor: upgradeExecutor });
      setUpgradeExecutor(null);
      await invalidateDomains(client, ['machines']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleFleetAuto(enabled: boolean): Promise<void> {
    if (!fleet || busyKey) return;
    setBusyKey('fleet:policy');
    setError(null);
    try {
      await put('/api/executors/updates/policy', { ...fleet.policy, enabled });
      await invalidateDomains(client, ['machines']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusyKey(null);
    }
  }

  const fleetRows = useMemo(() => {
    const execSet = new Set<string>(accountsPage?.executors ?? []);
    if (fleet) {
      for (const k of Object.keys(fleet.upstream)) execSet.add(k);
    }
    for (const m of machines) {
      for (const ex of m.node.executors?.executors ?? []) execSet.add(ex.executor);
    }
    return [...execSet].sort().map((executor) => {
      const installedVersions: (string | null)[] = [];
      for (const m of machines) {
        const found = m.node.executors?.executors.find((e) => e.executor === executor);
        if (found?.installed) installedVersions.push(found.version);
      }
      const upstreamLatest = fleet?.upstream?.[executor]?.latest ?? null;
      const ref = cliReference(upstreamLatest, installedVersions);
      const outdatedCount = installedVersions.filter((v) => isVersionBehind(v, ref.ref)).length;
      const activeJobs = Object.values(fleet?.active_by_key ?? {}).filter((j) => j.executor === executor);
      return { executor, latestVersion: ref.ref, outdatedCount, installedCount: installedVersions.length, activeJobs };
    }).filter((row) => row.installedCount > 0 || row.latestVersion !== null);
  }, [accountsPage?.executors, fleet, machines]);

  return (
    <div data-slot="v1-compute-machines" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[1160px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-6">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        {/* Section 0: Recovery Verification State (0 destructive writes when unverified) */}
        <section data-slot="v1-recovery-state" data-recovery={recoveryState.kind} className="flex flex-col gap-2.5 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {recoveryState.unverified ? (
                <ShieldAlert className="size-4 text-[var(--state-waiting)]" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="size-4 text-[var(--state-success)]" aria-hidden="true" />
              )}
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.recoveryTitle')}</h2>
              <V1Badge
                tone={
                  recoveryState.kind === 'confirmed'
                    ? 'success'
                    : recoveryState.kind === 'partial'
                      ? 'waiting'
                      : 'failed'
                }
              >
                {recoveryState.kind === 'confirmed'
                  ? t('v1b3.compute.recoveryConfirmed')
                  : recoveryState.kind === 'partial'
                    ? t('v1b3.compute.recoveryPartial')
                    : t('v1b3.compute.recoveryUnknown')}
              </V1Badge>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
              {recoveryState.heldCount > 0 ? (
                <V1Badge tone="waiting" className="tabular-nums">
                  {t('v1b3.compute.recoveryHeldTasks', { count: recoveryState.heldCount })}
                </V1Badge>
              ) : null}
              {recoveryState.totalUnknownRuns > 0 ? (
                <V1Badge tone="failed" className="tabular-nums">
                  {t('v1b3.compute.recoveryUnknownCount', { count: recoveryState.totalUnknownRuns })}
                </V1Badge>
              ) : null}
            </div>
          </div>

          {recoveryState.unverified ? (
            <div role="status" className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]">
              <Lock className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <span>{t('v1b3.compute.recoveryLockedNote')}</span>
            </div>
          ) : null}
        </section>

        {/* Section 1: Pending Machine Joins (`/api/node/joins`) */}
        {joins.length > 0 ? (
          <section data-slot="v1-pending-joins" className="flex flex-col gap-3 py-6">
            <V1SectionLabel>{t('v1b3.compute.joinsTitle')} ({joins.length})</V1SectionLabel>
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {joins.map((join) => (
                <div key={join.code} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2 py-0.5 font-mono font-semibold text-[var(--fg-primary)] tabular-nums">
                      {join.code}
                    </span>
                    <span className="font-medium text-[var(--fg-primary)]">{join.name}</span>
                    <span className="font-mono text-[11px] text-[var(--fg-tertiary)]">
                      {join.hostname} · {join.platform}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <V1Button
                      size="xs"
                      variant="primary"
                      disabled={Boolean(busyKey) || recoveryState.unverified}
                      onClick={() => void handleJoinDecision(join.code, 'approve')}
                    >
                      <Check className="size-3" aria-hidden="true" />
                      <span>{t('v1b3.compute.joinsApprove')}</span>
                    </V1Button>
                    <V1Button
                      size="xs"
                      variant="ghost"
                      disabled={Boolean(busyKey)}
                      onClick={() => void handleJoinDecision(join.code, 'reject')}
                    >
                      <X className="size-3" aria-hidden="true" />
                      <span>{t('v1b3.compute.joinsReject')}</span>
                    </V1Button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        {/* Section 2: Online Permanent Machines & Concurrency */}
        <section data-slot="v1-permanent-machines" className="flex flex-col gap-3 py-6">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.machinesTitle')}</h2>
            <span className="font-mono text-xs text-[var(--fg-tertiary)] tabular-nums">
              {permanentMachines.filter((m) => m.node.connected).length} / {permanentMachines.length}
            </span>
          </div>

          {permanentMachines.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.machinesEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {permanentMachines.map((machine) => {
                const { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks } = blockingReasonsForMachine(machine);
                const destructiveDisabled = recoveryState.unverified || boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0;
                const reportedExecutors = machine.node.executors?.executors ?? [];
                const cap = machine.node.output?.capacity;

                return (
                  <div key={machine.uid} data-machine-id={machine.id} className="flex flex-col gap-2 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Server className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                        <span className="font-medium text-[var(--fg-primary)]">{machine.id}</span>
                        <V1Badge tone={machine.node.connected ? 'success' : 'ended'}>
                          {machine.node.connected
                            ? t('v1b3.compute.machineOnline')
                            : machine.node.last_seen_at
                              ? t('v1b3.compute.machineOffline', { at: formatTime(machine.node.last_seen_at) })
                              : t('v1b3.compute.machineOfflineNever')}
                        </V1Badge>
                        <span className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                          {t('v1b3.compute.machineConcurrency', { active: machine.active_runs ?? machine.node.reported_runs ?? 0 })}
                        </span>
                        {machine.node.bounded_output === 1 && cap ? (
                          <V1Badge tone={boundedBlocked ? 'waiting' : 'neutral'} className="tabular-nums">
                            {t('v1b3.compute.machineBoundedOk', { runs: cap.available_runs })}
                          </V1Badge>
                        ) : (
                          <V1Badge tone="neutral">{t('v1b3.compute.machineBoundedLegacy')}</V1Badge>
                        )}
                      </div>

                      <div className="flex items-center gap-1.5">
                        <V1Button
                          size="xs"
                          variant="ghost"
                          disabled={Boolean(busyKey)}
                          onClick={() => void handleCheckMachine(machine.id)}
                        >
                          <RefreshCw className="size-3" aria-hidden="true" />
                          <span>{t('v1b3.compute.testBtn')}</span>
                        </V1Button>
                        <V1Button
                          size="xs"
                          variant="danger"
                          disabled={Boolean(busyKey) || destructiveDisabled}
                          onClick={() => setRemoveMachine(machine)}
                        >
                          <Trash2 className="size-3" aria-hidden="true" />
                          <span>{t('v1b3.compute.machineRemoveBtn')}</span>
                        </V1Button>
                      </div>
                    </div>

                    {/* Executor auth summary strictly via canonical `executorAuthState()` */}
                    {reportedExecutors.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5 pl-5">
                        {reportedExecutors.map((ex) => {
                          const auth = executorAuthState(ex);
                          return (
                            <V1Badge
                              key={ex.executor}
                              tone={auth === 'signed_in' ? 'success' : auth === 'signed_out' ? 'waiting' : 'neutral'}
                            >
                              {ex.executor}{ex.version ? ` ${ex.version}` : ''}
                            </V1Badge>
                          );
                        })}
                      </div>
                    ) : null}

                    {/* Bounded output / unverified run blocking warnings & clickable links */}
                    {(boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0) ? (
                      <div className="ml-5 flex flex-col gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2.5 py-2 text-[11.5px] text-[var(--state-waiting)]">
                        {boundedBlocked ? (
                          <span className="inline-flex items-center gap-1.5">
                            <AlertTriangle className="size-3 flex-none" aria-hidden="true" />
                            <span>{t('v1b3.compute.machineBoundedBlocked', { count: unknownSources })}</span>
                          </span>
                        ) : null}
                        {unverifiedRuns > 0 ? (
                          <span className="inline-flex items-center gap-1.5">
                            <Lock className="size-3 flex-none" aria-hidden="true" />
                            <span>{t('v1b3.compute.machineUnverifiedBlocked', { count: unverifiedRuns })}</span>
                          </span>
                        ) : null}
                        {unfinishedTasks.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span>{t('v1b3.compute.machineBlockingTasks')}</span>
                            {unfinishedTasks.map((task) => (
                              <Link
                                key={task.task_id}
                                to={`/v1/dispatch?task=${encodeURIComponent(task.task_id)}`}
                                className="inline-flex items-center gap-0.5 underline hover:opacity-80"
                              >
                                <span>{middleTruncateFilename(humanizeDisplayPath(task.title), 32)}</span>
                                <ArrowUpRight className="size-3" aria-hidden="true" />
                              </Link>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 3: Compute Pools & Nodes (external_id truncation, retained vs destroyed, keep_external retire) */}
        <section data-slot="v1-compute-pools" className="flex flex-col gap-4 py-6">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.poolsTitle')}</h2>

          {pools.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.poolsEmpty')}</p>
          ) : (
            <div className="flex flex-col gap-5">
              {pools.map((pool) => {
                const members = poolMachinesByPool.get(pool.id) ?? [];
                return (
                  <div key={pool.id} data-pool-id={pool.id} className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <Cpu className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                        <span className="font-semibold text-[var(--fg-primary)]">{pool.name}</span>
                        <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                          {pool.online_nodes}/{pool.total_nodes} {t('v1b3.compute.machineOnline')}
                        </span>
                      </div>
                      {pool.description ? (
                        <span className="text-[11px] text-[var(--fg-tertiary)]">{pool.description}</span>
                      ) : null}
                    </div>

                    <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                      {members.map((member) => {
                        const ends = member.node.ends;
                        const isRetained = Boolean(ends?.retained_at);
                        const isDestroyed = Boolean(ends?.destroyed_at);
                        const isRetired = member.lifecycle === 'retired' || member.lifecycle === 'draining' || Boolean(ends?.left_at) || Boolean(ends?.drain_at);
                        const { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks } = blockingReasonsForMachine(member);
                        const destructiveDisabled = recoveryState.unverified || boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0;

                        return (
                          <div key={member.uid} data-pool-node={member.id} className="flex flex-col gap-2 py-2.5 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-[var(--fg-primary)]">{member.id}</span>

                                {isRetained ? (
                                  <V1Badge tone="waiting">{t('v1b3.compute.poolNodeRetained')}</V1Badge>
                                ) : isDestroyed ? (
                                  <V1Badge tone="ended">{t('v1b3.compute.poolNodeDestroyed')}</V1Badge>
                                ) : isRetired ? (
                                  <V1Badge tone="waiting">{t('v1b3.compute.poolNodeRetiring')}</V1Badge>
                                ) : (
                                  <V1Badge tone={member.node.connected ? 'success' : 'ended'}>
                                    {member.node.connected ? t('v1b3.compute.machineOnline') : t('v1b3.compute.machineOfflineNever')}
                                  </V1Badge>
                                )}

                                {member.external_id ? (
                                  <span
                                    title={member.external_id}
                                    className="rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)]"
                                  >
                                    {t('v1b3.compute.poolNodeExternalId')}: {truncateExternalId(member.external_id)}
                                  </span>
                                ) : null}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                {!isRetired && !isRetained && !isDestroyed ? (
                                  <V1Button
                                    size="xs"
                                    variant="danger"
                                    disabled={Boolean(busyKey) || destructiveDisabled}
                                    onClick={() => { setError(null); setRetireNode(member); }}
                                  >
                                    <PowerOff className="size-3" aria-hidden="true" />
                                    <span>{t('v1b3.compute.poolRetireBtn')}</span>
                                  </V1Button>
                                ) : null}

                                {isRetired && !isRetained && !isDestroyed ? (
                                  <>
                                    <V1Button
                                      size="xs"
                                      variant="secondary"
                                      disabled={Boolean(busyKey) || recoveryState.unverified}
                                      onClick={() => void handleConfirmRetained(member.id)}
                                    >
                                      {t('v1b3.compute.poolConfirmRetainedBtn')}
                                    </V1Button>
                                    <V1Button
                                      size="xs"
                                      variant="ghost"
                                      disabled={Boolean(busyKey) || destructiveDisabled}
                                      onClick={() => setDestroyNode(member)}
                                    >
                                      {t('v1b3.compute.poolMarkDestroyedBtn')}
                                    </V1Button>
                                  </>
                                ) : null}
                              </div>
                            </div>

                            {(boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0) ? (
                              <div className="flex flex-col gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2.5 py-2 text-[11.5px] text-[var(--state-waiting)]">
                                {boundedBlocked ? (
                                  <span>{t('v1b3.compute.machineBoundedBlocked', { count: unknownSources })}</span>
                                ) : null}
                                {unverifiedRuns > 0 ? (
                                  <span>{t('v1b3.compute.machineUnverifiedBlocked', { count: unverifiedRuns })}</span>
                                ) : null}
                                {unfinishedTasks.length > 0 ? (
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span>{t('v1b3.compute.machineBlockingTasks')}</span>
                                    {unfinishedTasks.map((task) => (
                                      <Link
                                        key={task.task_id}
                                        to={`/v1/dispatch?task=${encodeURIComponent(task.task_id)}`}
                                        className="inline-flex items-center gap-0.5 underline"
                                      >
                                        <span>{middleTruncateFilename(humanizeDisplayPath(task.title), 32)}</span>
                                        <ArrowUpRight className="size-3" aria-hidden="true" />
                                      </Link>
                                    ))}
                                  </div>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Section 4: Executor Fleet Upgrade Status */}
        <section data-slot="v1-executor-fleet" className="flex flex-col gap-3 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.fleetTitle')}</h2>
            <div className="flex items-center gap-3">
              {fleet ? (
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
                  <input
                    type="checkbox"
                    checked={Boolean(fleet.policy.enabled)}
                    disabled={Boolean(busyKey)}
                    onChange={(event) => void handleToggleFleetAuto(event.target.checked)}
                    className="accent-[var(--cta-bg)]"
                  />
                  <span>{t('v1b3.compute.fleetAutoPolicy')}</span>
                </label>
              ) : null}
              <V1Button size="xs" variant="secondary" disabled={Boolean(busyKey)} onClick={() => void handleCheckFleet()}>
                <RefreshCw className="size-3" aria-hidden="true" />
                <span>{t('v1b3.compute.fleetCheckBtn')}</span>
              </V1Button>
            </div>
          </div>

          {fleetRows.length === 0 ? (
            <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.fleetEmpty')}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {fleetRows.map((item) => (
                <div key={item.executor} className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-medium text-[var(--fg-primary)]">{item.executor}</span>
                    {item.latestVersion ? (
                      <V1Badge tone="neutral" className="font-mono">v{item.latestVersion}</V1Badge>
                    ) : null}
                    <span className="text-[var(--fg-tertiary)] tabular-nums">
                      {item.outdatedCount > 0 ? `${item.outdatedCount} / ${item.installedCount}` : t('v1b3.system.upgradeUpToDate')}
                    </span>
                    {item.activeJobs.map((job) => (
                      <V1Badge key={job.id} tone={job.state === 'failed' ? 'failed' : job.state === 'succeeded' ? 'success' : 'running'}>
                        {job.machine_id}: {job.state}
                      </V1Badge>
                    ))}
                  </div>
                  <V1Button
                    size="xs"
                    variant="secondary"
                    disabled={Boolean(busyKey) || recoveryState.unverified || item.outdatedCount === 0}
                    onClick={() => setUpgradeExecutor(item.executor)}
                  >
                    {t('v1b3.compute.fleetUpgradeBtn')}
                  </V1Button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <V1ConfirmDialog
        open={Boolean(removeMachine)}
        title={t('v1b3.compute.machineRemoveTitle', { name: removeMachine?.id ?? '' })}
        description={t('v1b3.compute.machineRemoveDesc')}
        confirmLabel={t('v1b3.compute.machineRemoveConfirm')}
        destructive
        busy={busyKey?.startsWith('del:') ?? false}
        onConfirm={handleConfirmRemoveMachine}
        onClose={() => setRemoveMachine(null)}
      />

      <RetirePoolNodeDialog
        machine={retireNode}
        busy={busyKey?.startsWith('retire:') ?? false}
        error={error}
        onConfirm={handleConfirmRetire}
        onClose={() => setRetireNode(null)}
      />

      <V1ConfirmDialog
        open={Boolean(destroyNode)}
        title={t('v1b3.compute.poolMarkDestroyedTitle', { name: destroyNode?.id ?? '' })}
        description={t('v1b3.compute.poolMarkDestroyedDesc')}
        confirmLabel={t('v1b3.compute.poolMarkDestroyedConfirm')}
        destructive
        busy={busyKey?.startsWith('destroyed:') ?? false}
        onConfirm={handleConfirmDestroyed}
        onClose={() => setDestroyNode(null)}
      />

      <V1ConfirmDialog
        open={Boolean(upgradeExecutor)}
        title={t('v1b3.compute.fleetUpgradeTitle', { executor: upgradeExecutor ?? '' })}
        description={t('v1b3.compute.fleetUpgradeDesc')}
        confirmLabel={t('v1b3.compute.fleetUpgradeConfirm')}
        busy={busyKey?.startsWith('fleet:run:') ?? false}
        onConfirm={handleRunFleetUpgrade}
        onClose={() => setUpgradeExecutor(null)}
      />
    </div>
  );
}
