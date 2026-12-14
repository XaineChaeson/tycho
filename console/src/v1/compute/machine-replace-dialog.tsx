import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { AlertTriangle, CheckCircle2, ExternalLink, FolderOpen, RefreshCw, ShieldAlert } from 'lucide-react';
import {
  folderDisplayTail,
  type FolderSourceImpact,
  type MachineReplacementApplyResult,
  type MachineReplacementMode,
  type MachineReplacementPreview,
  type ProjectReplacementImpact,
  type SoleMachineAction,
  type SourceReplacementAction,
  type SourceReplacementDecision,
} from '@shared/machine-replacement.ts';
import { DirPickerDialog } from '@/components/dir-picker';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { ApiError, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { Machine } from '@/lib/types';
import { humanizeDisplayPath, V1Badge, V1Button } from '../primitives';
import { machineLabel } from './machine-status';
import type { ReplacementTargetSpec } from './stale-registrations-section';

interface DirBrowseTarget {
  projectId: string;
  sourceId: string;
  initialPath: string;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `mrep-${crypto.randomUUID()}`;
  }
  return `mrep-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function pathBadgeTone(status: FolderSourceImpact['path_status']): 'success' | 'failed' | 'waiting' | 'neutral' {
  if (status === 'verified') return 'success';
  if (status === 'missing' || status === 'check_failed') return 'failed';
  if (status === 'unverified_offline') return 'waiting';
  return 'neutral';
}

export function MachineReplaceDialog({
  target,
  candidates,
  readOnly,
  onDone,
  onClose,
}: {
  target: ReplacementTargetSpec | null;
  candidates: readonly Machine[];
  readOnly: boolean;
  onDone: (result: MachineReplacementApplyResult) => Promise<void>;
  onClose: () => void;
}) {
  if (!target) return null;
  return (
    <MachineReplaceDialogBody
      key={`${target.oldUid}:${target.initialMode}`}
      target={target}
      candidates={candidates}
      readOnly={readOnly}
      onDone={onDone}
      onClose={onClose}
    />
  );
}

function MachineReplaceDialogBody({
  target,
  candidates,
  readOnly,
  onDone,
  onClose,
}: {
  target: ReplacementTargetSpec;
  candidates: readonly Machine[];
  readOnly: boolean;
  onDone: (result: MachineReplacementApplyResult) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const idPrefix = useId();
  const eligibleTargets = useMemo(
    () => candidates.filter((m) => m.uid !== target.oldUid),
    [candidates, target.oldUid],
  );
  const [mode, setMode] = useState<MachineReplacementMode>(target.initialMode);
  const [targetUid, setTargetUid] = useState<string>(() => {
    const online = candidates.filter((m) => m.uid !== target.oldUid && m.node.connected);
    return online.length === 1 ? online[0]!.uid : '';
  });
  const [retireOld, setRetireOld] = useState<boolean>(target.oldKind === 'active');
  const [sourceDecisions, setSourceDecisions] = useState<Record<string, { action: SourceReplacementAction; path?: string }>>({});
  const [draftPaths, setDraftPaths] = useState<Record<string, string>>({});
  const [soleDecisions, setSoleDecisions] = useState<Record<string, SoleMachineAction>>({});
  const [previewState, setPreviewState] = useState<{ requestKey: string; preview: MachineReplacementPreview } | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [confirmL2, setConfirmL2] = useState(false);
  const [confirmOfflineRisk, setConfirmOfflineRisk] = useState(false);
  const [confirmWiden, setConfirmWiden] = useState(false);
  const [confirmDefaultChange, setConfirmDefaultChange] = useState(false);
  const [browseTarget, setBrowseTarget] = useState<DirBrowseTarget | null>(null);
  const [recheckNonce, setRecheckNonce] = useState(0);

  const reqSeq = useRef(0);
  const idemKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const confirmedPlanRef = useRef<{ key: string; planId: string; idempotencyKey: string } | null>(null);

  const currentRequestPayload = useMemo(() => {
    const source_decisions: SourceReplacementDecision[] = Object.entries(sourceDecisions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => {
        const splitAt = key.indexOf(':');
        return {
          project_id: key.slice(0, splitAt),
          source_id: key.slice(splitAt + 1),
          action: val.action,
          ...(val.path !== undefined ? { path: val.path } : {}),
        };
      });
    const sole_machine_decisions = Object.entries(soleDecisions)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([project_id, action]) => ({ project_id, action }));
    return {
      old_uid: target.oldUid,
      mode,
      target_uid: mode === 'replace' && targetUid ? targetUid : null,
      retire_old: target.oldKind === 'active' ? retireOld : false,
      ...(source_decisions.length > 0 ? { source_decisions } : {}),
      ...(sole_machine_decisions.length > 0 ? { sole_machine_decisions } : {}),
    };
  }, [target.oldUid, target.oldKind, mode, targetUid, retireOld, sourceDecisions, soleDecisions]);

  const currentRequestKey = useMemo(() => JSON.stringify(currentRequestPayload), [currentRequestPayload]);
  const preview = previewState && previewState.requestKey === currentRequestKey ? previewState.preview : null;
  const hasUnsyncedDraft = useMemo(() => Object.keys(draftPaths).length > 0, [draftPaths]);

  // Fetch live preview whenever normalized inputs change or operator clicks Re-verify.
  // Immediately invalidates stale preview & resets all confirmation checkboxes so no
  // failed, late, or out-of-sync preview can ever be submitted.
  useEffect(() => {
    const seq = ++reqSeq.current;
    const reqKey = currentRequestKey;
    setLoading(true);
    setError(null);
    setStaleConflict(false);
    setPreviewState(null);
    confirmedPlanRef.current = null;
    setConfirmL2(false);
    setConfirmOfflineRisk(false);
    setConfirmWiden(false);
    setConfirmDefaultChange(false);

    void post<{ preview: MachineReplacementPreview }>('/api/machines/replacement/preview', currentRequestPayload)
      .then((res) => {
        if (seq !== reqSeq.current) return;
        setPreviewState({ requestKey: reqKey, preview: res.preview });
        if (idemKeyRef.current?.fingerprint !== res.preview.plan_fingerprint) {
          idemKeyRef.current = { fingerprint: res.preview.plan_fingerprint, key: makeIdempotencyKey() };
        }
      })
      .catch((err) => {
        if (seq !== reqSeq.current) return;
        setPreviewState(null);
        setError(messageOf(err));
      })
      .finally(() => {
        if (seq === reqSeq.current) setLoading(false);
      });
  }, [currentRequestKey, currentRequestPayload, recheckNonce]);

  const selectedTargetMachine = useMemo(
    () => eligibleTargets.find((m) => m.uid === targetUid) ?? null,
    [eligibleTargets, targetUid],
  );

  function updateSourceDecision(projectId: string, sourceId: string, patch: Partial<{ action: SourceReplacementAction; path: string }>, current: FolderSourceImpact) {
    const key = `${projectId}:${sourceId}`;
    setDraftPaths((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setSourceDecisions((prev) => {
      const existing = prev[key];
      return {
        ...prev,
        [key]: {
          action: patch.action ?? existing?.action ?? current.action,
          path: patch.path !== undefined ? patch.path : (existing?.path ?? current.mapped_path),
        },
      };
    });
  }

  const missingConfirmations = Boolean(
    preview && (
      (preview.requires_l2_confirm && !confirmL2)
      || (preview.requires_offline_output_ack && !confirmOfflineRisk)
      || (preview.widen_projects.length > 0 && !confirmWiden)
      || (preview.default_source_changes.length > 0 && !confirmDefaultChange)
    ),
  );

  const canSubmit = Boolean(
    preview
    && previewState?.requestKey === currentRequestKey
    && !hasUnsyncedDraft
    && preview.can_apply
    && !loading
    && !applying
    && !readOnly
    && !error
    && !staleConflict
    && !missingConfirmations,
  );

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSubmit || !preview) return;

    const widenIds = confirmWiden ? preview.widen_projects.map((p) => p.project_id) : [];
    const defaultIds = confirmDefaultChange ? preview.default_source_changes.map((d) => d.project_id) : [];
    const confirmKey = JSON.stringify({
      planId: preview.plan_id,
      fp: preview.plan_fingerprint,
      confirmL2,
      confirmOfflineRisk,
      widenIds,
      defaultIds,
    });

    const idem = idemKeyRef.current?.fingerprint === preview.plan_fingerprint
      ? idemKeyRef.current.key
      : makeIdempotencyKey();
    idemKeyRef.current = { fingerprint: preview.plan_fingerprint, key: idem };

    setApplying(true);
    setError(null);
    setStaleConflict(false);
    try {
      let planId = confirmedPlanRef.current?.key === confirmKey ? confirmedPlanRef.current.planId : null;
      let idempotencyKey = confirmedPlanRef.current?.key === confirmKey ? confirmedPlanRef.current.idempotencyKey : idem;

      if (!planId) {
        if (preview.confirmed) {
          planId = preview.plan_id;
        } else {
          const attested = await post<{ preview: MachineReplacementPreview }>('/api/machines/replacement/preview', {
            ...currentRequestPayload,
            confirm_l2_changes: confirmL2,
            acknowledge_offline_output_risk: confirmOfflineRisk,
            confirm_widen_projects: widenIds,
            confirm_default_changes: defaultIds,
            expected_decision_hash: preview.decision_hash,
            expected_state_fingerprint: preview.state_fingerprint,
          });
          planId = attested.preview.plan_id;
        }
        confirmedPlanRef.current = { key: confirmKey, planId, idempotencyKey };
      }

      // WP0 v72 strict contract: `/apply` accepts ONLY `{ plan_id, idempotency_key }`.
      const result = await post<MachineReplacementApplyResult>('/api/machines/replacement/apply', {
        plan_id: planId,
        idempotency_key: idempotencyKey,
      });
      await onDone(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        confirmedPlanRef.current = null;
        setStaleConflict(true);
      }
      setError(messageOf(err));
    } finally {
      setApplying(false);
    }
  }

  function pathStatusText(status: FolderSourceImpact['path_status']): string {
    switch (status) {
      case 'verified': return t('mach.replace.pathVerified');
      case 'missing': return t('mach.replace.pathMissing');
      case 'unverified_offline': return t('mach.replace.pathOffline');
      case 'not_checked': return t('mach.replace.pathPending');
      case 'check_failed': return t('mach.replace.pathFailed');
      case 'kept': return t('mach.replace.pathKept');
      case 'removed': return t('mach.replace.pathRemoved');
      default: return t('mach.replace.pathPending');
    }
  }

  function taskActionText(action: ProjectReplacementImpact['unfinished_tasks'][number]['action']): string {
    switch (action) {
      case 'blocked_active': return t('mach.replace.taskActive');
      case 'repin': return t('mach.replace.taskRepin');
      case 'keep_login_wait_reselect': return t('mach.replace.taskKeepLoginWait');
      case 'frozen_review': return t('mach.replace.taskFrozenReview');
      case 'blocked_unremapped': return t('mach.replace.taskBlocked');
      default: return t('mach.replace.taskHistory');
    }
  }

  const title = t(mode === 'replace' ? 'mach.replace.dialogTitleReplace' : 'mach.replace.dialogTitleRetire', { name: target.oldName });

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open && !applying) onClose(); }}>
        <DialogContent
            title={title}
            description={t('mach.replace.dialogDesc')}
            className="max-w-[min(720px,calc(100vw-2rem))]"
            footer={
              <>
                <V1Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="max-sm:min-h-[44px]"
                  disabled={applying}
                  onClick={onClose}
                >
                  {t('common.cancel')}
                </V1Button>
                <V1Button
                  type="submit"
                  form={`${idPrefix}-form`}
                  size="sm"
                  variant={mode === 'retire' ? 'danger' : 'primary'}
                  className="max-sm:min-h-[44px]"
                  disabled={!canSubmit}
                >
                  {applying
                    ? t('mach.replace.applying')
                    : mode === 'replace'
                      ? t('mach.replace.confirmReplace')
                      : target.oldKind === 'stale'
                        ? t('mach.replace.confirmCleanStale')
                        : t('mach.replace.confirmRetire')}
                </V1Button>
              </>
            }
          >
            <form id={`${idPrefix}-form`} onSubmit={(e) => void handleSubmit(e)} className="grid gap-4 text-xs">
              {/* Mode switcher */}
              <fieldset className="grid gap-2">
                <legend className="font-medium text-[var(--fg-primary)]">{t('mach.replace.modeLegend')}</legend>
                <div className="flex flex-wrap gap-2">
                  {(['replace', 'retire'] as const).map((option) => (
                    <label
                      key={option}
                      className="inline-flex min-h-[44px] sm:min-h-[36px] cursor-pointer items-center gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-3 py-1.5 text-xs text-[var(--fg-primary)] has-[:checked]:border-[var(--cta-bg)]"
                    >
                      <input
                        type="radio"
                        name={`${idPrefix}-mode`}
                        value={option}
                        checked={mode === option}
                        disabled={applying}
                        onChange={() => {
                          setMode(option);
                          setSourceDecisions({});
                          setConfirmWiden(false);
                          setConfirmDefaultChange(false);
                        }}
                        className="accent-[var(--cta-bg)]"
                      />
                      <span>{t(option === 'replace' ? 'mach.replace.modeReplace' : 'mach.replace.modeRetire')}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              {/* Target machine selector (replace mode) */}
              {mode === 'replace' ? (
                <div className="grid gap-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor={`${idPrefix}-target`} className="font-medium text-[var(--fg-primary)]">
                      {t('mach.replace.targetLabel')}
                    </label>
                    <V1Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="max-sm:min-h-[44px]"
                      disabled={loading || applying}
                      onClick={() => setRecheckNonce((n) => n + 1)}
                    >
                      <RefreshCw className="size-3" aria-hidden="true" />
                      <span>{t('mach.replace.recheckBtn')}</span>
                    </V1Button>
                  </div>
                  {eligibleTargets.length === 0 ? (
                    <p className="text-[var(--fg-secondary)]">{t('mach.replace.targetNone')}</p>
                  ) : (
                    <select
                      id={`${idPrefix}-target`}
                      name="target_uid"
                      value={targetUid}
                      disabled={applying}
                      onChange={(e) => {
                        setTargetUid(e.target.value);
                        setSourceDecisions({});
                      }}
                      className="min-h-[44px] sm:min-h-[36px] w-full rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--fg-primary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent-focus)]"
                    >
                      <option value="">{t('mach.replace.targetPlaceholder')}</option>
                      {eligibleTargets.map((m) => (
                        <option key={m.uid} value={m.uid}>
                          {machineLabel(m)} · {t(m.node.connected ? 'w3b.compute.online' : 'w3b.compute.offline')}
                          {m.node.platform ? ` (${m.node.platform})` : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              ) : (
                <div className="flex justify-end">
                  <V1Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={loading || applying}
                    onClick={() => setRecheckNonce((n) => n + 1)}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    <span>{t('mach.replace.recheckBtn')}</span>
                  </V1Button>
                </div>
              )}

              {target.oldKind === 'active' && mode === 'replace' ? (
                <label className="flex min-h-[44px] sm:min-h-[28px] cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={retireOld}
                    disabled={applying}
                    onChange={(e) => {
                      setDraftPaths({});
                      setRetireOld(e.target.checked);
                    }}
                    className="size-4 flex-none accent-[var(--cta-bg)]"
                  />
                  <span className="text-[var(--fg-primary)]">{t('mach.replace.retireOldCheck')}</span>
                </label>
              ) : null}

              {/* Loading / conflict / error feedback */}
              {loading ? (
                <p role="status" aria-live="polite" className="text-[var(--fg-secondary)]">
                  {t('mach.replace.loadingPreview')}
                </p>
              ) : null}

              {staleConflict ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--state-waiting)] bg-[var(--state-waiting-soft)] px-3 py-2 text-[var(--fg-primary)]">
                  <span>{t('mach.replace.staleBanner')}</span>
                  <V1Button type="button" size="xs" variant="secondary" onClick={() => setRecheckNonce((n) => n + 1)}>
                    {t('mach.replace.recheckBtn')}
                  </V1Button>
                </div>
              ) : null}

              {error && !staleConflict ? (
                <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-[var(--state-failed)] wrap-anywhere">
                  {humanizeDisplayPath(error)}
                </p>
              ) : null}

              {preview ? (
                <div className="grid gap-4">
                  {/* Blockers */}
                  {preview.blockers.length > 0 ? (
                    <div role="alert" className="grid gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--state-failed)] bg-[var(--state-failed-soft)] p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-[var(--state-failed)]">
                        <ShieldAlert className="size-3.5 flex-none" aria-hidden="true" />
                        <span>{t('mach.replace.blockersTitle')}</span>
                      </div>
                      <ul className="grid list-disc gap-1 pl-4 text-[var(--fg-primary)]">
                        {preview.blockers.map((item, idx) => (
                          <li key={`${item.code}-${idx}`}>{humanizeDisplayPath(item.message)}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {/* Warnings */}
                  {preview.warnings.length > 0 ? (
                    <div className="grid gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-section)] bg-[var(--surface-subtle)] p-3">
                      <div className="flex items-center gap-1.5 font-medium text-[var(--fg-primary)]">
                        <AlertTriangle className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
                        <span>{t('mach.replace.warningsTitle')}</span>
                      </div>
                      <ul className="grid list-disc gap-1 pl-4 text-[var(--fg-secondary)]">
                        {preview.warnings.map((item, idx) => (
                          <li key={`${item.code}-${idx}`}>{humanizeDisplayPath(item.message)}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {/* Independent placement handoff notice (R-02: never mutated by replacement) */}
                  {(preview.placement_handoffs?.length ?? 0) > 0 ? (
                    <div className="grid gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--state-waiting)] bg-[var(--state-waiting-soft)] p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-[var(--fg-primary)]">
                        <ShieldAlert className="size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
                        <span>{t('mach.replace.placementHandoffTitle', { count: preview.placement_handoffs.length })}</span>
                      </div>
                      <p className="text-[11.5px] text-[var(--fg-secondary)]">{t('mach.replace.placementNote')}</p>
                      <ul className="grid gap-1.5">
                        {preview.placement_handoffs.map((handoff) => {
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
                                onClick={onClose}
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

                  {/* Affected projects */}
                  <div className="grid gap-2">
                    <h3 className="font-semibold text-[var(--fg-primary)] tabular-nums">
                      {t('mach.replace.projectsTitle', { count: preview.projects.length })}
                    </h3>
                    {preview.projects.length === 0 ? (
                      <p className="text-[var(--fg-secondary)]">{t('mach.replace.noProjects')}</p>
                    ) : (
                      <div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)]">
                        {preview.projects.map((proj) => (
                          <div key={proj.project_id} className="grid gap-2.5 p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-semibold text-[var(--fg-primary)]">{proj.project_name}</span>
                              {proj.in_machines_list ? (
                                <V1Badge tone={proj.machines_action === 'widen_all' ? 'waiting' : 'neutral'}>
                                  {proj.machines_action === 'replace'
                                    ? t('mach.replace.scopeReplace')
                                    : proj.machines_action === 'remove'
                                      ? t('mach.replace.scopeRemove', { count: proj.other_valid_machines_count })
                                      : proj.machines_action === 'widen_all'
                                        ? t('mach.replace.scopeWidenAll')
                                        : t('mach.replace.scopeKeepRestricted')}
                                </V1Badge>
                              ) : null}
                            </div>

                            {/* Sole-machine decision in retire mode */}
                            {mode === 'retire' && proj.is_sole_machine ? (
                              <fieldset className="grid gap-1.5 rounded-[var(--radius-v1-sm)] bg-[var(--surface-subtle)] p-2.5">
                                <legend className="font-medium text-[var(--fg-primary)]">{t('mach.replace.soleLabel')}</legend>
                                <label className="inline-flex cursor-pointer items-center gap-2">
                                  <input
                                    type="radio"
                                    name={`${idPrefix}-sole-${proj.project_id}`}
                                    checked={(soleDecisions[proj.project_id] ?? 'keep_restricted') === 'keep_restricted'}
                                    onChange={() => setSoleDecisions((prev) => ({ ...prev, [proj.project_id]: 'keep_restricted' }))}
                                    className="accent-[var(--cta-bg)]"
                                  />
                                  <span>{t('mach.replace.scopeKeepRestricted')}</span>
                                </label>
                                <label className="inline-flex cursor-pointer items-center gap-2">
                                  <input
                                    type="radio"
                                    name={`${idPrefix}-sole-${proj.project_id}`}
                                    checked={soleDecisions[proj.project_id] === 'widen_all'}
                                    onChange={() => setSoleDecisions((prev) => ({ ...prev, [proj.project_id]: 'widen_all' }))}
                                    className="accent-[var(--cta-bg)]"
                                  />
                                  <span>{t('mach.replace.scopeWidenAll')}</span>
                                </label>
                              </fieldset>
                            ) : null}

                            {/* Folder sources */}
                            {proj.folder_sources.length > 0 ? (
                              <ul className="grid gap-2">
                                {proj.folder_sources.map((src) => {
                                  const key = `${proj.project_id}:${src.source_id}`;
                                  const pathInputId = `${idPrefix}-path-${key}`;
                                  const actionSelectId = `${idPrefix}-act-${key}`;
                                  return (
                                    <li key={src.source_id} className="grid gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] p-2.5">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                          {src.is_default ? <V1Badge tone="neutral">{t('mach.replace.folderDefault')}</V1Badge> : null}
                                          <code className="truncate font-mono text-[11px] text-[var(--fg-primary)]">
                                            {folderDisplayTail(src.path)}
                                          </code>
                                          <V1Badge tone={pathBadgeTone(src.path_status)}>{pathStatusText(src.path_status)}</V1Badge>
                                        </div>
                                        <div className="flex items-center gap-1.5">
                                          <label htmlFor={actionSelectId} className="sr-only">{t('mach.replace.folderActionLabel')}</label>
                                          <select
                                            id={actionSelectId}
                                            value={src.action}
                                            disabled={applying}
                                            onChange={(e) => updateSourceDecision(proj.project_id, src.source_id, { action: e.target.value as SourceReplacementAction }, src)}
                                            className="min-h-[44px] sm:min-h-[30px] rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2 py-1 text-xs text-[var(--fg-primary)]"
                                          >
                                            {mode === 'replace' ? <option value="remap">{t('mach.replace.folderRemap')}</option> : null}
                                            <option value="keep">{t('mach.replace.folderKeep')}</option>
                                            <option value="remove">{t('mach.replace.folderRemove')}</option>
                                          </select>
                                        </div>
                                      </div>

                                      {src.action === 'remap' ? (
                                        <div className="grid gap-1">
                                          <label htmlFor={pathInputId} className="text-[11px] text-[var(--fg-secondary)]">
                                            {t('mach.replace.folderPathLabel')}
                                          </label>
                                          <div className="flex flex-wrap items-center gap-2">
                                            <input
                                              id={pathInputId}
                                              type="text"
                                              spellCheck={false}
                                              autoComplete="off"
                                              value={draftPaths[key] ?? src.mapped_path}
                                              disabled={applying}
                                              onChange={(e) => {
                                                const nextVal = e.target.value;
                                                setConfirmL2(false);
                                                setConfirmOfflineRisk(false);
                                                setConfirmWiden(false);
                                                setConfirmDefaultChange(false);
                                                setDraftPaths((prev) => {
                                                  if (nextVal.trim() === src.mapped_path) {
                                                    const copy = { ...prev };
                                                    delete copy[key];
                                                    return copy;
                                                  }
                                                  return { ...prev, [key]: nextVal };
                                                });
                                              }}
                                              onBlur={(e) => {
                                                const nextPath = e.target.value.trim();
                                                setDraftPaths((prev) => {
                                                  if (!(key in prev)) return prev;
                                                  const copy = { ...prev };
                                                  delete copy[key];
                                                  return copy;
                                                });
                                                if (nextPath && nextPath !== src.mapped_path) {
                                                  updateSourceDecision(proj.project_id, src.source_id, { action: 'remap', path: nextPath }, src);
                                                }
                                              }}
                                              className="min-h-[44px] sm:min-h-[32px] min-w-0 flex-1 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-elevated)] px-2.5 py-1 font-mono text-xs text-[var(--fg-primary)]"
                                            />
                                            <V1Button
                                              type="button"
                                              size="xs"
                                              variant="secondary"
                                              className="max-sm:min-h-[44px]"
                                              disabled={applying || !selectedTargetMachine?.node.connected}
                                              onClick={() => setBrowseTarget({ projectId: proj.project_id, sourceId: src.source_id, initialPath: src.mapped_path })}
                                            >
                                              <FolderOpen className="size-3" aria-hidden="true" />
                                              <span>{t('mach.replace.folderBrowseBtn')}</span>
                                            </V1Button>
                                          </div>
                                          {key in draftPaths ? (
                                            <p className="text-[11px] text-[var(--state-waiting)]">{t('mach.replace.pathDraftUnsynced')}</p>
                                          ) : null}
                                          {src.path_error ? (
                                            <p className="text-[11px] text-[var(--state-failed)] wrap-anywhere">{humanizeDisplayPath(src.path_error)}</p>
                                          ) : null}
                                        </div>
                                      ) : null}
                                    </li>
                                  );
                                })}
                              </ul>
                            ) : null}

                            {(proj.old_login_refs?.length ?? 0) > 0 ? (
                              <p className="text-[11px] text-[var(--fg-secondary)]">
                                {t('mach.replace.loginRefsBadge', { names: proj.old_login_refs.map((l) => l.name).join('、') })}
                              </p>
                            ) : null}

                            {proj.placement_affected || proj.lead_impacts.length > 0 ? (
                              <p className="text-[11px] text-[var(--state-waiting)]">{t('mach.replace.placementNote')}</p>
                            ) : null}

                            {proj.unfinished_tasks.length > 0 ? (
                              <div className="grid gap-1">
                                <span className="text-[11px] font-medium text-[var(--fg-secondary)] tabular-nums">
                                  {t('mach.replace.tasksTitle', { count: proj.unfinished_tasks.length })}
                                </span>
                                <ul className="grid gap-1">
                                  {proj.unfinished_tasks.map((task) => (
                                    <li key={task.task_id} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                      <span className="truncate text-[var(--fg-primary)]">{humanizeDisplayPath(task.title)}</span>
                                      <V1Badge tone={task.action === 'blocked_active' || task.action === 'blocked_unremapped' ? 'failed' : 'neutral'}>
                                        {taskActionText(task.action)}
                                      </V1Badge>
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Historical attribution + never-copied security boundaries */}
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

                  {/* Explicit owner confirmations */}
                  <div className="grid gap-2 border-t border-[var(--border-subtle)] pt-3">
                    {preview.requires_l2_confirm ? (
                      <label className="flex cursor-pointer items-start gap-2">
                        <input
                          type="checkbox"
                          checked={confirmL2}
                          disabled={applying}
                          onChange={(e) => setConfirmL2(e.target.checked)}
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
                          disabled={applying}
                          onChange={(e) => setConfirmOfflineRisk(e.target.checked)}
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
                          disabled={applying}
                          onChange={(e) => setConfirmWiden(e.target.checked)}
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
                          disabled={applying}
                          onChange={(e) => setConfirmDefaultChange(e.target.checked)}
                          className="mt-0.5 size-4 flex-none accent-[var(--cta-bg)]"
                        />
                        <span className="font-medium text-[var(--state-waiting)]">
                          {t('mach.replace.defaultConfirmCheck', { names: preview.default_source_changes.map((d) => d.project_name).join('、') })}
                        </span>
                      </label>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </form>
          </DialogContent>
      </Dialog>

      {browseTarget && selectedTargetMachine ? (
        <DirPickerDialog
          open
          machineUid={selectedTargetMachine.uid}
          machineName={machineLabel(selectedTargetMachine)}
          initialPath={browseTarget.initialPath}
          onSelect={(selectedPath) => {
            const key = `${browseTarget.projectId}:${browseTarget.sourceId}`;
            setSourceDecisions((prev) => ({
              ...prev,
              [key]: { action: 'remap', path: selectedPath },
            }));
          }}
          onOpenChange={(open) => { if (!open) setBrowseTarget(null); }}
        />
      ) : null}
    </>
  );
}
