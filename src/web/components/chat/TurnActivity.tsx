import { Collapsible as BaseCollapsible } from '@base-ui/react'
import {
  AlertCircle, AlertTriangle, Ban, Bot, Check, ChevronRight, Copy, Eye, FilePenLine, FilePlus2, FileText,
  ListChecks, Loader2, Minimize2, Search, ShieldCheck, Sparkles, Terminal, Wrench,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { Lozenge, Tooltip, cn } from '../ui/primitives.tsx'
import { parseFileHref, type TurnFileRef } from './remote-file-helpers.ts'
import {
  formatElapsed,
  type NormalizedStep,
  type StepKind,
  type TrFn,
  type TurnCallout,
  type TurnItem,
} from './timeline-model.ts'

const STEP_ICON: Record<StepKind, typeof Wrench> = {
  read: FileText,
  write: FilePenLine,
  shell: Terminal,
  search: Search,
  mcp: Wrench,
  agent: Bot,
  plan: ListChecks,
  think: Sparkles,
  permission: ShieldCheck,
  compact: Minimize2,
  tool: Wrench,
}

type DetailSection = { label: string; text: string }

function formatDetailPayload(val: unknown): string {
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

function buildDetailSections(step: NormalizedStep, tr: TrFn): DetailSection[] {
  const sections: DetailSection[] = []
  if (step.kind === 'shell') {
    const rec = step.detail && typeof step.detail === 'object' && !Array.isArray(step.detail)
      ? (step.detail as Record<string, unknown>)
      : undefined
    const rawIn = rec?.rawInput && typeof rec.rawInput === 'object' ? (rec.rawInput as Record<string, unknown>) : undefined
    const inp = rec?.input && typeof rec.input === 'object' ? (rec.input as Record<string, unknown>) : undefined
    const cmd =
      (typeof rawIn?.command === 'string' && rawIn.command) ||
      (typeof rawIn?.CommandLine === 'string' && rawIn.CommandLine) ||
      (typeof inp?.command === 'string' && inp.command) ||
      (step.rawText && step.rawText !== '命令' ? step.rawText : '')
    if (cmd) sections.push({ label: tr('命令'), text: cmd })
    else if (step.detail != null) sections.push({ label: tr('输入参数'), text: formatDetailPayload(step.detail) })
  } else if (step.detail != null) {
    sections.push({ label: tr('输入参数'), text: formatDetailPayload(step.detail) })
  }
  if (step.output != null) {
    sections.push({ label: tr('执行输出'), text: formatDetailPayload(step.output) })
  }
  return sections
}

function liveActionText(steps: NormalizedStep[], fallback: string, tr: TrFn): string {
  const last = [...steps].reverse().find((s) => s.status === 'running') ?? steps.at(-1)
  if (!last) return fallback
  const tgt = last.target || ''
  if (last.kind === 'think') return tr('正在思考…')
  if (last.kind === 'read' && tgt) return tr('正在读取 {0}…', tgt)
  if (last.kind === 'write' && tgt) return tr('正在修改 {0}…', tgt)
  if (last.kind === 'shell') return tr('正在执行命令…')
  if (last.kind === 'search') return tr('正在搜索…')
  if ((last.kind === 'mcp' || last.kind === 'tool' || last.kind === 'agent') && tgt) {
    return tr('正在调用 {0}…', tgt)
  }
  return tgt ? `${last.verb} · ${tgt}` : fallback
}

function completedSummaryText(steps: NormalizedStep[], turn: TurnItem, withDuration: boolean, tr: TrFn): string {
  const thinkCount = steps.filter((s) => s.kind === 'think').length
  const toolCount = steps.length - thinkCount
  const dur = withDuration && turn.durationMs != null && turn.durationMs > 0 ? formatElapsed(turn.durationMs) : ''
  if (toolCount === 0 && thinkCount > 0) {
    return dur ? tr('已思考 · 用时 {0}', dur) : tr('已思考')
  }
  if (toolCount > 0 && thinkCount > 0) {
    return dur
      ? tr('思考并执行 {0} 步 · 用时 {1}', toolCount, dur)
      : tr('思考并执行 {0} 步', toolCount)
  }
  if (toolCount > 0) {
    return dur ? tr('已执行 {0} 步 · 用时 {1}', toolCount, dur) : tr('已执行 {0} 步', toolCount)
  }
  return turn.title
}

function PlanChecklist({ detail }: { detail: unknown }) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null
  const entries = (detail as { entries?: unknown }).entries
  if (!Array.isArray(entries) || !entries.length) return null
  return (
    <ul className="mt-1 mb-0 flex list-none flex-col gap-1 p-0 text-caption text-content-secondary">
      {entries.slice(0, 8).map((entry, idx) => {
        const rec = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null
        const content = typeof rec?.content === 'string' ? rec.content : String(entry)
        const st = typeof rec?.status === 'string' ? rec.status.toLowerCase() : ''
        const done = st === 'completed' || st === 'done'
        return (
          <li key={idx} className="flex items-start gap-1.5">
            <span
              aria-hidden="true"
              className={cn(
                'mt-1.5 h-1.5 w-1.5 shrink-0 rounded-pill',
                done ? 'bg-dot-ok' : st === 'in_progress' ? 'bg-dot-info' : 'bg-dot-muted',
              )}
            />
            <span className={cn('min-w-0 flex-1', done && 'line-through text-content-tertiary')}>
              {content}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function CodeSection({ section }: { section: DetailSection }) {
  const { tr } = useLocale()
  const [copied, setCopied] = useState(false)
  return (
    <div className="overflow-hidden rounded-control border border-border-subtle bg-code">
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-rail px-2.5 py-1 text-micro text-content-secondary">
        <span className="font-medium">{section.label}</span>
        <button
          type="button"
          aria-label={tr('复制')}
          title={tr('复制')}
          onClick={async () => {
            if (await copyText(section.text, '')) {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1500)
            }
          }}
          className="inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-lozenge px-1.5 text-micro text-content-secondary hover:bg-hover hover:text-content transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
        >
          {copied ? (
            <Check className="h-3 w-3 text-status-success-fg" aria-hidden="true" />
          ) : (
            <Copy className="h-3 w-3" aria-hidden="true" />
          )}
          <span>{copied ? tr('已复制') : tr('复制')}</span>
        </button>
      </div>
      <pre className="m-0 max-h-52 overflow-auto p-2.5 font-code text-caption leading-[var(--leading-code)] text-content">
        {section.text}
      </pre>
    </div>
  )
}

function pickStepFileHref(step: NormalizedStep): string | null {
  if (step.kind !== 'read' && step.kind !== 'write') return null
  const asObj = (v: unknown): Record<string, unknown> | undefined =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  const asPath = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() && !v.trim().startsWith('…/') ? v.trim() : undefined
  const fromRec = (r?: Record<string, unknown>): string | undefined =>
    r
      ? (asPath(r.file_path) ?? asPath(r.path) ?? asPath(r.Path) ?? asPath(r.AbsolutePath)
        ?? asPath(r.TargetFile) ?? asPath(r.filePath) ?? asPath(r.uri))
      : undefined

  const detail = asObj(step.detail)
  const inp = detail ? (asObj(detail.rawInput) ?? asObj(detail.input) ?? asObj(detail.arguments) ?? detail) : undefined
  let candidate = fromRec(inp) ?? fromRec(detail)
  if (!candidate && detail) {
    for (const arr of [detail.locations, detail.changes]) {
      if (Array.isArray(arr) && arr.length > 0) {
        const first = arr[0]
        candidate = typeof first === 'string' ? asPath(first) : fromRec(asObj(first))
        if (candidate) break
      }
    }
  }
  if (!candidate && step.rawText) {
    const m = /^(?:File|Read|View)\s+(.+)$/i.exec(step.rawText)
    if (m?.[1]) candidate = asPath(m[1])
    else if (!step.rawText.includes('、') && /[./\\]/.test(step.rawText)) candidate = asPath(step.rawText)
  }
  if (!candidate && step.sublabel && !step.sublabel.startsWith('…/') && !step.sublabel.includes(',')) {
    candidate = asPath(step.sublabel)
  }
  if (!candidate && step.target && /[./\\]/.test(step.target) && !/\s/.test(step.target)) {
    candidate = asPath(step.target)
  }
  if (!candidate) return null
  const parsed = parseFileHref(candidate)
  if (!parsed) return null

  const startRaw = inp?.StartLine ?? inp?.start_line ?? inp?.lineStart
  const endRaw = inp?.EndLine ?? inp?.end_line ?? inp?.lineEnd
  const lineStart = parsed.lineStart ?? (typeof startRaw === 'number' && startRaw >= 1 ? Math.floor(startRaw) : undefined)
  const lineEnd = parsed.lineEnd ?? (typeof endRaw === 'number' && endRaw >= 1 ? Math.floor(endRaw) : undefined)
  if (!lineStart) return parsed.path
  return lineEnd && lineEnd > lineStart
    ? `${parsed.path}#L${lineStart}-L${lineEnd}`
    : `${parsed.path}#L${lineStart}`
}

function ActivityStepRow({ step, onOpenFile }: { step: NormalizedStep; onOpenFile?: (href: string) => void }) {
  const { tr, trLabel } = useLocale()
  const [detailOpen, setDetailOpen] = useState(false)
  const Icon = STEP_ICON[step.kind]
  const sections = buildDetailSections(step, tr)
  const hasDetails = step.kind !== 'think' && step.kind !== 'plan' && sections.length > 0
  const fileHref = onOpenFile ? pickStepFileHref(step) : null

  return (
    <div data-testid="activity-step" className="relative flex min-w-0 flex-col gap-1">
      <span
        aria-hidden="true"
        className={cn(
          'absolute -left-5 top-0.5 flex h-4 w-4 items-center justify-center rounded-pill border bg-canvas',
          step.status === 'running'
            ? 'border-accent-stroke text-accent'
            : step.status === 'failed'
              ? 'border-status-danger-stroke bg-status-danger-bg text-status-danger-fg'
              : 'border-border-subtle text-content-secondary',
        )}
      >
        {step.status === 'running' ? (
          <Loader2 className="h-2.5 w-2.5 animate-spin motion-reduce:animate-none" />
        ) : step.status === 'failed' ? (
          <AlertCircle className="h-2.5 w-2.5" />
        ) : (
          <Icon className="h-2.5 w-2.5" />
        )}
      </span>

      <BaseCollapsible.Root open={detailOpen} onOpenChange={setDetailOpen}>
        <div className="flex min-w-0 items-center gap-1.5 text-caption">
          <span className="shrink-0 font-medium text-content-secondary">{step.verb}</span>
          {step.target && step.kind !== 'think' && (
            fileHref && onOpenFile ? (
              <button
                type="button"
                title={fileHref}
                aria-label={`${trLabel(undefined, '打开预览')} ${step.target}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenFile(fileHref)
                }}
                className="inline-flex min-w-0 items-center [@media(pointer:coarse)]:min-h-[var(--control-touch)] [@media(pointer:coarse)]:min-w-[var(--control-touch)] [@media(pointer:coarse)]:justify-center rounded-lozenge border border-transparent bg-subtle/80 px-1.5 py-px font-code text-caption text-content hover:border-accent-stroke hover:bg-accent-soft hover:text-accent transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
              >
                <span translate="no" className="truncate">{step.target}</span>
              </button>
            ) : (
              <code
                translate="no"
                className="min-w-0 truncate rounded-lozenge bg-subtle/80 px-1.5 py-px font-code text-caption text-content"
              >
                {step.target}
              </code>
            )
          )}
          {step.status === 'completed' && step.kind !== 'think' && (
            <Check className="h-3 w-3 shrink-0 text-status-success-fg" aria-hidden="true" />
          )}
          {step.status === 'failed' && <Lozenge tone="danger">{tr('失败')}</Lozenge>}
          {(fileHref || hasDetails) && (
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {fileHref && onOpenFile && (
                <button
                  type="button"
                  title={fileHref}
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpenFile(fileHref)
                  }}
                  className="inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] shrink-0 items-center gap-1 rounded-lozenge px-1.5 text-micro font-medium text-accent hover:bg-accent-soft transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer"
                >
                  <Eye className="h-3 w-3" aria-hidden="true" />
                  <span>{trLabel(undefined, '打开预览')}</span>
                </button>
              )}
              {hasDetails && (
                <BaseCollapsible.Trigger className="inline-flex min-h-[24px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] shrink-0 items-center gap-0.5 rounded-lozenge px-1.5 text-micro font-medium text-content-tertiary hover:bg-hover hover:text-content transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer">
                  <span>{detailOpen ? tr('收起') : tr('详情')}</span>
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'h-3 w-3 transition-transform duration-[var(--duration-normal)] ease-ui',
                      detailOpen && 'rotate-90',
                    )}
                  />
                </BaseCollapsible.Trigger>
              )}
            </div>
          )}
        </div>

        {step.sublabel && (
          <div className="truncate font-code text-micro text-content-tertiary">{step.sublabel}</div>
        )}

        {step.kind === 'think' && step.rawText && (
          <div className="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-caption leading-relaxed text-content-secondary">
            {step.rawText}
          </div>
        )}

        {step.kind === 'plan' && <PlanChecklist detail={step.detail} />}

        {hasDetails && (
          <BaseCollapsible.Panel
            hiddenUntilFound
            className="overflow-hidden transition-[height,opacity] duration-[var(--duration-normal)] ease-enter h-[var(--collapsible-panel-height)] data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0 data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit"
          >
            <div className="mt-1.5 flex flex-col gap-1.5">
              {sections.map((sec, idx) => (
                <CodeSection key={`${sec.label}-${idx}`} section={sec} />
              ))}
            </div>
          </BaseCollapsible.Panel>
        )}
      </BaseCollapsible.Root>
    </div>
  )
}

const RECENT_STEPS_WINDOW = 25

export function CalloutBanner({ callout, interrupted, timelineKey, className }: {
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

export function TurnFilesStrip({ files, onOpenFile }: { files: TurnFileRef[]; onOpenFile: (href: string) => void }) {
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
              type="button"
              onClick={() => onOpenFile(href)}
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

export function TurnActivity({
  turn, stepsOverride, isLiveEdge, showTurnDuration, onOpenFile,
}: {
  turn: TurnItem
  stepsOverride?: NormalizedStep[]
  isLiveEdge?: boolean
  showTurnDuration?: boolean
  onOpenFile?: (href: string) => void
}) {
  const { tr, trLabel } = useLocale()
  const userToggledRef = useRef(false)
  const panelScrollRef = useRef<HTMLDivElement | null>(null)
  const followTailRef = useRef(true)
  const steps = stepsOverride ?? turn.steps
  const live = isLiveEdge ?? turn.busy
  const withDuration = showTurnDuration ?? (stepsOverride === undefined)
  // Stay collapsed during live runs and earlier completed step blocks so interim text stays readable.
  const autoOpen = live ? false : (stepsOverride !== undefined && !withDuration ? false : turn.defaultOpen)
  const [open, setOpen] = useState(autoOpen)
  const [showAllSteps, setShowAllSteps] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!userToggledRef.current) setOpen(autoOpen)
  }, [autoOpen])

  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [live])

  useEffect(() => {
    if (!open || !live || !followTailRef.current) return
    const el = panelScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [open, live, steps.length])

  const uniqueKinds: StepKind[] = []
  for (const s of steps) {
    if (!uniqueKinds.includes(s.kind)) uniqueKinds.push(s.kind)
    if (uniqueKinds.length >= 3) break
  }

  const liveElapsed = formatElapsed(Math.max(0, now - turn.time))
  const hasSteps = steps.length > 0
  const hiddenStepsCount = !showAllSteps && steps.length > RECENT_STEPS_WINDOW
    ? steps.length - RECENT_STEPS_WINDOW
    : 0
  const visibleSteps = hiddenStepsCount > 0 ? steps.slice(-RECENT_STEPS_WINDOW) : steps

  return (
    <BaseCollapsible.Root
      data-testid="turn-activity"
      open={open}
      onOpenChange={(next) => {
        userToggledRef.current = true
        if (next && live) followTailRef.current = true
        setOpen(next)
      }}
      className="min-w-0 max-w-full"
    >
      {live ? (
        <BaseCollapsible.Trigger className="group flex w-full min-h-[36px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-2 rounded-card border border-border-subtle bg-rail/80 px-3 py-1.5 text-left text-caption text-content hover:bg-hover/70 transition-[background-color,border-color] duration-[var(--duration-fast)] ease-ui cursor-pointer select-none">
          <Loader2
            className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-accent"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate font-medium text-content">
            {liveActionText(steps, turn.title, tr)}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5 text-content-tertiary tabular">
            {hasSteps && <span>{tr('{0} 步', steps.length)} ·</span>}
            <span>{liveElapsed}</span>
          </span>
          {hasSteps && (
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 text-content-tertiary transition-transform duration-[var(--duration-normal)] ease-ui group-data-[panel-open]:rotate-90"
            />
          )}
        </BaseCollapsible.Trigger>
      ) : (
        <BaseCollapsible.Trigger className="group inline-flex max-w-full min-h-[28px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-2 rounded-control px-2 py-1 text-left text-caption font-medium text-content-secondary hover:bg-hover hover:text-content transition-[background-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer select-none">
          {uniqueKinds.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 text-content-tertiary group-hover:text-content-secondary">
              {uniqueKinds.map((kind) => {
                const Ico = STEP_ICON[kind]
                return <Ico key={kind} className="h-3.5 w-3.5" aria-hidden="true" />
              })}
            </span>
          )}
          <span className="truncate">{completedSummaryText(steps, turn, withDuration, tr)}</span>
          <ChevronRight
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-content-tertiary transition-transform duration-[var(--duration-normal)] ease-ui group-data-[panel-open]:rotate-90"
          />
        </BaseCollapsible.Trigger>
      )}

      {hasSteps && (
        <BaseCollapsible.Panel
          hiddenUntilFound
          className="overflow-hidden transition-[height,opacity] duration-[var(--duration-normal)] ease-enter h-[var(--collapsible-panel-height)] data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0 data-[ending-style]:duration-[var(--duration-fast)] data-[ending-style]:ease-exit"
        >
          <div
            ref={panelScrollRef}
            data-testid="turn-activity-scroll"
            onScroll={(e) => {
              const el = e.currentTarget
              followTailRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
            }}
            className="mt-1.5 max-h-[min(42dvh,360px)] overflow-y-auto overscroll-contain rounded-card border border-border-subtle bg-rail/45 px-3 py-2.5"
          >
            {hiddenStepsCount > 0 && (
              <div className="mb-2 flex justify-center">
                <button
                  type="button"
                  data-testid="turn-activity-show-earlier"
                  onClick={() => setShowAllSteps(true)}
                  className="inline-flex min-h-[26px] [@media(pointer:coarse)]:min-h-[var(--control-touch)] items-center gap-1 rounded-pill border border-border-subtle bg-card px-2.5 py-0.5 text-micro font-medium text-content-secondary hover:border-border hover:bg-hover hover:text-content transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui cursor-pointer tabular"
                >
                  {trLabel('Show {0} earlier steps', '展开更早 {0} 步').replace('{0}', String(hiddenStepsCount))}
                </button>
              </div>
            )}
            <div className="relative flex flex-col gap-2.5 pl-5 before:pointer-events-none before:absolute before:top-2.5 before:bottom-2.5 before:left-[8px] before:w-px before:bg-border-subtle">
              {visibleSteps.map((step) => (
                <ActivityStepRow key={step.key} step={step} onOpenFile={onOpenFile} />
              ))}
            </div>
          </div>
        </BaseCollapsible.Panel>
      )}
    </BaseCollapsible.Root>
  )
}
