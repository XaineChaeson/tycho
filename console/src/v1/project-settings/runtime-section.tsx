import { memo, useMemo, type ComponentProps } from 'react';
import { RouterFields } from './router-account-field';
// First-class "Execution & Models" (`runtime`) section in Agent Settings:
// surfaces the backend-computed `effective_runtime` snapshot (driver, tier, source, cwd_mode,
// tool_count), hosts the agent-level Router account & tier overrides, and bridges cleanly to
// agent-specific and global dispatch slot configuration.
import { ArrowUpRight } from 'lucide-react';
import { Link } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { settingDestination } from '@/lib/setting-destination';
import type { EffectiveRuntime, Project, Machine } from '@/lib/types';
import { humanizeDisplayPath, V1Badge } from '../primitives.tsx';
import { machineDisplayLabel } from './placement-fields';
import { agentSettingsSectionTarget } from './settings-nav.tsx';

function sourceLabelKey(source: EffectiveRuntime['source']) {
  if (source === 'project') return 'v1.agentSettings.runtimeSourceProject' as const;
  if (source === 'global') return 'v1.agentSettings.runtimeSourceGlobal' as const;
  return 'v1.agentSettings.runtimeSourceDefault' as const;
}

function cwdFallbackKey(reason: EffectiveRuntime['cwd_fallback_reason']) {
  if (reason === 'repo_source') return 'v1.agentSettings.runtimeCwdRepo' as const;
  if (reason === 'remote_machine_folder') return 'v1.agentSettings.runtimeCwdRemote' as const;
  return 'v1.agentSettings.runtimeCwdEmpty' as const;
}

const RuntimeSummary = memo(function RuntimeSummary({runtime, machines}: {
  runtime: Project['effective_runtime']; machines: Machine[];
}) {
  const { t } = useI18n();
  const cwdBadge = runtime?.mode === 'queue' ? 'v1.agentSettings.runtimeQueued'
    : runtime?.cwd_mode === 'machine_folder' ? 'v1.agentSettings.runtimeMachineFolder'
    : runtime?.cwd_mode === 'host_folder' ? 'v1.agentSettings.runtimeCwdHostBadge' : 'v1.agentSettings.runtimeCwdEmptyBadge';
  const tierText = runtime?.tier === 'standard'
    ? t('v1.dispatch.tierStandard')
    : runtime?.tier === 'light'
      ? t('v1.dispatch.tierLight')
      : runtime?.tier || t('v1.agentSettings.runtimeTierDefault');

  return (
    <div
      data-slot="v1-agent-effective-runtime"
      className="flex flex-col gap-3.5 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-4 shadow-[var(--shadow-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-[var(--fg-primary)]">
          {t('v1.agentSettings.runtimeEffectiveTitle')}
        </h3>
        {runtime ? (
          <div className="flex min-w-0 max-w-full flex-wrap items-start gap-2">
            {runtime.placement_mode && (
              <V1Badge wrap tone="neutral">
                {runtime.placement_mode === 'host' ? t('proj.leads.fieldPlacementHost') :
                  runtime.placement_machines?.map(ref => {
                    const machine = machines.find(m => m.id === ref || m.uid === ref);
                    return machine ? machineDisplayLabel(machine) : humanizeDisplayPath(ref);
                  }).join(' → ')}
              </V1Badge>
            )}
            <V1Badge wrap tone={runtime.source === 'project' ? 'running' : 'neutral'}>
              {t(sourceLabelKey(runtime.source))}
            </V1Badge>
          </div>
        ) : null}
      </div>
      {runtime ? (
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)_minmax(0,2fr)]">
          <div className="flex min-w-0 flex-col gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2.5">
            <dt className="text-[11px] font-medium text-[var(--fg-tertiary)]">
              {t('v1.agentSettings.runtimeExecutorLabel')}
            </dt>
            <dd className="min-w-0 text-[13px] font-semibold text-balance text-[var(--fg-primary)] wrap-anywhere">
              {runtime.account_name ? humanizeDisplayPath(runtime.account_name) : t('v1.agentSettings.runtimeHostDefault')}
            </dd>
            <dd className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--fg-secondary)]">
              <span className="font-mono">{runtime.executor ?? '—'}</span>
              <span aria-hidden="true">·</span>
              <span>{tierText}</span>
            </dd>
            {runtime.substituted && <dd className="wrap-anywhere">{t('v1.agentSettings.runtimeSubstituted', runtime.substituted)} {runtime.substituted.why}</dd>}
            {runtime.mode !== 'queue' && runtime.problem && <dd className="wrap-anywhere">{runtime.problem}</dd>}
          </div>
          <div className="flex min-w-0 flex-col gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2.5">
            <dt className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--fg-tertiary)]">
              <span>{t('v1.agentSettings.runtimeCwdLabel')}</span>
              <V1Badge wrap tone={runtime.cwd_mode === 'host_folder' ? 'success' : 'neutral'}>
                {t(cwdBadge)}
              </V1Badge>
            </dt>
            {runtime.cwd_mode !== 'router_empty' && runtime.cwd_path ? (
              <dd className="min-w-0 font-mono text-[11.5px] text-balance leading-relaxed text-[var(--fg-primary)] wrap-anywhere">
                <details>
                  <summary className="min-h-10 cursor-pointer py-2 focus-visible:outline-2">{humanizeDisplayPath(runtime.cwd_path.split(/[\\/]/).filter(Boolean).at(-1) || t('v1.agentSettings.runtimeCwdLabel'))}</summary>
                  <span>{runtime.cwd_path}</span>
                </details>
              </dd>
            ) : (
              <dd className="wrap-anywhere text-[11.5px] text-balance leading-relaxed text-[var(--fg-secondary)]">
                {runtime.mode === 'queue' ? runtime.problem : runtime.mode === 'machine' ? t('v1.agentSettings.runtimeMachineEmpty')
                  : runtime.mode === 'host' && runtime.placement_mode === 'machine' ? t('v1.agentSettings.runtimeFallbackHost')
                  : t(cwdFallbackKey(runtime.cwd_fallback_reason))}
              </dd>
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-2.5">
            <dt className="text-[11px] font-medium text-[var(--fg-tertiary)]">
              {t('v1.agentSettings.runtimeToolsLabel')}
            </dt>
            <dd className="font-mono text-[14px] font-semibold text-[var(--fg-primary)] tabular-nums">
              {t('v1.agentSettings.runtimeToolCount', { count: runtime.tool_count })}
            </dd>
            <dd className="text-[11px] text-[var(--fg-secondary)]">
              {t('v1.agentSettings.runtimeToolsHint')}
            </dd>
          </div>
        </dl>
      ) : (
        <p className="text-xs text-balance text-[var(--fg-secondary)]">{t('v1.agentSettings.runtimeUnavailable')}</p>
      )}
    </div>
  );
});

