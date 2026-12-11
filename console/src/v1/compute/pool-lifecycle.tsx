import { RemoteObservation, ReconcilePool } from './pool-observation';
import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Cpu, PowerOff, Shield } from 'lucide-react';
import { formatTime } from '@shared/time.ts';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Machine, NodePool } from '@/lib/types';
import { cn } from '@/lib/utils';
import { humanizeDisplayPath, V1Empty, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import { PoolComputePanel } from './pool-compute-panel';
import { PoolManagement } from './pool-management';
import { MachineActionButton, MachineOutputNotice } from './machine-action-button';
import {
  blockingReasonsForMachine,
  isDestroyedMachine,
  isHistoricalPoolMachine,
  isLiveMachine,
  isRetainedMachine,
  machineLabel,
} from './machine-status';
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
  const [keepExternal, setKeepExternal] = useState<boolean | null>(null);

  useEffect(() => {
    setKeepExternal(null);
  }, [machine?.id]);

  return (
    <V1ConfirmDialog open={Boolean(machine)} destructive busy={busy} error={error}
      title={t('v1b3.compute.poolRetireTitle', { name: machine ? machineLabel(machine) : '' })}
      description={t('v1b3.compute.poolRetireDesc')} confirmLabel={t('v1b3.compute.poolRetireConfirm')}
      confirmDisabled={keepExternal === null} onClose={onClose} onConfirm={() => { if (keepExternal !== null) return onConfirm(keepExternal); }}>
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
      <label className="flex items-center gap-2 p-3 text-xs">
        <input type="radio" name="retire-action" checked={keepExternal === false} onChange={() => setKeepExternal(false)} disabled={busy} />
        {t('w3b.compute.dispose')}
      </label>
    </V1ConfirmDialog>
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
      <section data-slot="v1-compute-pools-list" className="flex flex-col gap-5 py-5">
        {pools.length === 0 ? (
          <V1Empty className="py-8" title={t('v1b3.compute.poolsEmpty')} />
        ) : (
          <div className="flex flex-col gap-5">
            {pools.map((pool) => {
              const allMembers = poolMachinesByPool.get(pool.id) ?? [];
              const visibleMembers = allMembers.filter((m) => !isHistoricalPoolMachine(m));
              const historicalMembers = allMembers.filter(isHistoricalPoolMachine);
              const observed = allMembers.filter(m => m.last_remote_state);
              const latest = observed.reduce<Machine | undefined>((recent, member) =>
                !recent || (member.last_remote_confirmed_at ?? '') > (recent.last_remote_confirmed_at ?? '') ? member : recent, undefined);
              const liveMembers = visibleMembers.filter(isLiveMachine);
              const liveOnline = liveMembers.length > 0
                ? liveMembers.filter((m) => m.node.connected).length
                : pool.online_nodes;
              const liveTotal = allMembers.length > 0 ? liveMembers.length : pool.total_nodes;

              return (
                <article
                  key={pool.id}
                  data-pool-id={pool.id}
                  className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] shadow-[var(--shadow-card)]"
                >
                  {/* Pool header strip */}
                  <div className="grid gap-3 shell:grid-cols-[minmax(0,1fr)_auto] shell:items-start border-b border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-4 py-3 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                      <Cpu className="size-4 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="text-[13px] font-semibold text-[var(--fg-primary)]">{humanizeDisplayPath(pool.name)}</span>
                      <span
                        data-pool-online-ratio
                        className="rounded-full bg-[var(--surface-muted)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--fg-secondary)] tabular-nums"
                      >
                        {liveOnline}/{liveTotal} {t('v1b3.compute.machineOnline')}
                      </span>
                      {latest && <span className="inline-flex flex-wrap items-baseline gap-x-1">
                        {t('v1.remote.observed', {count: observed.length, name: machineLabel(latest)})}
                        <RemoteObservation machine={latest}/>
                      </span>}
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
                    <ReconcilePool pool={pool} disabled={steadyBlocked} refresh={refreshAll}>
                      <PoolManagement pool={pool} refresh={refreshAll} />
                    </ReconcilePool>
                  </div>

                  {pool.description?.trim() ? (
                    <details className="border-b border-[var(--border-subtle)] px-4 py-2 text-xs text-[var(--fg-secondary)]">
                      <summary className="w-fit cursor-pointer list-none inline-flex items-center gap-1 font-medium text-[var(--fg-secondary)] hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
                        <ChevronRight data-slot="details-chevron" className="size-3 text-[var(--fg-tertiary)] transition-transform duration-150 motion-reduce:transition-none" aria-hidden="true" />
                        <span>{t('mach.note.label')}</span>
                      </summary>
                      <p className="mt-1.5 max-w-prose whitespace-pre-wrap wrap-anywhere leading-relaxed">{pool.description}</p>
                    </details>
                  ) : null}

                  {/* Active / offline / retiring nodes awaiting confirmation */}
                  {visibleMembers.length > 0 ? (
                    <div className="divide-y divide-[var(--border-subtle)]">
                      {visibleMembers.map((member) => {
                        const ends = member.node.ends;
                        const isRetired = member.lifecycle === 'retired' || member.lifecycle === 'draining' || Boolean(ends?.left_at) || Boolean(ends?.drain_at);
                        const activeRuns = blockingReasonsForMachine(member).active;
                        const cleanExtId = member.external_id ? humanizeDisplayPath(member.external_id) : null;
                        const statusDotClass = isRetired
                          ? 'bg-[var(--state-warn)]'
                          : member.node.connected
                            ? 'bg-[var(--state-ok)]'
                            : 'bg-[var(--state-ended-mark)]';

                        return (
                          <div
                            key={member.uid}
                            data-pool-node={member.id}
                            className="flex flex-col gap-2 px-4 py-3 text-xs transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-3">
                              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                                <span aria-hidden="true" className={cn('size-2 flex-none rounded-full', statusDotClass)} />
                                <span
                                  className="font-medium text-[var(--fg-primary)]"
                                  title={cleanExtId ? `${t('v1b3.compute.poolNodeExternalId')}: ${cleanExtId}` : undefined}
                                >
                                  {machineLabel(member)}
                                </span>

                                <RemoteObservation machine={member}/>
                                {isRetired ? (
                                  <V1Badge tone="waiting">{t('v1b3.compute.poolNodeRetiring')}</V1Badge>
                                ) : (
                                  <V1Badge tone={member.node.connected ? 'success' : 'ended'}>
                                    {member.node.connected ? t('v1b3.compute.machineOnline') : t('v1b3.compute.machineOfflineNever')}
                                  </V1Badge>
                                )}

                                {!isRetired ? (
                                  <span
                                    className={cn(
                                      'font-mono text-[11px] tabular-nums',
                                      activeRuns > 0 ? 'font-medium text-[var(--state-running)]' : 'text-[var(--fg-tertiary)]',
                                    )}
                                  >
                                    {t('v1b3.compute.machineConcurrency', { active: activeRuns })}
                                  </span>
                                ) : null}

                                {cleanExtId ? (
                                  <details className="inline-block">
                                    <summary
                                      title={cleanExtId}
                                      className="cursor-pointer list-none rounded-[var(--radius-v1-xs)] px-1.5 py-0.5 text-[11px] text-[var(--fg-tertiary)] hover:bg-[var(--surface-muted)] hover:text-[var(--fg-secondary)] [&::-webkit-details-marker]:hidden"
                                    >
                                      {t('v1b3.compute.poolNodeDetails')}
                                    </summary>
                                    <span className="mt-1 inline-block rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--fg-secondary)] select-all break-all">
                                      {cleanExtId}
                                    </span>
                                  </details>
                                ) : null}
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                {!(member.lifecycle === 'retired' || Boolean(ends?.left_at)) ? (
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
                                    <MachineActionButton
                                      size="xs"
                                      variant="danger"
                                      machine={member} unverified={unverified} disabled={Boolean(busyKey)}
                                      label={t('v1b3.compute.poolRetireBtn')}
                                      onClick={() => { clearError(); setRetireNode(member); }}
                                    >
                                      <PowerOff className="size-3" aria-hidden="true" />
                                    </MachineActionButton>
                                  </>
                                ) : null}

                                {member.lifecycle === 'retired' || Boolean(ends?.left_at) ? (
                                  <>
                                    <V1Button
                                      size="xs"
                                      variant="secondary"
                                      disabled={Boolean(busyKey) || unverified}
                                      onClick={() => void handleConfirmRetained(member.id)}
                                    >
                                      {t('v1b3.compute.poolConfirmRetainedBtn')}
                                    </V1Button>
                                    <MachineActionButton
                                      size="xs"
                                      variant="ghost"
                                      machine={member} unverified={unverified} disabled={Boolean(busyKey)}
                                      label={t('v1b3.compute.poolMarkDestroyedBtn')}
                                      onClick={() => setDestroyNode(member)}
                                    />
                                  </>
                                ) : null}
                              </div>
                            </div>

                            <MachineOutputNotice machine={member} />
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="px-4 py-3 text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.poolActiveEmpty')}</p>
                  )}

                  {/* Collapsed historical instances (retained, superseded, and destroyed) */}
                  {historicalMembers.length > 0 ? (
                    <details
                      data-slot="pool-destroyed-history"
                      data-pool-history="true"
                      className="group/hist border-t border-[var(--border-subtle)] bg-[var(--surface-subtle)]/70"
                    >
                      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-4 py-2.5 text-xs font-medium text-[var(--fg-secondary)] transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] hover:text-[var(--fg-primary)] [&::-webkit-details-marker]:hidden">
                        <ChevronRight
                          data-slot="details-chevron"
                          className="size-3.5 flex-none text-[var(--fg-tertiary)] transition-transform duration-150 group-open/hist:rotate-90 motion-reduce:transition-none"
                          aria-hidden="true"
                        />
                        <span>{t('v1b3.compute.poolHistoryToggle', { count: historicalMembers.length })}</span>
                      </summary>
                      <div className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-4">
                        {historicalMembers.map((member) => {
                          const cleanExtId = member.external_id ? humanizeDisplayPath(member.external_id) : null;
                          const destroyed = isDestroyedMachine(member);
                          const retained = !destroyed && isRetainedMachine(member);
                          const badgeKey = destroyed
                            ? 'v1b3.compute.poolNodeDestroyed'
                            : retained
                              ? 'v1b3.compute.poolNodeRetained'
                              : 'v1b3.compute.poolNodeSuperseded';
                          const endedAt = member.node.ends?.destroyed_at
                            ?? member.node.ends?.retained_at
                            ?? member.node.ends?.superseded_at
                            ?? null;
                          return (
                            <div
                              key={member.uid}
                              data-pool-node={member.id}
                              data-pool-node-destroyed={destroyed ? 'true' : undefined}
                              data-pool-node-history-kind={destroyed ? 'destroyed' : retained ? 'retained' : 'superseded'}
                              className="grid items-center gap-x-3 gap-y-1 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem] text-xs text-[var(--fg-secondary)]"
                            >
                              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="inline-flex min-w-0 items-center gap-2">
                                  <span aria-hidden="true" className="size-1.5 flex-none rounded-full bg-[var(--state-ended-mark)]" />
                                  <span
                                    className="min-w-0 font-medium wrap-anywhere"
                                    title={cleanExtId ? `${t('v1b3.compute.poolNodeExternalId')}: ${cleanExtId}` : undefined}
                                  >
                                    {machineLabel(member)}
                                  </span>
                                </span>
                                <V1Badge wrap tone="ended">{t(badgeKey)}</V1Badge>
                              </div>
                              <div className="min-w-0"><RemoteObservation machine={member}/></div>
                              {endedAt ? (
                                <span className="font-mono text-[11px] text-[var(--fg-tertiary)] tabular-nums sm:text-end">
                                  {formatTime(endedAt)}
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  ) : null}

                  <div className="border-t border-[var(--border-subtle)] px-4 py-3">
                    <PoolComputePanel
                      pool={pool}
                      members={machines}
                      steadyBlocked={steadyBlocked}
                    />
                  </div>
                </article>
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
        title={t('v1b3.compute.poolMarkDestroyedTitle', { name: destroyNode ? machineLabel(destroyNode) : '' })}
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
