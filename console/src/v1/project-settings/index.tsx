// PR-A6 exclusive mount point: Project Settings (`#/v1/projects/:id/settings`).
// Replaced in place by PR-A6 without modifying `routes.tsx`.
import { useI18n } from '@/lib/i18n';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';
import { useV1ProjectWorkspace } from '../project-workspace.tsx';

export function V1ProjectSettingsPage() {
  const { t } = useI18n();
  const { project } = useV1ProjectWorkspace();

  return (
    <div data-slot="v1-project-settings-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      <V1Panel
        title={t('v1.project.tabSettings')}
        description={t('v1.stub.settingsDesc')}
        action={<V1StatusBadge tone="info" label={t('v1.stub.connectedBadge')} />}
      >
        <dl className="grid grid-cols-3 gap-3 sm:max-w-[480px]">
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.settingsSources')}
            </dt>
            <dd>
              <V1CountBadge tone="idle" value={project.sources.length} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.settingsMachines')}
            </dt>
            <dd>
              <V1CountBadge tone="idle" value={project.machines.length} />
            </dd>
          </div>
          <div className="grid gap-1">
            <dt style={{ color: 'var(--fg-muted)' }} className="text-[12px] leading-[16px]">
              {t('v1.stub.settingsGrants')}
            </dt>
            <dd>
              <V1CountBadge tone="accent" value={project.grants?.length ?? 0} />
            </dd>
          </div>
        </dl>
      </V1Panel>
    </div>
  );
}

export default V1ProjectSettingsPage;
