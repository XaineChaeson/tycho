import {
  AlertCircle, AlertTriangle, ArrowDown, Ban, Check, Clock3, Copy,
  FilePenLine, FilePlus2, FileText, Loader2, Mail, MessageCircleQuestion,
  Minimize2, Quote, RefreshCw, Webhook,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStickToBottom } from 'use-stick-to-bottom'
import type { Entry, FileRef, Project, SideQuestionQuote } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { AlertDialog, Button, Lozenge, Skeleton, Tooltip, cn } from '../ui/index.ts'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import { ChatEmptyState } from './ChatEmptyState.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'
import { QuestionCard } from './QuestionCard.tsx'
import { TurnActivity } from './TurnActivity.tsx'
import { extractTurnFiles, type TurnFileRef } from './remote-file-helpers.ts'
import {
  extractContextUsage, reduceTimeline, splitLeadingBlockquote, type TimelineItem, type TurnCallout,
} from './timeline-model.ts'

export { extractContextUsage, reduceTimeline }

type SelectionMenu = { quote: SideQuestionQuote; x: number; y: number }
type ScrollAnchor = { key: string | null; offsetTop: number; scrollHeightFromBottom: number }
type EntryOrigin = { kind: 'webhook' | 'schedule' | 'mail'; label: string }
type UserTimelineItem = Extract<TimelineItem, { kind: 'user' }>

function parseEntryOrigin(detail: unknown): EntryOrigin | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null
  const raw = (detail as { origin?: unknown }).origin
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as { kind?: unknown; label?: unknown }
  if (rec.kind !== 'webhook' && rec.kind !== 'schedule' && rec.kind !== 'mail') return null
  return { kind: rec.kind, label: typeof rec.label === 'string' ? rec.label.trim() : '' }
}

const ACTION_BTN_CLS = '[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-1.5 text-content-tertiary hover:text-content'
const REVEAL_CLS = 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity duration-[var(--duration-fast)] ease-ui'
const ACTIVE_RECEIPT_STATES = new Set(['pending', 'queued', 'unconfirmed', 'failed', 'error'])

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReduced(mq.matches)
    sync(); mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  return reduced
}

