// Code Repositories, GitHub status, Machine Scope, and Ephemeral Spawning inside Adaptive Agent Settings.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, GitBranch } from 'lucide-react';
import { Link } from 'react-router';
import { SourceEditor } from '@/components/source-list';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { DraftSource } from '@/lib/projects';
import { PAGE } from '@/lib/queries';
import { humanizeDisplayPath, V1Badge, V1ConfirmDialog } from '../primitives.tsx';

interface GitHubStatus {
  connected: boolean;
  connection?: { login?: string | null } | null;
}

export function AgentSourcesSection({
  sources,
  machines,
  allMachines,
  goneMachines,
  onClearGone,
  onWiden,
  spawnMachines,
  disabled,
  onChangeSources,
  onChangeMachines,
  onChangeSpawnMachines,
}: {
  sources: readonly DraftSource[];
  machines: readonly string[];
  allMachines: readonly { uid: string; name: string; online?: boolean }[];
  goneMachines: number;
  onClearGone?: () => void;
  onWiden: () => void;
  spawnMachines: boolean;
  disabled: boolean;
  onChangeSources: (next: DraftSource[]) => void;
  onChangeMachines: (next: string[]) => void;
  onChangeSpawnMachines: (next: boolean) => void;
}) {
  const { t } = useI18n();

  const [confirmWiden, setConfirmWiden] = useState(false);
  const githubQuery = useQuery({
    queryKey: [PAGE, 'v1-github-status'],
    queryFn: ({ signal }) => api<GitHubStatus>('/api/github', { signal }),
    retry: false,
  });

  function toggleMachine(uid: string): void {
    if (machines.includes(uid)) {
      if (machines.length === 1) setConfirmWiden(true);
      else onChangeMachines(machines.filter((id) => id !== uid));
    } else {
      onChangeMachines([...machines, uid]);
    }
  }

  return (
    <div data-slot="v1-agent-sources-section" className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h3 className="text-xs font-semibold text-[var(--fg-primary)]">{t('v1b3.agentSettings.sourcesTitle')}</h3>
          <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.sourcesDesc')}</p>
        </div>

        <Link
          to="/system/channels"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <GitBranch className="size-3.5" aria-hidden="true" />
          <V1Badge tone={githubQuery.data?.connected ? 'success' : 'neutral'}>
            {githubQuery.data?.connected
              ? t('v1b3.system.githubConnected', { account: githubQuery.data.connection?.login ?? 'GitHub' })
              : t('v1b3.system.githubDisconnected')}
          </V1Badge>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
      </div>

      {/* Bound repositories & local/remote folders (reuses shared SourceEditor with DirPickerDialog) */}
      <SourceEditor
        items={[...sources]}
        machines={[...allMachines]}
        disabled={disabled}
        onChange={onChangeSources}
      />

      {/* Allowed execution machines */}
      <div className="flex flex-col gap-2 text-xs">
        <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.machinesScopeLabel')}</span>
        {goneMachines > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[var(--fg-secondary)]">
            <p>{t('w3b.agent.missingMachines', { count: goneMachines })}</p>
            {machines.length > 0 && onClearGone ? (
              <button type="button" className="w-fit cursor-pointer underline underline-offset-2 text-[var(--fg-primary)]" disabled={disabled} onClick={onClearGone}>
                {t('mach.replace.projectClearGone')}
              </button>
            ) : null}
            {machines.length === 0 ? (
              <button type="button" className="w-fit cursor-pointer underline underline-offset-2 text-[var(--fg-primary)]" disabled={disabled} onClick={() => setConfirmWiden(true)}>
                {t('w3b.agent.widenAction')}
              </button>
            ) : null}
            <Link to="/compute?tab=machines" className="inline-flex items-center gap-0.5 underline underline-offset-2 text-[var(--fg-primary)]">
              <span>{t('mach.replace.projectManageLink')}</span>
              <ArrowUpRight className="size-3" aria-hidden="true" />
            </Link>
          </div>
        )}
        {allMachines.length === 0 ? (
          <span className="text-[var(--fg-tertiary)]">{t('w3b.agent.noRegistered')}</span>
        ) : (
          <div className="flex flex-wrap gap-2">
            {allMachines.map((m) => {
              const checked = machines.includes(m.uid);
              return (
                <label
                  key={m.uid}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-1 text-xs text-[var(--fg-primary)]"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleMachine(m.uid)}
                    className="accent-[var(--cta-bg)]"
                  />
                  <span className="font-mono">{humanizeDisplayPath(m.name)}</span>
                </label>
              );
            })}
            {machines.length === 0 && !goneMachines ? (
              <span className="self-center text-[11px] text-[var(--fg-tertiary)]">
                {t('w3b.agent.allowedMachines')}
              </span>
            ) : null}
          </div>
        )}
      </div>

      {/* Ephemeral machine spawning switch */}
      <label className="flex cursor-pointer items-start justify-between gap-4 border-t border-[var(--border-subtle)] pt-3 text-xs">
        <div className="flex flex-col gap-0.5">
          <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.spawnMachinesLabel')}</span>
          <span className="text-[11.5px] text-[var(--fg-secondary)]">{t('v1b3.agentSettings.spawnMachinesHint')}</span>
        </div>
        <input
          type="checkbox"
          checked={spawnMachines}
          disabled={disabled}
          onChange={(e) => onChangeSpawnMachines(e.target.checked)}
          className="mt-1 size-4 accent-[var(--cta-bg)]"
        />
      </label>
      <V1ConfirmDialog open={confirmWiden} title={t('w3b.agent.machineConfirm')}
        description={t('w3b.agent.machineWiden')} confirmLabel={t('w3b.agent.allowAllMachines')}
        onClose={() => setConfirmWiden(false)} onConfirm={() => { onWiden(); setConfirmWiden(false); }} />
    </div>
  );
}
