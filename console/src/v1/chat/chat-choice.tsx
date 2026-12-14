import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, History, RotateCcw, X } from 'lucide-react';
import { Dialog, Popover } from 'radix-ui';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { ModelOption, RouterModel, RouterModelReceipt, RouterModelView, WorkerPendingRound } from '@shared/router-model';
import { api, messageOf, post, put } from '@/lib/api';
import { useMounted } from '@/hooks/use-mounted';
import { useI18n } from '@/lib/i18n';
import { PAGE } from '@/lib/queries';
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

export interface WorkerChoiceContext {
  liveRun?: { round: number; executor: string | null; worker_receipt?: RouterModelReceipt } | null;
  queuedRound?: WorkerPendingRound | null;
  queuedInputCount?: number;
  onSaved?: (selection: RouterModel | null) => void;
}

export function formatWorkerModel(selection: RouterModel | null | undefined, fallback: string): string {
  if (!selection) return fallback;
  return [selection.executor, selection.model, selection.effort]
    .filter(Boolean)
    .map((x) => humanizeDisplayPath(x!))
    .join(' · ') || fallback;
}

function sameChoice(a: RouterModel | null | undefined, b: RouterModel | null | undefined): boolean {
  return (a?.executor ?? null) === (b?.executor ?? null)
    && (a?.model ?? null) === (b?.model ?? null)
    && (a?.effort ?? null) === (b?.effort ?? null);
}

function revealEfforts(el: HTMLFieldSetElement | null) {
  el?.scrollIntoView({ block: 'nearest' });
}

