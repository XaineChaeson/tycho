// PR-A5 exclusive mount point: Project Chat Workspace (`#/v1/projects/:id/chat`).
// Replaced in place by PR-A5 without modifying `routes.tsx`.
import { Link } from 'react-router';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { V1CountBadge, V1Panel, V1StatusBadge } from '../primitives.tsx';
import { useV1ProjectWorkspace } from '../project-workspace.tsx';

export function V1ChatPage() {
  const { t } = useI18n();
  const { project, leads, leadId } = useV1ProjectWorkspace();
  const encodedId = encodeURIComponent(project.id);
  const selectedLead = leadId ? leads.find((item) => item.id === leadId) ?? null : null;

  return (
    <div data-slot="v1-chat-stub" className="v1-scroller flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-5">
      {leads.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Link
            to={`/v1/projects/${encodedId}/chat`}
            style={{
              backgroundColor: !leadId ? 'var(--accent-soft)' : 'var(--bg-surface)',
              borderColor: !leadId ? 'var(--accent-border)' : 'var(--border-default)',
              color: !leadId ? 'var(--accent-fg)' : 'var(--fg-secondary)',
            }}
            className="inline-flex min-h-[28px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 text-[12px] leading-[16px] font-medium no-underline"
          >
            <span>{t('v1.project.rootLead')}</span>
          </Link>
          {leads.map((lead) => {
            const active = lead.id === leadId;
            return (
              <Link
                key={lead.id}
                to={`/v1/projects/${encodedId}/chat?lead=${encodeURIComponent(lead.id)}`}
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                  borderColor: active ? 'var(--accent-border)' : 'var(--border-default)',
                  color: active ? 'var(--accent-fg)' : 'var(--fg-secondary)',
                }}
                className={cn(
                  'inline-flex min-h-[28px] items-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 text-[12px] leading-[16px] font-medium no-underline',
                )}
              >
                <span>{lead.name}</span>
                {lead.active_tasks > 0 ? <V1CountBadge tone="running" value={lead.active_tasks} /> : null}
              </Link>
            );
          })}
        </div>
      ) : null}

      <V1Panel
        title={t('v1.project.tabChat')}
        description={t('v1.stub.chatDesc')}
        action={<V1StatusBadge tone="running" label={t('v1.stub.connectedBadge')} />}
      >
        <p style={{ color: 'var(--fg-secondary)' }} className="text-[13px] leading-[19px]">
          {selectedLead
            ? t('v1.stub.chatLeadSelected', { name: selectedLead.name })
            : `${project.name} · ${t('v1.project.rootLead')}`}
        </p>
      </V1Panel>
    </div>
  );
}

export default V1ChatPage;
