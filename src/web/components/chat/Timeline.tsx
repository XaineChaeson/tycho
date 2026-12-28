import { ArrowDown, Check, ChevronRight, Clock3, Copy, FileText, Quote, Terminal } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Entry, FileRef } from '../../../contracts/api.ts'
import { useLocale } from '../../lib/i18n-react.ts'
import { Button, Lozenge, type StatusTone, cn } from '../ui/primitives.tsx'
import { toast } from '../ui/Toast.tsx'
import { AttachmentLightbox } from './AttachmentLightbox.tsx'
import { MarkdownContent } from './MarkdownContent.tsx'
import { QuestionCard } from './QuestionCard.tsx'

type EntryDetail = { files?: FileRef[]; legacy?: boolean; completed?: boolean; unconfirmed?: boolean; durationMs?: number; toolCallId?: string; tool_call_id?: string }
type TurnItem = { kind: 'turn'; key: string; time: number; endTime: number; busy: boolean; title: string; text: string; steps: Array<{ key: string; text: string; detail?: unknown }>; defaultOpen: boolean; badge?: { tone: StatusTone; text: string } }
type TimelineItem =
  | { kind: 'user'; key: string; entry: Entry; receipt?: { state: string; text?: string }; files: FileRef[] }
  | TurnItem | { kind: 'request'; key: string; entry: Entry; resolvedText?: string } | { kind: 'note'; key: string; text: string; tone: 'muted' | 'warning' | 'danger' }

