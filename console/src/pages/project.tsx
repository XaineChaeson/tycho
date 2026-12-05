import { composerReferenceKey, MAX_MESSAGE_REFERENCES } from '@shared/composer-references.ts';
import type { ComposerReference } from '@shared/composer-references.ts';
import { IndependentReviewFields } from '@/components/independent-review-fields';
// A project is one place with four sides (docs/design/project-sessions.md §1): the
// conversation with its Router, the work that came of it, what sets it off by itself, and
// how it is set up. Each side is an address of its own under the project's.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AppWindow, ArrowUp, CircleHelp, Cpu, Ellipsis, FolderOpen, History, List, Loader2, MessageCircleQuestion, MessageSquarePlus, Paperclip, Play, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { PROJECT_ARCHIVED_LABEL, PROJECT_ARCHIVED_NOTE, PROJECT_ARCHIVED_TEXT, PROJECT_PAUSED_NOTE, PROJECT_PAUSED_TEXT, WORK_GROUP_ORDER, WORK_GROUPS, workGroup } from '@shared/labels.ts';
import { fullTime } from '@shared/time.ts';
import type { RemoteLeadNotice } from '@shared/labels.ts';
import { formatAutoProceedRemaining } from '@/components/approval-card';
import { Callout, Chevron, Details, Dot, Empty, Note, Problem, Rows, SectionTitle, Time } from '@/components/bits';
import { ComposerTargetChip } from '@/components/composer-target-chip';
import { ComposerReferenceMenu, ComposerReferenceTray, type ComposerReferenceController, type ComposerReferenceMenuState } from '@/components/composer-references';
import { LARGE_PASTE_THRESHOLD, createPastedLogFile } from '@/components/composer-triggers';
import { ItemView } from '@/components/conversation';
import { DeleteProjectDialog } from '@/components/delete-project-dialog';
import { HistoryEvidence } from '@/components/history-evidence';
import { LeadIdentityStrip, LeadPresenceStrip } from '@/components/lead-presence-strip';
import { PageBar, PageBody, PageTabs } from '@/components/page';
import { PageScroll } from '@/components/page-scroll';
import { ProjectCollaboration } from '@/components/project-collaboration';
import { ProjectDispatchGraph } from '@/components/project-dispatch-graph';
import { formatFileSize, isProjectLibraryFile, ProjectFilesSheet } from '@/components/project-files';
import { ProjectTriggers } from '@/components/project-triggers';
import { ProjectWorkspaceRail, type RailTab } from '@/components/project-workspace-rail';
import { QuoteTray } from '@/components/quote-tray';
import { SelectionQuotePopover, type SelectedExcerpt } from '@/components/selection-quote-popover';
import { SideAskDrawer, type SideAskQuote } from '@/components/side-ask-drawer';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Menu, MenuContent, MenuItem, MenuTrigger, Tooltip } from '@/components/ui/menu';
import { Option, Select } from '@/components/ui/select';
import { WorkRow } from '@/components/work-row';
import { useProjectFlag } from '@/hooks/use-project-flag';
import { api, messageOf, post, projectFileRawUrl, uploadProjectFile } from '@/lib/api';
import { buildTurnChangesMap, conversationItems, isConfirmedTurnState } from '@/lib/conversation';
import { EXAMPLE_ASKS, useAsk } from '@/lib/examples';
import { useI18n } from '@/lib/i18n';
import { MAX_COMPOSER_QUOTES } from '@/lib/quotes';
import { useLive, useLiveState } from '@/lib/live-context';
import { projectPath } from '@/lib/projects';
import { approvalsQuery, PAGE, projectFilesQuery, projectLeadsQuery, projectTeamQuery, projectsQuery, stateQuery, tasksQuery } from '@/lib/queries';
import type { Approval, Conversation, Message, Project, ProjectFileSummary, ProjectLead, Segment, Task, TurnChanges } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ProjectSettings } from '@/pages/project-settings';
import { TaskThreadPane } from '@/pages/task';

const WIDE = '(min-width: 1180px)';
const THREAD_PANE_WIDTH_KEY = 'tycho.threadPaneWidth';
const DEFAULT_THREAD_PANE_WIDTH = 540;
const MIN_THREAD_PANE_WIDTH = 420;
const MAX_THREAD_PANE_WIDTH = 820;

function clampThreadPaneWidth(width: number): number {
  return Math.min(MAX_THREAD_PANE_WIDTH, Math.max(MIN_THREAD_PANE_WIDTH, Math.round(width)));
}

function loadThreadPaneWidth(): number {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_THREAD_PANE_WIDTH;
    const raw = localStorage.getItem(THREAD_PANE_WIDTH_KEY);
    if (!raw) return DEFAULT_THREAD_PANE_WIDTH;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_THREAD_PANE_WIDTH;
    return clampThreadPaneWidth(parsed);
  } catch {
    return DEFAULT_THREAD_PANE_WIDTH;
  }
}

function saveThreadPaneWidth(width: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(THREAD_PANE_WIDTH_KEY, String(clampThreadPaneWidth(width)));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function useWide(): boolean {
  const [wide, setWide] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia(WIDE).matches;
  });
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(WIDE);
    setWide(media.matches);
    const update = (): void => setWide(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}

// Said on every side of a paused project, under its bar, with the one press that ends it: the
// shell's banner across the top is for the service's own trouble, not the owner's choice.
function PausedNotice({ project }: { project: Pick<Project, 'id' | 'paused_at'> }) {
  const { t } = useI18n();
  const pause = useProjectFlag(project, 'paused');
  if (!pause.on) return null;
  return (
    <div className="px-4 pt-3 shell:px-6">
      <Callout tone="waiting" role="status" aria-label={PROJECT_PAUSED_TEXT} action={<Button size="sm" disabled={pause.busy} onClick={() => void pause.set(false)}>{t('common.resume')}</Button>}>
        {PROJECT_PAUSED_NOTE}
        {pause.error ? <Problem role="alert" className="mt-1.5">{pause.error}</Problem> : null}
      </Callout>
    </div>
  );
}

function HostedLeadNotice({ projectId, leadId, notice }: { projectId: string; leadId: string; notice: RemoteLeadNotice }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const [retrying, setRetrying] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function retry(): Promise<void> {
    setRetrying(true);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(projectId)}/leads/${encodeURIComponent(leadId)}/retry`);
      await Promise.all([
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
        client.invalidateQueries({ queryKey: projectTeamQuery(projectId).queryKey }),
      ]);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setRetrying(false);
    }
  }
  const title = {
    offline: 'proj.leads.offlineBannerTitle',
    retrying: 'proj.leads.deliveryRetryTitle',
    failed: 'proj.leads.turnFailedTitle',
  }[notice.kind];
  return (
    <Callout tone="waiting" title={t(title)} className="mx-auto w-full max-w-[760px]">
      <p className="mt-1 wrap-anywhere">{notice.message}</p>
      {notice.next_retry_at ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('proj.leads.nextRetry')} <time dateTime={notice.next_retry_at} className="tabular-nums">{fullTime(notice.next_retry_at, locale)}</time>
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button size="sm" disabled={retrying} onClick={() => void retry()}>{t('proj.leads.retryNow')}</Button>
        <Link to="/machines" className="text-xs font-medium text-link no-underline hover:underline">{t('proj.leads.inspectMachine')}</Link>
      </div>
      {problem ? <Problem role="alert" className="mt-1.5">{problem}</Problem> : null}
    </Callout>
  );
}

// Sleek pinned bar above the conversation scroll so pending project/task decisions never get
// buried when webhook alerts or run updates flood the stream. Clicking a decision pill jumps
// directly to the interactive card in the stream without duplicating card DOM nodes.
function PinnedDecisionsBanner({ projectId, approvals }: { projectId: string; approvals: readonly Approval[] }) {
  const { t } = useI18n();
  if (approvals.length === 0) return null;
  const scrollToCard = (approvalId: string): void => {
    const el = document.getElementById(`approval-${approvalId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  return (
    <div
      role="status"
      aria-label={t('core.project.pinnedDecisionsTitle', { count: approvals.length })}
      className="flex-none border-b border-waiting-border/70 bg-waiting-soft/45 px-4 py-2"
    >
      <div className="mx-auto flex w-full max-w-[760px] flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 font-medium text-waiting-foreground">
            <CircleHelp className="size-3.5 flex-none" aria-hidden="true" />
            <span>{t('core.project.pinnedDecisionsTitle', { count: approvals.length })}</span>
          </span>
          {approvals.map((card) => {
            const countdown = card.mode === 'default_timeout' ? formatAutoProceedRemaining(card.auto_proceed_at, t) : null;
            const title = card.task_title || t('tsk.approval.projectFallback');
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => scrollToCard(card.id)}
                className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-waiting-border bg-raised/90 px-2.5 py-0.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-raised"
              >
                <span className="truncate max-w-[240px]">{title}</span>
                {countdown ? <span className="text-2xs font-normal text-waiting-foreground">· {countdown}</span> : null}
              </button>
            );
          })}
        </div>
        <Link
          to={`/decisions?project=${encodeURIComponent(projectId)}`}
          className="flex-none text-xs font-medium text-link no-underline hover:underline"
        >
          {t('core.project.pinnedDecisionsBoard')}
        </Link>
      </div>
    </div>
  );
}

