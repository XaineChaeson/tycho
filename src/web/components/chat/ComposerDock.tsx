import {
  ArrowUp, ChevronDown, MessageCircleQuestion, Monitor, Plus, Sparkles, Square, X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { NativeCommand, Project, SideQuestionQuote } from '../../../contracts/api.ts'
import { MAX_UPLOAD } from '../../../contracts/protocol.ts'
import { api, isImeEvent, randomId } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Tooltip, cn, toast } from '../ui/index.ts'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import {
  ComposerAttachments, isImageFileRef, type ChatFileRef, type PendingUpload,
} from './ChatAttachments.tsx'
import { CommandPopover, skillKey, type AttachedSkill } from './CommandPopover.tsx'
import { ContextMeter } from './ContextMeter.tsx'
import { QuoteBanner } from './SideQuestionPanel.tsx'
import { formatShortLocation, type ContextUsageSnapshot } from './timeline-model.ts'

export type ComposerDockProps = {
  project: Project
  text: string
  files: ChatFileRef[]
  pendingUploads: PendingUpload[]
  previewUrls?: ReadonlyMap<string, string>
  uploading: number
  dragging: boolean
  sending: boolean
  savingSettings: boolean
  stopping: boolean
  busyTurn: boolean
  modalOpen?: boolean
  conflictMsg: string | null
  quote: SideQuestionQuote | null
  attachedSkills: AttachedSkill[]
  nodeName?: string
  cwd?: string
  driverLabel?: string
  contextUsage: ContextUsageSnapshot | null
  sideQuestionOpen: boolean
  composerRef: RefObject<HTMLDivElement | null>
  editorRef: RefObject<HTMLTextAreaElement | null>
  pickerRef: RefObject<HTMLInputElement | null>
  composingRef: RefObject<boolean>
  listboxId: string
  popoverOpen: boolean
  activeTrigger: '/' | '$'
  filteredCommands: ReadonlyArray<NativeCommand>
  safeActiveIdx: number
  refreshingCmds: boolean
  bannerSlot?: ReactNode
  permissionPopover: ReactNode
  modelPopover: ReactNode
  onTextChange: (nextText: string, nextCursor: number) => void
  onCursorChange: (nextCursor: number) => void
  onUploadFiles: (files: File[]) => void
  onRemoveFile: (index: number) => void
  onRemoveSkill: (skill: AttachedSkill) => void
  onClearQuote: () => void
  onOpenLocation: () => void
  onToggleSideQuestion: () => void
  onStopTurn: (source?: 'button' | 'escape') => void
  onSend: () => void
  onCmdActiveIdxChange: (index: number) => void
  onSelectCommand: (cmd: NativeCommand) => void
  onDismissCommands: () => void
  onRefreshCommands?: () => void
}

