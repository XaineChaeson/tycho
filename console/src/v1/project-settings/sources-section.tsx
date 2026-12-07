// Code Repositories, GitHub status, Machine Scope, and Ephemeral Spawning inside Adaptive Agent Settings.
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, FolderGit2, GitBranch, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { DraftSource } from '@/lib/projects';
import { PAGE } from '@/lib/queries';
import { V1Badge, V1Button } from '../primitives.tsx';

interface GitHubStatus {
  connected: boolean;
  login?: string | null;
  account?: string | null;
}

export function AgentSourcesSection({
  sources,
  machines,
  allMachines,
  spawnMachines,
  disabled,
  onChangeSources,
  onChangeMachines,
  onChangeSpawnMachines,
}: {
  sources: readonly DraftSource[];
  machines: readonly string[];
  allMachines: readonly { uid: string; name: string }[];
  spawnMachines: boolean;
  disabled: boolean;
  onChangeSources: (next: DraftSource[]) => void;
  onChangeMachines: (next: string[]) => void;
  onChangeSpawnMachines: (next: boolean) => void;
}) {
  const { t } = useI18n();
  const [newUrl, setNewUrl] = useState('');

  const githubQuery = useQuery({
    queryKey: [PAGE, 'v1-github-status'],
    queryFn: ({ signal }) => api<GitHubStatus>('/api/github', { signal }),
    retry: false,
  });

  function handleAddRepo(): void {
    const trimmed = newUrl.trim();
    if (!trimmed) return;
    onChangeSources([...sources, { id: null, kind: 'repo', url: trimmed }]);
    setNewUrl('');
  }

  function toggleMachine(uid: string): void {
    if (machines.includes(uid)) {
      onChangeMachines(machines.filter((id) => id !== uid));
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
          to="/v1/system/settings"
          className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
        >
          <GitBranch className="size-3.5" aria-hidden="true" />
          <V1Badge tone={githubQuery.data?.connected ? 'success' : 'neutral'}>
            {githubQuery.data?.connected
              ? t('v1b3.system.githubConnected', { account: githubQuery.data.login ?? githubQuery.data.account ?? 'GitHub' })
              : t('v1b3.system.githubDisconnected')}
          </V1Badge>
          <ArrowUpRight className="size-3" aria-hidden="true" />
        </Link>
      </div>

      {/* Bound repositories & folders */}
      <div className="flex flex-col gap-2">
        {sources.length === 0 ? (
          <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.agentSettings.sourcesEmpty')}</p>
        ) : (
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {sources.map((src, idx) => (
              <div key={src.id ?? `new-${idx}`} className="flex items-center justify-between gap-2 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <FolderGit2 className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                  <span className="truncate font-mono text-[var(--fg-primary)]">
                    {src.kind === 'repo' ? src.url : `${src.path}`}
                  </span>
                  <V1Badge tone="neutral">{src.kind}</V1Badge>
                </div>
                <V1Button
                  size="icon"
                  variant="ghost"
                  className="size-6 text-[var(--fg-tertiary)] hover:text-[var(--state-failed)]"
                  disabled={disabled}
                  aria-label={t('v1b3.agentSettings.sourcesRemoveBtn')}
                  onClick={() => onChangeSources(sources.filter((_, i) => i !== idx))}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </V1Button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={newUrl}
            disabled={disabled}
            onChange={(e) => setNewUrl(e.target.value)}
            placeholder={t('v1b3.agentSettings.sourcesAddUrlPlaceholder')}
            aria-label={t('v1b3.agentSettings.sourcesAddBtn')}
            autoComplete="off"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 font-mono text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
          />
          <V1Button size="sm" variant="secondary" disabled={disabled || !newUrl.trim()} onClick={handleAddRepo}>
            <Plus className="size-3.5" aria-hidden="true" />
            <span>{t('v1b3.agentSettings.sourcesAddBtn')}</span>
          </V1Button>
        </div>
      </div>

      {/* Allowed execution machines */}
      <div className="flex flex-col gap-2 text-xs">
        <span className="font-medium text-[var(--fg-primary)]">{t('v1b3.agentSettings.machinesScopeLabel')}</span>
        {allMachines.length === 0 ? (
          <span className="text-[var(--fg-tertiary)]">{t('v1b3.agentSettings.machinesScopeAll')}</span>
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
                  <span className="font-mono">{m.name}</span>
                </label>
              );
            })}
            {machines.length === 0 ? (
              <span className="self-center text-[11px] text-[var(--fg-tertiary)]">
                {t('v1b3.agentSettings.machinesScopeAll')}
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
    </div>
  );
}
