// Unified executor probe status labeler and repair/bootstrap card shared across
// Compute fleet views, Machine executor lists, Router repair, and Task Diagnostics.
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, Copy, RefreshCw, Terminal, Wrench } from 'lucide-react';
import type { TaskRepairSuggestion } from '@shared/executor-updates.ts';
import { ApiError, operationKey, privatePost as post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { invalidateDomains } from '@/lib/query-bus';
import type { MachineExecutor } from '@/lib/types';
import { V1Badge, V1Button, V1ConfirmDialog } from '../primitives';

type Translate = (key: string, params?: Record<string, string | number>) => string;

// Never report a runtime/permission/timeout/launch/version failure or desktop-only app as "not installed".
export function missingExecutorLabel(reported: Pick<MachineExecutor, 'installed' | 'probe_failure' | 'worker_issue' | 'desktop_present'> | undefined, t: Translate): string {
  if (!reported || reported.installed) return t('mach.exec.notReported');
  if (reported.worker_issue === 'runtime') return t('mach.probe.runtimeMissing');
  if (reported.worker_issue === 'denied') return t('mach.probe.denied');
  if (reported.probe_failure === 'timeout') return t('mach.probe.timeout');
  if (reported.probe_failure === 'launch') return t('mach.probe.launchFailed');
  if (reported.probe_failure === 'version') return t('mach.probe.versionFailed');
  if (reported.worker_issue === 'gui' || reported.desktop_present) return t('mach.probe.desktopOnly');
  return t(reported.probe_failure === 'missing' ? 'mach.exec.notInstalled' : 'mach.repair.unverified');
}

function channelLabel(item: Pick<TaskRepairSuggestion, 'action' | 'channel'>, t: Translate): string {
  if (item.action === 'local_bootstrap' || item.channel === 'local_minimal_bootstrap') {
    return t('mach.repair.channelLocalBootstrap');
  }
  if (item.channel === 'assisted_ssh') return t('mach.repair.channelAssistedSsh');
  return t('mach.repair.channelDirect');
}

function LocalBootstrapGuide({ commands }: { commands: readonly string[] }) {
  const { t } = useI18n();
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  async function copyCommand(text: string, idx: number) {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedIdx(idx);
      window.setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 2000);
    } catch {
      /* clipboard may be unavailable in non-secure test contexts */
    }
  }

  return (
    <div className="mt-2 flex min-w-0 flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-2">
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--fg-secondary)]">
        <Terminal className="size-3.5 flex-none" aria-hidden="true" />
        <span>{t('mach.repair.bootstrapTitle')}</span>
      </div>
      {commands.length > 0 ? (
        <ul className="flex min-w-0 flex-col gap-1.5">
          {commands.map((cmd, idx) => (
            <li
              key={`${idx}:${cmd}`}
              className="flex min-w-0 flex-col gap-1.5 rounded-[var(--radius-v1-xs)] bg-[var(--surface-muted)] px-2.5 py-2 sm:flex-row sm:items-center sm:justify-between"
            >
              <code
                translate="no"
                tabIndex={0}
                aria-label={t('mach.repair.bootstrapTitle')}
                className="min-w-0 flex-1 select-all break-words [overflow-wrap:anywhere] font-mono text-[11px] leading-[1.5] text-[var(--fg-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                {cmd}
              </code>
              <V1Button
                size="xs"
                variant="ghost"
                className="min-h-11 min-w-11 self-end flex-none touch-manipulation sm:min-h-7 sm:min-w-7 sm:self-center"
                aria-label={`${t('mach.repair.copyCmd')}: ${cmd}`}
                onClick={() => void copyCommand(cmd, idx)}
              >
                {copiedIdx === idx ? (
                  <>
                    <Check className="size-3" aria-hidden="true" />
                    <span>{t('mach.repair.copied')}</span>
                  </>
                ) : (
                  <>
                    <Copy className="size-3" aria-hidden="true" />
                    <span>{t('mach.repair.copyCmd')}</span>
                  </>
                )}
              </V1Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ExecutorRepairCard({
  suggestions,
  taskId,
  taskRevision,
  projectName,
  onCompleted,
}: {
  suggestions: readonly TaskRepairSuggestion[];
  taskId?: string | null;
  taskRevision?: number | null;
  projectName?: string;
  onCompleted?: () => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const unresolved = useRef(new Map<string, string>());
  const [confirming, setConfirming] = useState<TaskRepairSuggestion | null>(null);
  const [autoRecover, setAutoRecover] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'status' | 'error'; text: string } | null>(null);

  if (suggestions.length === 0) return null;

  function openConfirm(target: TaskRepairSuggestion) {
    // Explicit opt-in MUST start unchecked every time the confirmation dialog opens.
    setAutoRecover(false);
    setConfirming(target);
  }

  function closeConfirm() {
    setConfirming(null);
    setAutoRecover(false);
  }

  async function runRepair(target: TaskRepairSuggestion) {
    if (!target.plan_key || (target.action !== 'install' && target.action !== 'repair')) return;
    const key = `${target.machine_uid}::${target.executor}`;
    const optInRecover = Boolean(taskId && target.can_auto_recover && autoRecover);
    // An unreadable response may follow a durable commit. Keep its request id until a definite answer.
    const intent = JSON.stringify([key, target.project_id, target.action, target.channel, target.helper_machine_id,
      target.plan_key, target.before_version, taskId, taskRevision, target.scope_digest, target.blocked_epoch, optInRecover]);
    const requestId = unresolved.current.get(intent) ?? operationKey();
    unresolved.current.set(intent, requestId);
    setBusyKey(key);
    setNotice(null);
    try {
      const res = await post<{ queued?: unknown[] }>('/api/executors/updates/run', {
        repair: {
          project_id: target.project_id,
          machine_id: target.machine_id,
          machine_uid: target.machine_uid,
          executor: target.executor,
          mode: target.action,
          channel: target.channel === 'assisted_ssh' ? 'assisted_ssh' : 'direct',
          before_version: target.before_version ?? null,
          plan_key: target.plan_key,
          access: target.access ?? 'none',
          scope_digest: target.scope_digest,
          request_id: requestId,
          auto_recover_on_recheck: optInRecover,
          ...(target.report_at ? { report_at: target.report_at } : {}),
          ...(typeof target.blocked_epoch === 'number' ? { blocked_epoch: target.blocked_epoch } : {}),
          ...(taskId ? { task_id: taskId } : {}),
          ...(typeof taskRevision === 'number' ? { task_revision: taskRevision } : {}),
          ...(target.channel === 'assisted_ssh' && target.helper_machine_id
            ? { assist: { helper_id: target.helper_machine_id, action: 'controlled_install_trigger', host_key_sha256: '', expires_at: '' } }
            : {}),
        },
      });
      unresolved.current.delete(intent);
      if (!Array.isArray(res?.queued) || res.queued.length === 0) {
        setNotice({ kind: 'error', text: t('mach.repair.notSubmitted') });
        closeConfirm();
        return;
      }
      setNotice({
        kind: 'status',
        text: t(optInRecover ? 'mach.repair.submittedWithRecover' : 'mach.repair.submitted', { machine: target.machine_id }),
      });
      closeConfirm();
      await invalidateDomains(client, ['machines', 'tasks']);
      onCompleted?.();
    } catch (err) {
      const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
      if (refused) unresolved.current.delete(intent);
      if (refused && err.status === 409) {
        const code = typeof err.body.code === 'string' ? err.body.code : '';
        setNotice({
          kind: 'error',
          text: code === 'PLAN_STALE_OR_NOT_ELIGIBLE' ? t('mach.repair.planStale') : t('mach.repair.conflictActive'),
        });
      } else {
        setNotice({ kind: 'error', text: t(refused ? 'mach.repair.declined' : 'mach.repair.unknown') });
      }
      closeConfirm();
    } finally {
      setBusyKey(null);
    }
  }

  async function recheckMachine(machineId: string) {
    const key = `check:${machineId}`;
    setBusyKey(key);
    setNotice(null);
    try {
      const result = await post<{ reachable?: boolean }>(`/api/machines/${encodeURIComponent(machineId)}/check`, {});
      if (!result.reachable) {
        setNotice({ kind: 'error', text: t('mach.repair.readFailed') });
        return;
      }
      setNotice({ kind: 'status', text: t('mach.repair.recheckDone', { machine: machineId }) });
      await invalidateDomains(client, ['machines', 'tasks']);
      onCompleted?.();
    } catch {
      setNotice({ kind: 'error', text: t('mach.repair.readFailed') });
    } finally {
      setBusyKey(null);
    }
  }

  const confirmActionVerb = confirming
    ? confirming.action === 'repair'
      ? t('mach.repair.verbRepair')
      : confirming.channel === 'assisted_ssh'
        ? t('mach.repair.verbAssist')
        : t('mach.repair.verbInstall')
    : '';

  return (
    <section
      data-slot="v1-executor-repair-card"
      aria-label={t('mach.repair.cardTitle')}
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--surface-elevated)] p-3.5 text-xs"
    >
      <div className="flex items-start gap-2">
        <Wrench className="mt-0.5 size-3.5 flex-none text-[var(--state-waiting)]" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h3 className="text-xs font-semibold text-[var(--fg-primary)] text-balance">{t('mach.repair.cardTitle')}</h3>
          <p className="text-[11px] leading-[1.5] text-[var(--fg-secondary)]">{t(taskId ? 'mach.repair.cardDesc' : 'mach.repair.machineDesc')}</p>
        </div>
      </div>

      {notice ? (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className={
            notice.kind === 'error'
              ? 'rounded-[var(--radius-v1-xs)] border border-[var(--failed-border)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-[11px] text-[var(--state-failed)]'
              : 'rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-2.5 py-1.5 text-[11px] text-[var(--fg-primary)]'
          }
        >
          {notice.text}
        </p>
      ) : null}

      <ul className="flex min-w-0 flex-col divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
        {suggestions.map((item) => {
          const itemKey = `${item.machine_uid}::${item.executor}`;
          const providerName = providerLabelOf(item.executor);
          const actionable = item.action === 'install' || item.action === 'repair';
          const missingProof = actionable && !projectName && (!taskId || !item.scope_digest);
          const canExecute = actionable && !missingProof && Boolean(item.plan_key);
          const isItemBusy = busyKey === itemKey || busyKey === `check:${item.machine_id}`;
          const actionText = item.action === 'repair'
            ? t('mach.repair.actionRepair')
            : item.channel === 'assisted_ssh'
              ? t('mach.repair.actionAssist')
              : t('mach.repair.actionInstall');

          return (
            <li key={itemKey} data-repair-target={itemKey} className="flex min-w-0 flex-col gap-2 py-2.5 first:pt-2.5 last:pb-0">
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span translate="no" className="font-medium text-[var(--fg-primary)] break-words">
                      {item.machine_id}
                    </span>
                    <span className="text-[var(--fg-tertiary)]">·</span>
                    <span translate="no" className="font-medium text-[var(--fg-primary)]">
                      {providerName}
                    </span>
                    <V1Badge tone={item.action === 'local_bootstrap' || item.channel === 'local_minimal_bootstrap' ? 'neutral' : 'waiting'}>
                      {channelLabel(item, t)}
                    </V1Badge>
                  </div>
                  <p className="text-[11px] leading-[1.45] text-[var(--fg-secondary)] break-words">{item.reason}</p>
                  {missingProof && <p role="status">{t('mach.repair.unverified')}</p>}
                  {item.access === 'managed' ? <p>{t('mach.repair.managed')}</p> : item.login_required_after_install ? (
                    <p className="text-[11px] text-[var(--fg-tertiary)]">{t('mach.repair.loginAfterNote')}</p>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {canExecute ? (
                    <V1Button
                      size="xs"
                      variant="primary"
                      className="min-h-11 touch-manipulation"
                      disabled={Boolean(busyKey)}
                      onClick={() => openConfirm(item)}
                    >
                      {busyKey === itemKey ? t('mach.repair.submitting') : actionText}
                    </V1Button>
                  ) : null}
                  <V1Button
                    size="xs"
                    variant="secondary"
                    className="min-h-11 touch-manipulation"
                    disabled={Boolean(busyKey)}
                    onClick={() => void recheckMachine(item.machine_id)}
                  >
                    <RefreshCw className="size-3" aria-hidden="true" />
                    <span>{isItemBusy && busyKey === `check:${item.machine_id}` ? t('mach.repair.rechecking') : t('mach.repair.actionRecheck')}</span>
                  </V1Button>
                </div>
              </div>

              {item.action === 'local_bootstrap' && item.local_bootstrap_steps ? (
                <LocalBootstrapGuide commands={item.local_bootstrap_steps} />
              ) : null}
            </li>
          );
        })}
      </ul>

      <V1ConfirmDialog
        open={Boolean(confirming)}
        onClose={closeConfirm}
        title={confirming ? t('mach.repair.confirmTitle', {
          action: confirmActionVerb,
          executor: providerLabelOf(confirming.executor),
          machine: confirming.machine_id,
        }) : ''}
        description={confirming ? t('mach.repair.confirmDesc', {
          machine: confirming.machine_id,
          channel: channelLabel(confirming, t),
        }) : ''}
        confirmLabel={t('mach.repair.confirmBtn')}
        busy={Boolean(busyKey)}
        onConfirm={() => { if (confirming) void runRepair(confirming); }}
      >
        {projectName && <p className="wrap-anywhere text-sm">{t('mach.repair.chooseProject')} · {projectName}</p>}
        {confirming && taskId && confirming.can_auto_recover ? (
          <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-[var(--radius-v1-xs)] border border-[var(--border-subtle)] bg-[var(--surface-muted)] px-3 py-2.5 text-xs text-[var(--fg-primary)]">
            <input
              type="checkbox"
              data-slot="v1-repair-auto-recover-toggle"
              checked={autoRecover}
              disabled={Boolean(busyKey)}
              onChange={(e) => setAutoRecover(e.target.checked)}
              className="mt-0.5 size-4 flex-none accent-[var(--accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="font-medium leading-4">{t('mach.repair.autoRecoverLabel')}</span>
              <span className="text-[11px] leading-4 text-[var(--fg-secondary)]">{t('mach.repair.autoRecoverHint')}</span>
            </span>
          </label>
        ) : null}
      </V1ConfirmDialog>
    </section>
  );
}
