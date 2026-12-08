import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Cpu, PowerOff, Shield, ShieldCheck } from 'lucide-react';
import { Link } from 'react-router';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Machine, NodePool } from '@/lib/types';
import { humanizeDisplayPath, middleTruncateFilename, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import { PoolComputePanel } from './pool-compute-panel';
import { PoolManagement } from './pool-management';
import { isolationSummaryOf } from './machine-isolation';
import { blockingReasonsForMachine, truncateExternalId } from './machine-status';
import type { MachineActions } from './machine-actions';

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
  const [keepExternal, setKeepExternal] = useState<boolean | null>(null);

  useEffect(() => {
    setKeepExternal(null);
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
            type="radio" name="retire-action"
            checked={keepExternal === true}
            disabled={busy}
            onChange={() => setKeepExternal(true)}
            className="mt-0.5 accent-[var(--cta-bg)]"
          />
          <span>{t('v1b3.compute.poolRetireKeepExternal')}</span>
        </label>
        <label className="flex items-center gap-2 p-3 text-xs"><input type="radio" name="retire-action" checked={keepExternal === false} onChange={() => setKeepExternal(false)} disabled={busy} />{t('w3b.compute.dispose')}</label>

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          <V1Button size="sm" variant="danger-solid" disabled={busy || keepExternal === null} onClick={() => keepExternal !== null && void onConfirm(keepExternal)}>
            {busy ? t('common.sending') : t('v1b3.compute.poolRetireConfirm')}
          </V1Button>
        </div>
      </div>
    </dialog>
  );
}

export function PoolLifecycle({ pools, machines, actions, unverified, steadyBlocked, onIsolation }: {
  pools: NodePool[];
  machines: Machine[];
  actions: MachineActions;
  unverified: boolean;
  steadyBlocked: boolean;
  onIsolation: (machine: Machine) => void;
}) {
  const { t } = useI18n();
  const { busyKey, error, clearError, perform, refreshAll } = actions;
  const [retireNode, setRetireNode] = useState<Machine | null>(null);
  const [destroyNode, setDestroyNode] = useState<Machine | null>(null);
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

  async function handleConfirmRetire(keepExternal: boolean): Promise<void> {
    if (!retireNode || unverified) return;
    await perform(`retire:${retireNode.id}`, async () => {
      await post(`/api/machines/${encodeURIComponent(retireNode.id)}/retire`, {
        keep_external: keepExternal,
      });
      setRetireNode(null);
      await refreshAll();
    });
  }

  async function handleConfirmRetained(machineId: string): Promise<void> {
    if (unverified) return;
    await perform(`retained:${machineId}`, async () => {
      await post(`/api/machines/${encodeURIComponent(machineId)}/retained`, {});
      await refreshAll();
    });
  }

  async function handleConfirmDestroyed(): Promise<void> {
    if (!destroyNode || unverified) return;
    await perform(`destroyed:${destroyNode.id}`, async () => {
      await post(`/api/machines/${encodeURIComponent(destroyNode.id)}/destroyed`, {});
      setDestroyNode(null);
      await refreshAll();
    });
  }

  return (
    <>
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
                    <div className="flex flex-wrap items-center gap-2">
                      <Cpu className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="font-semibold text-[var(--fg-primary)]">{pool.name}</span>
                      <PoolManagement pool={pool} refresh={refreshAll} />
                      <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                        {pool.online_nodes}/{pool.total_nodes} {t('v1b3.compute.machineOnline')}
                      </span>
                      {pool.compute && pool.compute.instances > 0 ? (
                        <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums">
                          · {t('v1.compute.pool3b.summaryCount', {
                            active: pool.compute.active,
                            parked: pool.compute.parked,
                          })}
                        </span>
                      ) : null}
                      {pool.compute && Math.max(pool.compute.needs_verification, pool.compute.unknown) > 0 ? (
                        <V1Badge tone="waiting">
                          {t('v1.compute.pool3b.summaryVerify', {
                            count: Math.max(pool.compute.needs_verification, pool.compute.unknown),
                          })}
                        </V1Badge>
                      ) : null}
                      {pool.compute && pool.compute.open_operations > 0 ? (
                        <V1Badge tone="running">
                          {t('v1.compute.pool3b.summaryOpenOps', { count: pool.compute.open_operations })}
                        </V1Badge>
                      ) : null}
                    </div>
                    {pool.description ? (
                      <span className="text-[11px] text-[var(--fg-tertiary)]">{pool.description}</span>
                    ) : null}
                  </div>

                  {members.length > 0 ? (
                    <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
                    {members.map((member) => {
                      const ends = member.node.ends;
                      const isRetained = Boolean(ends?.retained_at);
                      const isDestroyed = Boolean(ends?.destroyed_at);
                      const isRetired = member.lifecycle === 'retired' || member.lifecycle === 'draining' || Boolean(ends?.left_at) || Boolean(ends?.drain_at);
                      const { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks } = blockingReasonsForMachine(member);
                      const destructiveDisabled = unverified || boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0;
                      const memberIsolation = isolationSummaryOf(member, t);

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

                              {memberIsolation ? (
                                <V1Badge tone={memberIsolation.tone} title={memberIsolation.detail}>
                                  {memberIsolation.tone === 'success' ? (
                                    <ShieldCheck className="size-3" aria-hidden="true" />
                                  ) : (
                                    <Shield className="size-3" aria-hidden="true" />
                                  )}
                                  <span>{memberIsolation.label}</span>
                                </V1Badge>
                              ) : null}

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
                              {!(member.lifecycle === 'retired' || Boolean(ends?.left_at)) && !isRetained && !isDestroyed ? (
                                <>
                                  <V1Button
                                    size="xs"
                                    variant="ghost"
                                    disabled={Boolean(busyKey)}
                                    onClick={() => { clearError(); onIsolation(member); }}
                                  >
                                    <Shield className="size-3" aria-hidden="true" />
                                    <span>{t('v1.compute.isolationBtn')}</span>
                                  </V1Button>
                                  <V1Button
                                    size="xs"
                                    variant="danger"
                                    disabled={Boolean(busyKey) || destructiveDisabled}
                                    onClick={() => { clearError(); setRetireNode(member); }}
                                  >
                                    <PowerOff className="size-3" aria-hidden="true" />
                                    <span>{t('v1b3.compute.poolRetireBtn')}</span>
                                  </V1Button>
                                </>
                              ) : null}

                              {(member.lifecycle === 'retired' || Boolean(ends?.left_at)) && !isRetained && !isDestroyed ? (
                                <>
                                  <V1Button
                                    size="xs"
                                    variant="secondary"
                                    disabled={Boolean(busyKey) || unverified}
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
                                      to={`/dispatch?task=${encodeURIComponent(task.task_id)}`}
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
                  ) : null}

                  <PoolComputePanel
                    pool={pool}
                    members={machines}
                    steadyBlocked={steadyBlocked}
                  />
                </div>
              );
            })}
          </div>
        )}
      </section>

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
    </>
  );
}
