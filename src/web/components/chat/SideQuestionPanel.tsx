import {
  ArrowUp, Check, Copy, Loader2, MessageCircleQuestion, Quote, RefreshCw, Trash2, X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  SideQuestionMode, SideQuestionQuote, SideQuestionRequest, SideQuestionResult, SideQuestionTurn,
} from '../../../contracts/api.ts'
import { api, isImeEvent, randomId } from '../../lib/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { Button, Lozenge, cn } from '../ui/index.ts'
import { MarkdownContent } from './MarkdownContent.tsx'

export function formatBlockquote(text: string): string {
  return text.trim().split(/\r?\n/).map((line) => (line ? `> ${line}` : '>')).join('\n')
}

/**
 * Attaches a quoted excerpt as a Markdown blockquote while strictly preserving any leading
 * `/command` at byte 0 so native slash-command parsers never break.
 */
export function composeMessageWithQuote(rawText: string, quote: SideQuestionQuote | null): string {
  if (!quote || !quote.text.trim()) return rawText
  const bq = formatBlockquote(quote.text)
  const trimmedStart = rawText.trimStart()
  if (!trimmedStart) return bq
  if (trimmedStart.startsWith('/')) {
    const match = /^(\/[^\s]+)(?:([ \t]+)([\s\S]*))?$/.exec(trimmedStart)
    if (match) {
      const cmd = match[1]!
      const rest = (match[3] ?? '').trim()
      return rest ? `${cmd} ${rest}\n\n${bq}` : `${cmd}\n\n${bq}`
    }
  }
  return `${bq}\n\n${rawText}`
}

