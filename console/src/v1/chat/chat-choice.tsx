import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, History, RefreshCw, RotateCcw, X } from 'lucide-react';
import { Dialog, Popover } from 'radix-ui';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { ModelOption, RouterModel, RouterModelView } from '@shared/router-model';
import { api, ApiError, messageOf, post, put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { PAGE, POLL_MS } from '@/lib/queries';
import type { Conversation } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';

export const chatChoiceUrl = (project: string, lead: string | null) =>
  '/api/projects/' + encodeURIComponent(project) + '/chat-model' + (lead ? '?lead=' + encodeURIComponent(lead) : '');

const option =
  'flex min-h-9 items-center gap-2 rounded-md px-2.5 py-2 text-left wrap-anywhere hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] aria-pressed:bg-[var(--surface-subtle)] aria-pressed:text-[var(--accent)] pointer-coarse:min-h-11';
const panel =
  'z-[70] overscroll-contain rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-2 text-sm text-[var(--fg-primary)] shadow-dialog';

// Radix returns focus after unmount. Do not override a newer focus choice.
function respectCurrentFocus(event: Event) {
  if (document.activeElement && document.activeElement !== document.body) event.preventDefault();
}

function ChoicePanel({
  open,
  onOpenChange,
  title,
  trigger,
  children,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  title: string;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  // Native task sheets make body portals inert, including tablet popovers.
  const [container, setContainer] = useState<HTMLDialogElement | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  function changeOpen(next: boolean) {
    if (next) setContainer(button.current?.closest('dialog') ?? null);
    onOpenChange(next);
  }
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 639px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 639px)');
    const change = () => setMobile(mq.matches);
    mq.addEventListener('change', change);
    return () => mq.removeEventListener('change', change);
  }, []);
  if (mobile)
    return (
      <Dialog.Root open={open} onOpenChange={changeOpen}>
        <Dialog.Trigger asChild ref={button}>{trigger}</Dialog.Trigger>
        <Dialog.Portal container={container}>
          <Dialog.Overlay className="fixed inset-0 z-[69] overflow-hidden overscroll-contain bg-overlay" />
          <Dialog.Content
            onCloseAutoFocus={respectCurrentFocus}
            aria-describedby={undefined}
            className={
              panel +
              ' fixed inset-x-0 bottom-0 flex max-h-[82dvh] flex-col overflow-hidden rounded-b-none px-3 pb-[max(1rem,env(safe-area-inset-bottom))]'
            }
          >
            <div className="flex shrink-0 items-center justify-between pl-2">
              <Dialog.Title className="font-semibold">{title}</Dialog.Title>
              <Dialog.Close className={option + ' size-11 shrink-0 justify-center'} aria-label={t('common.close')}>
                <X size={18} aria-hidden />
              </Dialog.Close>
            </div>
            <div className="min-h-0 overflow-y-auto overscroll-contain px-0.5">{children}</div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Trigger asChild ref={button}>{trigger}</Popover.Trigger>
      <Popover.Portal container={container}>
        <Popover.Content
          onCloseAutoFocus={respectCurrentFocus}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          aria-label={title}
          className={panel + ' overflow-y-auto max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(22rem,90vw)]'}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function revealEfforts(el: HTMLFieldSetElement | null) {
  el?.scrollIntoView({ block: 'nearest' });
}

function sameSelection(a?: RouterModel | null, b?: RouterModel | null) {
  return (a?.executor ?? null) === (b?.executor ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

export function ChatChoice({
  url,
  topic,
  selection: savedProp,
  initial,
}: {
  url: string;
  topic?: string | null;
  selection?: RouterModel | null;
  initial?: RouterModelView;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState<{ executor: string; model?: ModelOption }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const task = topic === undefined;
  const ready = task || savedProp !== undefined || initial !== undefined;
  const requestedCheck = useRef<string | undefined>(undefined);
  const probe = useRef<Promise<RouterModelView> | undefined>(undefined);
  const queryKey = ['chat-choice', url, topic];
  const query = useQuery<RouterModelView>({
    queryKey,
    queryFn: async ({ signal }) => {
      if (task) return api<RouterModelView>(url, { signal });
      // A live invalidation restarts the query. Join the user's probe until the server has
      // rechecked its grant, instead of racing it with a read of the previous report.
      if (probe.current) return probe.current;
      const key = requestedCheck.current;
      requestedCheck.current = undefined;
      const timeout = AbortSignal.timeout(30_000);
      const answer = api<RouterModelView>(url, {
        signal: key ? timeout : AbortSignal.any([signal, timeout]), cache: 'no-store',
        ...(key && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic, key }) }),
      }).then(data => {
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
    enabled: task || (ready && open),
    ...(!task && {
      staleTime: query => {
        const data = query.state.data;
        return query.state.status === 'success' && data?.topic === topic && data?.problem === null && data.groups?.length
          && (savedProp === undefined || sameSelection(data.selection, savedProp)) ? POLL_MS : 0;
      },
      gcTime: 0, networkMode: 'always' as const,
    }),
    retry: false,
  });
  // A catalog is for browsing. Only the conversation proves what the next input will use.
  const view = task ? query.data ?? initial : ready && query.isSuccess && !query.isFetching ? query.data : undefined;
  const selection = view?.selection;
  const current = selection?.executor ?? view?.executor;
  const saved = savedProp !== undefined ? savedProp : (query.data ?? initial)?.selection;
  const savedLabel = saved
    ? [saved.executor, saved.model, saved.effort].filter(Boolean).map((x) => humanizeDisplayPath(x!)).join(' · ')
    : '';
  const label = !ready || (!task && query.isError) ? t('router.choice.unknown')
    : !task && saved === null ? t('chat.reset')
    : (task ? [current, view?.requested?.model, view?.requested?.effort] : [saved?.executor, saved?.model, saved?.effort])
      .filter(Boolean)
      .map((x) => humanizeDisplayPath(x!))
      .join(' · ') || t(task ? 'router.choice.default' : 'router.choice.unknown');
  const groups = open ? view?.groups ?? [] : [];
  const group = groups.find((g) => g.executor === (browse?.executor ?? current)) ?? groups[0];
  const chosen = group?.executor === current ? group?.models.find((m) => m.id === view?.requested.model) : undefined;
  const marked = task || selection?.model ? chosen : undefined;
  const draft = browse?.model;
  const expanded = draft && group?.models.includes(draft) ? draft : undefined;
  const title = t('chat.pick');
  async function select(value: RouterModel | null) {
    if (pending || (!task && !view)) return;
    setPending(true);
    setError('');
    try {
      const next = await put<RouterModelView>(url, { topic, selection: value });
      if (task || savedProp === undefined) {
        await client.cancelQueries({ queryKey });
        client.setQueryData(queryKey, next);
      }
      const refresh = client.invalidateQueries({ queryKey: [PAGE, 'conversation'] });
      if (!task) await refresh;
      setOpen(false);
    } catch (err) {
      setBrowse((active) => active && { executor: active.executor });
      setError(messageOf(err));
      void query.refetch();
    } finally {
      setPending(false);
    }
  }
  const recover = !task && (query.isError || (view && (view.problem !== null || !group)));
  const checking = !task && query.isFetching && !!query.data?.problem;
  const action = !query.error ? query.data?.check?.kind : undefined;
  function recheck() {
    if (pending || query.isFetching) return;
    setError('');
    setBrowse(undefined);
    requestedCheck.current = view?.check?.key;
    void query.refetch({ cancelRefetch: false });
  }
  function notice() {
    if (pending || query.isFetching) return t(task || pending ? 'common.loading' : 'chat.checking');
    if (!task && query.error) {
      if (query.error.name === 'TimeoutError') return t('chat.timeout');
      if (query.error instanceof ApiError && query.error.status === 403) return t('chat.denied');
      return query.error.message === t('chat.changed') ? t('chat.changed') : t('chat.failed');
    }
    if (error && (task || !view?.issue)) return humanizeDisplayPath(error);
    if (view?.issue) return t(view.issue);
    if (!task && !group && view?.topic === undefined) return t('chat.legacy');
    if (view?.problem || query.error) return humanizeDisplayPath(view?.problem || messageOf(query.error));
    if (!group) return t('chat.empty');
    return !expanded && selection?.effort ? t('chat.effortReset') : null;
  }
  function effortOptions(model: ModelOption) {
    return (
      <fieldset ref={expanded ? revealEfforts : undefined} className="flex min-w-0 flex-wrap gap-1 py-2">
        <legend className="w-full border-t border-[var(--border-subtle)] px-2.5 pt-2 text-xs wrap-anywhere text-[var(--fg-secondary)]">
          {expanded ? t('chat.chooseEffortFor', { model: humanizeDisplayPath(model.id) }) : t('router.choice.effort')}
        </legend>
        {model.efforts?.map((effort) => (
          <button
            key={effort}
            type="button"
            className={option}
            aria-pressed={model === chosen && effort === (task ? view?.requested.effort : selection?.effort)}
            onClick={() => void select({ executor: group!.executor, model: model.id, effort })}
          >
            {effort}
          </button>
        ))}
      </fieldset>
    );
  }
  return (
    <ChoicePanel
      open={open}
      title={title}
      onOpenChange={(next) => {
        if (!task && !next) {
          probe.current = undefined;
          void client.cancelQueries({ queryKey });
        }
        setOpen(next);
        setBrowse(undefined);
        setError('');
      }}
      trigger={
        <button
          type="button"
          disabled={!ready}
          aria-label={title + ' · ' + label}
          title={label}
          className="inline-flex min-h-8 max-w-[min(56vw,20rem)] min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 pointer-coarse:min-h-10"
        >
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden />
        </button>
      }
    >
      {open && <fieldset disabled={pending} className="min-w-0">
        {!recover && !checking && (
          <p className="px-2.5 py-2 text-xs leading-relaxed text-[var(--fg-secondary)]">{t('chat.apply')}</p>
        )}
        {!task && (
          <div className="grid min-w-0 gap-2 px-2.5 py-2 text-sm leading-normal wrap-anywhere">
            {(recover || checking) && savedLabel && <p className="font-medium text-balance">{t('chat.saved', { value: savedLabel })}</p>}
            <div role="status" className="text-[var(--fg-secondary)]">{notice()}</div>
            {(recover || checking) && (
              <button
                type="button"
                className={option + ' min-h-11 w-fit bg-[var(--cta-bg)] font-medium text-[var(--cta-fg)] hover:bg-[var(--cta-hover)]'}
                aria-disabled={checking}
                onClick={recheck}
              >
                <RefreshCw size={15} aria-hidden />
                {t(action === 'machine' ? 'chat.probe' : action === 'catalog' ? 'chat.catalogCheck' : 'chat.recheck')}
              </button>
            )}
          </div>
        )}
        {groups.length > 1 && (
          <div className="flex flex-wrap gap-1 border-b border-[var(--border-subtle)] pb-2">
            {groups.map((g) => (
              <button
                type="button"
                key={g.executor}
                className={option}
                aria-pressed={group === g}
                onClick={() => setBrowse({ executor: g.executor })}
              >
                {g.executor}
              </button>
            ))}
          </div>
        )}
        <div className="grid min-w-0 gap-0.5 py-1">
          {group?.models.map((m) => (
            <Fragment key={m.id}>
              <button
                className={option + ' justify-between'}
                type="button"
                aria-pressed={m === marked}
                aria-expanded={m.requiresEffort && m === expanded}
                onClick={() => {
                  if (m.requiresEffort) setBrowse({ executor: group.executor, model: m === expanded ? undefined : m });
                  else void select({ executor: group.executor, model: m.id });
                }}
              >
                {humanizeDisplayPath(m.id)}
                {m === marked && <Check size={15} aria-hidden />}
                {m.requiresEffort && (
                  <span className="ml-auto flex shrink-0 items-center gap-1 text-xs text-[var(--accent)]">
                    {t('chat.chooseEffort')}
                    <ChevronDown size={14} className={m === expanded ? 'rotate-180' : ''} aria-hidden />
                  </span>
                )}
              </button>
              {m === expanded && effortOptions(m)}
            </Fragment>
          ))}
        </div>
        {!expanded && !!chosen?.efforts?.length && effortOptions(chosen)}
        {task && <div role="status" className="px-2.5 text-xs leading-5 wrap-anywhere text-[var(--fg-secondary)]">{notice()}</div>}
        <button
          className={option + ' mt-1 w-full ' + (recover || checking ? 'text-[var(--fg-secondary)]' : 'text-[var(--accent)]')}
          type="button"
          disabled={!task && !view}
          aria-pressed={task ? undefined : selection === null}
          onClick={() => void select(null)}
        >
          <RotateCcw size={14} aria-hidden />
          {t('chat.reset')}
        </button>
      </fieldset>}
    </ChoicePanel>
  );
}

export function TopicHistory({ meta, select }: { meta: Conversation; select: (id: string, message?: string) => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { state, key } = useLocation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (state?.focusTopicPicker) ref.current?.focus({ preventScroll: true });
  }, [key, state]);
  const closed = meta.segments.filter((s) => s.state === 'closed').reverse();
  const [query, setQuery] = useState('');
  const [term, setTerm] = useState('');
  const url = chatChoiceUrl(meta.project.id, meta.lead_id ?? null).replace('/chat-model', '/chat-search');
  const found = useQuery({
    queryKey: ['chat-search', url, term],
    enabled: open && !!term,
    retry: false,
    queryFn: () => post<{ id: string; segment_id: string; excerpt: string }[]>(url, { query: term }),
  });
  const title = t('chat.history');
  return (
    <ChoicePanel
      title={title}
      open={open}
      onOpenChange={(next) => {
        setQuery('');
        setTerm('');
        setOpen(next);
      }}
      trigger={
        <button type="button" ref={ref} aria-label={title} title={title} className={option + ' text-xs'}>
          <History size={15} aria-hidden />
          <span className="hidden sm:inline">{title}</span>
        </button>
      }
    >
      <form
        className="flex gap-1 p-1"
        onSubmit={(e) => {
          e.preventDefault();
          setTerm(query.trim());
        }}
      >
        <input
          type="search"
          aria-label={t('chat.search')}
          autoComplete="off"
          maxLength={240}
          name="query"
          className="min-w-0 flex-1 rounded-md border border-[var(--border-input)] px-2 focus-visible:outline-2"
          placeholder={t('chat.search') + '…'}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setTerm('');
          }}
        />
        <button type="submit" className={option}>
          {t('chat.searchButton')}
        </button>
      </form>
      {term ? (
        <div className="grid">
          {found.data?.map((m) => (
            <button
              key={m.id}
              type="button"
              className={option}
              onClick={() => {
                setOpen(false);
                select(meta.linked?.includes(m.segment_id) ? meta.segment! : m.segment_id, m.id);
              }}
            >
              {humanizeDisplayPath(m.excerpt)}
            </button>
          ))}
          {!found.data?.length && (
            <p role="status" className="p-2 text-xs">
              {found.error ? messageOf(found.error) : t(found.isPending ? 'common.loading' : 'chat.notFound')}
            </p>
          )}
        </div>
      ) : (
        <div className="grid">
          {closed.map((row) => (
            <button
              type="button"
              key={row.id}
              className={option + ' justify-between'}
              onClick={() => {
                setOpen(false);
                select(row.id);
              }}
            >
              {t('chat.view')} {row.created_at && new Date(row.created_at).toLocaleString()}
              {meta.linked?.includes(row.id) && (
                <span className="text-xs text-[var(--accent)]">{t('chat.linked')}</span>
              )}
            </button>
          ))}
          {meta.legacy > 0 && (
            <button
              className={option}
              type="button"
              onClick={() =>
                void navigate('/legacy?project=' + encodeURIComponent(meta.project.id), {
                  state: { fromTopicPicker: true },
                })
              }
            >
              {t('chat.early')} · {meta.legacy}
            </button>
          )}
        </div>
      )}
    </ChoicePanel>
  );
}
