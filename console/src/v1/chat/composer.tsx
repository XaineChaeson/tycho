// Editorial Composer for Console v1 Agent Chat (`#/v1/agents/:id/chat`).
// Craft & Wiring:
// - `rounded-xl` + `1px --border-input` + `--shadow-composer` on `--surface-elevated`.
// - Full reuse of `/` `@` reference completion (`ComposerReferenceMenu` + `ComposerReferenceTray`),
//   `QuoteTray`, `uploadProjectFile`, large-paste-to-file, and `live.send(taskIntent)` which
//   preserves `POST /api/messages` idempotency header (`x-tycho-message-request`) & `pendingSends`.
// - Dispatch Intent popover for `dispatch.presets`, `prefer_executor`, `independent_review`,
//   `review_focus`, and `owner_accept_required`.
// - Side-Ask drawer trigger, Companion rail toggle, Segment switcher, and New Topic via native `<dialog>`.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  AtSign,
  Loader2,
  MessageCircleQuestion,
  MessageSquarePlus,
  Paperclip,
  SlidersHorizontal,
  Square,
  X,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { DraftTextarea } from '@/components/draft-textarea';
import { composerReferenceKey, MAX_MESSAGE_REFERENCES, type ComposerReference } from '@shared/composer-references.ts';
import type { ConsoleTaskCreationIntent } from '@shared/review.ts';
import {
  ComposerReferenceMenu,
  ComposerReferenceTray,
  type ComposerReferenceController,
  type ComposerReferenceMenuState,
} from '@/components/composer-references';
import { createPastedLogFile, LARGE_PASTE_THRESHOLD } from '@/components/composer-triggers';
import { AttachmentPreviewGroup } from '@/components/attachment-preview-group';
import { ChatAttachment } from './attachment.tsx';
import { useNavigate } from 'react-router';
import { QuoteTray } from '@/components/quote-tray';
import { messageOf, post, uploadProjectFile } from '@/lib/api';
import { useConsoleCopy } from '@/lib/console-copy';
import { sendsOnEnter, useCoarsePointer } from '@/lib/message-enter';
import { useI18n } from '@/lib/i18n';
import { useLive, useLiveState } from '@/lib/live-context';
import { accountsQuery, projectFilesQuery, settingsQuery } from '@/lib/queries';
import { useFileReferenceTarget } from '@/components/file-reference-action';
import { MAX_ATTACHMENTS } from '@/lib/file-reference';
import type { Segment } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Button } from '../primitives.tsx';



interface DispatchPresetEntry {
  tier: string;
  prefer_executor?: string | null;
}

function parseDispatchPresets(raw: unknown): Record<string, DispatchPresetEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, DispatchPresetEntry> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const entry = val as { tier?: unknown; prefer_executor?: unknown };
      if (typeof entry.tier === 'string') {
        out[key] = {
          tier: entry.tier,
          ...(typeof entry.prefer_executor === 'string' ? { prefer_executor: entry.prefer_executor } : {}),
        };
      }
    }
  }
  return out;
}

function normalizeUploadFile(file: File): File {
  if (file.name && file.name.trim() !== '') return file;
  const ext = file.type.split('/')[1]?.replace(/[^a-zA-Z0-9]/g, '') || 'bin';
  return new File([file], `attachment-${Date.now()}.${ext}`, { type: file.type || 'application/octet-stream' });
}

export interface V1ChatComposerProps {
  agentId: string;
  agentName: string;
  leadId: string | null;
  leadName: string | null;
  enabled: boolean;
  activity: ReactNode;
  selectionActions?: ReactNode;
  focusSignal: number;
  segments: readonly Segment[];
  currentSegmentId: string | null;
  legacyCount?: number;
  canStartNewTopic: boolean;
  sideAskOpen: boolean;
  onSelectSegment: (segmentId: string | null) => void;
  onRequestNewTopic: () => void;
  onToggleSideAsk: () => void;
}

