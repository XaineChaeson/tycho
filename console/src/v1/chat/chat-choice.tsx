// Shared model-choice presentation shell (`ChoicePanel` + `ModelChoiceShell` + `TopicHistory`),
// delegating state/IO to `useChatModelChoice` (Lead/topic chat) or `useTaskModelChoice` (Worker tasks).
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, History, RefreshCw, RotateCcw, X } from 'lucide-react';
import { Dialog, Popover } from 'radix-ui';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { ModelOption, RouterModel, RouterModelView } from '@shared/router-model';
type ModelGroup = NonNullable<RouterModelView['groups']>[number];
import { messageOf, post } from '@/lib/api';
import { respectCurrentFocus } from '@/components/ui/dialog';
import { useI18n } from '@/lib/i18n';
import type { Conversation } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { useChatModelChoice } from './use-chat-model-choice';
import {
  formatWorkerModel,
  useTaskModelChoice,
  type ActiveWorkerRoundView,
  type WorkerChoiceContext,
} from './use-task-model-choice';

export { formatWorkerModel, type WorkerChoiceContext };

export const chatChoiceUrl = (project: string, lead: string | null) =>
  '/api/projects/' + encodeURIComponent(project) + '/chat-model' + (lead ? '?lead=' + encodeURIComponent(lead) : '');

const option =
  'flex min-h-9 items-center gap-2 rounded-md px-2.5 py-2 text-left wrap-anywhere hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] aria-pressed:bg-[var(--surface-subtle)] aria-pressed:text-[var(--accent)] max-sm:min-h-11 pointer-coarse:min-h-11';
const panel =
  'z-[70] overscroll-contain rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-2 text-sm text-[var(--fg-primary)] shadow-dialog';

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
  if (mobile) {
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
  }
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

interface ModelChoiceShellProps {
  mode: 'chat' | 'task';
  open: boolean;
  onOpenChange: (next: boolean) => void;
  ready: boolean;
  pending: boolean;
  title: string;
  label: string;
  groups: readonly ModelGroup[];
  group: ModelGroup | undefined;
  marked: ModelOption | undefined;
  expanded: ModelOption | undefined;
  onBrowse: (next: { executor: string; model?: ModelOption } | undefined) => void;
  onSelect: (value: RouterModel | null) => Promise<void>;
  effortSelected: (model: ModelOption, effort?: string) => boolean;
  incompatible: boolean;
  notice: string | null;
  resetDisabled: boolean;
  resetPressed: boolean | undefined;
  // Chat-only recovery controls
  savedLabel?: string;
  recover?: boolean;
  checking?: boolean;
  action?: 'machine' | 'catalog';
  onRecheck?: () => void;
  // Worker-task effective round context
  workerContext?: WorkerChoiceContext;
  activeRound?: ActiveWorkerRoundView | null;
  roundDiffers?: boolean;
  roundNoticeText?: string | null;
}

