import {
  AlertCircle, AlertTriangle, ArrowDown, Ban, Check, Clock3, Copy,
  FilePenLine, FilePlus2, FileText, MessageCircleQuestion, Minimize2, Quote,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Entry, FileRef, Project, SideQuestionQuote } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { Button, cn } from '../ui/primitives.tsx'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import { ChatEmptyState } from './ChatEmptyState.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'
import { QuestionCard } from './QuestionCard.tsx'
import { TurnActivity } from './TurnActivity.tsx'
import { extractTurnFiles, type TurnFileRef } from './remote-file-helpers.ts'
import {
  extractContextUsage,
  reduceTimeline,
  splitLeadingBlockquote,
  type TurnCallout,
} from './timeline-model.ts'

export { extractContextUsage, reduceTimeline }

type SelectionMenu = { quote: SideQuestionQuote; x: number; y: number }

const ACTION_BTN_CLS =
  '[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-1.5 text-content-tertiary hover:text-content'

const REVEAL_CLS =
  'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity duration-[var(--duration-fast)] ease-ui'

function CopyBtn({ text }: { text: string }) {
  const { tr } = useLocale()
  const [ok, setOk] = useState(false)
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={tr('复制')}
      title={tr('复制')}
      className={ACTION_BTN_CLS}
      onClick={async () => {
        if (await copyText(text, '')) {
          setOk(true)
          window.setTimeout(() => setOk(false), 1500)
        }
      }}
    >
      {ok ? (
        <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
      ) : (
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      )}
    </Button>
  )
}

function CalloutBanner({ callout, interrupted }: { callout: TurnCallout; interrupted?: boolean }) {
  const isDanger = callout.tone === 'danger'
  const Icon = isDanger ? AlertCircle : interrupted ? Ban : AlertTriangle
  return (
    <div
      role={isDanger ? 'alert' : 'status'}
      className={cn(
        'flex items-start gap-2 rounded-card border px-3 py-2 text-caption',
        isDanger
          ? 'border-status-danger-stroke bg-status-danger-bg/80 text-status-danger-fg'
          : 'border-status-warning-stroke bg-status-warning-bg/70 text-status-warning-fg',
      )}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <span className="font-medium">{callout.title}</span>
        {callout.detail && callout.detail !== callout.title && (
          <span className="ml-1.5 opacity-90">{callout.detail}</span>
        )}
      </div>
    </div>
  )
}

function closestMsgHost(node: Node | null): HTMLElement | null {
  const el = node instanceof HTMLElement ? node : node?.parentElement ?? null
  return el?.closest<HTMLElement>('[data-msg-role]') ?? null
}

const ACTIVE_RECEIPT_STATES = new Set(['pending', 'queued', 'unconfirmed', 'failed', 'error'])

function formatFileChipHref(file: TurnFileRef): string {
  if (!file.lineStart) return file.path
  return file.lineEnd && file.lineEnd !== file.lineStart
    ? `${file.path}#L${file.lineStart}-L${file.lineEnd}`
    : `${file.path}#L${file.lineStart}`
}

function formatLineBadge(file: TurnFileRef): string | null {
  if (!file.lineStart) return null
  return file.lineEnd && file.lineEnd !== file.lineStart
    ? `:L${file.lineStart}-L${file.lineEnd}`
    : `:L${file.lineStart}`
}