// The bar every side of a project stands under: its name, its four sides, and whatever the
// side in view can do; under it, a paused project says so. An archived project carries its
// mark beside the name, and says the rest in the conversation.
function ProjectBar({ id, project, actions }: { id: string; project: Pick<Project, 'name'> & Partial<Pick<Project, 'waiting' | 'paused_at' | 'archived_at'>> | undefined; actions?: ReactNode }) {
  const { t } = useI18n();
  const waiting = project?.waiting ?? 0;
  const archived = project?.archived_at != null;
  return (
    <>
    <PageBar
      title={project?.name ?? t('project.defaultTitle')}
      crumbs={[{ label: t('nav.projects'), to: '/projects' }]}
      actions={actions}
      badge={archived ? <Badge tone="ended">{PROJECT_ARCHIVED_LABEL}</Badge> : undefined}
    >
      <PageTabs
        label={t('project.tabsLabel')}
        tabs={[
          { to: projectPath(id), label: t('project.tabChat') },
          { to: projectPath(id, 'work'), label: t('project.tabWork'), count: waiting || undefined },
          { to: projectPath(id, 'collaboration'), label: t('project.tabCollaboration') },
          { to: projectPath(id, 'triggers'), label: t('project.tabTriggers') },
          { to: projectPath(id, 'settings'), label: t('project.tabSettings') },
        ]}
      />
    </PageBar>
    {archived ? null : project?.paused_at ? <PausedNotice project={{ id, paused_at: project.paused_at }} /> : null}
    </>
  );
}

function EmptyTalk({ id }: { id: string }) {
  const { t } = useI18n();
  const ask = useAsk(id);
  return (
    <div className="mx-auto mt-[10vh] max-w-[480px] text-center">
      <h2 className="text-lg font-semibold">{t('project.emptyTitle')}</h2>
      <p className="mt-2 text-sm text-muted-foreground">{t('project.emptyBody1')}</p>
      <p className="mt-1 text-sm text-muted-foreground">{t('project.emptyBody2')}</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        {EXAMPLE_ASKS.map((text) => <Button key={text} size="sm" onClick={() => ask(text)}>{text}</Button>)}
      </div>
    </div>
  );
}

const MAX_COMPOSER_ATTACHMENTS = 8;

function normalizeUploadFile(file: File): File {
  if (file.name && file.name.trim() !== '') return file;
  const ext = file.type.split('/')[1]?.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
  return new File([file], `attachment-${Date.now()}.${ext}`, { type: file.type || 'application/octet-stream' });
}