export function ComposerDock({
  project,
  text,
  files,
  pendingUploads,
  previewUrls,
  uploading,
  dragging,
  sending,
  savingSettings,
  stopping,
  busyTurn,
  modalOpen,
  conflictMsg,
  quote,
  attachedSkills,
  nodeName,
  cwd,
  driverLabel,
  contextUsage,
  sideQuestionOpen,
  composerRef,
  editorRef,
  pickerRef,
  composingRef,
  listboxId,
  popoverOpen,
  activeTrigger,
  filteredCommands,
  safeActiveIdx,
  refreshingCmds,
  bannerSlot,
  permissionPopover,
  modelPopover,
  onTextChange,
  onCursorChange,
  onUploadFiles,
  onRemoveFile,
  onRemoveSkill,
  onClearQuote,
  onOpenLocation,
  onToggleSideQuestion,
  onStopTurn,
  onSend,
  onCmdActiveIdxChange,
  onSelectCommand,
  onDismissCommands,
  onRefreshCommands,
}: ComposerDockProps) {
  const { tr } = useLocale()
  const [previewIdx, setPreviewIdx] = useState<number | null>(null)

  useEffect(() => {
    if (files.length === 0 && previewIdx !== null) setPreviewIdx(null)
  }, [files.length, previewIdx])

  useEffect(() => {
    if (!busyTurn || stopping || popoverOpen || modalOpen || sideQuestionOpen || previewIdx !== null) return
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.repeat) return
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      if (isImeEvent(e) || composingRef.current || e.keyCode === 229) return
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-testid="selection-toolbar"], [aria-expanded="true"][aria-haspopup]',
        )
      ) {
        return
      }
      e.preventDefault()
      onStopTurn('escape')
    }
    window.addEventListener('keydown', onEscape)
    return () => window.removeEventListener('keydown', onEscape)
  }, [busyTurn, stopping, popoverOpen, modalOpen, sideQuestionOpen, previewIdx, composingRef, onStopTurn])

  // Progressive enhancement: use CSS `field-sizing: content` natively when supported,
  // falling back to scrollHeight sizing on older engines.
  useEffect(() => {
    const supportsNative =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('field-sizing', 'content')
    if (supportsNative) return
    const el = editorRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(200, el.scrollHeight)}px`
  }, [text, editorRef])

  const fullLocation = nodeName ? [nodeName, cwd].filter(Boolean).join(' · ') : tr('选择执行机器')
  const shortLoc = nodeName ? formatShortLocation(nodeName, cwd).display : tr('选择执行机器')
  const canSend =
    !sending &&
    !savingSettings &&
    uploading === 0 &&
    !conflictMsg &&
    Boolean(text.trim() || files.length || quote)

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeEvent(e) || composingRef.current || e.keyCode === 229) return
    if (popoverOpen) {
      if (e.key === 'Escape') {
        e.preventDefault()
        onDismissCommands()
        return
      }
      if (filteredCommands.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          onCmdActiveIdxChange((safeActiveIdx + 1) % filteredCommands.length)
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          onCmdActiveIdxChange((safeActiveIdx - 1 + filteredCommands.length) % filteredCommands.length)
          return
        }
        if (
          e.key === 'Tab' ||
          (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey)
        ) {
          e.preventDefault()
          onSelectCommand(filteredCommands[safeActiveIdx]!)
          return
        }
      }
    }
    const isCoarse = typeof matchMedia === 'function' && matchMedia('(pointer:coarse)').matches
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey || !isCoarse)) {
      e.preventDefault()
      onSend()
    }
  }

  return (
    <div className="w-full px-5 pb-4 pt-1 sm:px-8">
      <div className="mx-auto flex w-full max-w-[var(--content-max-chat)] flex-col gap-2">
        {bannerSlot}

        <div
          ref={composerRef}
          className={cn(
            'composer flex flex-col gap-2 rounded-2xl border bg-panel px-3.5 pt-3 pb-2.5 shadow-popover focus-within:border-accent focus-within:shadow-ring transition-[border-color,box-shadow] duration-[var(--duration-fast)] ease-ui',
            dragging ? 'border-accent bg-accent-soft/30' : 'border-border',
          )}
        >
        {quote && <QuoteBanner quote={quote} disabled={sending} onClear={onClearQuote} />}

        {(files.length > 0 || pendingUploads.length > 0 || attachedSkills.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 px-0.5">
            {attachedSkills.map((skill) => {
              const chip = (
                <span className="inline-flex max-w-[240px] items-center gap-1 rounded-control border border-status-info-stroke bg-status-info-bg px-2 py-0.5 text-caption text-status-info-fg">
                  <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <code translate="no" className="truncate font-code">
                    {`${skill.trigger}${skill.name}`}
                  </code>
                  <button
                    type="button"
                    aria-label={`${tr('移除技能引用')} ${skill.name}`}
                    disabled={sending}
                    onClick={() => onRemoveSkill(skill)}
                    className="inline-flex h-4 w-4 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] items-center justify-center rounded-chip text-status-info-fg hover:bg-hover cursor-pointer"
                  >
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                </span>
              )
              return skill.path ? (
                <Tooltip key={skillKey(skill)} content={skill.path}>
                  {chip}
                </Tooltip>
              ) : (
                <span key={skillKey(skill)}>{chip}</span>
              )
            })}

            <ComposerAttachments
              files={files}
              pendingUploads={pendingUploads}
              previewUrls={previewUrls}
              sending={sending}
              onRemoveFile={onRemoveFile}
              onPreviewFile={setPreviewIdx}
            />
          </div>
        )}

        <textarea
          key={`${project.id}:${project.name}`}
          ref={editorRef}
          rows={1}
          maxLength={500_000}
          value={text}
          readOnly={sending}
          aria-label={tr('消息')}
          aria-expanded={popoverOpen}
          aria-controls={popoverOpen ? listboxId : undefined}
          aria-activedescendant={
            popoverOpen && filteredCommands[safeActiveIdx]
              ? `${listboxId}-${safeActiveIdx}`
              : undefined
          }
          placeholder={tr('发消息给「{0}」', project.name)}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false
            onCursorChange(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
          }}
          onChange={(e) =>
            onTextChange(e.target.value, e.currentTarget.selectionStart ?? e.target.value.length)
          }
          onClick={(e) => onCursorChange(e.currentTarget.selectionStart ?? text.length)}
          onKeyUp={(e) => onCursorChange(e.currentTarget.selectionStart ?? text.length)}
          onSelect={(e) => onCursorChange(e.currentTarget.selectionStart ?? text.length)}
          onPaste={(e) => {
            if (sending || !e.clipboardData) return
            const list = e.clipboardData.files.length
              ? [...e.clipboardData.files]
              : [...e.clipboardData.items].flatMap((it) => it.getAsFile() ?? [])
            if (list.length) {
              e.preventDefault()
              onUploadFiles(list)
            }
          }}
          onKeyDown={handleKeyDown}
          className="composer-input resize-none border-0 bg-transparent px-1 py-0.5 text-prose leading-[var(--leading-read)] text-content outline-none placeholder:text-content-secondary"
        />

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1.5">
          <input
            ref={pickerRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files) onUploadFiles([...e.target.files])
              e.target.value = ''
            }}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label={tr('添加附件')}
            title={tr('添加附件')}
            disabled={sending || uploading > 0}
            onClick={() => pickerRef.current?.click()}
            className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] [@media(pointer:fine)]:w-7 [@media(pointer:fine)]:min-w-[28px]"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
          </Button>

          <Tooltip content={fullLocation}>
            <Button
              variant="ghost"
              size="sm"
              aria-label={fullLocation}
              onClick={onOpenLocation}
              className="control location max-w-[160px] xl:max-w-[210px] border border-transparent text-content-secondary hover:border-border hover:text-content"
            >
              <Monitor className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{shortLoc}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </Button>
          </Tooltip>

          {permissionPopover}

          <Button
            variant="ghost"
            size="sm"
            active={sideQuestionOpen}
            aria-pressed={sideQuestionOpen}
            aria-label={tr('侧边追问')}
            title={tr('按 /btw 或 Alt+B 打开侧边追问')}
            onClick={onToggleSideQuestion}
            className="border border-transparent text-content-secondary hover:border-border hover:text-content"
          >
            <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">{tr('追问')}</span>
          </Button>

          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
            <ContextMeter usage={contextUsage} />

            {modelPopover}

            {busyTurn && (
              <Button
                size="icon"
                variant="danger"
                aria-label={stopping ? tr('正在停止…') : tr('停止当前回合')}
                title={stopping ? tr('正在停止…') : `${tr('停止当前回合')} (Esc)`}
                disabled={stopping}
                onClick={() => onStopTurn('button')}
                className="h-8 w-8 rounded-pill"
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              </Button>
            )}

            <Button
              size="icon"
              variant="primary"
              aria-label={busyTurn ? tr('排队发送') : tr('发送消息')}
              title={busyTurn ? tr('排队发送') : tr('发送消息')}
              disabled={!canSend}
              onClick={onSend}
              className="send h-8 w-8 rounded-pill"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </div>

      <CommandPopover
        open={popoverOpen}
        anchorRef={composerRef}
        listboxId={listboxId}
        trigger={activeTrigger}
        items={filteredCommands}
        activeIndex={safeActiveIdx}
        onActiveIndexChange={onCmdActiveIdxChange}
        onSelect={onSelectCommand}
        onDismiss={onDismissCommands}
        driverLabel={driverLabel}
        refreshing={refreshingCmds}
        onRefresh={onRefreshCommands}
      />

      <AttachmentLightbox
        files={files.map((f) => ({ ...f, previewSrc: previewUrls?.get(f.path) || f.previewSrc }))}
        initialIndex={previewIdx ?? 0}
        open={previewIdx !== null && files.length > 0}
        onOpenChange={(open) => { if (!open) setPreviewIdx(null) }}
      />
      </div>
    </div>
  )
}

const UPLOAD_MIME_EXT: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf', 'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json',
}

export function useChatUploadState({
  projectId, initialFiles, sending, isArchived,
}: { projectId: string; initialFiles: () => ChatFileRef[]; sending: boolean; isArchived: boolean }) {
  const { tr } = useLocale()
  const [files, setFiles] = useState<ChatFileRef[]>(initialFiles)
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const previewUrlsRef = useRef<Map<string, string>>(new Map())
  const ownedBlobsRef = useRef<Set<string>>(new Set())
  const genRef = useRef(0)
  const countRef = useRef({ files: files.length, pending: 0 })
  countRef.current = { files: files.length, pending: pendingUploads.length }

  const revokeUrl = useCallback((url?: string) => {
    if (!url || !ownedBlobsRef.current.has(url)) return
    ownedBlobsRef.current.delete(url)
    URL.revokeObjectURL(url)
  }, [])

  const revokeAll = useCallback(() => {
    for (const url of ownedBlobsRef.current) URL.revokeObjectURL(url)
    ownedBlobsRef.current.clear()
    previewUrlsRef.current.clear()
  }, [])

  useEffect(() => () => revokeAll(), [revokeAll])

  const resetForDraft = useCallback((nextFiles: ChatFileRef[]) => {
    genRef.current += 1
    revokeAll()
    setPendingUploads([])
    setFiles(nextFiles)
  }, [revokeAll])

  const removeFile = useCallback((idx: number) => {
    setFiles((prev) => {
      const target = prev[idx]
      if (target) {
        const blob = previewUrlsRef.current.get(target.path)
        previewUrlsRef.current.delete(target.path)
        revokeUrl(blob)
      }
      return prev.filter((_, i) => i !== idx)
    })
  }, [revokeUrl])

  const clearSentFiles = useCallback(() => {
    for (const url of previewUrlsRef.current.values()) revokeUrl(url)
    previewUrlsRef.current.clear()
    setFiles([])
  }, [revokeUrl])

  const uploadBatch = useCallback(async (incoming: File[]) => {
    if (sending || isArchived || !incoming.length) return
    if (incoming.length + countRef.current.pending + countRef.current.files > 12) {
      toast(tr('最多添加 12 个附件')); return
    }
    const limitMb = Math.round(MAX_UPLOAD / (1024 * 1024))
    const queue: Array<{ file: File; pending: PendingUpload }> = []
    for (const raw of incoming) {
      if (raw.size > MAX_UPLOAD) { toast(tr('文件过大，单文件上限 {0} MB', limitMb)); continue }
      const file = raw.name?.trim()
        ? raw
        : new File([raw], `paste-${Date.now()}${UPLOAD_MIME_EXT[raw.type.toLowerCase()] || '.bin'}`, {
            type: raw.type || 'application/octet-stream',
          })
      const isImage = isImageFileRef({ name: file.name, mime: file.type })
      const previewUrl = isImage ? URL.createObjectURL(file) : undefined
      if (previewUrl) ownedBlobsRef.current.add(previewUrl)
      queue.push({ file, pending: { tempId: randomId(), name: file.name, isImage, previewUrl, size: file.size } })
    }
    if (!queue.length) return
    const gen = genRef.current
    setPendingUploads((prev) => [...prev, ...queue.map((q) => q.pending)])
    for (const { file, pending } of queue) {
      try {
        const uploaded = await api<ChatFileRef>(
          `/api/upload?${new URLSearchParams({ project: projectId, name: file.name })}`,
          file,
        )
        if (genRef.current !== gen) { revokeUrl(pending.previewUrl); continue }
        if (pending.previewUrl) previewUrlsRef.current.set(uploaded.path, pending.previewUrl)
        setFiles((prev) => [...prev, { ...uploaded, size: uploaded.size ?? pending.size }])
      } catch (err) {
        revokeUrl(pending.previewUrl)
        if (genRef.current === gen) toast(err as Error)
      } finally {
        if (genRef.current === gen) {
          setPendingUploads((prev) => prev.filter((p) => p.tempId !== pending.tempId))
        }
      }
    }
  }, [sending, isArchived, projectId, tr, revokeUrl])

  return {
    files, pendingUploads, previewUrls: previewUrlsRef.current,
    uploadBatch, removeFile, clearSentFiles, resetForDraft,
  }
}
