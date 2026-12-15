import { useComputeCopy } from './copy';
import { Link } from 'react-router';
import { CheckCircle2, ExternalLink, ShieldAlert } from 'lucide-react';
import type { MachineReplacementPreview, MachineScopeHandoffItem, PlacementHandoffItem } from '@shared/machine-replacement.ts';
import { useI18n } from '@/lib/i18n';
import { V1Badge, V1Button } from '../primitives';

export function MachineReplaceHandoffs({
  scopeHandoffs,
  placementHandoffs,
  desktopRevokeCount,
  desktopRevokeUnavailable,
  disabled,
  stagingScope,
  approvingProposalId,
  onStageScopeProposals,
  onApproveScopeProposal,
  onCloseDialog,
}: {
  scopeHandoffs: readonly MachineScopeHandoffItem[];
  placementHandoffs: readonly PlacementHandoffItem[];
  desktopRevokeCount?: number;
  desktopRevokeUnavailable?: boolean;
  disabled: boolean;
  stagingScope: boolean;
  approvingProposalId: string | null;
  onStageScopeProposals: () => void;
  onApproveScopeProposal: (proposalId: string) => void;
  onCloseDialog: () => void;
}) {
  const { t } = useI18n();
  const hasUnstagedScope = scopeHandoffs.some((h) => !h.proposal_id || h.proposal_status !== 'pending');

  return (
    <>
      {(desktopRevokeCount ?? 0) > 0 ? (
        <div
          data-testid="desktop-revoke-summary"
          className="grid gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--state-waiting)] bg-[var(--state-waiting-soft)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
              <ShieldAlert className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
              <span>{t('mach.replace.desktopRevokeTitle', { count: desktopRevokeCount! })}</span>
            </div>
            <V1Badge tone={desktopRevokeUnavailable ? 'failed' : 'waiting'}>
              {t(desktopRevokeUnavailable ? 'mach.replace.desktopRevokeBlockedBadge' : 'mach.replace.desktopRevokeConfirmBadge')}
            </V1Badge>
          </div>
          <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('mach.replace.desktopRevokeNote')}</p>
        </div>
      ) : null}

      {scopeHandoffs.length > 0 ? (
        <div
          data-testid="machine-scope-l2-handoffs"
          className="grid gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--state-waiting)] bg-[var(--state-waiting-soft)] p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
              <ShieldAlert className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
              <span>{t('mach.replace.scopeHandoffTitle', { count: scopeHandoffs.length })}</span>
            </div>
            {hasUnstagedScope ? (
              <V1Button
                type="button"
                size="xs"
                variant="primary"
                className="max-sm:min-h-[44px]"
                disabled={disabled || stagingScope || approvingProposalId !== null}
                onClick={onStageScopeProposals}
              >
                {stagingScope ? t('mach.replace.scopeStagingBtn') : t('mach.replace.scopeStageBtn')}
              </V1Button>
            ) : null}
          </div>
          <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('mach.replace.scopeHandoffNote')}</p>
          <ul className="grid gap-1.5">
            {scopeHandoffs.map((handoff) => {
              const approvingThis = approvingProposalId === handoff.proposal_id;
              return (
                <li
                  key={handoff.project_id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] bg-[var(--surface-primary)] px-2.5 py-2"
                >
                  <div className="grid min-w-0 gap-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-[var(--fg-primary)]">{handoff.project_name}</span>
                      <V1Badge tone={handoff.widens_all ? 'failed' : 'waiting'}>
                        {t('mach.replace.scopeActionBadge')}
                      </V1Badge>
                      {handoff.widens_all ? (
                        <V1Badge tone="failed">{t('mach.replace.scopeWidenBadge')}</V1Badge>
                      ) : null}
                    </div>
                    <p className="text-[11px] text-[var(--fg-secondary)]">
                      {handoff.machines_action === 'replace'
                        ? t('mach.replace.scopeReplace')
                        : handoff.machines_action === 'remove'
                          ? t('mach.replace.scopeRemove', { count: handoff.after_machines.length })
                          : t('mach.replace.scopeWidenAll')}
                    </p>
                  </div>
                  <div className="flex flex-none items-center gap-1.5">
                    {handoff.proposal_id && handoff.proposal_status === 'pending' ? (
                      <V1Button
                        type="button"
                        size="xs"
                        variant={handoff.widens_all ? 'danger' : 'primary'}
                        className="max-sm:min-h-[44px]"
                        disabled={disabled || stagingScope || approvingProposalId !== null}
                        onClick={() => onApproveScopeProposal(handoff.proposal_id!)}
                      >
                        {approvingThis ? t('mach.replace.scopeApprovingBtn') : t('mach.replace.scopeApproveBtn')}
                      </V1Button>
                    ) : handoff.proposal_status === 'applied' ? (
                      <V1Badge tone="success">
                        <CheckCircle2 className="mr-1 inline size-3" aria-hidden="true" />
                        {t('mach.replace.scopeApprovedBadge')}
                      </V1Badge>
                    ) : (
                      <V1Badge tone="neutral">{t('mach.replace.scopeNotStaged')}</V1Badge>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {placementHandoffs.length > 0 ? (
        <div
          data-testid="placement-l2-handoffs"
          className="grid gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--state-waiting)] bg-[var(--state-waiting-soft)] p-3"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
            <ShieldAlert className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
            <span>{t('mach.replace.placementHandoffTitle', { count: placementHandoffs.length })}</span>
          </div>
          <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('mach.replace.placementNote')}</p>
          <ul className="grid gap-1.5">
            {placementHandoffs.map((handoff) => {
              const label = handoff.scope_kind === 'lead'
                ? `${handoff.project_name} / ${handoff.lead_name}`
                : handoff.project_name;
              return (
                <li
                  key={`${handoff.scope_kind}:${handoff.project_id}:${handoff.lead_id ?? 'router'}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] bg-[var(--surface-primary)] px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-[var(--fg-primary)]">{label}</span>
                    <V1Badge tone={handoff.local_access === 'controller' ? 'failed' : 'waiting'}>
                      {handoff.local_access === 'controller'
                        ? t('mach.replace.placementControllerBadge')
                        : t('mach.replace.placementReadonlyBadge')}
                    </V1Badge>
                  </div>
                  <Link
                    to={`/agents/${encodeURIComponent(handoff.project_id)}/settings?section=execution`}
                    onClick={onCloseDialog}
                    className="inline-flex min-h-[44px] sm:min-h-[28px] items-center gap-1 font-medium text-[var(--accent-fg)] underline-offset-2 hover:underline"
                  >
                    <span>{t('mach.replace.placementHandoffLink')}</span>
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </>
  );
}

export function MachineReplaceConfirmations({
  preview,
  disabled,
  confirmL2,
  confirmOfflineRisk,
  confirmWiden,
  confirmDefaultChange,
  onConfirmL2,
  onConfirmOfflineRisk,
  onConfirmWiden,
  onConfirmDefaultChange,
}: {
  preview: MachineReplacementPreview;
  disabled: boolean;
  confirmL2: boolean;
  confirmOfflineRisk: boolean;
  confirmWiden: boolean;
  confirmDefaultChange: boolean;
  onConfirmL2: (checked: boolean) => void;
  onConfirmOfflineRisk: (checked: boolean) => void;
  onConfirmWiden: (checked: boolean) => void;
  onConfirmDefaultChange: (checked: boolean) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <div className="grid gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-3 text-[11.5px] text-[var(--fg-secondary)]">
        <div className="flex items-center gap-1.5 font-medium text-[var(--fg-primary)]">
          <CheckCircle2 className="size-3.5 flex-none text-[var(--state-ok)]" aria-hidden="true" />
          <span>
            {t('mach.replace.historyNote', {
              runs: preview.historical_summary.total_runs_on_old,
              tasks: preview.historical_summary.completed_tasks_on_old,
            })}
          </span>
        </div>
        <p className="font-medium text-[var(--fg-primary)]">{t('mach.replace.notCopiedTitle')}</p>
        <ul className="grid list-disc gap-0.5 pl-4">
          {preview.not_copied.map((line) => <li key={line}>{line}</li>)}
        </ul>
      </div>

      <div className="grid gap-2 border-t border-[var(--border-subtle)] pt-3">
        {preview.requires_l2_confirm ? (
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={confirmL2}
              disabled={disabled}
              onChange={(e) => onConfirmL2(e.target.checked)}
              className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
            />
            <span className="font-medium text-[var(--fg-primary)]">{t('mach.replace.l2ConfirmCheck')}</span>
          </label>
        ) : null}

        {preview.requires_offline_output_ack ? (
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={confirmOfflineRisk}
              disabled={disabled}
              onChange={(e) => onConfirmOfflineRisk(e.target.checked)}
              className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
            />
            <span className="font-medium text-[var(--fg-primary)]">{t('mach.replace.offlineRiskCheck')}</span>
          </label>
        ) : null}

        {preview.widen_projects.length > 0 ? (
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={confirmWiden}
              disabled={disabled}
              onChange={(e) => onConfirmWiden(e.target.checked)}
              className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
            />
            <span className="font-medium text-[var(--state-waiting)]">
              {t('mach.replace.widenConfirmCheck', { names: preview.widen_projects.map((p) => p.project_name).join('、') })}
            </span>
          </label>
        ) : null}

        {preview.default_source_changes.length > 0 ? (
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              checked={confirmDefaultChange}
              disabled={disabled}
              onChange={(e) => onConfirmDefaultChange(e.target.checked)}
              className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
            />
            <span className="font-medium text-[var(--state-waiting)]">
              {t('mach.replace.defaultConfirmCheck', { names: preview.default_source_changes.map((d) => d.project_name).join('、') })}
            </span>
          </label>
        ) : null}
      </div>
    </>
  );
}

export function ImpactSummary({ preview }: { preview: MachineReplacementPreview }) {
  const copy = useComputeCopy();
  const old = preview.old_registration;
  const folders = preview.projects.flatMap(p => p.folder_sources);
  return <section className="grid gap-1.5 leading-relaxed text-[var(--fg-secondary)]" data-replacement-impact>
    <strong className="text-[var(--fg-primary)]">{copy('compute.workspace.impact', {
      projects: preview.projects.length, folders: folders.length, defaults: folders.filter(s => s.is_default).length,
    })}</strong>
    <p>{copy('compute.workspace.local')} · {old.machine_logins.map(l => l.executor).join(' / ') || copy('compute.workspace.none')}</p>
    <p>{copy('compute.workspace.work', { active: old.active_runs, reported: old.reported_runs, unknown: old.reported_unknown, unread: old.unread_runs })}</p>
    {!preview.retire_old && old.kind === 'active' ? <p>{copy('compute.workspace.keep')}</p>
      : old.kind === 'active' && !old.connected && <p>{copy('compute.workspace.offline')}</p>}
  </section>;
}