export function AgentRuntimeSection({ hasSlotOverride, search, ...router }: ComponentProps<typeof RouterFields> & {
  hasSlotOverride: boolean;
  search: string;
}) {
  const { t } = useI18n();

  const links = useMemo(() => (
    <div
      data-slot="v1-runtime-global-links"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-[var(--border-subtle)] pt-3 text-[11.5px] text-[var(--fg-secondary)] sm:gap-y-1.5"
    >
      {([
        ['router.account', 'v1.agentSettings.runtimeGlobalRouterLink'],
        ['router.tier', 'v1.agentSettings.runtimeGlobalTierLink'],
      ] as const).map(([key, label]) => (
        <Link key={key} to={settingDestination(key)}
          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium text-[var(--accent)] no-underline transition-colors duration-[75ms] hover:bg-[var(--bg-hover)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)] sm:px-1 sm:text-[11.5px] sm:font-normal pointer-coarse:px-2"
        >
          <span>{t(label)}</span>
          <ArrowUpRight className="size-3.5 flex-none sm:size-3" aria-hidden="true" />
        </Link>
      ))}
    </div>
  ), [t]);
  const dispatch = useMemo(() => (
    <div
      data-slot="v1-agent-runtime-dispatch-bridge"
      className="flex flex-col gap-3 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-4 shadow-[var(--shadow-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-[var(--fg-primary)]">
          {t('v1.agentSettings.runtimeDispatchBridgeTitle')}
        </h3>
        <V1Badge tone={hasSlotOverride ? 'waiting' : 'neutral'}>
          {t(hasSlotOverride ? 'v1.agentSettings.runtimeSlotsCustom' : 'v1.agentSettings.runtimeSlotsInherited')}
        </V1Badge>
      </div>
      <p className="text-xs text-balance leading-relaxed text-[var(--fg-secondary)]">
        {t('v1.agentSettings.runtimeDispatchBridgeDesc')}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1">
        <Link
          to={agentSettingsSectionTarget(search, 'dispatch')}
          className="inline-flex min-h-[40px] items-center gap-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-section)] bg-[var(--surface-subtle)] px-2.5 text-xs font-medium text-[var(--fg-primary)] no-underline transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
        >
          <span>{t('v1.agentSettings.runtimeOpenAgentSlots')}</span>
          <ArrowUpRight className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
        </Link>
        <Link
          to="/compute?edit=slots"
          className="inline-flex min-h-[40px] items-center gap-1 rounded-[var(--radius-v1-sm)] px-2 text-xs font-medium text-[var(--accent)] no-underline hover:underline"
        >
          <span>{t('v1b3.agentSettings.manageGlobalSlots')}</span>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
    </div>
  ), [hasSlotOverride, search, t]);

  return (
    <section data-slot="v1-settings-runtime" className="flex min-w-0 flex-col gap-5 text-xs">
      {/* Card 1: Backend-computed effective runtime summary */}
      <RuntimeSummary runtime={router.agent.effective_runtime} machines={router.machines}/>

      {/* Card 2: Agent Router account & tier overrides */}
      <div
        data-slot="v1-agent-router-config"
        className="flex flex-col gap-4 rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-4 shadow-[var(--shadow-card)]"
      >
        <div className="flex flex-col gap-0.5">
          <h3 className="text-[13px] font-semibold text-[var(--fg-primary)]">
            {t('v1.agentSettings.runtimeDriverTitle')}
          </h3>
          <p className="text-xs text-balance text-[var(--fg-secondary)]">
            {t('v1.agentSettings.runtimeDriverDesc')}
          </p>
        </div>

        <RouterFields {...router} />

        {links}
      </div>
      {dispatch}
    </section>
  );
}