// The box holds what the console keeps as the draft, not a text of its own: the owner
// can go and look something up on another page and find it as they left it, and a text
// the service refused while they were away is back in it, with the reason.
function Composer({ enabled, busy, project, leadId = null, leadName = null, dimmed = false, fatalRouterError = null, focusSignal = 0 }: { enabled: boolean; busy: boolean; project: string; leadId?: string | null; leadName?: string | null; dimmed?: boolean; fatalRouterError?: string | null; focusSignal?: number }) {
  const { t } = useI18n();
  const live = useLive();
  const client = useQueryClient();
  const liveState = useLiveState();
  const { sending, draft, attachments, references, quotes, refused } = enabled
    ? liveState
    : { sending: null, draft: '', attachments: [], references: [], quotes: [], refused: null };
  const locked = !enabled || sending !== null;
  const location = useLocation();
  // "在对话里谈这项工作" arrives here with the sentence begun, and the caret goes into it.
  const begun = (location.state as { compose?: boolean } | null)?.compose === true;
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const triggerController = useRef<ComposerReferenceController>({ open: false, activeOptionId: null, handleKeyDown: () => false });
  // The menu reports its own state so the box can carry the combobox semantics: expanded, which
  // option is current, and which listbox to point at. A ref alone would not re-render.
  const [menuState, setMenuState] = useState<ComposerReferenceMenuState | null>(null);
  const [caret, setCaret] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [referenceNotice, setReferenceNotice] = useState<string | null>(null);
  // Set while an IME is composing. No trigger is recognised and no key is taken then: an Enter
  // that confirms a candidate is the user's, not the console's. The ref is the handler's copy:
  // a keystroke can land before React has re-rendered the state.
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [review, setReview] = useState(false);
  const [focus, setFocus] = useState('');
  const [ownerAccept, setOwnerAccept] = useState(false);

  async function send(): Promise<void> {
    if (locked || uploading) return;
    const valid = await live.send(review || ownerAccept ? {
      ...(review ? { independent_review: true, ...(focus.trim() ? { review_focus: focus.trim() } : {}) } : {}),
      ...(ownerAccept ? { owner_accept_required: true } : {}),
    } : undefined);
    const target = live.getState().focus;
    if (valid && target?.project === project && (target.lead ?? null) === leadId) {
      setReview(false); setFocus(''); setOwnerAccept(false);
    }
  }

  useEffect(() => {
    if (enabled && (begun || focusSignal > 0)) input.current?.focus();
  }, [enabled, begun, focusSignal]);

  useEffect(() => {
    composingRef.current = false;
    setComposing(false);
    setReview(false);
    setFocus('');
    setOwnerAccept(false);
    setUploadError(null);
    setPasteNotice(null);
    setReferenceNotice(null);
  }, [project, leadId]);

  useEffect(() => {
    if (!pasteNotice) return undefined;
    const timer = window.setTimeout(() => setPasteNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [pasteNotice]);

  useEffect(() => {
    if (!referenceNotice) return undefined;
    const timer = window.setTimeout(() => setReferenceNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [referenceNotice]);

  async function handleUploadFiles(files: File[], convertedPasteText?: string): Promise<void> {
    if (files.length === 0 || locked || uploading) return;
    const remaining = MAX_COMPOSER_ATTACHMENTS - live.getState().attachments.length;
    if (remaining <= 0) {
      setUploadError(t('proj.chat.maxAttachments', { max: MAX_COMPOSER_ATTACHMENTS }));
      return;
    }
    const batch = files.slice(0, remaining);
    setUploading(true);
    setUploadError(null);
    let uploadedAny = false;
    const errors: string[] = [];
    try {
      for (const rawFile of batch) {
        const file = normalizeUploadFile(rawFile);
        try {
          const { file: uploaded } = await uploadProjectFile(project, file, { kind: 'upload', draft: true });
          live.addAttachment(uploaded, leadId);
          uploadedAny = true;
        } catch (error) {
          errors.push(t('proj.files.uploadFileError', { name: file.name, reason: messageOf(error) }));
        }
      }
      if (uploadedAny) {
        await client.invalidateQueries({ queryKey: projectFilesQuery(project).queryKey });
        if (convertedPasteText !== undefined) setPasteNotice(t('project.pastedAsFile'));
      } else if (convertedPasteText !== undefined) {
        // Restore pasted text into the draft if conversion upload failed so the user never loses it.
        const current = live.getState().draft;
        live.type(current ? `${current}\n${convertedPasteText}` : convertedPasteText);
      }
      if (errors.length > 0) {
        setUploadError(errors.join(t('proj.files.errorSep')));
      } else if (files.length > remaining) {
        setUploadError(t('proj.chat.maxAttachmentsTruncated', { max: MAX_COMPOSER_ATTACHMENTS }));
      }
    } finally {
      setUploading(false);
    }
  }

  function onFileInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    void handleUploadFiles(selected);
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    const files: File[] = [];
    const items = event.clipboardData?.items;
    if (items) {
      for (const item of Array.from(items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
    }
    if (files.length === 0 && event.clipboardData?.files?.length) {
      files.push(...Array.from(event.clipboardData.files));
    }
    const plainText = event.clipboardData?.getData('text/plain') ?? '';
    if (files.length > 0) {
      if (!plainText) event.preventDefault();
      void handleUploadFiles(files);
      return;
    }
    if (plainText && new Blob([plainText]).size > LARGE_PASTE_THRESHOLD) {
      // Reserve an upload slot before intercepting the paste: if already uploading or at the
      // attachment limit, let the text paste normally instead of silently dropping it.
      if (sending !== null || uploading || live.getState().attachments.length >= MAX_COMPOSER_ATTACHMENTS) {
        return;
      }
      event.preventDefault();
      void handleUploadFiles([createPastedLogFile(plainText)], plainText);
    }
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const dropped = event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
    void handleUploadFiles(dropped);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // An IME owns the keyboard while it is composing. React state lags a keystroke, so the ref
    // is what the handlers ask; `isComposing`/229 catch a browser that does not fire the events
    // in the order we expect. Neither the menu, nor Enter-to-send, nor Backspace-to-remove takes
    // the key then: the candidate the owner is choosing is theirs.
    if (locked || composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (triggerController.current.handleKeyDown(event)) return;
    if (event.key === 'Enter' && event.shiftKey) return;
    // Backspace at the very start of an empty box takes back the last reference, the way it
    // takes back a character: a chip is something the owner put in and can put out again.
    if (
      event.key === 'Backspace'
      && draft === ''
      && references.length > 0
      && (event.currentTarget.selectionStart ?? 0) === 0
      && (event.currentTarget.selectionEnd ?? 0) === 0
    ) {
      event.preventDefault();
      live.removeReference(references[references.length - 1]!);
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (!uploading) void send();
  }

  function syncCaretFromEl(el: HTMLTextAreaElement | null): void {
    if (!el) return;
    setCaret(el.selectionStart ?? el.value.length);
  }

  function handleApplyTrigger(nextValue: string, nextCaret: number): void {
    live.type(nextValue);
    setCaret(nextCaret);
    queueMicrotask(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function handlePickReference(reference: ComposerReference): void {
    // The menu marks what is already on the message and says when the message is full; this is
    // the message itself refusing, so the owner is told rather than left wondering.
    if (references.some((existing) => composerReferenceKey(existing) === composerReferenceKey(reference))) return;
    if (!live.addReference(reference)) {
      setReferenceNotice(t('proj.composer.refTooMany', { max: MAX_MESSAGE_REFERENCES }));
    }
  }

  // A picked project file *is* an attachment, the same thing the paperclip produces: one
  // representation, with the previews, the image input and `read_project_file` that come with it.
  function handlePickFile(file: ProjectFileSummary): void {
    live.addAttachment(file);
  }

  const canSend = (draft.trim() !== '' || attachments.length > 0 || references.length > 0 || quotes.length > 0) && !uploading && !locked;

  return (
    <form
      className={cn(
        'flex-none px-4 pt-1 pb-[max(14px,env(safe-area-inset-bottom))] transition-opacity duration-150',
        dimmed && 'opacity-75 hover:opacity-100 focus-within:opacity-100',
      )}
      onSubmit={(event) => {
        event.preventDefault();
        if (!uploading) void send();
      }}
    >
      <div className="relative mx-auto w-full max-w-[760px]">
        {refused ? <Problem role="alert" className="mb-1.5">{t('project.sendFailed', { reason: refused })}</Problem> : null}
        {uploadError ? <Problem role="alert" className="mb-1.5">{t('project.uploadFailed', { reason: uploadError })}</Problem> : null}
        {pasteNotice ? <p className="mb-1.5 text-xs text-muted-foreground">{pasteNotice}</p> : null}
        {referenceNotice ? <p role="status" className="mb-1.5 text-xs text-muted-foreground">{referenceNotice}</p> : null}
        {busy ? (
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Dot tone="running" />{t('project.routerProcessing')}</span>
            <Button size="sm" onClick={() => { post('/api/interrupt', { project_id: project, ...(leadId ? { lead_id: leadId } : {}) }).catch((error: unknown) => live.showError(messageOf(error))); }}><Square className="size-3 fill-current" />{t('project.interrupt')}</Button>
          </div>
        ) : null}
        <ComposerReferenceMenu
          projectId={project}
          value={draft}
          caret={caret}
          disabled={locked}
          composing={composing}
          controllerRef={triggerController}
          picked={references}
          max={MAX_MESSAGE_REFERENCES}
          onApply={handleApplyTrigger}
          onPick={handlePickReference}
          onPickFile={handlePickFile}
          // `/usage` removes its own token through `onApply` and hands the summary here; the
          // summary belongs in the draft, beside whatever the owner had already written.
          onUsageAction={(summary: string) => {
            const current = live.getState().draft.trimEnd();
            live.type(current ? `${current}\n${summary}` : summary);
          }}
          onStateChange={setMenuState}
        />
        {/* One box: quotes, attachments, text, and the buttons to attach/send. The ring is the box's, so it reads as one control. */}
        <div
          data-slot="composer-box"
          onDragEnter={onDragEnter}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={cn(
            'flex flex-col rounded-xl border border-input bg-background shadow-sm transition-[border-color,background-color,box-shadow] duration-100 focus-within:border-ring focus-within:outline-2 focus-within:-outline-offset-1 focus-within:outline-ring/35',
            dragging && 'border-dashed border-primary bg-brand-soft/25',
          )}
        >
          <QuoteTray
            quotes={quotes}
            disabled={locked}
            submitDisabled={locked || uploading}
            onRemove={(quoteId) => live.removeQuote(quoteId)}
            onClear={() => live.clearQuotes()}
            onUpdateReply={(quoteId, reply) => live.updateQuoteReply(quoteId, reply)}
            onSubmit={() => { if (!uploading && sending === null) void send(); }}
          />
          {attachments.length > 0 || uploading ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 pt-2.5 pb-2">
              {attachments.map((file) => (
                <div
                  key={file.id}
                  className="inline-flex max-w-[240px] items-center gap-2 rounded-lg border border-border bg-muted/60 py-1 pr-1 pl-1.5 text-xs"
                >
                  {file.is_image ? (
                    <img
                      src={projectFileRawUrl(project, file.id)}
                      alt={file.name}
                      className="size-10 flex-none rounded-md border border-border/60 object-cover"
                    />
                  ) : (
                    <span className="flex size-7 flex-none items-center justify-center rounded-md bg-background text-muted-foreground" aria-hidden="true">
                      {file.previewable ? <AppWindow className="size-3.5 text-brand-foreground" /> : <Paperclip className="size-3.5" />}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground" title={file.name}>{file.name}</div>
                    <div className="text-2xs text-muted-foreground tabular-nums">{formatFileSize(file.size)}</div>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('proj.chat.removeAttachmentAria', { name: file.name })}
                    className="size-6 flex-none rounded-md"
                    disabled={locked}
                    onClick={() => live.removeAttachment(file.id)}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ))}
              {uploading ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  {t('project.uploading')}
                </span>
              ) : null}
            </div>
          ) : null}
          {/* What the owner picked with `/` and `@`: chips, not text, so a mention can be taken
              back with one click or one backspace without editing the sentence around it. */}
          <ComposerReferenceTray
            references={references}
            disabled={locked}
            onRemove={(reference) => live.removeReference(reference)}
          />
          <div className="relative flex items-end gap-1.5 py-1.5 pr-1.5 pl-2">
            <input
              ref={fileInput}
              type="file"
              multiple
              disabled={locked || uploading}
              className="sr-only top-0 left-0"
              aria-label={t('proj.chat.chooseAttachmentsAria')}
              onChange={onFileInputChange}
            />
            <Tooltip text={t('project.attachTooltip')}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t('project.attachLabel')}
                className="rounded-lg"
                disabled={locked || uploading}
                onClick={() => fileInput.current?.click()}
              >
                {uploading ? <Loader2 className="size-4 animate-spin" /> : <Paperclip className="size-4" />}
              </Button>
            </Tooltip>
            {/* The combobox owns the popup: `aria-expanded` and `aria-haspopup` belong on it (they
                are not roles a `textarea` may carry), while the textbox keeps the properties a
                textbox *does* support — `aria-autocomplete` and `aria-activedescendant` — and
                points at the same listbox by id. The textarea stays a multi-line textbox with its
                IME behaviour; only the wrapper is the combobox. */}
            <div
              role="combobox"
              aria-label={t('project.composerPlaceholder')}
              aria-haspopup="listbox"
              aria-expanded={menuState?.open === true}
              aria-controls={menuState?.open === true ? menuState.listboxId : undefined}
              // While the popup holds a previous fragment's answer rather than this one's, it is
              // still being filled: that is what `aria-busy` says.
              aria-busy={menuState?.settled === false}
              className="flex min-w-0 flex-1 items-end"
            >
              <Textarea
                ref={input}
                rows={1}
                placeholder={quotes.length > 0 ? t('project.composerPlaceholderWithQuotes') : t('project.composerPlaceholder')}
                aria-label={t('project.composerPlaceholder')}
                aria-autocomplete="list"
                aria-controls={menuState?.open === true ? menuState.listboxId : undefined}
                aria-activedescendant={menuState?.open === true ? menuState.activeOptionId ?? undefined : undefined}
                className="max-h-[40vh] min-h-8 flex-1 overflow-y-auto border-0 bg-transparent px-1 py-1.5 text-base shadow-none focus:outline-0 read-only:bg-transparent"
                value={draft}
                disabled={!enabled}
                readOnly={sending !== null}
                onChange={(event) => {
                  live.type(event.target.value);
                  syncCaretFromEl(event.target);
                }}
                onSelect={(event) => syncCaretFromEl(event.currentTarget)}
                onClick={(event) => syncCaretFromEl(event.currentTarget)}
                onKeyUp={(event) => syncCaretFromEl(event.currentTarget)}
                onBlur={() => {
                  composingRef.current = false;
                  setComposing(false);
                }}
                onCompositionStart={() => {
                  composingRef.current = true;
                  setComposing(true);
                }}
                onCompositionEnd={(event) => {
                  composingRef.current = false;
                  setComposing(false);
                  syncCaretFromEl(event.currentTarget);
                }}
                onPaste={onPaste}
                onKeyDown={onKeyDown}
              />
            </div>
            <Tooltip text={t('project.sendTooltip')}>
              <Button
                variant="primary"
                size="icon"
                type="submit"
                aria-label={t('common.send')}
                data-ready={canSend ? 'true' : 'false'}
                className="rounded-lg"
                disabled={locked || uploading}
              >
                <ArrowUp strokeWidth={2.25} />
              </Button>
            </Tooltip>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 px-3 py-1 text-2xs text-faint">
            <span>{leadName ? t('proj.leads.composerRecipient', { name: leadName }) : t('project.composerRecipient')}</span>
            <ComposerTargetChip mode="project" projectId={project} fatalRouterError={fatalRouterError} compact />
          </div>
        </div>
        <div className="mt-2 px-1">
          <Sheet>
            <SheetTrigger asChild><Button type="button" size="sm" variant="ghost" disabled={locked}>{t('tsk.review.newTaskSettings')}</Button></SheetTrigger>
            <SheetContent title={t('tsk.review.newTaskSettings')}>
              <IndependentReviewFields review={review} focus={focus} owner={ownerAccept} disabled={locked} onReview={setReview} onFocus={setFocus} onOwner={setOwnerAccept} />
            </SheetContent>
          </Sheet>
        </div>
        {/* A phone sends with its keyboard's own key: the line would only take space there. */}
        <p className="mt-1.5 hidden text-center text-2xs text-faint shell:block">{t('project.composerHint')}</p>
      </div>
    </form>
  );
}

// What of the conversation in view belongs here: the read was of this segment, but the stream
// pushes every project's messages. A row that names another project or segment is someone
// else's; what is queued for the project has no segment yet and goes with the current one.
function inView(rows: Iterable<Message>, project: string, segment: string | null, writable: boolean, leadId: string | null = null): Message[] {
  const all = [...rows];
  const mine = (row: Message): boolean => {
    if (row.project_id != null && row.project_id !== project) return false;
    if (row.basis === 'legacy') return false;
    if (row.segment_id == null) {
      if ((row.lead_id ?? null) !== leadId) return false;
      return writable || row.project_id == null;
    }
    return row.segment_id === segment;
  };
  const inboundRows = all.filter((row) => row.direction === 'in' && mine(row));
  const inbound = new Set(inboundRows.map(({ id }) => id));
  const turns = new Set(
    inboundRows.flatMap((row) => (row.turn_message_id && isConfirmedTurnState(row.state) ? [row.turn_message_id] : [])),
  );
  return all.filter((row) => {
    if (row.direction === 'in') return inbound.has(row.id);
    if (row.external_id.startsWith('reply:')) {
      if (row.project_id != null && row.project_id !== project) return false;
      if (row.basis === 'legacy') return false;
      if (row.segment_id != null) return row.segment_id === segment;
      if (row.lead_id !== undefined && (row.lead_id ?? null) !== leadId) return false;
      const target = row.external_id.slice('reply:'.length);
      return inbound.has(target) || turns.has(target);
    }
    return mine(row);
  });
}

const worksOf = (tasks: readonly Task[] | undefined, project: string): Task[] => (tasks ?? []).filter((task) => task.project_id === project);

// Compact collapsible work-status bar shown above the chat below 1180px so active,
// waiting and ready tasks remain visible even when the side workspace rail is hidden.
function CompactWorkBar({ id, selectedThreadId, onSelectThread }: {
  id: string;
  selectedThreadId?: string | null;
  onSelectThread: (taskId: string) => void;
}) {
  const { t } = useI18n();
  const { data: listing } = useQuery(tasksQuery);
  const [open, setOpen] = useState(false);
  const works = worksOf(listing?.tasks, id).filter((task) => workGroup(task) !== WORK_GROUPS.ended);
  const children = listing?.children ?? [];
  if (works.length === 0) return null;
  const waitingCount = works.filter((task) => {
    const group = workGroup(task);
    return group === WORK_GROUPS.waiting || group === WORK_GROUPS.ready;
  }).length;
  const movingCount = works.length - waitingCount;
  const summaryParts = [
    waitingCount > 0 ? t('proj.chat.compactWaiting', { count: waitingCount }) : null,
    movingCount > 0 ? t('proj.chat.compactMoving', { count: movingCount }) : null,
  ].filter(Boolean).join(' · ');
  return (
    <section aria-label={t('proj.chat.compactBarAria')} className="flex-none border-b border-border bg-muted/40 px-4 py-1.5 wide:hidden">
      <div className="mx-auto flex w-full max-w-[760px] items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 text-left text-xs text-foreground hover:bg-hover"
        >
          <Dot tone={waitingCount > 0 ? 'waiting' : 'running'} />
          <span className="font-medium">{t('proj.chat.compactBarTitle', { count: works.length })}</span>
          {summaryParts ? <span className="min-w-0 truncate text-muted-foreground">{summaryParts}</span> : null}
          <Chevron className={cn('ml-auto transition-transform duration-100', open && 'rotate-90')} />
        </button>
        <Link to={projectPath(id, 'work')} className="flex-none text-xs text-muted-foreground">{t('common.all')}</Link>
      </div>
      {open ? (
        <div className="mx-auto mt-1.5 max-h-56 w-full max-w-[760px] overflow-y-auto rounded-lg border border-border bg-raised">
          <div className="grid grid-cols-[minmax(0,1fr)] divide-y divide-border">
            {works.map((task) => (
              <WorkRow
                key={task.id}
                task={task}
                dense
                selected={selectedThreadId === task.id}
                onSelect={(taskId) => {
                  setOpen(false);
                  onSelectThread(taskId);
                }}
                className="px-2.5"
                children={children.filter((child) => child.parent_id === task.id)}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function TalkSkeleton() {
  return (
    <div aria-hidden="true" className="flex flex-col gap-5">
      <Skeleton className="ml-auto h-10 w-2/3" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="ml-auto h-10 w-1/2" />
    </div>
  );
}

// A project's Router conversation: the current segment is written to, an earlier one is read
// only, and "新话题" starts the next one.
function ConversationTab({ id, project }: { id: string; project: Project | undefined }) {
  const { t } = useI18n();
  const live = useLive();
  const client = useQueryClient();
  const [asked, setAsked] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const threadSheetOpenerRef = useRef<HTMLElement | null>(null);
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [sideAskOpen, setSideAskOpen] = useState(false);
  const [sideAskQuote, setSideAskQuote] = useState<SideAskQuote | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const rawLeadParam = searchParams.get('lead');
  const activeLeadId = rawLeadParam && rawLeadParam !== 'root' ? rawLeadParam : null;
  const teamRes = useQuery(projectTeamQuery(id));
  const leads = teamRes.data?.leads ?? [];
  const rootRuntime = teamRes.data?.root ?? null;
  const activeLead = useMemo(
    () => (activeLeadId ? leads.find((l) => l.id === activeLeadId) ?? null : null),
    [leads, activeLeadId],
  );
  const [wakingLead, setWakingLead] = useState(false);
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);

  const selectLead = useCallback((nextLeadId: string | null): void => {
    setAsked(null);
    setProblem(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextLeadId) next.set('lead', nextLeadId);
      else next.delete('lead');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const metaUrl = useMemo(() => {
    const params = new URLSearchParams();
    if (asked) params.set('segment', asked);
    if (activeLeadId) params.set('lead', activeLeadId);
    const qs = params.toString();
    return `/api/projects/${encodeURIComponent(id)}/conversation${qs ? `?${qs}` : ''}`;
  }, [id, asked, activeLeadId]);

  const meta = useQuery({
    queryKey: [PAGE, 'conversation', id, activeLeadId, asked],
    queryFn: () => api<Conversation>(metaUrl),
  });
  const shown = meta.data?.segment ?? null;
  const writable = meta.data?.writable ?? false;
  const home = meta.data?.home;
  const ownerNotice = home?.phase === 'frozen' ? t('proj.chat.homeFrozen')
    : home?.phase === 'incoming' ? t('proj.chat.homeIncoming')
    : home?.phase === 'unknown' ? t('proj.chat.homeUnknown') : null;
  // Archived is out of sight everywhere else; its conversation still opens, read only until
  // it is restored. The list is the fresher answer once it has one; before that, the
  // conversation's own read says it.
  const archived = project !== undefined ? project.archived_at != null : meta.data?.project.archived_at != null;
  const archive = useProjectFlag({ id, archived_at: project?.archived_at ?? null }, 'archived');
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const filesQuery = useQuery(projectFilesQuery(id));
  const fileCount = (filesQuery.data?.files ?? []).filter(isProjectLibraryFile).length;
  useEffect(() => {
    if (meta.data) {
      live.focusOn({ project: id, segment: shown, ...(activeLeadId ? { lead: activeLeadId } : {}) });
    }
  }, [live, id, meta.data, shown, activeLeadId]);
  useEffect(() => () => live.focusOn(null), [live]);
  const selectedThreadId = searchParams.get('thread');
  const [railTab, setRailTab] = useState<RailTab>('threads');
  const wide = useWide();
  const [threadPaneWidth, setThreadPaneWidth] = useState<number>(() => loadThreadPaneWidth());
  const [threadFocused, setThreadFocused] = useState(false);
  const [activePane, setActivePane] = useState<'chat' | 'thread'>('chat');
  const resizeCleanup = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    resizeCleanup.current?.();
  }, []);

  useEffect(() => {
    const el = workspaceRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const sync = () => setWorkspaceWidth(el.clientWidth);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!selectedThreadId || !wide) setThreadFocused(false);
  }, [selectedThreadId, wide]);

  const effectiveThreadMax = workspaceWidth > 0
    ? Math.max(MIN_THREAD_PANE_WIDTH, Math.min(MAX_THREAD_PANE_WIDTH, workspaceWidth - 360))
    : MAX_THREAD_PANE_WIDTH;
  const effectiveThreadWidth = Math.min(threadPaneWidth, effectiveThreadMax);

  const updateThreadWidth = useCallback((nextWidth: number) => {
    const clamped = Math.min(effectiveThreadMax, clampThreadPaneWidth(nextWidth));
    setThreadPaneWidth(clamped);
    saveThreadPaneWidth(clamped);
  }, [effectiveThreadMax]);

  const startResize = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    resizeCleanup.current?.();
    const startX = event.clientX;
    const startWidth = effectiveThreadWidth;
    let latestWidth = startWidth;

    const onMouseMove = (moveEvent: MouseEvent): void => {
      latestWidth = Math.min(effectiveThreadMax, clampThreadPaneWidth(startWidth + (startX - moveEvent.clientX)));
      setThreadPaneWidth(latestWidth);
    };
    const onMouseUp = (): void => {
      saveThreadPaneWidth(latestWidth);
      cleanup();
    };
    const cleanup = (): void => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      resizeCleanup.current = null;
    };
    resizeCleanup.current = cleanup;
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }, [effectiveThreadWidth, effectiveThreadMax]);

  const openThread = useCallback((taskId: string) => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      threadSheetOpenerRef.current = document.activeElement;
    }
    setActivePane('thread');
    setSearchParams((prev) => {
      if (prev.get('thread') === taskId) return prev;
      const next = new URLSearchParams(prev);
      next.set('thread', taskId);
      return next;
    });
  }, [setSearchParams]);

  const closeThread = useCallback(() => {
    setThreadFocused(false);
    setActivePane('chat');
    setSearchParams((prev) => {
      if (!prev.has('thread')) return prev;
      const next = new URLSearchParams(prev);
      next.delete('thread');
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  useEffect(() => {
    if (!selectedThreadId || !wide) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
        if (target.closest('[role="dialog"], [role="alertdialog"], [data-slot="dialog"], [data-slot="sheet"], [data-slot="confirm"]')) return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      closeThread();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedThreadId, wide, closeThread]);

  const { data: listing } = useQuery(tasksQuery);
  const liveTasks = useMemo(() => {
    const map = new Map<string, Task>();
    for (const task of listing?.tasks ?? []) map.set(task.id, task);
    for (const child of listing?.children ?? []) map.set(child.id, child);
    return map;
  }, [listing]);
  const selectedThreadTitle = selectedThreadId ? liveTasks.get(selectedThreadId)?.title : undefined;
  const attachToComposer = writable && !archived
    ? (file: ProjectFileSummary) => { live.addAttachment(file); }
    : undefined;

  const { messages, changes, sending, sendingAttachments, sendingReferences, summary, loaded, focus } = useLiveState();
  // Read for this very conversation, not for the one in view a moment ago.
  const focused = focus?.project === id && (focus.lead ?? null) === activeLeadId && focus.segment === shown;
  const ready = loaded && meta.data !== undefined && focused;
  const { data: approvals } = useQuery(approvalsQuery);
  const projectApprovals = useMemo(
    () => (writable
      ? (approvals ?? []).filter((card) =>
        (card.project_id === undefined || card.project_id === id)
        && (activeLeadId === null ? (card.lead_id ?? null) === null : card.lead_id === activeLeadId))
      : []),
    [approvals, writable, id, activeLeadId],
  );
  const rootOpenDecisions = useMemo(
    () => (approvals ?? []).filter((card) => card.state === 'open' && (card.project_id === undefined || card.project_id === id) && (card.lead_id ?? null) === null).length,
    [approvals, id],
  );
  const openProjectApprovals = useMemo(
    () => projectApprovals.filter((card) => card.state === 'open'),
    [projectApprovals],
  );
  const rows = useMemo(() => inView(messages.values(), id, shown, writable, activeLeadId), [messages, id, shown, writable, activeLeadId]);
  const items = useMemo(
    () => conversationItems({
      messages: rows, changes,
      approvals: projectApprovals,
      sending: writable ? sending : null,
      sendingAttachments: writable ? sendingAttachments : [],
      sendingReferences: writable ? sendingReferences : [],
    }),
    [rows, changes, projectApprovals, sending, sendingAttachments, sendingReferences, writable, t],
  );
  // Waiting for the turn under way is the same question the composer asks.
  const busy = useMemo(() => rows.some((row) => row.state === 'processing'), [rows]);
  const canStartNewTopic = Boolean(meta.data) && writable && !archived && !busy && rows.length > 0;

  const { data: serviceState } = useQuery(stateQuery);
  const [restartingRouter, setRestartingRouter] = useState(false);
  const [restartProblem, setRestartProblem] = useState<string | null>(null);
  const projectRouter = serviceState?.router.projects?.find((each) => each.project_id === id && (each.lead_id ?? null) === activeLeadId);
  const machineLead = activeLead?.placement_mode === 'machine' && activeLead.state === 'active' ? activeLead : null;
  const remoteNotice = machineLead?.remote_notice;
  const remoteStatusUnknown = projectRouter?.remote_status_unknown ?? meta.data?.remote_status_unknown ?? activeLead?.remote_status_unknown ?? false;
  const fatalRouterError = serviceState
    ? (serviceState.router.host_error
      ?? (machineLead ? machineLead.error : (projectRouter?.error ?? activeLead?.error))
      ?? (!machineLead && (activeLead?.router_account ?? project?.router?.account ?? null) === null ? serviceState.router.error : null))
    : (meta.data?.router_error ?? activeLead?.error ?? null);

  async function wakeActiveLead(): Promise<void> {
    if (!activeLead || wakingLead) return;
    setWakingLead(true);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(id)}/leads/${encodeURIComponent(activeLead.id)}/activate`, {});
      await Promise.all([
        client.invalidateQueries({ queryKey: [PAGE, 'project-leads', id] }),
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', id] }),
      ]);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setWakingLead(false);
    }
  }

  async function restartRouter(): Promise<void> {
    if (restartingRouter) return;
    setRestartingRouter(true);
    setRestartProblem(null);
    try {
      await post('/api/router/restart');
      await Promise.all([
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', id] }),
      ]);
    } catch (error) {
      setRestartProblem(messageOf(error));
    } finally {
      setRestartingRouter(false);
    }
  }

  async function newTopic(): Promise<void> {
    if (!canStartNewTopic) return;
    if (!window.confirm(t('project.newTopicConfirm'))) return;
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(id)}/new-topic`, activeLeadId ? { lead_id: activeLeadId } : undefined);
      setAsked(null);
      await client.invalidateQueries({ queryKey: [PAGE, 'conversation', id] });
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  // The service has the durable half of a turn that never finished; it replays it only when
  // that turn committed nothing but its reply, and answers with the reason it will not.
  async function retryUnverified(messageId: string): Promise<void> {
    if (retryingMessageId !== null) return;
    setRetryingMessageId(messageId);
    setProblem(null);
    try {
      await post(`/api/projects/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/retry`);
      await Promise.all([
        client.invalidateQueries({ queryKey: [PAGE, 'conversation', id] }),
        client.invalidateQueries({ queryKey: stateQuery.queryKey }),
      ]);
    } catch (error) {
      setProblem(t('proj.conv.retryFailed', { reason: messageOf(error) }));
    } finally {
      setRetryingMessageId(null);
    }
  }

  const quoteToMain = useCallback((quote: { source: string; sourceKey?: import('@/lib/quotes').QuoteSourceKey; excerpt: string }): boolean => {
    if (!writable || archived) return false;
    const ok = live.addQuote(quote, id);
    if (!ok) {
      live.showError(t('quote.trayFull', { max: MAX_COMPOSER_QUOTES }));
      return false;
    }
    setActivePane('chat');
    setComposerFocusSignal((n) => n + 1);
    return true;
  }, [writable, archived, live, id, t]);

  const handleSelectionQuote = useCallback((selection: SelectedExcerpt) => {
    if (selection.pane === 'thread' && selectedThreadId) {
      const ok = live.addTaskQuote(selectedThreadId, {
        source: selection.source,
        ...(selection.sourceKey ? { sourceKey: selection.sourceKey } : {}),
        excerpt: selection.excerpt,
      });
      if (!ok) live.showError(t('quote.trayFull', { max: MAX_COMPOSER_QUOTES }));
      setActivePane('thread');
      return;
    }
    quoteToMain({
      source: selection.source,
      ...(selection.sourceKey ? { sourceKey: selection.sourceKey } : {}),
      excerpt: selection.excerpt,
    });
  }, [selectedThreadId, live, quoteToMain, t]);

  const handleSelectionSideAsk = useCallback((selection: SelectedExcerpt) => {
    setSideAskQuote({ source: selection.source, excerpt: selection.excerpt });
    setSideAskOpen(true);
  }, []);

  return (
    <>
      <ProjectBar
        id={id}
        project={project ?? meta.data?.project}
        actions={(
          <>
            {meta.data && meta.data.segments.length > 1 ? (
              <Select aria-label={t('project.segmentLabel')} value={shown ?? ''} onChange={(event) => setAsked(event.target.value || null)}>
                {meta.data.segments.map((segment: Segment, index: number) => (
                  <Option key={segment.id} value={segment.id}>
                    {segment.state === 'current'
                      ? t('proj.chat.segmentCurrent', { seq: index + 1 })
                      : t('proj.chat.segmentClosed', { seq: index + 1 })}
                  </Option>
                ))}
              </Select>
            ) : null}
            <Tooltip text={t('sideAsk.tooltip')}>
              <Button variant={sideAskOpen ? 'secondary' : 'ghost'} onClick={() => setSideAskOpen((open) => !open)}>
                <MessageCircleQuestion />
                <span className="max-sm:sr-only">{t('sideAsk.action')}</span>
              </Button>
            </Tooltip>
            <Tooltip text={t('project.filesTooltip')}>
              <Button variant="ghost" className="hidden sm:inline-flex" onClick={() => setFilesOpen(true)}>
                <FolderOpen />
                {t('project.files')}
                {fileCount > 0 ? (
                  <span className="rounded-full bg-hover px-1.5 text-xs leading-[18px] font-medium text-muted-foreground tabular-nums">
                    {fileCount}
                  </span>
                ) : null}
              </Button>
            </Tooltip>
            <Tooltip text={rows.length === 0 ? t('project.newTopicNoMsg') : busy ? t('project.newTopicBusy') : t('project.newTopicTooltip')}>
              <Button variant="ghost" className="hidden sm:inline-flex" disabled={!canStartNewTopic} onClick={() => void newTopic()}><MessageSquarePlus />{t('project.newTopic')}</Button>
            </Tooltip>
            <Menu>
              <MenuTrigger asChild><Button variant="ghost" size="icon" aria-label={t('common.more')}><Ellipsis /></Button></MenuTrigger>
              <MenuContent>
                <MenuItem className="sm:hidden" onSelect={() => setFilesOpen(true)}>
                  <FolderOpen />
                  {t('project.files')}
                  {fileCount > 0 ? <span className="ml-auto text-xs text-muted-foreground tabular-nums">{fileCount}</span> : null}
                </MenuItem>
                <MenuItem className="sm:hidden" disabled={!canStartNewTopic} onSelect={() => void newTopic()}>
                  <MessageSquarePlus />
                  {t('project.newTopic')}
                </MenuItem>
                <MenuItem asChild>
                  <Link to={`/legacy?project=${encodeURIComponent(id)}`} className="no-underline">
                    <History />
                    {meta.data && meta.data.legacy > 0 ? t('project.legacyCount', { count: meta.data.legacy }) : t('project.legacyRecord')}
                  </Link>
                </MenuItem>
              </MenuContent>
            </Menu>
          </>
        )}
      />
      <div ref={workspaceRef} className="flex min-h-0 flex-1">
        <div
          data-pane="chat"
          onFocusCapture={() => setActivePane('chat')}
          onPointerDownCapture={() => setActivePane('chat')}
          className={cn(
            'flex min-w-0 flex-1 flex-col',
            selectedThreadId !== null && wide && threadFocused && 'hidden',
          )}
        >
          <LeadPresenceStrip
            leads={leads}
            root={rootRuntime}
            activeLeadId={activeLeadId}
            rootOpenDecisions={rootOpenDecisions}
            rootBusy={activeLeadId === null && busy}
            onSelect={selectLead}
          />
          {activeLead && activeLead.state === 'active' ? (
            <LeadIdentityStrip projectId={id} lead={activeLead} />
          ) : null}
          <CompactWorkBar id={id} selectedThreadId={selectedThreadId} onSelectThread={openThread} />
          <PinnedDecisionsBanner projectId={id} approvals={openProjectApprovals} />
          <PageScroll follow opens="latest" resetKey={`${id}:${activeLeadId ?? 'root'}:${shown ?? ''}`}>
            <div className="mx-auto w-full max-w-[760px] px-4">
              {problem ? <Problem role="alert" className="mt-3">{problem}</Problem> : null}
              {meta.error ? <Problem role="alert" className="mt-3">{meta.error.message}</Problem> : null}
              {activeLead?.state === 'dormant' ? (
                <Callout
                  tone="waiting"
                  role="status"
                  className="mt-3"
                  action={(
                    <Button size="sm" disabled={wakingLead} onClick={() => void wakeActiveLead()}>
                      <Play className="size-3" aria-hidden="true" />
                      {t('proj.leads.activateNow')}
                    </Button>
                  )}
                >
                  {t('proj.leads.dormantNotice', { name: activeLead.name })}
                </Callout>
              ) : null}
              {activeLead?.state === 'retired' ? (
                <Note className="mt-4 rounded-lg bg-muted px-3 py-2">{t('proj.leads.retiredNotice', { name: activeLead.name })}</Note>
              ) : !writable && meta.data ? (
                <Note className="mt-4 rounded-lg bg-muted px-3 py-2">{ownerNotice ?? t('project.readOnlySegment')}</Note>
              ) : null}
              {meta.data?.messages_truncated && meta.data.messages_total !== undefined ? (
                <Note className="mt-3 rounded-lg bg-muted/60 px-3 py-2 text-xs">
                  {t('proj.chat.historyTruncated', { shown: rows.length, total: meta.data.messages_total })}
                </Note>
              ) : null}
              <div role="log" aria-label={t('project.tabChat')} className="flex flex-col gap-5 pt-6 pb-8 text-base">
                {writable && summary ? <p className="text-center text-xs text-faint">{summary}</p> : null}
                {/* Never another conversation's rows under this one's name: until this one has
                    been read once, the shape of what is coming. */}
                {ready ? items.map((item) => (
                  <ItemView
                    key={item.key}
                    item={item}
                    projectId={id}
                    onSelectTask={openThread}
                    liveTasks={liveTasks}
                    onQuote={writable && !archived ? quoteToMain : undefined}
                    onRetry={writable && !archived ? retryUnverified : undefined}
                    retryingMessageId={writable && !archived ? retryingMessageId : null}
                    empty={<EmptyTalk id={id} />}
                  />
                )) : <TalkSkeleton />}
              </div>
            </div>
          </PageScroll>
          {archived ? (
            <div className="flex-none px-4 pt-1 pb-[max(14px,env(safe-area-inset-bottom))]">
              <Callout
                tone="plain"
                role="status"
                aria-label={PROJECT_ARCHIVED_TEXT}
                title={PROJECT_ARCHIVED_TEXT}
                action={(
                  <div className="flex items-center gap-2">
                    <Button size="sm" disabled={archive.busy} onClick={() => void archive.set(false)}>{t('common.resume')}</Button>
                    {project && project.deletable?.allowed !== false ? (
                      <Button size="sm" variant="danger" onClick={() => setConfirmDelete(true)}>{t('project.deleteProject')}</Button>
                    ) : null}
                  </div>
                )}
                className="mx-auto w-full max-w-[760px]"
              >
                {PROJECT_ARCHIVED_NOTE}
                {archive.error ? <Problem role="alert" className="mt-1.5">{archive.error}</Problem> : null}
              </Callout>
              {project ? (
                <DeleteProjectDialog
                  project={project}
                  open={confirmDelete}
                  onOpenChange={setConfirmDelete}
                  onDeleted={() => { void navigate('/projects'); }}
                />
              ) : null}
            </div>
          ) : meta.data?.writable !== false ? (
            <>
              {writable && fatalRouterError ? (
                <div className="flex-none px-4 pt-2">
                  <Callout
                    tone="failed"
                    role="alert"
                    title={t('project.routerStoppedTitle')}
                    className="mx-auto w-full max-w-[760px]"
                    action={(
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          title={t('project.routerRestartScope')}
                          disabled={restartingRouter || Boolean(serviceState?.router.restarting)}
                          onClick={() => void restartRouter()}
                        >
                          {restartingRouter || serviceState?.router.restarting ? t('project.routerRestarting') : t('project.routerRestart')}
                        </Button>
                        <Link
                          to={projectPath(id, 'settings')}
                          className="text-xs font-medium text-link no-underline hover:underline"
                        >
                          {t('project.projectSettings')}
                        </Link>
                      </div>
                    )}
                  >
                    <p className="wrap-anywhere">{fatalRouterError}</p>
                    <p className="mt-1 text-2xs text-muted-foreground">{t('project.routerRestartScope')}</p>
                    {restartProblem ? <Problem role="alert" className="mt-1.5">{restartProblem}</Problem> : null}
                  </Callout>
                </div>
              ) : null}
              <div className="flex-none" aria-live="polite" aria-atomic="true">
                {writable && remoteStatusUnknown ? (
                  <div className="px-4 pt-2">
                    <Callout tone="waiting" title={t('proj.leads.verifyingTurn')} className="mx-auto w-full max-w-[760px]">
                      {t('proj.leads.verifyingTurnDetail')}
                    </Callout>
                  </div>
                ) : writable && machineLead && remoteNotice ? (
                  <div className="px-4 pt-2">
                    <HostedLeadNotice key={machineLead.id} projectId={id} leadId={machineLead.id} notice={remoteNotice} />
                  </div>
                ) : null}
              </div>
              <Composer
                enabled={writable && focused}
                busy={writable && busy}
                project={id}
                leadId={activeLeadId}
                leadName={activeLead?.name ?? null}
                fatalRouterError={fatalRouterError}
                focusSignal={composerFocusSignal}
                dimmed={Boolean(selectedThreadId && wide && !threadFocused && activePane === 'thread')}
              />
            </>
          ) : null}
        </div>
        {selectedThreadId === null ? (
          <aside aria-label={t('project.workspaceRail')} className="hidden w-[340px] flex-none flex-col overflow-hidden border-l border-border wide:flex">
            <ProjectWorkspaceRail
              projectId={id}
              leadId={activeLeadId}
              activeTab={railTab}
              onTabChange={setRailTab}
              selectedThreadId={selectedThreadId}
              onSelectThread={openThread}
              onAttachToComposer={attachToComposer}
            />
          </aside>
        ) : wide ? (
          <>
            {!threadFocused ? (
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={t('proj.chat.resizePaneAria')}
                aria-valuemin={MIN_THREAD_PANE_WIDTH}
                aria-valuemax={effectiveThreadMax}
                aria-valuenow={effectiveThreadWidth}
                title={t('proj.chat.resizePaneTitle')}
                onMouseDown={startResize}
                onDoubleClick={() => updateThreadWidth(DEFAULT_THREAD_PANE_WIDTH)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft') {
                    event.preventDefault();
                    updateThreadWidth(effectiveThreadWidth + 24);
                  } else if (event.key === 'ArrowRight') {
                    event.preventDefault();
                    updateThreadWidth(effectiveThreadWidth - 24);
                  } else if (event.key === 'Home') {
                    event.preventDefault();
                    updateThreadWidth(DEFAULT_THREAD_PANE_WIDTH);
                  }
                }}
                className="hidden w-1.5 flex-none cursor-col-resize items-center justify-center bg-transparent transition-colors hover:bg-border-strong/70 focus-visible:bg-ring/40 focus-visible:outline-0 wide:flex"
              >
                <span aria-hidden="true" className="h-8 w-0.5 rounded-full bg-border-strong/60" />
              </div>
            ) : null}
            <aside
              aria-label={t('project.threadPane')}
              data-pane="thread"
              onFocusCapture={() => setActivePane('thread')}
              onPointerDownCapture={() => setActivePane('thread')}
              style={threadFocused ? undefined : { width: `${effectiveThreadWidth}px` }}
              className={cn(
                'hidden min-w-0 flex-col overflow-hidden border-l border-border bg-background wide:flex',
                threadFocused ? 'flex-1 border-l-0' : 'flex-none min-w-[320px] max-w-[820px]',
              )}
            >
              <TaskThreadPane
                id={selectedThreadId}
                onClose={closeThread}
                onBackToRail={closeThread}
                focused={threadFocused}
                onToggleFocus={() => setThreadFocused((value) => !value)}
                dimmed={!threadFocused && activePane === 'chat'}
              />
            </aside>
          </>
        ) : null}
      </div>
      <SelectionQuotePopover
        rootRef={workspaceRef}
        onQuote={handleSelectionQuote}
        onSideAsk={handleSelectionSideAsk}
      />
      <SideAskDrawer
        projectId={id}
        leadId={activeLeadId}
        open={sideAskOpen}
        initialQuote={sideAskQuote}
        onClose={() => setSideAskOpen(false)}
        onPromoteToMain={quoteToMain}
      />
      <Sheet open={selectedThreadId !== null && !wide} onOpenChange={(next) => { if (!next) closeThread(); }}>
        {selectedThreadId && !wide ? (
          <SheetContent
            title={selectedThreadTitle ?? t('project.threadPane')}
            className="w-[min(640px,96vw)] max-w-none"
            bodyClassName="flex min-h-0 flex-col overflow-hidden p-0"
            onCloseAutoFocus={(event) => {
              if (threadSheetOpenerRef.current) {
                event.preventDefault();
                threadSheetOpenerRef.current.focus();
                threadSheetOpenerRef.current = null;
              }
            }}
          >
            <TaskThreadPane id={selectedThreadId} onClose={closeThread} hideHeaderChrome />
          </SheetContent>
        ) : null}
      </Sheet>
      <ProjectFilesSheet
        projectId={id}
        open={filesOpen}
        onOpenChange={setFilesOpen}
        onAttachToComposer={writable && !archived ? (file) => {
          live.addAttachment(file);
          setFilesOpen(false);
        } : undefined}
      />
    </>
  );
}

type WorkViewMode = 'list' | 'hud' | 'trace';
const WORK_VIEW_KEY = 'tycho.projectWorkView';

function loadWorkViewMode(): WorkViewMode {
  try {
    if (typeof localStorage === 'undefined') return 'hud';
    const raw = localStorage.getItem(WORK_VIEW_KEY);
    if (raw === 'hud' || raw === 'trace' || raw === 'list') return raw;
    return 'hud';
  } catch {
    return 'hud';
  }
}

function saveWorkViewMode(mode: WorkViewMode): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(WORK_VIEW_KEY, mode);
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

const WORK_VIEW_OPTIONS: { id: WorkViewMode; labelKey: string; icon: typeof List }[] = [
  { id: 'hud', labelKey: 'proj.work.viewHud', icon: Cpu },
  { id: 'trace', labelKey: 'proj.work.viewTrace', icon: Activity },
  { id: 'list', labelKey: 'proj.work.viewList', icon: List },
];

// Every work of the project that the side column's list holds, by where it stands; the ones
// that ended longer ago are a page away.
function WorkTab({ id, project }: { id: string; project: Project | undefined }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { data: listing, isPending, error } = useQuery(tasksQuery);
  const { data: leads = [] } = useQuery({ ...projectLeadsQuery(id), retry: false });
  const [viewMode, setViewMode] = useState<WorkViewMode>(loadWorkViewMode);
  const [leadFilter, setLeadFilter] = useState<string>('all');
  const allWorks = worksOf(listing?.tasks, id);
  const hasLeads = leads.length > 0 || allWorks.some((w) => Boolean(w.lead_id));
  const effectiveLeadFilter = hasLeads ? leadFilter : 'all';
  const works = useMemo(() => {
    if (effectiveLeadFilter === 'all') return allWorks;
    if (effectiveLeadFilter === 'root') return allWorks.filter((w) => !w.lead_id);
    return allWorks.filter((w) => w.lead_id === effectiveLeadFilter);
  }, [allWorks, effectiveLeadFilter]);
  const children = listing?.children ?? [];
  const openWorksCount = works.filter((task) => workGroup(task) !== WORK_GROUPS.ended).length;
  const shownEndedCount = works.length - openWorksCount;
  const projectEndedTotal = effectiveLeadFilter === 'all' ? listing?.ended_counts?.[id] : undefined;
  const realEndedTotal = projectEndedTotal !== undefined ? Math.max(projectEndedTotal, shownEndedCount) : shownEndedCount;
  const realWorkTotal = openWorksCount + realEndedTotal;
  const endedTruncated = realEndedTotal > shownEndedCount;
  const endedListTo = effectiveLeadFilter === 'all'
    ? `/work?show=ended&project=${encodeURIComponent(id)}`
    : `/work?show=ended&project=${encodeURIComponent(id)}&lead=${encodeURIComponent(effectiveLeadFilter)}`;
  const childCount = useMemo(() => {
    const workIds = new Set(works.map((w) => w.id));
    let count = 0;
    let changed = true;
    const seen = new Set(workIds);
    while (changed) {
      changed = false;
      for (const child of children) {
        if (child.parent_id && seen.has(child.parent_id) && !seen.has(child.id)) {
          seen.add(child.id);
          count += 1;
          changed = true;
        }
      }
    }
    return count;
  }, [works, children]);

  const selectViewMode = (next: WorkViewMode): void => {
    setViewMode(next);
    saveWorkViewMode(next);
  };

  const leadWorkCounts = useMemo(() => {
    const map = new Map<string, number>();
    let rootCount = 0;
    for (const w of allWorks) {
      if (!w.lead_id) rootCount += 1;
      else map.set(w.lead_id, (map.get(w.lead_id) ?? 0) + 1);
    }
    return { rootCount, byLead: map };
  }, [allWorks]);

  const openTaskThread = (taskId: string, leadId?: string | null): void => {
    const target = leadId
      ? `${projectPath(id)}?lead=${encodeURIComponent(leadId)}&thread=${encodeURIComponent(taskId)}`
      : `${projectPath(id)}?thread=${encodeURIComponent(taskId)}`;
    void navigate(target);
  };

  return (
    <>
      <ProjectBar id={id} project={project} />
      <PageBody width={viewMode === 'list' ? 'default' : 'wide'} loading={isPending} failure={error?.message}>
        {allWorks.length ? (
          <>
            {hasLeads ? (
              <div
                role="tablist"
                aria-label={t('proj.work.leadFilterAria')}
                className="mb-3 flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveLeadFilter === 'all'}
                  onClick={() => setLeadFilter('all')}
                  className={cn(
                    'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-100',
                    effectiveLeadFilter === 'all'
                      ? 'border-primary/40 bg-brand-soft text-brand-foreground'
                      : 'border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span>{t('proj.work.leadFilterAll')}</span>
                  <span className="font-mono text-2xs opacity-75 tabular-nums">{allWorks.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveLeadFilter === 'root'}
                  onClick={() => setLeadFilter('root')}
                  className={cn(
                    'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-100',
                    effectiveLeadFilter === 'root'
                      ? 'border-primary/40 bg-brand-soft text-brand-foreground'
                      : 'border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span>{t('proj.leads.rootChannel')}</span>
                  {leadWorkCounts.rootCount > 0 ? (
                    <span className="font-mono text-2xs opacity-75 tabular-nums">{leadWorkCounts.rootCount}</span>
                  ) : null}
                </button>
                {leads.map((lead) => {
                  const active = effectiveLeadFilter === lead.id;
                  const count = leadWorkCounts.byLead.get(lead.id) ?? 0;
                  return (
                    <button
                      key={lead.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setLeadFilter(lead.id)}
                      className={cn(
                        'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors duration-100',
                        active
                          ? 'border-primary/40 bg-brand-soft text-brand-foreground'
                          : lead.state === 'dormant'
                            ? 'border-dashed border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground'
                            : 'border-border bg-background/60 text-muted-foreground hover:bg-muted hover:text-foreground',
                      )}
                    >
                      <span className="max-w-36 truncate">{lead.name}</span>
                      {count > 0 ? <span className="font-mono text-2xs opacity-75 tabular-nums">{count}</span> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>
                  {childCount > 0
                    ? t('proj.work.countSummaryWithChildren', { count: realWorkTotal, children: childCount })
                    : t('proj.work.countSummary', { count: realWorkTotal })}
                  {endedTruncated ? t('proj.work.endedPreviewSuffix', { shown: shownEndedCount }) : null}
                </span>
                {viewMode !== 'list' && endedTruncated ? (
                  <Link to={endedListTo} className="text-xs text-primary hover:underline">
                    {t('proj.work.endedViewAll', { shown: shownEndedCount, total: realEndedTotal })}
                  </Link>
                ) : null}
              </span>
              <div
                role="tablist"
                aria-label={t('proj.work.viewTabsAria')}
                className="inline-flex items-center rounded-lg border border-border bg-muted p-0.5 text-xs"
              >
                {WORK_VIEW_OPTIONS.map(({ id: optionId, labelKey, icon: Icon }) => {
                  const active = viewMode === optionId;
                  return (
                    <button
                      key={optionId}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => selectViewMode(optionId)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition-colors',
                        active
                          ? 'bg-raised text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {t(labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            {works.length === 0 ? (
              <Empty title={t('proj.work.filteredEmptyTitle')}>{t('proj.work.filteredEmptyDesc')}</Empty>
            ) : viewMode === 'list' ? (
              <div className="grid grid-cols-[minmax(0,1fr)] gap-7">
                {WORK_GROUP_ORDER.map((group) => {
                  const members = works.filter((task) => workGroup(task) === group);
                  if (!members.length) return null;
                  const isEndedGroup = group === WORK_GROUPS.ended;
                  const sectionCount = isEndedGroup ? realEndedTotal : members.length;
                  return (
                    <section key={group} aria-label={group}>
                      <SectionTitle
                        count={sectionCount}
                        action={isEndedGroup && endedTruncated ? (
                          <Link to={endedListTo} className="text-xs text-muted-foreground">
                            {t('proj.work.endedViewAll', { shown: members.length, total: realEndedTotal })}
                          </Link>
                        ) : undefined}
                      >
                        {group}
                      </SectionTitle>
                      <Rows>
                        {members.map((task) => (
                          <WorkRow
                            key={task.id}
                            task={task}
                            showLead={effectiveLeadFilter === 'all' && hasLeads}
                            children={children.filter((child) => child.parent_id === task.id)}
                            meta={<Time at={task.finished_at ?? task.updated_at ?? task.created_at} />}
                          />
                        ))}
                      </Rows>
                    </section>
                  );
                })}
              </div>
            ) : (
              <ProjectDispatchGraph
                project={project}
                works={works}
                children={children}
                leads={leads}
                mode={viewMode}
                onSelectTask={openTaskThread}
                onSelectLead={(leadId) => navigate(`${projectPath(id)}?lead=${encodeURIComponent(leadId)}`)}
                onOpenConversation={() => navigate(projectPath(id))}
              />
            )}
          </>
        ) : <Empty title={t('proj.work.emptyTitle')}>{t('proj.work.emptyDesc')}</Empty>}
        <p className="mt-6 text-sm text-muted-foreground"><Link to={endedListTo}>{t('proj.work.allEndedLink')}</Link></p>
        {project ? (
          <Details id={`history-evidence:${id}`} title={t('proj.work.historyEvidenceTitle')} lazy className="mt-4">
            <div className="mt-2"><HistoryEvidence key={id} projectId={id} /></div>
          </Details>
        ) : null}
      </PageBody>
    </>
  );
}

function CollaborationTab({ id, project }: { id: string; project: Project | undefined }) {
  return (
    <>
      <ProjectBar id={id} project={project} />
      <PageBody width="full">
        <ProjectCollaboration projectId={id} />
      </PageBody>
    </>
  );
}

function TriggersTab({ id, project }: { id: string; project: Project | undefined }) {
  const { t } = useI18n();
  return (
    <>
      <ProjectBar id={id} project={project} />
      <PageBody width="wide">
        <ProjectTriggers projectId={id} projectName={project?.name ?? t('project.defaultTitle')} />
      </PageBody>
    </>
  );
}

function SettingsTab({ id, project, loading, failure }: { id: string; project: Project | undefined; loading: boolean; failure: string | undefined }) {
  const { t } = useI18n();
  return (
    <>
      <ProjectBar id={id} project={project} />
      <PageBody width="default" loading={loading} failure={failure}>
        {project ? <ProjectSettings key={project.id} project={project} /> : loading ? null : <Empty title={t('proj.settings.notFoundTitle')}>{t('proj.settings.notFoundDesc')}<Link to="/projects" className="ml-1">{t('proj.settings.viewAllProjects')}</Link></Empty>}
      </PageBody>
    </>
  );
}

export function ProjectPage({ id }: { id: string }) {
  const { tab } = useParams();
  const { data: projects, isPending, error } = useQuery(projectsQuery);
  const project = projects?.find((each) => each.id === id);
  if (tab === 'work') return <WorkTab id={id} project={project} />;
  if (tab === 'collaboration') return <CollaborationTab id={id} project={project} />;
  if (tab === 'triggers') return <TriggersTab id={id} project={project} />;
  if (tab === 'settings') return <SettingsTab id={id} project={project} loading={isPending} failure={error?.message} />;
  return <ConversationTab id={id} project={project} />;
}

// The old global Router's conversation (docs/design/project-sessions.md §6), read only; with a
// project, the part of it the ledger can tie to that project.
export function LegacyPage() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const project = params.get('project');
  const [olderPages, setOlderPages] = useState<{ messages: Message[]; changes: Record<string, TurnChanges> }[]>([]);
  const [olderHasMore, setOlderHasMore] = useState<boolean | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  useEffect(() => {
    setOlderPages([]);
    setOlderHasMore(null);
    setOlderError(null);
  }, [project]);
  // The messages and what each request's turn committed, in one read as for any conversation.
  const read = useQuery({
    queryKey: [PAGE, 'legacy', project],
    queryFn: () => api<{ messages: Message[]; changes?: Record<string, TurnChanges>; total?: number; has_more?: boolean }>(
      `/api/messages?legacy=1&limit=200${project ? `&project=${encodeURIComponent(project)}` : ''}`,
    ),
  });
  const combined = useMemo(() => {
    const seen = new Set<string>();
    const allMessages: Message[] = [];
    const allChanges: Record<string, TurnChanges> = {};
    for (const page of [...olderPages, { messages: read.data?.messages ?? [], changes: read.data?.changes ?? {} }]) {
      Object.assign(allChanges, page.changes);
      for (const msg of page.messages) {
        if (seen.has(msg.id)) continue;
        seen.add(msg.id);
        allMessages.push(msg);
      }
    }
    return { messages: allMessages, changes: allChanges };
  }, [olderPages, read.data]);
  const hasMore = olderHasMore !== null ? olderHasMore : Boolean(read.data?.has_more);
  const totalCount = read.data?.total;
  const oldestId = combined.messages[0]?.id ?? null;

  async function loadEarlier(): Promise<void> {
    if (!oldestId || loadingOlder) return;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const next = await api<{ messages: Message[]; changes?: Record<string, TurnChanges>; has_more?: boolean }>(
        `/api/messages?legacy=1&limit=200&before=${encodeURIComponent(oldestId)}${project ? `&project=${encodeURIComponent(project)}` : ''}`,
      );
      setOlderPages((prev) => [{ messages: next.messages ?? [], changes: next.changes ?? {} }, ...prev]);
      setOlderHasMore(Boolean(next.has_more));
    } catch (failure) {
      setOlderError(messageOf(failure));
    } finally {
      setLoadingOlder(false);
    }
  }

  const items = useMemo(() => {
    const { messages, changes: committed } = combined;
    return conversationItems({ messages, changes: buildTurnChangesMap(messages, committed), approvals: [], sending: null });
  }, [combined, t]);
  return (
    <>
      <PageBar title={t('project.legacyRecord')} crumbs={project ? [{ label: t('nav.projects'), to: '/projects' }, { label: t('proj.legacy.thisProjectCrumb'), to: projectPath(project) }] : [{ label: t('nav.projects'), to: '/projects' }]} />
      <PageBody width="narrow" failure={read.error?.message}>
        <Note className="rounded-lg bg-muted px-3 py-2">
          {project ? t('proj.legacy.noteProject') : t('proj.legacy.noteGlobal')}
        </Note>
        {olderError ? <Problem role="alert" className="mt-3">{olderError}</Problem> : null}
        {hasMore ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-raised px-3 py-2 text-xs text-muted-foreground">
            <span>
              {totalCount !== undefined
                ? t('proj.legacy.loadedProgress', { loaded: combined.messages.length, total: totalCount })
                : t('proj.legacy.loadedPartial', { loaded: combined.messages.length })}
            </span>
            <Button size="sm" variant="ghost" disabled={loadingOlder} onClick={() => void loadEarlier()}>
              {loadingOlder ? t('common.loading') : t('proj.legacy.loadEarlier')}
            </Button>
          </div>
        ) : null}
        <div role="log" aria-label={t('project.legacyRecord')} className="flex flex-col gap-5 pt-6 pb-6 text-base">
          {items.filter((item) => item.kind !== 'empty').map((item) => <ItemView key={item.key} item={item} projectId={project ?? undefined} />)}
        </div>
      </PageBody>
    </>
  );
}