export function SegmentSelect({ agentId, segments, currentSegmentId, onSelectSegment, legacyCount = 0 }: Pick<V1ChatComposerProps, 'agentId' | 'legacyCount' | 'segments' | 'currentSegmentId' | 'onSelectSegment'>) {
  const { t } = useI18n();
  const navigate = useNavigate();
  if (!legacyCount && segments.length < 2) return null;
  return (
    <select
      aria-label={t('v1.chat.composerSegmentSelect')}
      value={currentSegmentId ?? ''}
      onChange={(event) => {
        if (event.target.value === 'legacy') void navigate(`/legacy?project=${encodeURIComponent(agentId)}`);
        else onSelectSegment(event.target.value || null);
      }}
      className="h-6 rounded-[var(--radius-v1-xs)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-1.5 text-[11px] text-[var(--fg-secondary)]"
    >
      {segments.map((seg, idx) => (
        <option key={seg.id} value={seg.id}>
          {seg.state === 'current'
            ? t('v1.chat.composerSegmentCurrent', { seq: seg.seq ?? idx + 1 })
            : t('v1.chat.composerSegmentClosed', { seq: seg.seq ?? idx + 1 })}
        </option>
      ))}
      {legacyCount > 0 && <option value="legacy">{t('w3a.chat.legacySegment')} · {legacyCount}</option>}
    </select>
  );
}

