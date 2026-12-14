// Lead/topic model selection hook: owns topic isolation, on-demand POST recheck,
// staleTime cache validation against the conversation's saved selection, and probe dedup.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import type { ModelOption, RouterModel, RouterModelView } from '@shared/router-model';
import { api, ApiError, messageOf, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, POLL_MS } from '@/lib/queries';
import { humanizeDisplayPath } from '../primitives';

export function sameModelChoice(a?: RouterModel | null, b?: RouterModel | null): boolean {
  return (a?.executor ?? null) === (b?.executor ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

export interface ChatModelChoiceParams {
  url: string;
  topic: string | null;
  savedProp?: RouterModel | null;
  modelVersion?: number;
  onCommitted?: (next: RouterModelView) => void;
  initial?: RouterModelView;
}

export function useChatModelChoice({ url, topic, savedProp, modelVersion, onCommitted, initial }: ChatModelChoiceParams) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState<{ executor: string; model?: ModelOption }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const ready = savedProp !== undefined || initial !== undefined;
  const requestedCheck = useRef<string | undefined>(undefined);
  const probe = useRef<Promise<RouterModelView> | undefined>(undefined);
  const queryKey = ['chat-choice', url, topic] as const;

  const query = useQuery<RouterModelView>({
    queryKey,
    queryFn: async ({ signal }) => {
      // A live invalidation restarts the query. Join the user's probe until the server has
      // rechecked its grant, instead of racing it with a read of the previous report.
      if (probe.current) return probe.current;
      const key = requestedCheck.current;
      requestedCheck.current = undefined;
      const timeout = AbortSignal.timeout(30_000);
      const answer = api<RouterModelView>(url, {
        signal: key ? timeout : AbortSignal.any([signal, timeout]),
        cache: 'no-store',
        ...(key && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic, key }) }),
      }).then((data) => {
        timeout.throwIfAborted();
        if (data.topic !== undefined && data.topic !== topic) throw new Error(t('chat.changed'));
        return data;
      });
      if (!key) return answer;
      probe.current = answer;
      try {
        return await answer;
      } finally {
        if (probe.current === answer) probe.current = undefined;
      }
    },
    enabled: ready && open,
    staleTime: (q) => {
      const data = q.state.data;
      return q.state.status === 'success' && data?.topic === topic && data?.problem === null && data.groups?.length
        && (savedProp === undefined || sameModelChoice(data.selection, savedProp)) ? POLL_MS : 0;
    },
    gcTime: 0,
    networkMode: 'always',
    retry: false,
  });

  // A catalog is for browsing. Only the conversation proves what the next input will use.
  const view = ready && query.isSuccess && !query.isFetching ? query.data : undefined;
  const selection = view?.selection;
  const current = selection?.executor ?? view?.executor;
  const saved = savedProp !== undefined ? savedProp : (query.data ?? initial)?.selection;
  const savedLabel = saved
    ? [saved.executor, saved.model, saved.effort].filter(Boolean).map((x) => humanizeDisplayPath(x!)).join(' · ')
    : '';
  const label = !ready || query.isError ? t('router.choice.unknown')
    : saved === null ? t('chat.reset')
    : [saved?.executor, saved?.model, saved?.effort].filter(Boolean).map((x) => humanizeDisplayPath(x!)).join(' · ') || t('router.choice.unknown');

  const groups = open ? view?.groups ?? [] : [];
  const group = groups.find((g) => g.executor === (browse?.executor ?? current)) ?? groups[0];
  const chosen = group?.executor === current ? group?.models.find((m) => m.id === view?.requested.model) : undefined;
  const marked = selection?.model ? chosen : undefined;
  const draft = browse?.model;
  const expanded = draft && group?.models.includes(draft) ? draft : undefined;

  const recover = Boolean(query.isError || (view && (view.problem !== null || !group)));
  const checking = Boolean(query.isFetching && query.data?.problem);
  const action = !query.error ? query.data?.check?.kind : undefined;

  async function select(value: RouterModel | null) {
    if (pending || !view) return;
    setPending(true);
    setError('');
    try {
      const expectedVersion = view.model_selection_version ?? modelVersion;
      const next = await put<RouterModelView>(url, {
        topic,
        selection: value,
        ...(expectedVersion === undefined ? {} : { expected_model_version: expectedVersion }),
      });
      onCommitted?.(next);
      if (savedProp === undefined) {
        await client.cancelQueries({ queryKey });
        client.setQueryData(queryKey, next);
      }
      await client.invalidateQueries({ queryKey: [PAGE, 'conversation'] });
      setOpen(false);
    } catch (err) {
      setBrowse((active) => active && { executor: active.executor });
      const stale = err instanceof ApiError && err.status === 409 && err.body.code === 'MODEL_SELECTION_STALE';
      setError(stale ? t('chat.modelStalePicker') : messageOf(err));
      if (stale) void client.invalidateQueries({ queryKey: [PAGE, 'conversation'] });
      void query.refetch();
    } finally {
      setPending(false);
    }
  }

  function recheck() {
    if (pending || query.isFetching) return;
    setError('');
    setBrowse(undefined);
    requestedCheck.current = view?.check?.key;
    void query.refetch({ cancelRefetch: false });
  }

  function handleOpenChange(next: boolean) {
    if (!next) {
      probe.current = undefined;
      void client.cancelQueries({ queryKey });
    }
    setOpen(next);
    setBrowse(undefined);
    setError('');
  }

  function notice(): string | null {
    if (pending || query.isFetching) return t(pending ? 'common.loading' : 'chat.checking');
    if (query.error) {
      if (query.error.name === 'TimeoutError') return t('chat.timeout');
      if (query.error instanceof ApiError && query.error.status === 403) return t('chat.denied');
      return query.error.message === t('chat.changed') ? t('chat.changed') : t('chat.failed');
    }
    if (error && !view?.issue) return humanizeDisplayPath(error);
    if (view?.issue) return t(view.issue);
    if (!group && view?.topic === undefined) return t('chat.legacy');
    if (view?.problem || query.error) return humanizeDisplayPath(view?.problem || messageOf(query.error));
    if (!group) return t('chat.empty');
    return !expanded && selection?.effort ? t('chat.effortReset') : null;
  }

  return {
    open,
    handleOpenChange,
    ready,
    pending,
    title: t('chat.pick'),
    label,
    savedLabel,
    view,
    selection,
    groups,
    group,
    chosen,
    marked,
    expanded,
    setBrowse,
    select,
    recheck,
    recover,
    checking,
    action,
    notice: notice(),
    effortSelected: (model: ModelOption, effort: string) => model === chosen && effort === selection?.effort,
    resetDisabled: !view,
    resetPressed: selection === null,
  };
}
