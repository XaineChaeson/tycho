// Worker task model selection hook: owns next-input selection, CAS optimistic concurrency
// (`expected_model_version` + `409 MODEL_SELECTION_STALE` refresh), and effective round summary.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ModelOption, RouterModel, RouterModelReceipt, RouterModelView, WorkerPendingRound } from '@shared/router-model';
import { useMounted } from '@/hooks/use-mounted';
import { api, ApiError, messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { humanizeDisplayPath } from '../primitives';
import { sameModelChoice } from './use-chat-model-choice';

export interface WorkerChoiceContext {
  liveRun?: { round: number; executor: string | null; worker_receipt?: RouterModelReceipt } | null;
  queuedRound?: WorkerPendingRound | null;
  queuedInputCount?: number;
  modelVersion?: number;
  onSaved?: (selection: RouterModel | null, version?: number) => void;
  onVersionStale?: () => void;
}

export function formatWorkerModel(selection: RouterModel | null | undefined, fallback: string): string {
  if (!selection) return fallback;
  return [selection.executor, selection.model, selection.effort]
    .filter(Boolean)
    .map((x) => humanizeDisplayPath(x!))
    .join(' · ') || fallback;
}

export interface ActiveWorkerRoundView {
  model: RouterModel | null;
  locked: boolean;
  label: string;
  fact: string;
  summaryLabel: string;
}

export interface TaskModelChoiceParams {
  url: string;
  initial?: RouterModelView;
  workerContext?: WorkerChoiceContext;
}

export function useTaskModelChoice({ url, initial, workerContext }: TaskModelChoiceParams) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState<{ executor: string; model?: ModelOption }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const queryKey = ['chat-choice', url, undefined] as const;

  const query = useQuery<RouterModelView>({
    queryKey,
    queryFn: ({ signal }) => api<RouterModelView>(url, { signal }),
    enabled: true,
    retry: false,
  });

  const view = query.data ?? initial;
  const selection = view?.selection;
  const current = selection?.executor ?? view?.executor;
  const defaultLabel = t('router.choice.default');
  const label = [current, view?.requested?.model, view?.requested?.effort]
    .filter(Boolean)
    .map((x) => humanizeDisplayPath(x!))
    .join(' · ') || defaultLabel;

  const groups = open ? view?.groups ?? [] : [];
  const group = groups.find((g) => g.executor === (browse?.executor ?? current)) ?? groups[0];
  const chosen = group?.executor === current ? group?.models.find((m) => m.id === view?.requested.model) : undefined;
  const draft = browse?.model;
  const expanded = draft && group?.models.includes(draft) ? draft : undefined;

  const queuedRound = workerContext ? (workerContext.queuedRound ?? view?.worker_effect?.queued_round ?? null) : null;
  const activeRound: ActiveWorkerRoundView | null = (() => {
    if (!workerContext) return null;
    if (workerContext.liveRun) {
      const rec = workerContext.liveRun.worker_receipt;
      const model: RouterModel | null = rec?.requested?.model
        ? { executor: rec.executor, model: rec.requested.model, ...(rec.requested.effort ? { effort: rec.requested.effort } : {}) }
        : null;
      const roundLabel = formatWorkerModel(model, defaultLabel);
      return {
        model,
        locked: true,
        label: roundLabel,
        fact: t('chat.taskRunningRound', { round: workerContext.liveRun.round, model: roundLabel }),
        summaryLabel: t('chat.taskSummaryRunning', { round: workerContext.liveRun.round }),
      };
    }
    if (!queuedRound) return null;
    const locked = queuedRound.locked ?? (
      queuedRound.source === 'retry'
      || queuedRound.source === 'input'
      || queuedRound.source === 'approval'
      || queuedRound.selection !== null
    );
    const roundLabel = formatWorkerModel(queuedRound.selection, defaultLabel);
    const factKey = queuedRound.source === 'retry'
      ? 'chat.taskRetryRound'
      : queuedRound.source === 'approval'
        ? 'chat.taskApprovalRound'
        : queuedRound.source === 'input'
          ? 'chat.taskHeadInputRound'
          : 'chat.taskQueuedRound';
    const summaryKey = queuedRound.source === 'retry'
      ? 'chat.taskSummaryRetry'
      : queuedRound.source === 'approval'
        ? 'chat.taskSummaryApproval'
        : queuedRound.source === 'input'
          ? 'chat.taskSummaryHeadInput'
          : 'chat.taskSummaryQueued';
    return {
      model: queuedRound.selection,
      locked,
      label: locked ? roundLabel : t('chat.taskDefaultUntilInput'),
      fact: t(factKey, { model: roundLabel }),
      summaryLabel: t(summaryKey),
    };
  })();

  const roundDiffers = Boolean(activeRound && !sameModelChoice(selection ?? null, activeRound.model));
  const roundNoticeText = activeRound
    ? (roundDiffers
      ? (activeRound.locked ? activeRound.fact + t('chat.taskRoundUnchanged') : t('chat.taskQueuedDefaultAdoptable'))
      : activeRound.fact)
    : null;

  async function select(value: RouterModel | null) {
    if (pending) return;
    setPending(true);
    setError('');
    const expectedVersion = view?.model_selection_version ?? workerContext?.modelVersion;
    try {
      const next = await put<RouterModelView>(url, {
        selection: value,
        ...(expectedVersion === undefined ? {} : { expected_model_version: expectedVersion }),
      });
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, next);
      if (mounted()) {
        setOpen(false);
        workerContext?.onSaved?.(next.selection, next.model_selection_version);
      }
    } catch (err) {
      if (mounted()) {
        setBrowse((active) => active && { executor: active.executor });
        const stale = err instanceof ApiError && err.status === 409 && err.body.code === 'MODEL_SELECTION_STALE';
        setError(stale ? t('chat.taskModelStalePicker') : messageOf(err));
        if (stale) workerContext?.onVersionStale?.();
        void query.refetch();
      }
    } finally {
      if (mounted()) setPending(false);
    }
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    setBrowse(undefined);
    setError('');
  }

  function notice(): string | null {
    if (pending || query.isFetching) return t('common.loading');
    if (error) return humanizeDisplayPath(error);
    if (view?.issue) return t(view.issue);
    if (view?.problem || query.error) return humanizeDisplayPath(view?.problem || messageOf(query.error));
    if (!group) return t('chat.empty');
    return !expanded && selection?.effort ? t('chat.effortReset') : null;
  }

  return {
    open,
    handleOpenChange,
    ready: true,
    pending,
    title: workerContext ? t('chat.taskPickAria') : t('chat.pick'),
    label,
    view,
    selection,
    groups,
    group,
    chosen,
    marked: chosen,
    expanded,
    setBrowse,
    select,
    activeRound,
    roundDiffers,
    roundNoticeText,
    notice: notice(),
    effortSelected: (model: ModelOption, effort: string) => model === chosen && effort === view?.requested.effort,
    resetDisabled: false,
    resetPressed: undefined,
  };
}
