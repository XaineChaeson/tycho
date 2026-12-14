import { ArrowRightLeft, History, Trash2 } from 'lucide-react';
import { staleDisplayName, type MachineReplacementMode, type StaleRegistrationSummary } from '@shared/machine-replacement.ts';
import { formatTime } from '@shared/time.ts';
import { useI18n } from '@/lib/i18n';
import { V1Badge, V1Button } from '../primitives';

export interface ReplacementTargetSpec {
  oldUid: string;
  oldName: string;
  oldKind: 'active' | 'stale';
  initialMode: MachineReplacementMode;
}

export function StaleRegistrationsSection({
  items,
  disabled,
  onOpen,
}: {
  items: readonly StaleRegistrationSummary[];
  disabled: boolean;
  onOpen: (target: ReplacementTargetSpec) => void;
}) {
  const { t } = useI18n();
  if (items.length === 0) return null;

  return (
    <section
      data-slot="v1-stale-registrations"
      aria-labelledby="v1-stale-registrations-heading"
      className="flex flex-col gap-3 py-5"
    >
      <div className="flex flex-col gap-1">
        <h2
          id="v1-stale-registrations-heading"
          className="text-sm font-semibold text-[var(--fg-primary)]"
        >
          {t('mach.replace.staleTitle')}
        </h2>
        <p className="max-w-[70ch] text-xs leading-relaxed text-[var(--fg-secondary)]">
          {t('mach.replace.staleDesc')}
        </p>
      </div>

      <ul className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)]">
        {items.map((item) => {
          const name = staleDisplayName(item, t('mach.replace.staleFallbackName'));
          return (
            <li
              key={item.uid}
              data-stale-uid={item.uid}
              className="flex flex-col gap-3 px-4 py-3.5 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <History className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
                  <span className="font-semibold text-[var(--fg-primary)] wrap-anywhere">
                    {t('mach.replace.staleName', { name })}
                  </span>
                  {item.deleted_at ? (
                    <span className="text-[11px] text-[var(--fg-secondary)] tabular-nums">
                      {t('mach.replace.staleDeletedAt', { at: formatTime(item.deleted_at) })}
                    </span>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                  {item.project_count > 0 ? (
                    <V1Badge tone="neutral">{t('mach.replace.refProjects', { count: item.project_count })}</V1Badge>
                  ) : null}
                  {item.sole_machine_project_count > 0 ? (
                    <V1Badge tone="waiting">{t('mach.replace.refSoleProjects', { count: item.sole_machine_project_count })}</V1Badge>
                  ) : null}
                  {item.folder_source_count > 0 ? (
                    <V1Badge tone="neutral">
                      {t('mach.replace.refFolders', { count: item.folder_source_count })}
                      {item.default_source_count > 0 ? ` · ${t('mach.replace.refDefaultFolders')}` : ''}
                    </V1Badge>
                  ) : null}
                  {item.unfinished_task_count > 0 ? (
                    <V1Badge tone="waiting">{t('mach.replace.refQueued', { count: item.unfinished_task_count })}</V1Badge>
                  ) : null}
                  {(item.desktop_client_count ?? 0) > 0 ? (
                    <V1Badge tone="waiting">{t('mach.replace.refDesktopClients', { count: item.desktop_client_count! })}</V1Badge>
                  ) : null}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {item.project_count > 0 || item.folder_source_count > 0 || item.unfinished_task_count > 0 ? (
                  <V1Button
                    size="xs"
                    variant="primary"
                    className="min-h-[36px] [@media(pointer:coarse)]:min-h-[44px]"
                    disabled={disabled}
                    onClick={() => onOpen({ oldUid: item.uid, oldName: name, oldKind: 'stale', initialMode: 'replace' })}
                  >
                    <ArrowRightLeft className="size-3" aria-hidden="true" />
                    <span>{t('mach.replace.staleAdoptBtn')}</span>
                  </V1Button>
                ) : null}
                <V1Button
                  size="xs"
                  variant={item.project_count === 0 && item.folder_source_count === 0 && item.unfinished_task_count === 0 ? 'primary' : 'secondary'}
                  className="min-h-[36px] [@media(pointer:coarse)]:min-h-[44px]"
                  disabled={disabled}
                  onClick={() => onOpen({ oldUid: item.uid, oldName: name, oldKind: 'stale', initialMode: 'retire' })}
                >
                  <Trash2 className="size-3" aria-hidden="true" />
                  <span>{t('mach.replace.staleCleanBtn')}</span>
                </V1Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
