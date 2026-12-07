// PR-A3 exclusive mount point: Adaptive Broken-Axis Timeline + Trigger management drawer.
// Replaced in place by PR-A3 without modifying `routes.tsx`.
import { useQuery } from '@tanstack/react-query';
import { Clock } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { overviewQuery } from '@/lib/queries';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';
import type { V1TimelinePanelProps } from '../types.ts';

export function V1TimelinePanel({ projectId, leadId, compact = false }: V1TimelinePanelProps) {
  const { t } = useI18n();
  const { data: overview } = useQuery(overviewQuery);
  const scheduled = overview?.counts.scheduled ?? 0;

  return (
    <V1Panel
      data-slot="v1-timeline-stub"
      data-project-scope={projectId ? 'project' : 'global'}
      data-lead-scope={leadId ? 'filtered' : 'all'}
      title={t('v1.stub.timelineTitle')}
      description={compact ? undefined : t('v1.stub.timelineDesc')}
      action={(
        <div className="flex items-center gap-1.5">
          <V1StatusBadge
            tone="info"
            icon={<Clock className="size-3 flex-none" strokeWidth={1.5} aria-hidden="true" />}
            label={t('v1.stub.connectedBadge')}
          />
          {scheduled > 0 ? (
            <V1CountBadge tone="warn" value={scheduled} label={t('v1.stub.dispatchScheduled')} />
          ) : null}
        </div>
      )}
    >
      <p style={{ color: 'var(--fg-secondary)' }} className="text-[13px] leading-[19px]">
        {t('v1.stub.timelineDesc')}
      </p>
    </V1Panel>
  );
}

export default V1TimelinePanel;