export function Timeline({
  scrollKey,
  project,
  projectName,
  envLabel,
  skillTrigger,
  entries,
  openRequestIds,
  hasMore,
  loadingEarlier,
  onLoadEarlier,
  onQuote,
  onSideQuestion,
  onBusyChange,
  onOpenLocation,
  onInsertTrigger,
  onOpenSideQuestion,
  onOpenFile,
}: {
  scrollKey: string
  project?: Project
  projectName: string
  envLabel?: string
  skillTrigger?: '/' | '$'
  entries: Entry[]
  openRequestIds: Set<string> | null
  hasMore: boolean
  loadingEarlier: boolean
  onLoadEarlier: () => void
  onQuote: (quote: SideQuestionQuote) => void
  onSideQuestion?: (quote: SideQuestionQuote) => void
  onBusyChange: (busy: boolean) => void
  onOpenLocation?: () => void
  onInsertTrigger?: (trigger: '/' | '$') => void
  onOpenSideQuestion?: () => void
  onOpenFile?: (href: string) => void
}) {
  const { tr, trLabel, lang } = useLocale()
  const wrapRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const attachedRef = useRef(true)
  const userRef = useRef(false)
  const lastTopRef = useRef(0)
  const prependRef = useRef<number | null>(null)
  const pointerDownRef = useRef(false)

  const [showDown, setShowDown] = useState(false)
  const [lightbox, setLightbox] = useState<{ files: FileRef[]; index: number } | null>(null)
  const [selMenu, setSelMenu] = useState<SelectionMenu | null>(null)

  const clock = useMemo(
    () => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }),
    [lang],
  )
  const { items, activeBusy } = useMemo(
    () => reduceTimeline(entries, openRequestIds, tr),
    [entries, openRequestIds, tr],
  )

  const latestCompletedTurnKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!
      if (it.kind === 'turn' && !it.busy) return it.key
    }
    return ''
  }, [items])

  const readSelection = useCallback(() => {
    if (pointerDownRef.current) return
    const sel = window.getSelection()
    const log = logRef.current
    const wrap = wrapRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !log || !wrap) {
      setSelMenu(null)
      return
    }
    const rawText = sel.toString().trim()
    if (!rawText) {
      setSelMenu(null)
      return
    }

    const range = sel.getRangeAt(0)
    const startHost = closestMsgHost(range.startContainer)
    const endHost = closestMsgHost(range.endContainer)
    if (!startHost || startHost !== endHost || !log.contains(startHost)) {
      setSelMenu(null)
      return
    }
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      setSelMenu(null)
      return
    }
    const wrapRect = wrap.getBoundingClientRect()
    const x = Math.min(
      Math.max(rect.left + rect.width / 2 - wrapRect.left, 84),
      Math.max(84, wrapRect.width - 84),
    )
    const above = rect.top - wrapRect.top - 42
    const y = above >= 8 ? above : Math.min(wrapRect.height - 44, rect.bottom - wrapRect.top + 8)
    const roleAttr = startHost.dataset.msgRole
    setSelMenu({
      quote: {
        text: rawText.slice(0, 12_000),
        role: roleAttr === 'user' ? 'user' : 'assistant',
        entryId: startHost.dataset.msgId,
      },
      x,
      y,
    })
  }, [])

  useEffect(() => {
    const onDown = () => {
      pointerDownRef.current = true
    }
    const onUp = () => {
      pointerDownRef.current = false
      requestAnimationFrame(readSelection)
    }
    const onSel = () => {
      if (!pointerDownRef.current) readSelection()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelMenu(null)
      else requestAnimationFrame(readSelection)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('selectionchange', onSel)
    document.addEventListener('keyup', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('selectionchange', onSel)
      document.removeEventListener('keyup', onKey)
    }
  }, [readSelection])

  useEffect(() => {
    onBusyChange(activeBusy)
  }, [activeBusy, onBusyChange])

  useLayoutEffect(() => {
    const s = scrollerRef.current
    if (!s) return
    if (prependRef.current !== null) {
      s.scrollTop = Math.max(0, s.scrollHeight - prependRef.current)
      lastTopRef.current = s.scrollTop
      prependRef.current = null
      return
    }
    if (attachedRef.current) {
      s.scrollTop = s.scrollHeight
      lastTopRef.current = s.scrollTop
    }
  }, [items.length, entries[entries.length - 1]?.seq])

  useEffect(() => {
    const s = scrollerRef.current
    const log = logRef.current
    if (!s || !log || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (attachedRef.current && prependRef.current === null) {
        s.scrollTop = s.scrollHeight
        lastTopRef.current = s.scrollTop
      }
    })
    ro.observe(log)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const s = scrollerRef.current
    if (!s) return
    setSelMenu(null)
    const saved = Number(sessionStorage.getItem(scrollKey))
    if (saved > 0) {
      attachedRef.current = false
      s.scrollTop = saved - 1
      lastTopRef.current = s.scrollTop
      setShowDown(s.scrollHeight - s.scrollTop - s.clientHeight >= 24)
    } else {
      attachedRef.current = true
      s.scrollTop = s.scrollHeight
    }
    return () => {
      sessionStorage.setItem(scrollKey, String(attachedRef.current ? 0 : s.scrollTop + 1))
    }
  }, [scrollKey])

  const markUser = () => {
    userRef.current = true
    window.setTimeout(() => {
      userRef.current = false
    }, 220)
  }

  const pickSelection = (action: 'quote' | 'sideq') => {
    if (!selMenu) return
    const picked = selMenu.quote
    setSelMenu(null)
    window.getSelection()?.removeAllRanges()
    if (action === 'quote') onQuote(picked)
    else onSideQuestion?.(picked)
  }

  const scrollToLatest = () => {
    const s = scrollerRef.current
    if (!s) return
    attachedRef.current = true
    setShowDown(false)
    const reduced =
      typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof s.scrollTo === 'function') {
      s.scrollTo({ top: s.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
    } else {
      s.scrollTop = s.scrollHeight
    }
    lastTopRef.current = s.scrollHeight
  }

  return (
    <div ref={wrapRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={scrollerRef}
        tabIndex={0}
        onWheel={(e) => {
          markUser()
          if (e.deltaY < 0) {
            attachedRef.current = false
            setShowDown(true)
          }
        }}
        onPointerDown={markUser}
        onTouchStart={markUser}
        onScroll={(e) => {
          setSelMenu(null)
          const s = e.currentTarget
          const dist = s.scrollHeight - s.scrollTop - s.clientHeight
          if (userRef.current && s.scrollTop < lastTopRef.current - 2) attachedRef.current = false
          else if (dist < 24) attachedRef.current = true
          lastTopRef.current = s.scrollTop
          setShowDown(!attachedRef.current && s.scrollHeight > s.clientHeight + 24)
        }}
        className="flex min-w-0 flex-1 flex-col overflow-y-auto px-5 py-6 sm:px-8"
      >
        <div
          ref={logRef}
          role="log"
          aria-label={tr('对话记录')}
          className={cn(
            'timeline mx-auto flex w-full min-w-0 max-w-[var(--content-max-chat)] flex-col gap-7 pb-4',
            items.length === 0 && 'my-auto flex-1 justify-center',
          )}
        >
          {hasMore && (
            <div className="flex justify-center">
              <Button
                size="sm"
                disabled={loadingEarlier}
                onClick={() => {
                  const s = scrollerRef.current
                  if (s) prependRef.current = s.scrollHeight - s.scrollTop
                  attachedRef.current = false
                  onLoadEarlier()
                }}
              >
                {loadingEarlier ? tr('正在加载更早消息…') : tr('加载更早消息')}
              </Button>
            </div>
          )}

          {items.length === 0 && (
            <ChatEmptyState
              project={project}
              projectName={projectName}
              envLabel={envLabel}
              skillTrigger={skillTrigger}
              onOpenLocation={onOpenLocation}
              onInsertTrigger={onInsertTrigger}
              onOpenSideQuestion={onOpenSideQuestion}
            />
          )}

          {items.map((item) => {
            if (item.kind === 'divider') {
              return (
                <div
                  key={item.key}
                  role="separator"
                  data-testid="compaction-divider"
                  className="my-1 flex items-center gap-3 text-caption text-content-tertiary"
                >
                  <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                  <span className="inline-flex shrink-0 items-center gap-1.5">
                    <Minimize2 className="h-3 w-3" aria-hidden="true" />
                    <span>{item.text}</span>
                    {item.detail && <span className="tabular">{item.detail}</span>}
                  </span>
                  <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                </div>
              )
            }

            if (item.kind === 'callout') {
              return (
                <CalloutBanner
                  key={item.key}
                  callout={{ tone: item.tone, title: item.title, detail: item.detail }}
                />
              )
            }

            if (item.kind === 'note') {
              return (
                <div
                  key={item.key}
                  className={cn(
                    'text-caption',
                    item.tone === 'danger'
                      ? 'text-status-danger-fg'
                      : item.tone === 'warning'
                        ? 'text-status-warning-fg'
                        : 'text-content-tertiary',
                  )}
                >
                  {item.text}
                </div>
              )
            }

            if (item.kind === 'request') {
              return <QuestionCard key={item.key} entry={item.entry} />
            }

            if (item.kind === 'user') {
              const r = item.receipt
              const hasActiveReceipt = Boolean(r?.state && ACTIVE_RECEIPT_STATES.has(r.state))
              const rawText = item.entry.text || ''
              const quoted = rawText ? splitLeadingBlockquote(rawText) : null
              const userQuote: SideQuestionQuote | null = rawText.trim()
                ? { text: rawText, role: 'user', entryId: item.entry.id || item.key }
                : null

              return (
                <article
                  key={item.key}
                  className="group ml-auto flex max-w-[min(78%,600px)] flex-col items-end gap-1.5"
                >
                  {item.files.length > 0 && (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {item.files.map((f, idx) => (
                        <Button
                          key={f.path}
                          size="sm"
                          className="attachment max-w-[240px] rounded-control border-border-subtle bg-card px-2.5 py-1 hover:bg-hover"
                          onClick={() => setLightbox({ files: item.files, index: idx })}
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                          <span className="truncate">{f.name}</span>
                        </Button>
                      ))}
                    </div>
                  )}

                  {rawText && (
                    <div
                      data-msg-role="user"
                      data-msg-id={item.entry.id || item.key}
                      className="rounded-2xl rounded-br-sm border border-user-bubble-border bg-user-bubble px-4 py-2.5 text-prose leading-[var(--leading-read)] text-content"
                    >
                      {quoted ? (
                        <>
                          <div
                            data-testid="user-quote-excerpt"
                            className={cn(
                              'line-clamp-3 whitespace-pre-wrap break-words rounded-control border border-border bg-canvas/65 px-2.5 py-1.5 text-caption text-content-secondary',
                              quoted.bodyText && 'mb-2',
                            )}
                          >
                            {quoted.quoteText}
                          </div>
                          {quoted.bodyText && (
                            <div className="whitespace-pre-wrap break-words">{quoted.bodyText}</div>
                          )}
                        </>
                      ) : (
                        <div className="whitespace-pre-wrap break-words">{rawText}</div>
                      )}
                    </div>
                  )}

                  <div className="flex min-h-[28px] items-center justify-end gap-1.5 text-caption text-content-tertiary">
                    {hasActiveReceipt && r && (
                      <span
                        title={r.text}
                        className={cn(
                          'inline-flex items-center gap-1 opacity-100',
                          r.state === 'failed' || r.state === 'error'
                            ? 'text-status-danger-fg'
                            : r.state === 'unconfirmed'
                              ? 'text-status-warning-fg'
                              : 'text-content-secondary',
                        )}
                      >
                        {(r.state === 'pending' || r.state === 'queued') && (
                          <Clock3 className="h-3 w-3" aria-hidden="true" />
                        )}
                        {r.state === 'unconfirmed'
                          ? tr('尚未确认送达，可继续发送')
                          : r.state === 'failed' || r.state === 'error'
                            ? tr('未能送达')
                            : r.state === 'queued'
                              ? tr('已排队')
                              : tr('等待投递')}
                      </span>
                    )}

                    <span className={cn('inline-flex items-center gap-0.5', REVEAL_CLS)}>
                      <time className="mr-1 tabular">{clock.format(item.entry.time)}</time>
                      {userQuote && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={tr('引用')}
                            title={tr('引用')}
                            className={ACTION_BTN_CLS}
                            onClick={() => onQuote(userQuote)}
                          >
                            <Quote className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                          {onSideQuestion && (
                            <Button
                              variant="ghost"
                              size="sm"
                              aria-label={tr('追问')}
                              title={tr('侧边追问')}
                              className={ACTION_BTN_CLS}
                              onClick={() => onSideQuestion(userQuote)}
                            >
                              <MessageCircleQuestion className="h-3.5 w-3.5" aria-hidden="true" />
                            </Button>
                          )}
                          <CopyBtn text={rawText} />
                        </>
                      )}
                    </span>
                  </div>
                </article>
              )
            }

            if (!item.busy && !item.text.trim() && item.steps.length === 0 && !item.callout && !item.badge) {
              return null
            }

            const showActivity = item.steps.length > 0 || (item.busy && !item.text.trim())
            const isLatestAssistant = item.key === latestCompletedTurnKey
            const assistantQuote: SideQuestionQuote | null = item.text.trim()
              ? { text: item.text, role: 'assistant', entryId: item.key }
              : null
            const turnFiles = onOpenFile ? extractTurnFiles(item.steps, item.text) : []

            return (
              <article key={item.key} className="turn group flex min-w-0 flex-col gap-2">
                {showActivity && <TurnActivity turn={item} onOpenFile={onOpenFile} />}

                {item.text && (
                  <div data-msg-role="assistant" data-msg-id={item.key} className="min-w-0 max-w-full">
                    <MarkdownContent text={item.text} onFileLink={onOpenFile} />
                  </div>
                )}

                {turnFiles.length > 0 && onOpenFile && (
                  <div
                    role="group"
                    aria-label={trLabel(undefined, '本回合关联文件')}
                    className="flex flex-wrap items-center gap-1.5 pt-1"
                  >
                    {turnFiles.map((file) => {
                      const FileIcon =
                        file.action === 'created'
                          ? FilePlus2
                          : file.action === 'modified'
                            ? FilePenLine
                            : FileText
                      const lineBadge = formatLineBadge(file)
                      const actionBadge =
                        file.action === 'created'
                          ? tr('新建')
                          : file.action === 'modified'
                            ? tr('修改')
                            : null
                      return (
                        <button
                          key={`${file.path}:${file.lineStart ?? ''}`}
                          type="button"
                          title={file.path}
                          onClick={() => onOpenFile(formatFileChipHref(file))}
                          className="inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] max-w-[260px] items-center gap-1.5 rounded-control border border-border-subtle bg-card px-2 py-0.5 text-caption text-content hover:border-accent-stroke hover:bg-hover transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
                        >
                          <FileIcon className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
                          <span translate="no" className="truncate font-code text-caption text-content">
                            {file.name}
                          </span>
                          {lineBadge && (
                            <span translate="no" className="shrink-0 font-code text-micro text-content-tertiary tabular">
                              {lineBadge}
                            </span>
                          )}
                          {actionBadge && (
                            <span
                              className={cn(
                                'shrink-0 rounded-lozenge border px-1 py-px text-micro font-medium',
                                file.action === 'created'
                                  ? 'border-status-success-stroke bg-status-success-bg text-status-success-fg'
                                  : 'border-status-info-stroke bg-status-info-bg text-status-info-fg',
                              )}
                            >
                              {actionBadge}
                            </span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                )}

                {item.callout && (
                  <CalloutBanner
                    callout={item.callout}
                    interrupted={item.callout.title === tr('本回合已中断')}
                  />
                )}

                {!item.busy && (
                  <div
                    className={cn(
                      'flex min-h-[28px] items-center gap-1 text-caption text-content-tertiary',
                      isLatestAssistant ? 'opacity-100' : REVEAL_CLS,
                    )}
                  >
                    <time className="mr-1 tabular">{clock.format(item.endTime)}</time>
                    {assistantQuote && (
                      <>
                        <CopyBtn text={item.text} />
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={tr('引用')}
                          title={tr('引用')}
                          className={ACTION_BTN_CLS}
                          onClick={() => onQuote(assistantQuote)}
                        >
                          <Quote className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                        {onSideQuestion && (
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={tr('追问')}
                            title={tr('侧边追问')}
                            className={ACTION_BTN_CLS}
                            onClick={() => onSideQuestion(assistantQuote)}
                          >
                            <MessageCircleQuestion className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      </div>

      {selMenu && (
        <div
          role="toolbar"
          aria-label={tr('引用')}
          data-testid="selection-toolbar"
          style={{ left: `${selMenu.x}px`, top: `${selMenu.y}px` }}
          onMouseDown={(e) => e.preventDefault()}
          className="absolute z-[var(--z-popover)] flex -translate-x-1/2 items-center gap-0.5 rounded-pill border border-border bg-panel p-1 shadow-popover transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter starting:scale-95 starting:opacity-0 motion-reduce:starting:scale-100"
        >
          <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickSelection('quote')}>
            <Quote className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr('引用')}</span>
          </Button>
          {onSideQuestion && (
            <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickSelection('sideq')}>
              <MessageCircleQuestion className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>{tr('追问')}</span>
            </Button>
          )}
        </div>
      )}

      <button
        type="button"
        data-visible={showDown ? 'true' : undefined}
        aria-hidden={!showDown}
        tabIndex={showDown ? 0 : -1}
        aria-label={tr('跳到最新消息')}
        title={tr('跳到最新消息')}
        onClick={scrollToLatest}
        className={cn(
          'absolute left-1/2 bottom-3 z-[var(--z-sticky)] inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] -translate-x-1/2 items-center gap-1.5 rounded-pill border border-border bg-panel px-3 py-1 text-caption font-medium text-content shadow-popover hover:bg-hover transition-[opacity,translate,background-color] cursor-pointer',
          showDown
            ? 'opacity-100 translate-y-0 duration-[var(--duration-normal)] ease-enter'
            : 'pointer-events-none opacity-0 translate-y-2 motion-reduce:translate-y-0 duration-[var(--duration-fast)] ease-exit',
        )}
      >
        <ArrowDown className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
        <span>{tr('回到最新')}</span>
      </button>

      <AttachmentLightbox
        files={lightbox?.files ?? []}
        initialIndex={lightbox?.index ?? 0}
        open={Boolean(lightbox)}
        onOpenChange={(v) => {
          if (!v) setLightbox(null)
        }}
      />
    </div>
  )
}