export function ChatChoice({
  url,
  topic,
  initial,
  workerContext,
}: {
  url: string;
  topic?: string | null;
  initial?: RouterModelView;
  workerContext?: WorkerChoiceContext;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const mounted = useMounted();
  const [open, setOpen] = useState(false);
  const [browse, setBrowse] = useState<{ executor: string; model?: ModelOption }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const queryKey = ['chat-choice', url, topic];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api<RouterModelView>(url, { signal }),
    enabled: open || topic === undefined,
    retry: false,
  });
  const view = query.data ?? initial;
  const selection = view?.selection;
  const current = selection?.executor ?? view?.executor;
  const defaultLabel = t('router.choice.default');
  const label =
    [current, view?.requested?.model, view?.requested?.effort]
      .filter(Boolean)
      .map((x) => humanizeDisplayPath(x!))
      .join(' · ') || defaultLabel;
  const groups = open ? view?.groups ?? [] : [];
  const group = groups.find((g) => g.executor === (browse?.executor ?? current)) ?? groups[0];
  const chosen = group?.executor === current ? group?.models.find((m) => m.id === view?.requested.model) : undefined;
  const draft = browse?.model;
  const expanded = draft && group?.models.includes(draft) ? draft : undefined;
  const title = workerContext ? t('chat.taskPickAria') : t('chat.pick');

  const queuedRound = workerContext ? (workerContext.queuedRound ?? view?.worker_effect?.queued_round ?? null) : null;
  const activeRound = (() => {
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
    const locked = queuedRound.locked ?? (queuedRound.source === 'retry' || queuedRound.source === 'input' || queuedRound.selection !== null);
    const roundLabel = formatWorkerModel(queuedRound.selection, defaultLabel);
    const factKey = queuedRound.source === 'retry'
      ? 'chat.taskRetryRound'
      : queuedRound.source === 'input'
        ? 'chat.taskHeadInputRound'
        : 'chat.taskQueuedRound';
    const summaryKey = queuedRound.source === 'retry'
      ? 'chat.taskSummaryRetry'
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
  const roundDiffers = Boolean(activeRound && !sameChoice(selection ?? null, activeRound.model));
  const roundNoticeText = activeRound
    ? (roundDiffers
      ? (activeRound.locked ? activeRound.fact + t('chat.taskRoundUnchanged') : t('chat.taskQueuedDefaultAdoptable'))
      : activeRound.fact)
    : null;

  async function select(value: RouterModel | null) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const next = await put<RouterModelView>(url, { topic, selection: value });
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, next);
      if (mounted()) {
        setOpen(false);
        workerContext?.onSaved?.(next.selection);
      }
      if (topic !== undefined) void client.invalidateQueries({ queryKey: [PAGE, 'conversation'] });
    } catch (err) {
      if (mounted()) {
        setBrowse((active) => active && { executor: active.executor });
        setError(messageOf(err));
        void query.refetch();
      }
    } finally {
      if (mounted()) setPending(false);
    }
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
            aria-pressed={model === chosen && effort === view?.requested.effort}
            onClick={() => void select({ executor: group!.executor, model: model.id, effort })}
          >
            {effort}
          </button>
        ))}
      </fieldset>
    );
  }
  const panelNode = (
    <ChoicePanel
      open={open}
      title={title}
      onOpenChange={(next) => {
        setOpen(next);
        setBrowse(undefined);
        setError('');
      }}
      trigger={
        <button
          type="button"
          aria-label={title + ' · ' + label}
          title={workerContext ? `${t('chat.taskNextPrefix')} · ${label}` : label}
          className={
            workerContext
              ? 'inline-flex min-h-8 max-w-full min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] max-sm:min-h-11 pointer-coarse:min-h-11'
              : 'inline-flex min-h-8 max-w-[min(56vw,20rem)] min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 pointer-coarse:min-h-10'
          }
        >
          {workerContext ? (
            <span className="shrink-0 font-normal text-[var(--fg-secondary)]">{`${t('chat.taskNextPrefix')} · `}</span>
          ) : null}
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3.5 shrink-0" aria-hidden />
        </button>
      }
    >
      {open && <fieldset disabled={pending} className="min-w-0">
        <p className="px-2.5 py-2 text-xs leading-5 text-[var(--fg-secondary)]">
          {workerContext ? t(activeRound && !activeRound.locked ? 'chat.taskApplyUnlocked' : 'chat.taskApply') : t('chat.apply')}
        </p>
        {workerContext && (activeRound || (workerContext.queuedInputCount ?? 0) > 0) ? (
          <dl
            data-slot="worker-effect-summary"
            className="mx-1 mb-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2.5 py-2 text-xs leading-5"
          >
            {activeRound ? (
              <>
                <dt className="text-[var(--fg-secondary)]">{activeRound.summaryLabel}</dt>
                <dd className="min-w-0 font-medium wrap-anywhere text-[var(--fg-primary)]">{activeRound.label}</dd>
              </>
            ) : null}
            {(workerContext.queuedInputCount ?? 0) > 0 ? (
              <>
                <dt className="text-[var(--fg-secondary)]">{t('chat.taskSummaryQueuedInputs')}</dt>
                <dd className="min-w-0 wrap-anywhere text-[var(--fg-primary)]">
                  {t('chat.taskSummaryQueuedInputsCount', { count: workerContext.queuedInputCount! })}
                </dd>
              </>
            ) : null}
            <dt className="text-[var(--fg-secondary)]">{t('chat.taskSummaryNext')}</dt>
            <dd className="min-w-0 font-medium wrap-anywhere text-[var(--fg-primary)]">{label}</dd>
          </dl>
        ) : null}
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
                aria-pressed={m === chosen}
                aria-expanded={m.requiresEffort && m === expanded}
                onClick={() => {
                  if (m.requiresEffort) setBrowse({ executor: group.executor, model: m === expanded ? undefined : m });
                  else void select({ executor: group.executor, model: m.id });
                }}
              >
                {humanizeDisplayPath(m.id)}
                {m === chosen && <Check size={15} aria-hidden />}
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
        <div role="status" className="px-2.5 text-xs leading-5 wrap-anywhere text-[var(--fg-secondary)]">
          {pending || query.isFetching
            ? t('common.loading')
            : error || query.error || view?.problem
              ? humanizeDisplayPath(error || view?.problem || messageOf(query.error))
              : !group
                ? t('chat.empty')
                : !expanded && selection?.effort
                  ? t('chat.effortReset')
                  : null}
        </div>
        <button
          className={option + ' mt-1 w-full text-[var(--accent)]'}
          type="button"
          onClick={() => void select(null)}
        >
          <RotateCcw size={14} aria-hidden />
          {t('chat.reset')}
        </button>
      </fieldset>}
    </ChoicePanel>
  );
  if (!workerContext) return panelNode;
  return (
    <div data-slot="worker-choice-bar" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {panelNode}
      {activeRound && roundNoticeText ? (
        <span
          data-slot="worker-round-effect"
          data-differs={roundDiffers ? 'true' : 'false'}
          data-locked={activeRound.locked ? 'true' : 'false'}
          role={roundDiffers ? 'status' : undefined}
          className={
            roundDiffers
              ? 'inline-flex max-w-full min-w-0 items-center rounded-md border border-[var(--border-subtle)] bg-[var(--surface-subtle)] px-2 py-0.5 text-xs leading-5 text-[var(--fg-primary)]'
              : 'min-w-0 px-1 text-xs leading-5 text-[var(--fg-secondary)]'
          }
        >
          <span className="truncate">{roundNoticeText}</span>
        </span>
      ) : null}
    </div>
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