function ModelChoiceShell({
  mode,
  open,
  onOpenChange,
  ready,
  pending,
  title,
  label,
  groups,
  group,
  marked,
  expanded,
  onBrowse,
  onSelect,
  effortSelected,
  incompatible,
  notice,
  resetDisabled,
  resetPressed,
  savedLabel = '',
  recover = false,
  checking = false,
  action,
  onRecheck,
  workerContext,
  activeRound = null,
  roundDiffers = false,
  roundNoticeText = null,
}: ModelChoiceShellProps) {
  const { t } = useI18n();
  const isTask = mode === 'task';

  function effortOptions(model: ModelOption) {
    return (
      <fieldset ref={expanded ? revealEfforts : undefined} className="flex min-w-0 flex-wrap gap-1 py-2">
        <legend className="w-full border-t border-[var(--border-subtle)] px-2.5 pt-2 text-xs wrap-anywhere text-[var(--fg-secondary)]">
          {expanded ? t('chat.chooseEffortFor', { model: humanizeDisplayPath(model.id) }) : t('router.choice.effort')}
        </legend>
        {incompatible && (
          <span role="status" className="w-full px-2.5 text-xs text-[var(--fg-secondary)]">{t('chat.effortIncompatible')}</span>
        )}
        {!model.requiresEffort && (
          <button type="button" className={option} aria-pressed={effortSelected(model)}
            onClick={() => void onSelect({ executor: group!.executor, model: model.id })}>
            {t('chat.defaultEffort')}
          </button>
        )}
        {model.efforts?.map((effort) => (
          <button
            key={effort}
            type="button"
            className={option}
            aria-pressed={effortSelected(model, effort)}
            onClick={() => void onSelect({ executor: group!.executor, model: model.id, effort })}
          >
            {effort}
            {effort === model.defaultEffort && <span className="text-xs">{t('chat.reportedDefault')}</span>}
          </button>
        ))}
      </fieldset>
    );
  }

  const panelNode = (
    <ChoicePanel
      open={open}
      title={title}
      onOpenChange={onOpenChange}
      trigger={
        <button
          type="button"
          disabled={!ready}
          aria-label={title + ' · ' + label}
          title={workerContext ? `${t('chat.taskNextPrefix')} · ${label}` : label}
          className={
            workerContext
              ? 'inline-flex min-h-8 max-w-full min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] max-sm:min-h-11 pointer-coarse:min-h-11'
              : 'inline-flex min-h-8 max-w-[min(56vw,20rem)] min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--fg-primary)] hover:bg-[var(--bg-hover)] focus-visible:outline-2 focus-visible:outline-[var(--accent-focus)] pointer-coarse:min-h-10'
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
      {open && (
        <fieldset disabled={pending} className="min-w-0">
          {!recover && !checking && (
            <p className="px-2.5 py-2 text-xs leading-relaxed text-[var(--fg-secondary)]">
              {workerContext ? t(activeRound && !activeRound.locked ? 'chat.taskApplyUnlocked' : 'chat.taskApply') : t('chat.apply')}
            </p>
          )}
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
          {!isTask && (
            <div className="grid min-w-0 gap-2 px-2.5 py-2 text-sm leading-normal wrap-anywhere">
              {(recover || checking) && savedLabel && <p className="font-medium text-balance">{t('chat.saved', { value: savedLabel })}</p>}
              <div role="status" className="text-[var(--fg-secondary)]">{notice}</div>
              {(recover || checking) && onRecheck && (
                <button
                  type="button"
                  className={option + ' min-h-11 w-fit bg-[var(--cta-bg)] font-medium text-[var(--cta-fg)] hover:bg-[var(--cta-hover)]'}
                  aria-disabled={checking}
                  onClick={onRecheck}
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
                  onClick={() => onBrowse({ executor: g.executor })}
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
                  aria-expanded={m.efforts?.length ? m === expanded : undefined}
                  onClick={() => {
                    if (m.efforts?.length) onBrowse({ executor: group.executor, model: m === expanded ? undefined : m });
                    else void onSelect({ executor: group.executor, model: m.id });
                  }}
                >
                  {humanizeDisplayPath(m.id)}
                  {m === marked && <Check size={15} aria-hidden />}
                  {!!m.efforts?.length && (
                    <span aria-hidden className="ml-auto flex shrink-0 items-center gap-1 text-xs text-[var(--accent)]">
                      {t('chat.chooseEffort')}
                      <ChevronDown size={14} className={m === expanded ? 'rotate-180' : ''} aria-hidden />
                    </span>
                  )}
                </button>
                {m === expanded && effortOptions(m)}
              </Fragment>
            ))}
          </div>
          {!expanded && !!marked?.efforts?.length && effortOptions(marked)}
          {isTask && notice && (
            <div role="status" className="px-2.5 text-xs leading-5 wrap-anywhere text-[var(--fg-secondary)]">{notice}</div>
          )}
          <button
            className={option + ' mt-1 w-full ' + (recover || checking ? 'text-[var(--fg-secondary)]' : 'text-[var(--accent)]')}
            type="button"
            disabled={resetDisabled}
            aria-pressed={resetPressed}
            onClick={() => void onSelect(null)}
          >
            <RotateCcw size={14} aria-hidden />
            {t('chat.reset')}
          </button>
        </fieldset>
      )}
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

function TopicChatChoice({
  url,
  topic,
  selection,
  modelVersion,
  onCommitted,
  initial,
}: {
  url: string;
  topic: string | null;
  selection?: RouterModel | null;
  modelVersion?: number;
  onCommitted?: (next: RouterModelView) => void;
  initial?: RouterModelView;
}) {
  const state = useChatModelChoice({ url, topic, savedProp: selection, modelVersion, onCommitted, initial });
  return (
    <ModelChoiceShell
      mode="chat"
      open={state.open}
      onOpenChange={state.handleOpenChange}
      ready={state.ready}
      pending={state.pending}
      title={state.title}
      label={state.label}
      savedLabel={state.savedLabel}
      groups={state.groups}
      group={state.group}
      marked={state.marked}
      expanded={state.expanded}
      onBrowse={state.setBrowse}
      onSelect={state.select}
      effortSelected={state.effortSelected}
      incompatible={state.incompatible}
      notice={state.notice}
      resetDisabled={state.resetDisabled}
      resetPressed={state.resetPressed}
      recover={state.recover}
      checking={state.checking}
      action={state.action}
      onRecheck={state.recheck}
    />
  );
}

function TaskChatChoice({
  url,
  initial,
  workerContext,
}: {
  url: string;
  initial?: RouterModelView;
  workerContext?: WorkerChoiceContext;
}) {
  const state = useTaskModelChoice({ url, initial, workerContext });
  return (
    <ModelChoiceShell
      mode="task"
      open={state.open}
      onOpenChange={state.handleOpenChange}
      ready={state.ready}
      pending={state.pending}
      title={state.title}
      label={state.label}
      groups={state.groups}
      group={state.group}
      marked={state.marked}
      expanded={state.expanded}
      onBrowse={state.setBrowse}
      onSelect={state.select}
      effortSelected={state.effortSelected}
      incompatible={state.incompatible}
      notice={state.notice}
      resetDisabled={state.resetDisabled}
      resetPressed={state.resetPressed}
      workerContext={workerContext}
      activeRound={state.activeRound}
      roundDiffers={state.roundDiffers}
      roundNoticeText={state.roundNoticeText}
    />
  );
}

export function ChatChoice({
  url,
  topic,
  selection,
  modelVersion,
  onCommitted,
  initial,
  workerContext,
}: {
  url: string;
  topic?: string | null;
  selection?: RouterModel | null;
  modelVersion?: number;
  onCommitted?: (next: RouterModelView) => void;
  initial?: RouterModelView;
  workerContext?: WorkerChoiceContext;
}) {
  if (topic === undefined) {
    return <TaskChatChoice url={url} initial={initial} workerContext={workerContext} />;
  }
  return <TopicChatChoice url={url} topic={topic} selection={selection} modelVersion={modelVersion} onCommitted={onCommitted} initial={initial} />;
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