export function QuoteBanner({
  quote,
  onClear,
  disabled,
  compact,
}: {
  quote: SideQuestionQuote
  onClear: () => void
  disabled?: boolean
  compact?: boolean
}) {
  const { tr } = useLocale()
  const roleText = quote.role === 'user' ? tr('用户') : quote.role === 'assistant' ? tr('助手') : tr('引用回复')
  return (
    <div
      data-testid="quote-banner"
      className={cn(
        'flex items-start justify-between gap-2 rounded-control border border-accent-stroke bg-accent-soft/45',
        compact ? 'px-2.5 py-1.5 text-caption' : 'mx-1 px-2.5 py-1.5 text-caption',
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="text-micro font-medium text-content-secondary">{roleText}</div>
          <div className="line-clamp-2 whitespace-pre-wrap break-words text-caption text-content">
            {quote.text.trim()}
          </div>
        </div>
      </div>
      <button
        type="button"
        disabled={disabled}
        aria-label={tr('移除引用')}
        title={tr('移除引用')}
        onClick={onClear}
        className="inline-flex h-5 w-5 [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] shrink-0 items-center justify-center rounded-chip text-content-secondary hover:bg-hover hover:text-content cursor-pointer disabled:opacity-45"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

export type SideQuestionMeta = {
  mode?: SideQuestionMode
  driver?: string
  model?: string
  durationMs?: number
}

export type UseSideQuestionOptions = {
  projectId: string
  topicId?: string
  nodeId?: string
  driverId?: string
  cwd?: string
  model?: string
  effort?: string
  resetKey: string
}

export function useSideQuestion(opts: UseSideQuestionOptions) {
  const [open, setOpen] = useState(false)
  const [quote, setQuote] = useState<SideQuestionQuote | null>(null)
  const [turns, setTurns] = useState<SideQuestionTurn[]>([])
  const [meta, setMeta] = useState<SideQuestionMeta | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryPayload, setRetryPayload] = useState<{ question: string; quote: SideQuestionQuote | null } | null>(null)

  const optsRef = useRef(opts)
  optsRef.current = opts
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const quoteRef = useRef(quote)
  quoteRef.current = quote
  const activeReqRef = useRef<{ ac: AbortController; cancelId: string } | null>(null)

  const sendCancel = useCallback((cancelId: string) => {
    const o = optsRef.current
    void api('/api/side-question/cancel', {
      cancelId,
      ...(o.nodeId ? { node: o.nodeId } : {}),
      projectId: o.projectId,
      ...(o.topicId ? { topicId: o.topicId } : {}),
    }).catch(() => {})
  }, [])

  const cancel = useCallback(() => {
    const cur = activeReqRef.current
    if (!cur) return
    activeReqRef.current = null
    cur.ac.abort()
    sendCancel(cur.cancelId)
    setBusy(false)
  }, [sendCancel])

  useEffect(() => {
    cancel()
    setOpen(false)
    setQuote(null)
    setTurns([])
    setMeta(null)
    setDraft('')
    setError(null)
    setRetryPayload(null)
  }, [opts.resetKey, cancel])

  useEffect(() => () => {
    const cur = activeReqRef.current
    if (cur) {
      activeReqRef.current = null
      cur.ac.abort()
      sendCancel(cur.cancelId)
    }
  }, [sendCancel])

  const ask = useCallback(async (rawQuestion: string, overrideQuote?: SideQuestionQuote | null, isRetry = false) => {
    const question = rawQuestion.trim()
    if (!question) return
    if (activeReqRef.current) cancel()

    const activeQuote = overrideQuote !== undefined ? overrideQuote : quoteRef.current
    const priorHistory = isRetry && turnsRef.current.at(-1)?.role === 'user'
      ? turnsRef.current.slice(0, -1)
      : turnsRef.current
    const nextTurns = isRetry && turnsRef.current.at(-1)?.role === 'user'
      ? turnsRef.current
      : [...turnsRef.current, { role: 'user' as const, text: question }]

    setTurns(nextTurns)
    setDraft('')
    setError(null)
    setRetryPayload({ question, quote: activeQuote })
    setBusy(true)

    const ac = new AbortController()
    const cancelId = randomId()
    activeReqRef.current = { ac, cancelId }

    const o = optsRef.current
    const body: SideQuestionRequest = {
      projectId: o.projectId,
      ...(o.topicId ? { topicId: o.topicId } : {}),
      ...(activeQuote ? { quote: activeQuote } : {}),
      question,
      ...(priorHistory.length ? { history: priorHistory.slice(-12) } : {}),
      ...(o.driverId ? { driver: o.driverId } : {}),
      ...(o.nodeId ? { node: o.nodeId } : {}),
      ...(o.cwd ? { cwd: o.cwd } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      cancelId,
      requestId: cancelId,
    }

    try {
      const res = await api<SideQuestionResult>('/api/side-question', body, { signal: ac.signal })
      if (activeReqRef.current?.cancelId !== cancelId) return
      activeReqRef.current = null
      setTurns((prev) => [...prev, { role: 'assistant', text: res.answer }])
      setMeta({ mode: res.mode, driver: res.driver, model: res.model, durationMs: res.durationMs })
      setRetryPayload(null)
    } catch (err) {
      if (ac.signal.aborted || activeReqRef.current?.cancelId !== cancelId) return
      activeReqRef.current = null
      setError((err as Error).message)
    } finally {
      if (activeReqRef.current?.cancelId === cancelId) activeReqRef.current = null
      setBusy(false)
    }
  }, [cancel])

  const openWith = useCallback((params?: { quote?: SideQuestionQuote | null; question?: string }) => {
    setOpen(true)
    setError(null)
    if (params?.quote !== undefined) {
      setQuote(params.quote)
      quoteRef.current = params.quote
    }
    if (params?.question?.trim()) {
      void ask(params.question, params.quote !== undefined ? params.quote : quoteRef.current)
    }
  }, [ask])

  const clear = useCallback(() => {
    cancel()
    setQuote(null)
    setTurns([])
    setMeta(null)
    setDraft('')
    setError(null)
    setRetryPayload(null)
  }, [cancel])

  const close = useCallback(() => {
    setOpen(false)
  }, [])

  const toggle = useCallback(() => {
    setOpen((v) => !v)
  }, [])

  const retry = useCallback(() => {
    if (!retryPayload) return
    void ask(retryPayload.question, retryPayload.quote, true)
  }, [ask, retryPayload])

  return {
    open, quote, setQuote, turns, meta, draft, setDraft, busy, error,
    canRetry: Boolean(retryPayload && error),
    openWith, ask, cancel, clear, close, toggle, retry,
  }
}

function CopyAnswerBtn({ text }: { text: string }) {
  const { tr } = useLocale()
  const [ok, setOk] = useState(false)
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={tr('复制')}
      onClick={async () => {
        if (await copyText(text, '')) {
          setOk(true)
          window.setTimeout(() => setOk(false), 1500)
        }
      }}
    >
      {ok ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      <span>{ok ? tr('已复制') : tr('复制')}</span>
    </Button>
  )
}

export function SideQuestionPanel({
  sideQ,
  driverLabel,
  onQuoteBack,
}: {
  sideQ: ReturnType<typeof useSideQuestion>
  driverLabel?: string
  onQuoteBack: (quote: SideQuestionQuote) => void
}) {
  const { tr } = useLocale()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (sideQ.open) requestAnimationFrame(() => inputRef.current?.focus())
  }, [sideQ.open])

  useEffect(() => {
    if (sideQ.open) endRef.current?.scrollIntoView({ block: 'end' })
  }, [sideQ.open, sideQ.turns.length, sideQ.busy])

  if (!sideQ.open) return null

  const modeLabel = sideQ.meta?.mode === 'native-fork'
    ? tr('原生分叉 · 只读')
    : sideQ.meta?.mode === 'ephemeral-excerpt'
      ? tr('临时上下文 · 只读')
      : tr('只读临时追问')
  const modeTone = sideQ.meta?.mode === 'native-fork' ? 'info' : 'neutral'
  const engineCaption = [sideQ.meta?.driver || driverLabel, sideQ.meta?.model].filter(Boolean).join(' · ')

  return (
    <section
      role="region"
      aria-label={tr('侧边追问')}
      data-testid="side-question-panel"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !isImeEvent(e)) {
          e.stopPropagation()
          sideQ.close()
        }
      }}
      className="absolute inset-x-3 bottom-3 z-[var(--z-popover)] flex max-h-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-panel border border-border bg-panel text-content shadow-popover transition-[opacity,translate] duration-[var(--duration-normal)] ease-enter starting:translate-y-2 starting:opacity-0 motion-reduce:starting:translate-y-0 sm:inset-x-auto sm:right-6 sm:w-[min(calc(100%-3rem),440px)] sm:max-h-[min(calc(100%-1.5rem),540px)]"
    >
      <header className="flex items-start justify-between gap-2 border-b border-border-subtle bg-rail px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <MessageCircleQuestion className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <h2 className="m-0 text-ui font-semibold text-content">{tr('侧边追问')}</h2>
            <Lozenge tone={modeTone}>{modeLabel}</Lozenge>
          </div>
          {engineCaption && (
            <div className="mt-0.5 truncate text-micro text-content-tertiary">{engineCaption}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {(sideQ.turns.length > 0 || sideQ.quote) && (
            <Button size="icon" variant="ghost" aria-label={tr('清空')} title={tr('清空')} onClick={sideQ.clear}>
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
          <Button size="icon" variant="ghost" aria-label={tr('关闭')} title={tr('关闭')} onClick={sideQ.close}>
            <X className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </header>

      {sideQ.quote && (
        <div className="border-b border-border-subtle bg-card/70 px-3 py-2">
          <QuoteBanner quote={sideQ.quote} compact disabled={sideQ.busy} onClear={() => sideQ.setQuote(null)} />
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 py-3">
        <div className="flex min-w-0 max-w-full flex-col gap-3">
          {sideQ.turns.length === 0 && !sideQ.busy && (
            <p className="m-0 text-caption text-content-secondary">
              {tr('仅在当前会话内存中保留，不会写入主对话历史。')}
            </p>
          )}
          {sideQ.turns.map((turn, idx) => (
            turn.role === 'user' ? (
              <div
                key={`sq-u-${idx}`}
                className="ml-auto max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-subtle px-3 py-2 text-ui text-content"
              >
                {turn.text}
              </div>
            ) : (
              <div key={`sq-a-${idx}`} className="flex min-w-0 max-w-full flex-col gap-1.5">
                <div className="min-w-0 max-w-full">
                  <MarkdownContent text={turn.text} />
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <CopyAnswerBtn text={turn.text} />
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onQuoteBack({ text: turn.text, role: 'assistant' })}
                  >
                    <Quote className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr('引用回主对话')}</span>
                  </Button>
                </div>
              </div>
            )
          ))}

          {sideQ.busy && (
            <div role="status" className="flex items-center justify-between gap-2 rounded-control border border-border-subtle bg-rail px-3 py-2 text-caption text-content-secondary">
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none text-accent" aria-hidden="true" />
                <span>{tr('正在只读思考…')}</span>
              </span>
              <Button size="sm" variant="ghost" onClick={sideQ.cancel}>{tr('取消')}</Button>
            </div>
          )}

          {sideQ.error && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-status-danger-stroke bg-status-danger-bg px-3 py-2 text-caption text-status-danger-fg">
              <span className="min-w-0 flex-1 break-words">{sideQ.error}</span>
              {sideQ.canRetry && (
                <Button size="sm" onClick={sideQ.retry}>
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{tr('重试')}</span>
                </Button>
              )}
            </div>
          )}
          <div ref={endRef} />
        </div>
      </div>

      <div className="flex items-end gap-1.5 border-t border-border-subtle bg-card p-2.5">
        <textarea
          ref={inputRef}
          rows={1}
          maxLength={16_000}
          value={sideQ.draft}
          disabled={sideQ.busy}
          aria-label={tr('侧边追问')}
          placeholder={tr('针对当前上下文或引用快速追问，不写入主对话…')}
          onChange={(e) => sideQ.setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeEvent(e)) return
            if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
              e.preventDefault()
              if (sideQ.draft.trim() && !sideQ.busy) void sideQ.ask(sideQ.draft)
            }
          }}
          className="max-h-24 min-h-[var(--control-md)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] flex-1 resize-none rounded-control border border-border-strong bg-input px-2.5 py-1.5 text-ui text-content outline-none focus-visible:border-accent focus-visible:shadow-ring"
        />
        <Button
          size="icon"
          variant="primary"
          aria-label={tr('发送追问')}
          title={tr('发送追问')}
          disabled={sideQ.busy || !sideQ.draft.trim()}
          onClick={() => void sideQ.ask(sideQ.draft)}
          className="rounded-pill"
        >
          <ArrowUp className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </section>
  )
}