export function V1ChatComposer({
  agentId,
  agentName,
  leadId,
  leadName,
  enabled,
  activity,
  selectionActions,
  focusSignal,
  segments,
  currentSegmentId,
  legacyCount,
  canStartNewTopic,
  sideAskOpen,
  onSelectSegment,
  onRequestNewTopic,
  onToggleSideAsk,
}: V1ChatComposerProps) {
  const { t } = useI18n();
  const coarse = useCoarsePointer();
  const copy = useConsoleCopy();
  const live = useLive();
  const client = useQueryClient();
  const liveState = useLiveState();
  const { sending, draft, attachments, references, quotes, refused } = enabled
    ? liveState
    : { sending: null, draft: '', attachments: [], references: [], quotes: [], refused: null };
  const fileReferences = useFileReferenceTarget();
  const locked = !enabled || sending !== null || Boolean(fileReferences?.busy);

  const [intentOpen, setIntentOpen] = useState(false);
  const intentTrigger = useRef<HTMLButtonElement>(null);
  const { data: settingsPage } = useQuery({ ...settingsQuery, enabled: intentOpen, retry: false });
  const { data: accountsPage } = useQuery({ ...accountsQuery, enabled: intentOpen, retry: false });

  const presets = useMemo(() => {
    const raw = settingsPage?.settings?.find((s) => s.key === 'dispatch.presets')?.value;
    return parseDispatchPresets(raw);
  }, [settingsPage?.settings]);
  const presetNames = useMemo(() => Object.keys(presets).sort(), [presets]);
  const executorChoices = useMemo(() => accountsPage?.executors ?? [], [accountsPage?.executors]);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepth = useRef(0);
  const composingRef = useRef(false);
  const triggerController = useRef<ComposerReferenceController>({
    open: false,
    activeOptionId: null,
    handleKeyDown: () => false,
  });

  const [menuState, setMenuState] = useState<ComposerReferenceMenuState | null>(null);
  const [caret, setCaret] = useState(0);
  const [browseFiles, setBrowseFiles] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Dispatch intent state (`preset`, `prefer_executor`, independent review, owner accept).
  const [preset, setPreset] = useState('');
  const [preferExecutor, setPreferExecutor] = useState('');
  const [review, setReview] = useState(false);
  const [reviewFocus, setReviewFocus] = useState('');
  const [ownerAccept, setOwnerAccept] = useState(false);

  useEffect(() => {
    if (!locked && focusSignal > 0) inputRef.current?.focus();
  }, [locked, focusSignal]);

  useEffect(() => {
    composingRef.current = false;
    setComposing(false);
    setIntentOpen(false);
    setBrowseFiles(false);
    setPreset('');
    setPreferExecutor('');
    setReview(false);
    setReviewFocus('');
    setOwnerAccept(false);
    setUploadError(null);
    setNotice(null);
  }, [agentId, leadId]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const armedIntentCount =
    (preset ? 1 : 0)
    + (preferExecutor ? 1 : 0)
    + (review ? 1 : 0)
    + (ownerAccept ? 1 : 0);

  async function handleSend(): Promise<void> {
    if (locked || uploading) return;
    const taskIntent: ConsoleTaskCreationIntent | undefined = armedIntentCount > 0
      ? {
        ...(preset ? { preset } : {}),
        ...(preferExecutor ? { prefer_executor: preferExecutor } : {}),
        ...(review ? { independent_review: true, ...(reviewFocus.trim() ? { review_focus: reviewFocus.trim() } : {}) } : {}),
        ...(ownerAccept ? { owner_accept_required: true } : {}),
      }
      : undefined;

    const ok = await live.send(taskIntent);
    const target = live.getState().focus;
    if (ok && target?.project === agentId && (target.lead ?? null) === leadId) {
      setPreset('');
      setPreferExecutor('');
      setReview(false);
      setReviewFocus('');
      setOwnerAccept(false);
      setIntentOpen(false);
    }
  }

  async function handleUploadFiles(files: File[], convertedPasteText?: string): Promise<void> {
    if (files.length === 0 || locked || uploading) return;
    const remaining = MAX_ATTACHMENTS - live.getState().attachments.length;
    if (remaining <= 0) {
      setUploadError(t('proj.chat.maxAttachments', { max: MAX_ATTACHMENTS }));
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
          const { file: uploaded } = await uploadProjectFile(agentId, file, { kind: 'upload', draft: true });
          live.addAttachment(uploaded, leadId, currentSegmentId);
          uploadedAny = true;
        } catch (err) {
          errors.push(t('proj.files.uploadFileError', { name: file.name, reason: messageOf(err) }));
        }
      }
      if (uploadedAny) {
        await client.invalidateQueries({ queryKey: projectFilesQuery(agentId).queryKey });
        if (convertedPasteText !== undefined) setNotice(t('project.pastedAsFile'));
      } else if (convertedPasteText !== undefined) {
        live.appendText(agentId, leadId, currentSegmentId, convertedPasteText);
      }
      if (errors.length > 0) setUploadError(errors.join('; '));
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
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    if (files.length > 0) {
      if (!plain) event.preventDefault();
      void handleUploadFiles(files);
      return;
    }
    if (plain && new Blob([plain]).size > LARGE_PASTE_THRESHOLD) {
      if (sending !== null || uploading || live.getState().attachments.length >= MAX_ATTACHMENTS) return;
      event.preventDefault();
      void handleUploadFiles([createPastedLogFile(plain)], plain);
    }
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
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
    if (locked || composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (browseFiles && event.key === 'Escape') {
      event.preventDefault();
      setBrowseFiles(false);
      return;
    }
    // Touch Enter belongs to the textarea even when reference suggestions are visible.
    if ((event.key !== 'Enter' || !coarse) && triggerController.current.handleKeyDown(event)) return;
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
    if (!sendsOnEnter(event, coarse)) return;
    event.preventDefault();
    if (!uploading) void handleSend();
  }

  function syncCaret(el: HTMLTextAreaElement | null): void {
    if (el) setCaret(el.selectionStart ?? el.value.length);
  }

  function handleApplyTrigger(nextValue: string, nextCaret: number): void {
    live.type(nextValue);
    setCaret(nextCaret);
    queueMicrotask(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  }

  function handlePickReference(reference: ComposerReference): void {
    if (references.some((existing) => composerReferenceKey(existing) === composerReferenceKey(reference))) return;
    if (!live.addReference(reference)) {
      setNotice(t('proj.composer.refTooMany', { max: MAX_MESSAGE_REFERENCES }));
    }
  }

  const canSend = (draft.trim() !== '' || attachments.length > 0 || references.length > 0 || quotes.length > 0) && !uploading && !locked;

  return (
    <form
      data-slot="v1-chat-composer"
      className="min-w-0 flex-none px-3 pt-2 sm:px-5 pb-[max(16px,env(safe-area-inset-bottom))]"
      onKeyDown={e => {
        if (e.key === 'Escape' && intentOpen) {
          e.preventDefault();
          setIntentOpen(false);
          intentTrigger.current?.focus();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!uploading) void handleSend();
      }}
    >
      <div className="relative mx-auto w-full min-w-0 max-w-[920px]">
        {refused ? (
          <p role="alert" className="mb-2 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-1.5 text-xs text-[var(--state-failed)]">
            {refused}
          </p>
        ) : null}
        {uploadError ? (
          <p role="alert" className="mb-2 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-1.5 text-xs text-[var(--state-failed)]">
            {uploadError}
          </p>
        ) : null}
        {notice ? <p role="status" className="mb-1.5 text-xs text-[var(--fg-secondary)]">{notice}</p> : null}

        {activity ? (
          <div className="mb-2 flex items-center justify-between gap-2 text-xs text-[var(--fg-secondary)]">
            {activity}
            <V1Button
              size="xs"
              variant="secondary"
              className="ml-auto"
              onClick={() => {
                post('/api/interrupt', { project_id: agentId, lead_id: leadId })
                  .catch((err: unknown) => live.showError(messageOf(err)));
              }}
            >
              <Square className="size-2.5 fill-current" aria-hidden="true" />
              <span>{t('v1.chat.composerInterrupt')}</span>
            </V1Button>
          </div>
        ) : null}

        {/* `/` `@` Reference Autocomplete Popup */}
        <ComposerReferenceMenu
          projectId={agentId}
          value={browseFiles ? '@file:' : draft}
          caret={browseFiles ? '@file:'.length : caret}
          disabled={locked}
          composing={composing}
          controllerRef={triggerController}
          picked={references}
          max={MAX_MESSAGE_REFERENCES}
          onApply={browseFiles ? () => { setBrowseFiles(false); inputRef.current?.focus(); } : handleApplyTrigger}
          onPick={handlePickReference}
          onPickFile={async file => {
            if (!await fileReferences?.attach(file)) return false;
            const { focus, draft: current } = live.getState();
            return current === draft && focus?.project === agentId && focus.segment === currentSegmentId && (focus.lead ?? null) === leadId;
          }}
          onUsageAction={(summary: string) => {
            const cur = live.getState().draft.trimEnd();
            live.type(cur ? `${cur}\n${summary}` : summary);
          }}
          onStateChange={setMenuState}
        />

        {/* Dispatch Intent Popover Panel */}
        {intentOpen ? (
          <div
            data-slot="v1-chat-intent-panel"
            className="mb-2 flex flex-col gap-3 rounded-xl border border-[var(--border-input)] bg-[var(--surface-elevated)] p-3.5 text-xs shadow-[var(--shadow-popover)]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--fg-primary)]">{t('v1.chat.composerIntent')}</span>
              <V1Button size="icon" variant="ghost" className="size-6" aria-label={t('common.close')} onClick={() => { setIntentOpen(false); intentTrigger.current?.focus(); }}>
                <X className="size-3.5" aria-hidden="true" />
              </V1Button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t('v1.chat.composerPreset')}</span>
                <select
                  aria-label={t('v1.chat.composerPreset')}
                  value={preset}
                  disabled={locked || presetNames.length === 0}
                  onChange={(event) => setPreset(event.target.value)}
                  className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                >
                  <option value="">
                    {presetNames.length === 0 ? t('v1.chat.composerPresetEmpty') : t('v1.chat.composerPresetNone')}
                  </option>
                  {presetNames.map((name) => {
                    const entry = presets[name]!;
                    return (
                      <option key={name} value={name}>
                        {name} ({entry.tier}{entry.prefer_executor ? ` · ${entry.prefer_executor}` : ''})
                      </option>
                    );
                  })}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-[var(--fg-secondary)]">{t('v1.chat.composerPreferExecutor')}</span>
                <select
                  aria-label={t('v1.chat.composerPreferExecutor')}
                  value={preferExecutor}
                  disabled={locked}
                  onChange={(event) => setPreferExecutor(event.target.value)}
                  className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2 text-xs text-[var(--fg-primary)]"
                >
                  <option value="">{t('v1.chat.composerPreferAuto')}</option>
                  {executorChoices.map((ex) => (
                    <option key={ex} value={ex}>{ex}</option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2.5">
              <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
                <input
                  type="checkbox"
                  checked={review}
                  disabled={locked}
                  onChange={(event) => setReview(event.target.checked)}
                />
                <span>{t('v1.chat.composerReviewToggle')}</span>
              </label>
              {review ? (
                <input
                  type="text"
                  value={reviewFocus}
                  disabled={locked}
                  onChange={(event) => setReviewFocus(event.target.value)}
                  placeholder={t('v1.chat.composerReviewFocusPlaceholder')}
                  aria-label={t('v1.chat.composerReviewFocus')}
                  className="h-7 rounded-[var(--radius-v1-sm)] border border-[var(--border-input)] bg-[var(--surface-subtle)] px-2.5 text-xs text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)]"
                />
              ) : null}
              <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--fg-primary)]">
                <input
                  type="checkbox"
                  checked={ownerAccept}
                  disabled={locked}
                  onChange={(event) => setOwnerAccept(event.target.checked)}
                />
                <span>{t('v1.chat.composerOwnerAccept')}</span>
              </label>
            </div>
          </div>
        ) : null}

        {/* Composer Card: rounded-xl + 1px --border-input + --shadow-composer */}
        {selectionActions}
        <div
          data-slot="v1-composer-surface"
          onDragEnter={onDragEnter}
          onDragOver={(e) => e.preventDefault()}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          className={cn(
            'flex flex-col rounded-xl border border-[var(--border-input)] bg-[var(--surface-elevated)] shadow-[var(--shadow-composer)] transition-[border-color] duration-[75ms] focus-within:border-[var(--border-strong)]',
            dragging && 'border-dashed border-[var(--fg-primary)]',
          )}
        >
          <QuoteTray
            quotes={quotes}
            disabled={locked}
            submitDisabled={locked || uploading}
            onRemove={(qid) => live.removeQuote(qid)}
            onClear={() => live.clearQuotes()}
            onUpdateReply={(qid, reply) => live.updateQuoteReply(qid, reply)}
            onSubmit={() => { if (!uploading && sending === null) void handleSend(); }}
          />

          {attachments.length > 0 || uploading ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-subtle)] px-3 pt-2.5 pb-2">
              <AttachmentPreviewGroup projectId={agentId} files={attachments} draft>
                {attachments.map((file) => (
                  <div
                    key={file.id}
                    className="inline-flex max-w-[220px] items-center gap-1.5 rounded-[var(--radius-v1-sm)] border border-[var(--border-subtle)] bg-[var(--surface-subtle)] py-1 pr-1 pl-1.5 text-xs"
                  >
                    <ChatAttachment projectId={agentId} file={file} draft />
                    <V1Button
                      size="icon"
                      variant="ghost"
                      className="size-5"
                      aria-label={t('proj.chat.removeAttachmentAria', { name: file.name })}
                      disabled={locked}
                      onClick={() => live.removeAttachment(file.id)}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </V1Button>
                  </div>
                ))}
              </AttachmentPreviewGroup>
              {uploading ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  <span>{t('v1.files.uploading')}</span>
                </span>
              ) : null}
            </div>
          ) : null}

          <ComposerReferenceTray
            references={references}
            disabled={locked}
            onRemove={(ref) => live.removeReference(ref)}
          />

          {armedIntentCount > 0 ? (
          <div className="flex min-w-0 flex-wrap gap-1 px-3 pt-2">
            {[
              { label: preset && `${t('v1.chat.composerPreset')} · ${preset}`, remove: () => setPreset('') },
              { label: preferExecutor && `${t('v1.chat.composerPreferExecutor')} · ${preferExecutor}`, remove: () => setPreferExecutor('') },
              { label: review ? t('v1.chat.composerReviewToggle') : '', remove: () => setReview(false) },
              { label: ownerAccept ? t('v1.chat.composerOwnerAccept') : '', remove: () => setOwnerAccept(false) },
            ].filter(condition => condition.label).map((condition, i) => (
              <button key={i} type="button" disabled={locked} onClick={condition.remove}
                aria-label={t('v1.chat.removeCondition', { name: condition.label })}
                className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-xs">
                <span className="truncate">{condition.label}</span><X size={12} />
              </button>
            ))}
          </div>
        ) : null}

          {/* Main Input Row */}
          <div className="flex items-end gap-2 px-3 pt-2.5 pb-1.5">
            <div
              role="combobox"
              aria-label={t('v1.chat.composerPlaceholder', { name: leadName ?? agentName })}
              aria-haspopup="listbox"
              aria-expanded={menuState?.open === true}
              aria-controls={menuState?.open === true ? menuState.listboxId : undefined}
              aria-busy={menuState?.settled === false}
              className="flex min-w-0 flex-1 items-end"
            >
              <DraftTextarea
                enterKeyHint={coarse ? 'enter' : 'send'}
                inputRef={inputRef}
                value={draft}
                disabled={!enabled}
                readOnly={sending !== null}
                placeholder={
                  quotes.length > 0
                    ? t('v1.chat.composerPlaceholderQuotes')
                    : t('v1.chat.composerPlaceholder', { name: leadName ?? agentName })
                }
                aria-label={t('v1.chat.composerPlaceholder', { name: leadName ?? agentName })}
                aria-autocomplete="list"
                aria-controls={menuState?.open === true ? menuState.listboxId : undefined}
                aria-activedescendant={menuState?.open === true ? menuState.activeOptionId ?? undefined : undefined}
                onChange={(event) => {
                  setBrowseFiles(false);
                  live.type(event.target.value);
                  syncCaret(event.target);
                }}
                onSelect={(event) => syncCaret(event.currentTarget)}
                onClick={(event) => syncCaret(event.currentTarget)}
                onKeyUp={(event) => syncCaret(event.currentTarget)}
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
                  syncCaret(event.currentTarget);
                }}
                onPaste={onPaste}
                onKeyDown={onKeyDown}
                className="min-h-8 border-0 py-1 bg-transparent text-[14px] leading-relaxed text-[var(--fg-primary)] placeholder:text-[var(--fg-tertiary)] focus:outline-none"
              />
            </div>

            <button
              type="submit"
              aria-label={t('v1.chat.composerSend')}
              disabled={!canSend}
              className={cn(
                'inline-flex size-8 flex-none cursor-pointer items-center justify-center rounded-lg transition-[background-color,opacity] duration-[75ms]',
                'bg-[var(--cta-bg)] text-[var(--cta-fg)] hover:bg-[var(--cta-hover)] disabled:pointer-events-none disabled:opacity-35',
              )}
            >
              <ArrowUp className="size-4" strokeWidth={2.25} aria-hidden="true" />
            </button>
          </div>

          {/* Bottom Utility Bar: Attachments, Dispatch Intent, Side-Ask, Segments, New Topic, Companion Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--fg-tertiary)]">
            <div className="flex flex-wrap items-center gap-1">
              <V1Button size="xs" variant="ghost" aria-label={t('v1.files.pickRecent')} title={t('v1.files.pickRecent')}
                disabled={locked || uploading} onClick={() => {
                  setBrowseFiles(open => !open);
                  inputRef.current?.focus();
                }}><AtSign className="size-3.5" aria-hidden="true" /></V1Button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                disabled={locked || uploading}
                className="sr-only"
                aria-label={t('v1.chat.composerAttach')}
                onChange={onFileInputChange}
              />
              <V1Button
                size="xs"
                variant="ghost"
                disabled={locked || uploading}
                title={t('v1.chat.composerAttach')}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploading ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : <Paperclip className="size-3" aria-hidden="true" />}
                <span className="hidden sm:inline">{t('v1.chat.composerAttach')}</span>
              </V1Button>

              <V1Button
                size="xs"
                ref={intentTrigger}
                aria-label={t('v1.chat.composerIntent')}
                aria-expanded={intentOpen}
                variant={intentOpen || armedIntentCount > 0 ? 'secondary' : 'ghost'}
                disabled={locked}
                title={t('v1.chat.composerIntentTitle')}
                onClick={() => setIntentOpen((prev) => !prev)}
              >
                <SlidersHorizontal className="size-3" aria-hidden="true" />
                <span className="hidden sm:inline">{t('v1.chat.composerIntent')}</span>
                {armedIntentCount > 0 ? (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--cta-bg)] px-1 font-mono text-[10px] leading-none text-[var(--cta-fg)] tabular-nums">
                    {armedIntentCount}
                  </span>
                ) : null}
              </V1Button>

              <V1Button
                size="xs"
                variant={sideAskOpen ? 'secondary' : 'ghost'}
                aria-label={t('v1.chat.composerSideAsk')} title={t('v1.chat.composerSideAskTitle')}
                onClick={onToggleSideAsk}
              >
                <MessageCircleQuestion className="size-3" aria-hidden="true" />
                <span className="hidden sm:inline">{t('v1.chat.composerSideAsk')}</span>
              </V1Button>

              <SegmentSelect agentId={agentId} legacyCount={legacyCount} segments={segments} currentSegmentId={currentSegmentId} onSelectSegment={onSelectSegment} />

              {canStartNewTopic ? (
                <V1Button size="xs" variant="ghost" aria-label={t('v1.chat.composerNewTopic')} onClick={onRequestNewTopic}>
                  <MessageSquarePlus className="size-3" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('v1.chat.composerNewTopic')}</span>
                </V1Button>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <span className="hidden text-[11px] text-[var(--fg-faint)] sm:inline">
                {leadName
                  ? t('v1.chat.composerRecipientLead', { name: leadName })
                  : t('v1.chat.composerRecipientMain')}
              </span>

            </div>
          </div>
        </div>

        <p className={cn("mt-1.5 text-center text-[11px] text-[var(--fg-faint)]", !coarse && "hidden shell:block")}>
          {coarse ? copy('chat.touchEnterHint') : t('v1.chat.composerHint')}
        </p>
      </div>
    </form>
  );
}