const escapeAttrValue = (v: string) =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(v) : v.replace(/["\\]/g, '\\$&')

function hasUpwardScrollableAncestor(target: EventTarget | null, stopAt: HTMLElement): boolean {
  let el = target instanceof HTMLElement ? target : (target as Node | null)?.parentElement ?? null
  while (el && el !== stopAt) {
    const oy = getComputedStyle(el).overflowY
    if ((oy === 'auto' || oy === 'scroll') && el.scrollTop > 0 && el.scrollHeight > el.clientHeight) return true
    el = el.parentElement
  }
  return false
}

const entryTailKey = (e: Entry): string | null =>
  e.type === 'user' ? `u-${e.seq}`
    : (e.type === 'start' || e.type === 'delta' || e.type === 'answer' || e.type === 'end') ? `t-${e.turn || e.id || e.seq}` : null

function CopyBtn({ text }: { text: string }) {
  const { tr } = useLocale()
  const [ok, setOk] = useState(false)
  return (
    <Button variant="ghost" size="sm" aria-label={tr('复制')} title={tr('复制')} className={ACTION_BTN_CLS}
      onClick={async () => { if (await copyText(text, '')) { setOk(true); window.setTimeout(() => setOk(false), 1500) } }}>
      {ok ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
    </Button>
  )
}

function QuoteActions({ quote, onQuote, onSideQuestion }: {
  quote: SideQuestionQuote; onQuote: (q: SideQuestionQuote) => void; onSideQuestion?: (q: SideQuestionQuote) => void
}) {
  const { tr } = useLocale()
  return (
    <>
      <Button variant="ghost" size="sm" aria-label={tr('引用')} title={tr('引用')} className={ACTION_BTN_CLS} onClick={() => onQuote(quote)}>
        <Quote className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
      {onSideQuestion && (
        <Button variant="ghost" size="sm" aria-label={tr('追问')} title={tr('侧边追问')} className={ACTION_BTN_CLS} onClick={() => onSideQuestion(quote)}>
          <MessageCircleQuestion className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      )}
    </>
  )
}

function CalloutBanner({ callout, interrupted, timelineKey, className }: {
  callout: TurnCallout; interrupted?: boolean; timelineKey?: string; className?: string
}) {
  const isDanger = callout.tone === 'danger'
  const Icon = isDanger ? AlertCircle : interrupted ? Ban : AlertTriangle
  return (
    <div role={isDanger ? 'alert' : 'status'} data-timeline-key={timelineKey} className={cn(
      'flex items-start gap-2 rounded-card border px-3 py-2 text-caption',
      isDanger ? 'border-status-danger-stroke bg-status-danger-bg/80 text-status-danger-fg'
        : 'border-status-warning-stroke bg-status-warning-bg/70 text-status-warning-fg',
      className,
    )}>
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <span className="font-medium">{callout.title}</span>
        {callout.detail && callout.detail !== callout.title && <span className="ml-1.5 opacity-90">{callout.detail}</span>}
      </div>
    </div>
  )
}

function TurnFilesStrip({ files, onOpenFile }: { files: TurnFileRef[]; onOpenFile: (href: string) => void }) {
  const { tr, trLabel } = useLocale()
  return (
    <div role="group" aria-label={trLabel('Files in this turn', '本回合关联文件')} className="flex flex-wrap items-center gap-1.5 pt-1">
      {files.map((file) => {
        const FileIcon = file.action === 'created' ? FilePlus2 : file.action === 'modified' ? FilePenLine : FileText
        const lineBadge = !file.lineStart ? null : file.lineEnd && file.lineEnd !== file.lineStart ? `:L${file.lineStart}-L${file.lineEnd}` : `:L${file.lineStart}`
        const href = !file.lineStart ? file.path : file.lineEnd && file.lineEnd !== file.lineStart ? `${file.path}#L${file.lineStart}-L${file.lineEnd}` : `${file.path}#L${file.lineStart}`
        const actionBadge = file.action === 'created' ? tr('新建') : file.action === 'modified' ? tr('修改') : null
        return (
          <Tooltip
            key={`${file.path}:${file.lineStart ?? ''}`}
            className="max-w-[min(460px,90vw)]"
            content={<span translate="no" className="block break-all font-code text-caption">{file.path}{lineBadge ?? ''}</span>}
          >
            <button
              type="button" onClick={() => onOpenFile(href)}
              className="inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] max-w-[260px] items-center gap-1.5 rounded-control border border-border-subtle bg-card px-2 py-0.5 text-caption text-content hover:border-accent-stroke hover:bg-hover transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
            >
              <FileIcon className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
              <span translate="no" className="truncate font-code text-caption text-content">{file.name}</span>
              {lineBadge && <span translate="no" className="shrink-0 font-code text-micro text-content-tertiary tabular">{lineBadge}</span>}
              {actionBadge && (
                <span className={cn('shrink-0 rounded-lozenge border px-1 py-px text-micro font-medium', file.action === 'created'
                  ? 'border-status-success-stroke bg-status-success-bg text-status-success-fg'
                  : 'border-status-info-stroke bg-status-info-bg text-status-info-fg')}>{actionBadge}</span>
              )}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}

function UserMessageItem({ item, deferCls, clock, onQuote, onSideQuestion, onOpenLightbox, onRetryFailed, onResendUnconfirmed }: {
  item: UserTimelineItem; deferCls?: string; clock: Intl.DateTimeFormat
  onQuote: (q: SideQuestionQuote) => void; onSideQuestion?: (q: SideQuestionQuote) => void
  onOpenLightbox: (files: FileRef[], index: number) => void
  onRetryFailed?: (entry: Entry) => void; onResendUnconfirmed?: (entry: Entry) => void
}) {
  const { tr, trLabel } = useLocale()
  const r = item.receipt
  const hasActiveReceipt = Boolean(r?.state && ACTIVE_RECEIPT_STATES.has(r.state))
  const isFailed = Boolean(r && (r.state === 'failed' || r.state === 'error'))
  const isUnconfirmed = Boolean(r && r.state === 'unconfirmed')
  const receiptLabel = !r ? '' : isUnconfirmed ? tr('尚未确认送达，可继续发送') : isFailed ? tr('未能送达') : r.state === 'queued' ? tr('已排队') : tr('等待投递')
  const rawReason = isFailed || isUnconfirmed ? (r?.text?.trim() || '') : ''
  const receiptReason = rawReason && rawReason !== receiptLabel && rawReason !== '未能送达' && rawReason !== '尚未确认送达，可继续发送' ? rawReason : ''
  const origin = parseEntryOrigin(item.entry.detail)
  const OriginIcon = origin?.kind === 'webhook' ? Webhook : origin?.kind === 'schedule' ? Clock3 : Mail
  const originPrefix = !origin ? ''
    : origin.kind === 'webhook' ? trLabel('Webhook', 'Webhook')
      : origin.kind === 'schedule' ? trLabel('Scheduled', '定时') : trLabel('Collaboration', '协作')
  const originText = origin ? (origin.label ? `${originPrefix} · ${origin.label}` : originPrefix) : ''
  const rawText = item.entry.text || ''
  const quoted = rawText ? splitLeadingBlockquote(rawText) : null
  const userQuote: SideQuestionQuote | null = rawText.trim() ? { text: rawText, role: 'user', entryId: item.entry.id || item.key } : null

  return (
    <article data-timeline-key={item.key} className={cn('group ml-auto flex max-w-[min(78%,600px)] flex-col items-end gap-1.5', deferCls)}>
      {origin && (
        <Lozenge tone="neutral" className="max-w-full">
          <OriginIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span data-testid="user-origin-badge" className="truncate">{originText}</span>
        </Lozenge>
      )}
      {item.files.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {item.files.map((f, idx) => (
            <Button key={f.path} size="sm" onClick={() => onOpenLightbox(item.files, idx)}
              className="attachment max-w-[240px] rounded-control border-border-subtle bg-card px-2.5 py-1 hover:bg-hover">
              <FileText className="h-3.5 w-3.5 shrink-0 text-content-secondary" aria-hidden="true" />
              <span className="truncate">{f.name}</span>
            </Button>
          ))}
        </div>
      )}
      {rawText && (
        <div data-msg-role="user" data-msg-id={item.entry.id || item.key}
          className="rounded-2xl rounded-br-sm border border-user-bubble-border bg-user-bubble px-4 py-2.5 text-prose leading-[var(--leading-read)] text-content">
          {quoted ? (
            <>
              <div data-testid="user-quote-excerpt" className={cn(
                'line-clamp-3 whitespace-pre-wrap break-words rounded-control border border-border bg-canvas/65 px-2.5 py-1.5 text-caption text-content-secondary',
                quoted.bodyText && 'mb-2',
              )}>
                {quoted.quoteText}
              </div>
              {quoted.bodyText && <div className="whitespace-pre-wrap break-words">{quoted.bodyText}</div>}
            </>
          ) : <div className="whitespace-pre-wrap break-words">{rawText}</div>}
        </div>
      )}
      <div className="flex max-w-full flex-col items-end gap-1">
        <div className="flex min-h-[28px] flex-wrap items-center justify-end gap-1.5 text-caption text-content-tertiary">
          {hasActiveReceipt && r && (
            <span role={isFailed ? 'alert' : isUnconfirmed ? 'status' : undefined} title={r.text} className={cn(
              'inline-flex items-center gap-1 opacity-100',
              isFailed ? 'text-status-danger-fg' : isUnconfirmed ? 'text-status-warning-fg' : 'text-content-secondary',
            )}>
              {isFailed ? <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                : isUnconfirmed ? <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  : <Clock3 className="h-3 w-3 shrink-0" aria-hidden="true" />}
              <span className="font-medium">{receiptLabel}</span>
            </span>
          )}
          {isFailed && onRetryFailed && (
            <Button size="sm" variant="ghost" data-testid="retry-failed-btn" onClick={() => onRetryFailed(item.entry)}
              className="[@media(pointer:fine)]:min-h-[24px] px-1.5 py-0 text-caption font-medium text-status-danger-fg hover:bg-status-danger-bg">
              <RefreshCw className="h-3 w-3" aria-hidden="true" /><span>{tr('重试')}</span>
            </Button>
          )}
          {isUnconfirmed && onResendUnconfirmed && (
            <Button size="sm" variant="ghost" data-testid="resend-unconfirmed-btn" onClick={() => onResendUnconfirmed(item.entry)}
              className="[@media(pointer:fine)]:min-h-[24px] px-1.5 py-0 text-caption font-medium text-status-warning-fg hover:bg-status-warning-bg">
              <RefreshCw className="h-3 w-3" aria-hidden="true" /><span>{trLabel('Resend', '重新发送')}</span>
            </Button>
          )}
          <span className={cn('inline-flex items-center gap-0.5', REVEAL_CLS)}>
            <time className="mr-1 tabular">{clock.format(item.entry.time)}</time>
            {userQuote && (<><QuoteActions quote={userQuote} onQuote={onQuote} onSideQuestion={onSideQuestion} /><CopyBtn text={rawText} /></>)}
          </span>
        </div>
        {receiptReason && (
          <div data-testid="user-receipt-reason" title={receiptReason} className={cn(
            'max-w-full break-words rounded-control border px-2 py-1 text-right text-caption',
            isFailed ? 'border-status-danger-stroke bg-status-danger-bg text-status-danger-fg'
              : 'border-status-warning-stroke bg-status-warning-bg text-status-warning-fg',
          )}>
            {receiptReason}
          </div>
        )}
      </div>
    </article>
  )
}

function closestMsgHost(node: Node | null): HTMLElement | null {
  const el = node instanceof HTMLElement ? node : node?.parentElement ?? null
  return el?.closest<HTMLElement>('[data-msg-role]') ?? null
}

export function Timeline({
  scrollKey, project, projectName, envLabel, skillTrigger, entries, openRequestIds,
  hasMore, loadingEarlier, loadEarlierError = null, prependToken = 0, initialLoaded = true,
  onLoadEarlier, onQuote, onSideQuestion, onBusyChange, onOpenLocation,
  onInsertTrigger, onOpenSideQuestion, onOpenFile, onRetryFailed,
}: {
  scrollKey: string; project?: Project; projectName: string; envLabel?: string; skillTrigger?: '/' | '$'
  entries: Entry[]; openRequestIds: Set<string> | null
  hasMore: boolean; loadingEarlier: boolean; loadEarlierError?: string | null
  prependToken?: number; initialLoaded?: boolean
  onLoadEarlier: () => void; onQuote: (quote: SideQuestionQuote) => void
  onSideQuestion?: (quote: SideQuestionQuote) => void; onBusyChange: (busy: boolean) => void
  onOpenLocation?: () => void; onInsertTrigger?: (trigger: '/' | '$') => void
  onOpenSideQuestion?: () => void; onOpenFile?: (href: string) => void
  onRetryFailed?: (entry: Entry) => void
}) {
  const { tr, trLabel, lang } = useLocale()
  const prefersReducedMotion = usePrefersReducedMotion()
  const {
    scrollRef: stickScrollRef, contentRef: stickContentRef,
    scrollToBottom, stopScroll, isAtBottom, isNearBottom, state: stickState,
  } = useStickToBottom({ resize: prefersReducedMotion ? 'instant' : 'smooth', initial: 'instant', damping: 0.55, stiffness: 0.065, mass: 1 })

  const wrapRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const logRef = useRef<HTMLDivElement | null>(null)
  const topSentinelRef = useRef<HTMLDivElement | null>(null)
  const pointerDownRef = useRef(false)
  const touchStartYRef = useRef<number | null>(null)
  const userScrolledPrependRef = useRef(false)
  const readyToPrefetchRef = useRef(false)
  const sentinelIntersectingRef = useRef(false)
  const pendingRestoreRef = useRef<{ scrollKey: string; savedTop: number | null } | null>(null)
  const lastScrollPosRef = useRef<{ scrollKey: string; scrollTop: number; nearBottom: boolean } | null>(null)
  const pendingAnchorRef = useRef<ScrollAnchor | null>(null)
  const prevLoadingEarlierRef = useRef(loadingEarlier)
  const maxSeenSeqRef = useRef(0)
  const knownTailKeysRef = useRef<Set<string>>(new Set())
  const warmKeysRef = useRef<Set<string>>(new Set())
  const latestRef = useRef({ scrollKey, hasMore, loadingEarlier, loadEarlierError, onLoadEarlier })
  latestRef.current = { scrollKey, hasMore, loadingEarlier, loadEarlierError, onLoadEarlier }

  const [scrollerNode, setScrollerNode] = useState<HTMLDivElement | null>(null)
  const [canScroll, setCanScroll] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)
  const [spliceAnchorKey, setSpliceAnchorKey] = useState<string | null>(null)
  const [lightbox, setLightbox] = useState<{ files: FileRef[]; index: number } | null>(null)
  const [selMenu, setSelMenu] = useState<SelectionMenu | null>(null)
  const [resendTarget, setResendTarget] = useState<Entry | null>(null)
  const [showSkeleton, setShowSkeleton] = useState(false)

  const setScrollEl = useCallback((el: HTMLDivElement | null) => { scrollerRef.current = el; stickScrollRef(el); setScrollerNode(el) }, [stickScrollRef])
  const setContentEl = useCallback((el: HTMLDivElement | null) => { logRef.current = el; stickContentRef(el) }, [stickContentRef])

  const clock = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang])
  const { items, activeBusy } = useMemo(() => reduceTimeline(entries, openRequestIds, tr), [entries, openRequestIds, tr])
  const hasItems = items.length > 0

  const latestCompletedTurnKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!
      if (it.kind === 'turn' && !it.busy) return it.key
    }
    return ''
  }, [items])

  const recentTailStartIdx = useMemo(() => {
    let turnsSeen = 0
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.kind === 'turn' && ++turnsSeen >= 4) {
        return i > 0 && items[i - 1]!.kind === 'user' ? i - 1 : i
      }
    }
    return 0
  }, [items])

  const spliceGuardIdx = useMemo(() => {
    const key = pendingAnchorRef.current?.key ?? spliceAnchorKey
    return key ? items.findIndex((it) => it.key === key) : -1
  }, [items, spliceAnchorKey, prependToken, loadingEarlier])

  const captureScrollAnchor = useCallback((): ScrollAnchor | null => {
    const s = scrollerRef.current, log = logRef.current
    if (!s || !log) return null
    const scrollerTop = s.getBoundingClientRect().top
    const nodes = log.querySelectorAll<HTMLElement>('[data-timeline-key]')
    let chosen: HTMLElement | null = null
    for (const el of nodes) {
      const rect = el.getBoundingClientRect()
      if ((rect.height > 0 || rect.width > 0) && rect.bottom > scrollerTop + 1) { chosen = el; break }
    }
    if (!chosen && nodes.length > 0) chosen = nodes[0]!
    return {
      key: chosen?.dataset.timelineKey ?? null,
      offsetTop: chosen ? chosen.getBoundingClientRect().top - scrollerTop : 0,
      scrollHeightFromBottom: s.scrollHeight - s.scrollTop,
    }
  }, [])

  const triggerLoadEarlier = useCallback((force = false) => {
    const cur = latestRef.current
    if (!cur.hasMore || cur.loadingEarlier || (!force && cur.loadEarlierError)) return
    const snap = captureScrollAnchor()
    pendingAnchorRef.current = snap
    if (snap?.key) setSpliceAnchorKey(snap.key)
    stopScroll(); stickState.animation = undefined
    cur.onLoadEarlier()
  }, [captureScrollAnchor, stopScroll, stickState])

  const maybePrefetch = useCallback((allowShortScroll = false) => {
    const cur = latestRef.current
    if (!readyToPrefetchRef.current || !cur.hasMore || cur.loadingEarlier || cur.loadEarlierError) return
    const s = scrollerRef.current
    if (!s || s.scrollTop > 550 || (!sentinelIntersectingRef.current && s.scrollTop > 500)) return
    const scrollable = s.scrollHeight > s.clientHeight + 8
    const distFromBottom = s.scrollHeight - s.scrollTop - s.clientHeight
    if ((scrollable && (distFromBottom > 72 || stickState.escapedFromLock || allowShortScroll)) || (!scrollable && allowShortScroll)) {
      triggerLoadEarlier(false)
    }
  }, [stickState, triggerLoadEarlier])

  const readSelection = useCallback(() => {
    if (pointerDownRef.current) return
    const sel = window.getSelection(), log = logRef.current, wrap = wrapRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !log || !wrap) { setSelMenu(null); return }
    const rawText = sel.toString().trim()
    if (!rawText) { setSelMenu(null); return }
    const range = sel.getRangeAt(0)
    const startHost = closestMsgHost(range.startContainer), endHost = closestMsgHost(range.endContainer)
    if (!startHost || startHost !== endHost || !log.contains(startHost)) { setSelMenu(null); return }
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) { setSelMenu(null); return }
    const wrapRect = wrap.getBoundingClientRect()
    const x = Math.min(Math.max(rect.left + rect.width / 2 - wrapRect.left, 84), Math.max(84, wrapRect.width - 84))
    const above = rect.top - wrapRect.top - 42
    const y = above >= 8 ? above : Math.min(wrapRect.height - 44, rect.bottom - wrapRect.top + 8)
    setSelMenu({
      quote: {
        text: rawText.slice(0, 12_000),
        role: startHost.dataset.msgRole === 'user' ? 'user' : 'assistant',
        entryId: startHost.dataset.msgId,
      },
      x, y,
    })
  }, [])

  useEffect(() => {
    const onDown = () => { pointerDownRef.current = true }
    const onUp = () => { pointerDownRef.current = false; requestAnimationFrame(readSelection) }
    const onSel = () => { if (!pointerDownRef.current) readSelection() }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelMenu(null); else requestAnimationFrame(readSelection) }
    const events: Array<[keyof DocumentEventMap, EventListener]> = [
      ['pointerdown', onDown], ['pointerup', onUp], ['selectionchange', onSel], ['keyup', onKey as EventListener],
    ]
    for (const [ev, fn] of events) document.addEventListener(ev, fn)
    return () => { for (const [ev, fn] of events) document.removeEventListener(ev, fn) }
  }, [readSelection])

  useEffect(() => { onBusyChange(activeBusy) }, [activeBusy, onBusyChange])

  useLayoutEffect(() => {
    setSelMenu(null); setUnreadCount(0); setSpliceAnchorKey(null); setResendTarget(null)
    readyToPrefetchRef.current = false; sentinelIntersectingRef.current = false
    pendingAnchorRef.current = null; maxSeenSeqRef.current = 0
    knownTailKeysRef.current = new Set(); warmKeysRef.current = new Set()
    const saved = Number(sessionStorage.getItem(scrollKey))
    if (Number.isFinite(saved) && saved > 0) {
      pendingRestoreRef.current = { scrollKey, savedTop: saved - 1 }; stopScroll()
    } else {
      pendingRestoreRef.current = { scrollKey, savedTop: null }
      stickState.escapedFromLock = false; stickState.isAtBottom = true
    }
    return () => {
      if (pendingRestoreRef.current?.scrollKey === scrollKey) return
      const pos = lastScrollPosRef.current
      if (pos && pos.scrollKey === scrollKey) {
        sessionStorage.setItem(scrollKey, String(pos.nearBottom ? 0 : Math.round(pos.scrollTop) + 1)); return
      }
      const s = scrollerRef.current
      if (!s) return
      sessionStorage.setItem(scrollKey, String((stickState.isAtBottom || stickState.isNearBottom) ? 0 : Math.round(s.scrollTop) + 1))
    }
  }, [scrollKey, stopScroll, stickState])

  useLayoutEffect(() => {
    const s = scrollerRef.current
    if (!s) return
    setCanScroll(s.scrollHeight > s.clientHeight + 24)
    const restore = pendingRestoreRef.current
    if (!restore || restore.scrollKey !== scrollKey || (!hasItems && !initialLoaded)) return
    pendingRestoreRef.current = null
    stickState.animation = undefined
    if (restore.savedTop !== null) {
      stopScroll()
      stickState.scrollTop = Math.min(restore.savedTop, Math.max(0, s.scrollHeight - s.clientHeight))
      stickState.lastScrollTop = s.scrollTop
      stickState.escapedFromLock = true; stickState.isAtBottom = false
      lastScrollPosRef.current = { scrollKey, scrollTop: s.scrollTop, nearBottom: false }
    } else {
      stickState.escapedFromLock = false; stickState.isAtBottom = true
      stickState.scrollTop = s.scrollHeight; stickState.lastScrollTop = s.scrollTop
      lastScrollPosRef.current = { scrollKey, scrollTop: s.scrollTop, nearBottom: true }
      void scrollToBottom({ animation: 'instant' })
    }
    setCanScroll(s.scrollHeight > s.clientHeight + 24)
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      if (latestRef.current.scrollKey !== scrollKey) return
      if (restore.savedTop === null && stickState.isAtBottom && !stickState.escapedFromLock) {
        stickState.animation = undefined
        stickState.scrollTop = s.scrollHeight; stickState.lastScrollTop = s.scrollTop
      }
      raf2 = requestAnimationFrame(() => {
        if (latestRef.current.scrollKey !== scrollKey) return
        readyToPrefetchRef.current = true
        maybePrefetch(false)
      })
    })
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2) }
  }, [scrollKey, hasItems, initialLoaded, stickState, stopScroll, scrollToBottom, maybePrefetch])

  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current
    if (!anchor || prependToken === 0) return
    pendingAnchorRef.current = null
    const s = scrollerRef.current, log = logRef.current
    if (!s || !log) return
    const alignToAnchor = (fallbackHeight: boolean) => {
      let nextTop = fallbackHeight ? Math.max(0, s.scrollHeight - anchor.scrollHeightFromBottom) : s.scrollTop
      if (anchor.key) {
        const el = log.querySelector<HTMLElement>(`[data-timeline-key="${escapeAttrValue(anchor.key)}"]`)
        if (el) {
          const delta = el.getBoundingClientRect().top - s.getBoundingClientRect().top - anchor.offsetTop
          if (fallbackHeight || Math.abs(delta) > 0.5) nextTop = Math.max(0, s.scrollTop + delta)
          else return
        }
      }
      stickState.animation = undefined; stickState.escapedFromLock = true; stickState.isAtBottom = false
      stickState.scrollTop = nextTop; stickState.lastScrollTop = s.scrollTop
      lastScrollPosRef.current = { scrollKey: latestRef.current.scrollKey, scrollTop: s.scrollTop, nearBottom: false }
    }
    userScrolledPrependRef.current = false
    alignToAnchor(true)
    sentinelIntersectingRef.current = s.scrollTop <= 520
    setCanScroll(s.scrollHeight > s.clientHeight + 24)
    let raf = 0, frames = 0
    const settle = () => {
      if (userScrolledPrependRef.current || scrollerRef.current !== s || ++frames > 4) return
      alignToAnchor(false)
      sentinelIntersectingRef.current = s.scrollTop <= 520
      raf = requestAnimationFrame(settle)
    }
    raf = requestAnimationFrame(settle)
    return () => cancelAnimationFrame(raf)
  }, [prependToken, stickState])

  useEffect(() => {
    const wasLoading = prevLoadingEarlierRef.current
    prevLoadingEarlierRef.current = loadingEarlier
    if (wasLoading && !loadingEarlier) {
      if (loadEarlierError) { pendingAnchorRef.current = null; return }
      const raf = requestAnimationFrame(() => maybePrefetch(false))
      return () => cancelAnimationFrame(raf)
    }
  }, [loadingEarlier, loadEarlierError, maybePrefetch])

  useEffect(() => {
    const sentinel = topSentinelRef.current
    if (!scrollerNode || !sentinel || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (obsEntries) => {
        const hit = obsEntries.some((entry) => entry.isIntersecting)
        sentinelIntersectingRef.current = hit
        if (hit) maybePrefetch(false)
      },
      { root: scrollerNode, rootMargin: '500px 0px 0px 0px', threshold: 0 },
    )
    io.observe(sentinel)
    return () => { sentinelIntersectingRef.current = false; io.disconnect() }
  }, [scrollerNode, hasItems, scrollKey, maybePrefetch])

  useEffect(() => {
    const log = logRef.current
    if (!scrollerNode || !log || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setCanScroll(scrollerNode.scrollHeight > scrollerNode.clientHeight + 24))
    ro.observe(scrollerNode); ro.observe(log)
    return () => ro.disconnect()
  }, [scrollerNode])

  useEffect(() => {
    if (hasItems || initialLoaded) { setShowSkeleton(false); return }
    const timer = window.setTimeout(() => setShowSkeleton(true), 120)
    return () => window.clearTimeout(timer)
  }, [hasItems, initialLoaded, scrollKey])

  useEffect(() => { if (isAtBottom || isNearBottom) setUnreadCount(0) }, [isAtBottom, isNearBottom])

  useEffect(() => {
    if (!entries.length) return
    const latestSeq = entries[entries.length - 1]!.seq
    const keys = knownTailKeysRef.current
    if (maxSeenSeqRef.current === 0) {
      maxSeenSeqRef.current = latestSeq
      for (const e of entries) { const k = entryTailKey(e); if (k) keys.add(k) }
      return
    }
    if (latestSeq <= maxSeenSeqRef.current) return
    const prevMax = maxSeenSeqRef.current
    maxSeenSeqRef.current = latestSeq
    let added = 0
    for (const e of entries) {
      if (e.seq <= prevMax) continue
      const k = entryTailKey(e)
      if (k && !keys.has(k)) { keys.add(k); added++ }
    }
    if (added > 0 && !stickState.isAtBottom && !stickState.isNearBottom) setUnreadCount((c) => c + added)
  }, [entries, stickState])

  const pickSelection = (action: 'quote' | 'sideq') => {
    if (!selMenu) return
    const picked = selMenu.quote
    setSelMenu(null); window.getSelection()?.removeAllRanges()
    if (action === 'quote') onQuote(picked); else onSideQuestion?.(picked)
  }

  const scrollToLatest = useCallback(() => {
    setUnreadCount(0)
    lastScrollPosRef.current = { scrollKey: latestRef.current.scrollKey, scrollTop: scrollerRef.current?.scrollTop ?? 0, nearBottom: true }
    void scrollToBottom({ animation: prefersReducedMotion ? 'instant' : 'smooth', ignoreEscapes: false })
  }, [prefersReducedMotion, scrollToBottom])

  const showDown = !isAtBottom && canScroll && hasItems
  const unreadBadgeText = unreadCount > 0 ? trLabel('{0} new', '{0} 条新消息').replace('{0}', String(unreadCount)) : ''

  return (
    <div ref={wrapRef} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        ref={setScrollEl}
        tabIndex={0}
        onWheel={(e) => {
          userScrolledPrependRef.current = true
          if (e.deltaY < 0 && !hasUpwardScrollableAncestor(e.target, e.currentTarget)) {
            stopScroll(); maybePrefetch(true)
          }
        }}
        onPointerDown={() => { userScrolledPrependRef.current = true }}
        onTouchStart={(e) => { userScrolledPrependRef.current = true; touchStartYRef.current = e.touches[0]?.clientY ?? null }}
        onTouchMove={(e) => {
          const y = e.touches[0]?.clientY
          if (touchStartYRef.current != null && y != null && y > touchStartYRef.current + 4) { stopScroll(); maybePrefetch(true) }
        }}
        onTouchEnd={() => { touchStartYRef.current = null }}
        onKeyDown={(e) => {
          if (!e.altKey && !e.ctrlKey && !e.metaKey && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
            userScrolledPrependRef.current = true
            if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') stopScroll()
          }
        }}
        onScroll={(e) => {
          setSelMenu(null)
          const s = e.currentTarget, nearBottom = s.scrollHeight - s.scrollTop - s.clientHeight <= 70
          if (pendingRestoreRef.current?.scrollKey !== latestRef.current.scrollKey) lastScrollPosRef.current = { scrollKey: latestRef.current.scrollKey, scrollTop: s.scrollTop, nearBottom }
          setCanScroll(s.scrollHeight > s.clientHeight + 24)
          if (latestRef.current.loadingEarlier && pendingAnchorRef.current) pendingAnchorRef.current = captureScrollAnchor()
          if (nearBottom) setUnreadCount(0)
          if (s.scrollTop <= 500) maybePrefetch(false)
        }}
        className="timeline-scroller flex min-w-0 flex-1 flex-col overflow-y-auto px-5 pt-3 pb-6 sm:px-8"
      >
        <div ref={setContentEl} role="log" aria-label={tr('对话记录')} className={cn(
          'timeline mx-auto flex w-full min-w-0 max-w-[var(--content-max-chat)] flex-col gap-7 pb-4',
          !hasItems && initialLoaded && 'my-auto flex-1 justify-center',
        )}>
          {hasItems && (
            <div className="timeline-top-slot flex flex-col">
              <div ref={topSentinelRef} aria-hidden="true" data-testid="timeline-top-sentinel" className="pointer-events-none h-px w-full shrink-0" />
              {loadingEarlier ? (
                <div role="status" aria-live="polite" data-testid="timeline-loading-earlier"
                  className="-mb-3 flex min-h-[28px] items-center justify-center gap-2 text-caption text-content-secondary transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:opacity-0 starting:-translate-y-1 motion-reduce:starting:translate-y-0">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-accent" aria-hidden="true" />
                  <span>{trLabel('Loading earlier messages…', '正在加载更早对话…')}</span>
                </div>
              ) : loadEarlierError ? (
                <div role="alert" data-testid="timeline-load-error" className="-mb-3 flex min-h-[28px] items-center justify-center">
                  <div className="inline-flex flex-wrap items-center gap-2 rounded-pill border border-status-warning-stroke bg-status-warning-bg px-3 py-1 text-caption text-status-warning-fg transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:opacity-0 starting:-translate-y-1 motion-reduce:starting:translate-y-0">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{trLabel('Failed to load earlier messages', '加载更早对话失败')}</span>
                    <Button size="sm" variant="ghost" onClick={() => triggerLoadEarlier(true)}
                      className="min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] rounded-pill px-2 py-0.5 text-caption font-medium text-status-warning-fg hover:bg-hover">
                      <RefreshCw className="h-3 w-3" aria-hidden="true" /><span>{tr('重试')}</span>
                    </Button>
                  </div>
                </div>
              ) : !hasMore && initialLoaded ? (
                <div role="separator" data-testid="timeline-start-divider"
                  className="-mb-3 flex min-h-[28px] items-center gap-3 text-caption text-content-tertiary transition-opacity duration-[var(--duration-normal)] ease-enter starting:opacity-0">
                  <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                  <span className="shrink-0">{trLabel('Start of conversation', '对话起点')}</span>
                  <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
                </div>
              ) : <div aria-hidden="true" className="-mb-3 min-h-[28px] shrink-0" />}
            </div>
          )}

          {!hasItems && initialLoaded && (
            <ChatEmptyState
              project={project} projectName={projectName} envLabel={envLabel} skillTrigger={skillTrigger}
              onOpenLocation={onOpenLocation} onInsertTrigger={onInsertTrigger} onOpenSideQuestion={onOpenSideQuestion}
            />
          )}
          {!hasItems && !initialLoaded && showSkeleton && (
            <div role="status" aria-busy="true" aria-label={tr('正在读取…')} data-testid="timeline-loading-skeleton"
              className="mx-auto flex w-full max-w-[var(--content-max-chat)] flex-col gap-5 py-6">
              <div className="ml-auto flex w-[48%] flex-col items-end gap-2"><Skeleton className="h-9 w-full rounded-2xl" /></div>
              <div className="flex w-[76%] flex-col gap-2">
                <Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-2/3" />
              </div>
              <div className="ml-auto flex w-[36%] flex-col items-end gap-2"><Skeleton className="h-9 w-full rounded-2xl" /></div>
            </div>
          )}

          {items.map((item, itemIdx) => {
            const nearSplice = spliceGuardIdx >= 0 && itemIdx >= spliceGuardIdx - 10 && itemIdx <= spliceGuardIdx + 4
            const keepWarm = itemIdx >= recentTailStartIdx || nearSplice || item.kind === 'request' || (item.kind === 'turn' && item.busy)
            if (keepWarm) warmKeysRef.current.add(item.key)
            const deferCls = !keepWarm && !warmKeysRef.current.has(item.key) ? 'timeline-item-auto' : undefined

            if (item.kind === 'divider') {
              return (
                <div key={item.key} data-timeline-key={item.key} role="separator" data-testid="compaction-divider"
                  className={cn('my-1 flex items-center gap-3 text-caption text-content-tertiary', deferCls)}>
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
              return <CalloutBanner key={item.key} timelineKey={item.key} className={deferCls}
                callout={{ tone: item.tone, title: item.title, detail: item.detail }} />
            }
            if (item.kind === 'note') {
              const toneCls = item.tone === 'danger' ? 'text-status-danger-fg'
                : item.tone === 'warning' ? 'text-status-warning-fg' : 'text-content-tertiary'
              return <div key={item.key} data-timeline-key={item.key} className={cn('text-caption', toneCls, deferCls)}>{item.text}</div>
            }
            if (item.kind === 'request') return <div key={item.key} data-timeline-key={item.key}><QuestionCard entry={item.entry} /></div>
            if (item.kind === 'user') {
              return (
                <UserMessageItem key={item.key} item={item} deferCls={deferCls} clock={clock} onQuote={onQuote}
                  onSideQuestion={onSideQuestion} onOpenLightbox={(files, index) => setLightbox({ files, index })}
                  onRetryFailed={onRetryFailed} onResendUnconfirmed={onRetryFailed ? setResendTarget : undefined} />
              )
            }

            if (!item.busy && !item.text.trim() && item.steps.length === 0 && !item.callout && !item.badge) return null
            const showActivity = item.steps.length > 0 || (item.busy && !item.text.trim())
            const isLatestAssistant = item.key === latestCompletedTurnKey
            const assistantQuote: SideQuestionQuote | null = item.text.trim() ? { text: item.text, role: 'assistant', entryId: item.key } : null
            const turnFiles = onOpenFile ? extractTurnFiles(item.steps, item.text) : []

            return (
              <article key={item.key} data-timeline-key={item.key} className={cn('turn group flex min-w-0 flex-col gap-2', deferCls)}>
                {showActivity && <TurnActivity turn={item} onOpenFile={onOpenFile} />}
                {item.text && (
                  <div data-msg-role="assistant" data-msg-id={item.key} className="min-w-0 max-w-full">
                    <MarkdownContent text={item.text} onFileLink={onOpenFile} />
                  </div>
                )}
                {turnFiles.length > 0 && onOpenFile && <TurnFilesStrip files={turnFiles} onOpenFile={onOpenFile} />}
                {item.callout && <CalloutBanner callout={item.callout} interrupted={item.callout.title === tr('本回合已中断')} />}
                {!item.busy && (
                  <div className={cn('flex min-h-[28px] items-center gap-1 text-caption text-content-tertiary', isLatestAssistant ? 'opacity-100' : REVEAL_CLS)}>
                    <time className="mr-1 tabular">{clock.format(item.endTime)}</time>
                    {assistantQuote && (
                      <><CopyBtn text={item.text} /><QuoteActions quote={assistantQuote} onQuote={onQuote} onSideQuestion={onSideQuestion} /></>
                    )}
                  </div>
                )}
              </article>
            )
          })}
        </div>
      </div>

      {selMenu && (
        <div role="toolbar" aria-label={tr('引用')} data-testid="selection-toolbar"
          style={{ left: `${selMenu.x}px`, top: `${selMenu.y}px` }} onMouseDown={(e) => e.preventDefault()}
          className="absolute z-[var(--z-popover)] flex -translate-x-1/2 items-center gap-0.5 rounded-pill border border-border bg-panel p-1 shadow-popover transition-[opacity,scale] duration-[var(--duration-fast)] ease-enter starting:scale-95 starting:opacity-0 motion-reduce:starting:scale-100">
          <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickSelection('quote')}>
            <Quote className="h-3.5 w-3.5" aria-hidden="true" /><span>{tr('引用')}</span>
          </Button>
          {onSideQuestion && (
            <Button size="sm" variant="ghost" className="rounded-pill px-2.5" onClick={() => pickSelection('sideq')}>
              <MessageCircleQuestion className="h-3.5 w-3.5 text-accent" aria-hidden="true" /><span>{tr('追问')}</span>
            </Button>
          )}
        </div>
      )}

      <button type="button" data-testid="scroll-to-latest" data-visible={showDown ? 'true' : undefined}
        aria-hidden={!showDown} tabIndex={showDown ? 0 : -1} title={tr('跳到最新消息')} onClick={scrollToLatest}
        aria-label={unreadCount > 0 ? `${tr('跳到最新消息')} (${unreadBadgeText})` : tr('跳到最新消息')}
        className={cn(
          'absolute left-1/2 bottom-3 z-[var(--z-sticky)] inline-flex min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] -translate-x-1/2 items-center gap-1.5 rounded-pill border bg-panel px-3 py-1 text-caption font-medium text-content shadow-popover hover:bg-hover transition-[opacity,translate,background-color,border-color] cursor-pointer',
          unreadCount > 0 ? 'border-accent-stroke' : 'border-border',
          showDown ? 'opacity-100 translate-y-0 duration-[var(--duration-normal)] ease-enter'
            : 'pointer-events-none opacity-0 translate-y-2 motion-reduce:translate-y-0 duration-[var(--duration-fast)] ease-exit',
        )}>
        <ArrowDown className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        <span>{tr('回到最新')}</span>
        {unreadCount > 0 && (
          <><span aria-hidden="true" className="text-content-tertiary">·</span><span data-testid="timeline-unread-badge" className="font-medium text-accent tabular">{unreadBadgeText}</span></>
        )}
      </button>

      <AttachmentLightbox files={lightbox?.files ?? []} initialIndex={lightbox?.index ?? 0} open={Boolean(lightbox)} onOpenChange={(v) => { if (!v) setLightbox(null) }} />
      <AlertDialog
        open={Boolean(resendTarget)} onOpenChange={(v) => { if (!v) setResendTarget(null) }}
        title={trLabel('Resend unconfirmed message', '重新发送未确认消息')}
        description={trLabel('Delivery was not confirmed — resending may execute it twice — confirm resend?', '该消息尚未确认送达，直接重发可能重复执行。确认重新发送吗？')}
        confirmLabel={trLabel('Confirm resend', '确认重新发送')}
        onConfirm={() => { const t = resendTarget; setResendTarget(null); if (t) onRetryFailed?.(t) }}
      />
    </div>
  )
}