const elapsed = (a: number, b: number) => { const s = Math.max(0, Math.round((b - a) / 1000)); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s` }

export function reduceTimeline(entries: Entry[], openRequestIds: Set<string> | null, tr: ReturnType<typeof useLocale>['tr']) {
  const items: TimelineItem[] = [], userById = new Map<string, Extract<TimelineItem, { kind: 'user' }>>()
  const turnByKey = new Map<string, { item: TurnItem; segments: string[]; draft: string; stepById: Map<string, number> }>()
  const reqById = new Map<string, { item: Extract<TimelineItem, { kind: 'request' }>; turn?: string }>()
  let curKey = ''
  const ensureTurn = (e: Entry) => {
    const key = e.turn || curKey || e.id || String(e.seq)
    let rec = turnByKey.get(key)
    if (!rec) {
      const item: TurnItem = { kind: 'turn', key: `t-${key}`, time: e.time, endTime: e.time, busy: false, title: tr('正在处理…'), text: '', steps: [], defaultOpen: true }
      rec = { item, segments: [], draft: '', stepById: new Map() }; turnByKey.set(key, rec); curKey = key; items.push(item)
    }
    return rec
  }
  const setReceipt = (e: Entry) => {
    const u = e.id ? userById.get(e.id) : undefined; if (!u) return
    const d = e.detail as EntryDetail | undefined
    const raw = d?.unconfirmed ? 'unconfirmed' : (e.type === 'status' || e.type === 'user' ? e.state : e.type)
    u.receipt = { state: raw === 'processing' || raw === 'unverified' ? 'unconfirmed' : (raw || ''), text: e.type !== 'user' ? e.text : undefined }
  }
  for (const e of entries) {
    const d = e.detail as EntryDetail | undefined
    if (e.type === 'controls' || e.type === 'thread') continue
    if (e.type === 'user') {
      const u: Extract<TimelineItem, { kind: 'user' }> = { kind: 'user', key: `u-${e.seq}`, entry: e, files: d?.files || [] }
      if (e.id) userById.set(e.id, u)
      if (d?.unconfirmed || ['pending', 'queued', 'unconfirmed', 'failed', 'error', 'processing', 'unverified'].includes(e.state ?? '')) setReceipt(e)
      items.push(u); continue
    }
    if (['ack', 'status', 'start', 'end', 'error'].includes(e.type)) setReceipt(e)
    if (e.type === 'ack' || e.type === 'status') {
      if (e.type === 'status' && (e.state === 'unconfirmed' || d?.unconfirmed)) {
        const r = turnByKey.get(e.turn || e.id || '')
        if (r) { r.item.busy = false; r.item.title = tr('尚未确认送达'); r.item.badge = { tone: 'warning', text: tr('尚未确认送达') }; if (curKey === (e.turn || e.id)) curKey = '' }
        const msg = e.text || (!e.id || !userById.has(e.id) ? tr('尚未确认送达，可继续发送') : '')
        if (msg) items.push({ kind: 'note', key: `n-${e.seq}`, text: msg, tone: 'warning' })
      } else if (e.text && (e.type === 'status' || !e.id || !userById.has(e.id))) items.push({ kind: 'note', key: `n-${e.seq}`, text: e.text, tone: e.state === 'failed' ? 'danger' : 'muted' })
      continue
    }
    if (e.type === 'resolved' && e.request) { const r = reqById.get(e.request); if (r) { r.item.resolvedText = e.text || tr('原生请求已处理'); reqById.delete(e.request) } continue }
    if (e.type === 'request' && e.request) { const item: Extract<TimelineItem, { kind: 'request' }> = { kind: 'request', key: `rq-${e.seq}`, entry: e }; reqById.set(e.request, { item, turn: e.turn }); items.push(item); continue }
    if (e.type === 'error') {
      const r = turnByKey.get(e.turn || curKey || '')
      if (r?.item.busy) { r.item.busy = false; r.item.title = tr('执行未完成'); r.item.badge = { tone: 'danger', text: tr('执行失败') }; if (curKey === (e.turn || curKey)) curKey = '' }
      items.push({ kind: 'note', key: `err-${e.seq}`, text: e.text || tr('原生会话返回错误'), tone: 'danger' }); continue
    }
    const rec = ensureTurn(e)
    if (e.type === 'start') { rec.item.busy = true; if (e.text) rec.item.title = e.text }
    else if (e.type === 'progress') {
      const stepText = e.text || tr('原生工具活动'), cid = (typeof d?.toolCallId === 'string' && d.toolCallId) || (typeof d?.tool_call_id === 'string' && d.tool_call_id) || ''
      const idx = cid ? rec.stepById.get(cid) : undefined
      const prevStep = rec.item.steps.at(-1)
      if (idx != null) rec.item.steps[idx] = { key: rec.item.steps[idx]!.key, text: stepText, detail: e.detail }
      else if (cid || !prevStep || prevStep.text !== stepText || e.detail != null || prevStep.detail != null) { if (cid) rec.stepById.set(cid, rec.item.steps.length); rec.item.steps.push({ key: `s-${e.seq}`, text: stepText, detail: e.detail }) }
      if (d?.unconfirmed || e.state === 'unconfirmed') { rec.item.busy = false; rec.item.title = tr('尚未确认送达'); rec.item.badge = { tone: 'warning', text: tr('尚未确认送达') } }
      else if (d?.legacy && d.completed && !rec.item.busy) rec.item.title = tr('已完成')
    } else if (e.type === 'delta' || e.type === 'answer') {
      if (e.type === 'delta') { rec.draft += e.text || ''; rec.item.text = [...rec.segments, rec.draft].filter(Boolean).join('\n\n') }
      else { const inc = e.text || '', prev = rec.segments.join('\n\n'); if (inc) { if (prev && (inc === prev || inc.startsWith(`${prev}\n`))) rec.segments = [inc]; else rec.segments.push(inc) } rec.draft = ''; rec.item.text = rec.segments.join('\n\n') }
      rec.item.endTime = e.time
      if (e.type === 'answer' && (d?.completed || (d?.legacy && !rec.item.busy))) { rec.item.busy = false; rec.item.title = tr('已完成'); rec.item.defaultOpen = !rec.item.text.trim() }
    } else if (e.type === 'end') {
      rec.item.busy = false; rec.item.endTime = e.time
      if (e.text && !rec.item.text) { rec.segments = [e.text]; rec.draft = ''; rec.item.text = e.text }
      const unconf = Boolean(d?.unconfirmed || e.state === 'unconfirmed')
      if (unconf) { rec.item.title = tr('尚未确认送达'); rec.item.defaultOpen = true; rec.item.badge = { tone: 'warning', text: tr('尚未确认送达') } }
      else {
        rec.item.defaultOpen = !(rec.item.text.trim() && e.state === 'completed')
        const ms = d?.durationMs
        rec.item.title = ['failed', 'interrupted', 'cancelled'].includes(e.state || '') ? tr('执行未完成') : tr('用时 ') + elapsed(rec.item.time, ms != null && Number.isFinite(ms) ? rec.item.time + ms : e.time)
        if (e.state === 'failed') rec.item.badge = { tone: 'danger', text: tr('执行失败') }
        else if (e.state === 'cancelled' || e.state === 'interrupted') rec.item.badge = { tone: 'warning', text: tr('已中断') }
      }
      for (const [id, r] of reqById) if (!r.turn || r.turn === e.turn) { r.item.resolvedText = tr('原生请求已结束'); reqById.delete(id) }
      if (curKey === (e.turn || curKey)) curKey = ''
    }
  }
  if (openRequestIds) for (const [id, r] of reqById) if (!openRequestIds.has(id)) r.item.resolvedText = tr('原生请求已处理')
  return { items, activeBusy: [...turnByKey.values()].some((r) => r.item.busy) }
}

function CopyBtn({ text }: { text: string }) {
  const { tr } = useLocale(), [ok, setOk] = useState(false)
  return <Button variant="ghost" size="sm" aria-label={tr('复制')} title={tr('复制')} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-1.5" onClick={async () => { try { await navigator.clipboard.writeText(text); setOk(true); window.setTimeout(() => setOk(false), 1500) } catch { toast(tr('未能复制，请选中文字后复制。')) } }}>{ok ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}</Button>
}

export function Timeline({ scrollKey, projectName, entries, openRequestIds, hasMore, loadingEarlier, onLoadEarlier, onQuote, onBusyChange }: {
  scrollKey: string; projectName: string; entries: Entry[]; openRequestIds: Set<string> | null
  hasMore: boolean; loadingEarlier: boolean; onLoadEarlier: () => void; onQuote: (text: string) => void; onBusyChange: (busy: boolean) => void
}) {
  const { tr, lang } = useLocale(), scrollerRef = useRef<HTMLDivElement>(null), logRef = useRef<HTMLDivElement>(null)
  const attachedRef = useRef(true), userRef = useRef(false), lastTopRef = useRef(0), prependRef = useRef<number | null>(null)
  const [showDown, setShowDown] = useState(false), [lightbox, setLightbox] = useState<{ files: FileRef[]; index: number } | null>(null)
  const clock = useMemo(() => new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }), [lang])
  const { items, activeBusy } = useMemo(() => reduceTimeline(entries, openRequestIds, tr), [entries, openRequestIds, tr])

  useEffect(() => { onBusyChange(activeBusy) }, [activeBusy, onBusyChange])
  useLayoutEffect(() => {
    const s = scrollerRef.current; if (!s) return
    if (prependRef.current !== null) { s.scrollTop = Math.max(0, s.scrollHeight - prependRef.current); lastTopRef.current = s.scrollTop; prependRef.current = null; return }
    if (attachedRef.current) { s.scrollTop = s.scrollHeight; lastTopRef.current = s.scrollTop }
  }, [items.length, entries[entries.length - 1]?.seq])
  useEffect(() => {
    const s = scrollerRef.current, log = logRef.current; if (!s || !log || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => { if (attachedRef.current && prependRef.current === null) { s.scrollTop = s.scrollHeight; lastTopRef.current = s.scrollTop } })
    ro.observe(log); return () => ro.disconnect()
  }, [])
  useEffect(() => {
    const s = scrollerRef.current; if (!s) return
    const saved = Number(sessionStorage.getItem(scrollKey))
    if (saved > 0) { attachedRef.current = false; s.scrollTop = saved - 1; lastTopRef.current = s.scrollTop; setShowDown(s.scrollHeight - s.scrollTop - s.clientHeight >= 24) }
    else { attachedRef.current = true; s.scrollTop = s.scrollHeight }
    return () => { sessionStorage.setItem(scrollKey, String(attachedRef.current ? 0 : s.scrollTop + 1)) }
  }, [scrollKey])

  const markUser = () => { userRef.current = true; window.setTimeout(() => { userRef.current = false }, 220) }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollerRef} tabIndex={0} onWheel={(e) => { markUser(); if (e.deltaY < 0) { attachedRef.current = false; setShowDown(true) } }} onPointerDown={markUser} onTouchStart={markUser}
        onScroll={(e) => { const s = e.currentTarget, d = s.scrollHeight - s.scrollTop - s.clientHeight; if (userRef.current && s.scrollTop < lastTopRef.current - 2) attachedRef.current = false; else if (d < 24) attachedRef.current = true; lastTopRef.current = s.scrollTop; setShowDown(!attachedRef.current && s.scrollHeight > s.clientHeight + 24) }}
        className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div ref={logRef} role="log" aria-label={tr('对话记录')} className="timeline mx-auto flex w-full max-w-[var(--content-max-chat)] flex-col gap-4">
          {hasMore && <div className="flex justify-center"><Button size="sm" disabled={loadingEarlier} onClick={() => { const s = scrollerRef.current; if (s) prependRef.current = s.scrollHeight - s.scrollTop; attachedRef.current = false; onLoadEarlier() }}>{loadingEarlier ? tr('正在加载更早消息…') : tr('加载更早消息')}</Button></div>}
          {items.length === 0 && <div className="py-20 text-center"><h1 className="m-0 text-page font-semibold text-content">{tr('开始与「{0}」对话', projectName)}</h1></div>}
          {items.map((item) => {
            if (item.kind === 'note') return <div key={item.key} className={cn('text-caption', item.tone === 'danger' ? 'text-status-danger-fg' : item.tone === 'warning' ? 'text-status-warning-fg' : 'text-content-secondary')}>{item.text}</div>
            if (item.kind === 'request') return item.resolvedText ? <p key={item.key} className="m-0 text-caption text-content-secondary">{item.resolvedText}</p> : <QuestionCard key={item.key} entry={item.entry} />
            if (item.kind === 'user') {
              const r = item.receipt
              return (
                <article key={item.key} className="ml-auto flex max-w-[min(82%,640px)] flex-col items-end gap-1">
                  {item.files.length > 0 && <div className="flex flex-wrap justify-end gap-1.5">{item.files.map((f, idx) => <Button key={f.path} size="sm" className="attachment max-w-[240px]" onClick={() => setLightbox({ files: item.files, index: idx })}><FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{f.name}</span></Button>)}</div>}
                  {item.entry.text && <div className="whitespace-pre-wrap break-words rounded-[12px_12px_4px_12px] bg-subtle px-3.5 py-2.5 text-prose leading-[var(--leading-read)] text-content">{item.entry.text}</div>}
                  <div className="flex items-center gap-1.5 text-caption text-content-secondary">
                    {r?.state && <span title={r.text} className={cn('inline-flex items-center gap-1', r.state === 'failed' || r.state === 'error' ? 'text-status-danger-fg' : r.state === 'unconfirmed' ? 'text-status-warning-fg' : '')}>{(r.state === 'pending' || r.state === 'queued') && <Clock3 className="h-3 w-3" aria-hidden="true" />}{r.state === 'unconfirmed' ? tr('尚未确认送达，可继续发送') : r.state === 'failed' || r.state === 'error' ? tr('未能送达') : r.state === 'queued' ? tr('已排队') : r.state === 'pending' ? tr('等待投递') : r.state === 'ack' ? (r.text || tr('原生会话已接收')) : ''}</span>}
                    <time className="tabular">{clock.format(item.entry.time)}</time>
                    {item.entry.text?.trim() && (<><Button variant="ghost" size="sm" aria-label={tr('引用')} title={tr('引用')} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-1.5" onClick={() => onQuote(`> ${(item.entry.text || '').replaceAll('\n', '\n> ')}\n\n`)}><Quote className="h-3.5 w-3.5" aria-hidden="true" /></Button><CopyBtn text={item.entry.text} /></>)}
                  </div>
                </article>
              )
            }
            return (
              <article key={item.key} className="turn flex flex-col gap-1.5">
                {item.steps.length > 0 && (
                  <details open={item.defaultOpen} className="rounded-card border border-border-subtle bg-rail px-3 py-2 text-caption">
                    <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-content-secondary select-none"><Terminal className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{item.title}</span><ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0" aria-hidden="true" /></summary>
                    <div className="process mt-2 flex flex-col gap-1.5 border-t border-border-subtle pt-2">
                      {item.steps.map((s) => (
                        <div key={s.key} className="step text-caption text-content">
                          <div>{s.text}</div>
                          {s.detail != null && <details className="mt-1"><summary className="cursor-pointer text-content-tertiary hover:text-content">{tr('查看详情')}</summary><pre className="mt-1 max-h-40 overflow-auto rounded-control border border-border-subtle bg-card p-2 font-code text-caption">{JSON.stringify(s.detail, null, 2)}</pre></details>}
                        </div>
                      ))}
                    </div>
                  </details>
                )}
                {item.text && <MarkdownContent text={item.text} />}
                {!item.busy && <div className="flex items-center gap-1.5 text-caption text-content-secondary"><time className="tabular">{clock.format(item.endTime)}</time>{item.text && (<><CopyBtn text={item.text} /><Button variant="ghost" size="sm" aria-label={tr('引用')} title={tr('引用')} className="[@media(pointer:fine)]:h-7 [@media(pointer:fine)]:min-h-[28px] px-1.5" onClick={() => onQuote(`> ${item.text.replaceAll('\n', '\n> ')}\n\n`)}><Quote className="h-3.5 w-3.5" aria-hidden="true" /></Button></>)}{item.badge && <Lozenge tone={item.badge.tone}>{item.badge.text}</Lozenge>}</div>}
              </article>
            )
          })}
        </div>
      </div>
      {showDown && <Button size="icon" aria-label={tr('跳到最新消息')} title={tr('跳到最新消息')} className="absolute right-6 bottom-3 z-[var(--z-sticky)] rounded-pill shadow-popover" onClick={() => { const s = scrollerRef.current; if (!s) return; attachedRef.current = true; setShowDown(false); s.scrollTop = s.scrollHeight; lastTopRef.current = s.scrollTop }}><ArrowDown className="h-4 w-4" aria-hidden="true" /></Button>}
      <AttachmentLightbox files={lightbox?.files ?? []} initialIndex={lightbox?.index ?? 0} open={Boolean(lightbox)} onOpenChange={(v) => { if (!v) setLightbox(null) }} />
    </div>
  )
}
