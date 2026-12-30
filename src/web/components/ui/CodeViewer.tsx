import { markdown } from '@codemirror/lang-markdown'
import { Compartment, EditorState, RangeSetBuilder } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  lineNumbers,
} from '@codemirror/view'
import { Check, Copy, WrapText } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { copyText } from '../../lib/ui-helpers.ts'
import { tychoCodeMirrorTheme } from './cm-theme.ts'
import { Button, Lozenge, cn } from './primitives.tsx'

export type CodeViewerProps = {
  value: string
  filename?: string
  executable?: boolean
  sizeBytes?: number
  truncated?: boolean
  highlightLines?: { start: number; end?: number }
  minHeight?: string
  leading?: ReactNode
  extraActions?: ReactNode
  compactHeader?: boolean
  className?: string
}

const LINE_HIGHLIGHT_DECO = Decoration.line({ class: 'cm-tycho-line-highlight' })

function buildHighlightExtension(range?: { start: number; end?: number }) {
  if (!range || !Number.isFinite(range.start) || range.start < 1) return []
  const rawStart = Math.floor(range.start)
  const rawEnd =
    range.end !== undefined && Number.isFinite(range.end)
      ? Math.max(rawStart, Math.floor(range.end))
      : rawStart
  return EditorView.decorations.compute(['doc'], (state) => {
    if (rawStart > state.doc.lines) return Decoration.none
    const start = Math.max(1, rawStart)
    const end = Math.min(state.doc.lines, rawEnd)
    const builder = new RangeSetBuilder<Decoration>()
    for (let ln = start; ln <= end; ln++) {
      const from = state.doc.line(ln).from
      builder.add(from, from, LINE_HIGHLIGHT_DECO)
    }
    return builder.finish()
  })
}

function formatBytes(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) return ''
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * Strictly lazy-only read-only CodeMirror 6 viewer for Skill scripts, configs, and source files.
 * Import via `React.lazy(() => import('../ui/CodeViewer.tsx'))`; NEVER re-export from `ui/index.ts`.
 */
export function CodeViewer({
  value,
  filename,
  executable = false,
  sizeBytes,
  truncated = false,
  highlightLines,
  minHeight = '280px',
  leading,
  extraActions,
  compactHeader = false,
  className,
}: CodeViewerProps) {
  const { tr, trLabel } = useLocale()
  const lbl = (zh: string, en: string) => trLabel(en, zh)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const wrapCompRef = useRef(new Compartment())
  const langCompRef = useRef(new Compartment())
  const highlightCompRef = useRef(new Compartment())
  const timerRef = useRef<number | null>(null)
  const [wrap, setWrap] = useState(true)
  const [copied, setCopied] = useState(false)

  const hlStart = highlightLines?.start
  const hlEnd = highlightLines?.end
  const isMarkdown = Boolean(filename && /\.(?:md|markdown|mdx)$/i.test(filename))
  const sizeLabel = formatBytes(sizeBytes)
  const baseAria = lbl('只读代码查看器', 'Read-only code viewer')
  const ariaLabel = filename ? `${baseAria}: ${filename}` : baseAria

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
          wrapCompRef.current.of(wrap ? EditorView.lineWrapping : []),
          langCompRef.current.of(isMarkdown ? markdown() : []),
          highlightCompRef.current.of(buildHighlightExtension(highlightLines)),
          tychoCodeMirrorTheme,
        ],
      }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [ariaLabel])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const current = view.state.doc.toString()
    if (value !== current) view.dispatch({ changes: { from: 0, to: current.length, insert: value } })
  }, [value])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: [
        wrapCompRef.current.reconfigure(wrap ? EditorView.lineWrapping : []),
        langCompRef.current.reconfigure(isMarkdown ? markdown() : []),
      ],
    })
  }, [wrap, isMarkdown])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const range = hlStart !== undefined ? { start: hlStart, end: hlEnd } : undefined
    view.dispatch({
      effects: highlightCompRef.current.reconfigure(buildHighlightExtension(range)),
    })
    if (hlStart === undefined || !Number.isFinite(hlStart)) return
    const targetLine = Math.floor(hlStart)
    if (targetLine < 1 || targetLine > view.state.doc.lines) return
    const raf = requestAnimationFrame(() => {
      if (viewRef.current !== view || targetLine > view.state.doc.lines) return
      const line = view.state.doc.line(targetLine)
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    })
    return () => cancelAnimationFrame(raf)
  }, [hlStart, hlEnd, value, ariaLabel])

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])

  const handleCopy = async () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    if (await copyText(value)) {
      setCopied(true)
      timerRef.current = window.setTimeout(() => setCopied(false), 1500)
    }
  }

  const showMeta = !compactHeader
  const hasLeftMeta = Boolean(leading) || (showMeta && Boolean(filename || sizeLabel || executable || truncated))

  return (
    <section aria-label={ariaLabel} className={cn('overflow-hidden rounded-card border border-border bg-code', className)}>
      <div
        className={cn(
          'flex flex-wrap items-center gap-2 border-b border-border-subtle bg-rail px-3 py-1.5',
          hasLeftMeta ? 'justify-between' : 'justify-end',
        )}
      >
        {hasLeftMeta && (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {leading}
            {showMeta && filename && (
              <code translate="no" className="truncate font-code text-caption font-medium text-content">
                {filename}
              </code>
            )}
            {showMeta && sizeLabel && <span className="text-caption text-content-tertiary tabular">{sizeLabel}</span>}
            {showMeta && executable && <Lozenge tone="info">{lbl('可执行', 'Executable')}</Lozenge>}
            {showMeta && truncated && <Lozenge tone="warning">{lbl('已截断', 'Truncated')}</Lozenge>}
          </div>
        )}
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <Button
            size="sm" variant="ghost" active={wrap} aria-pressed={wrap}
            aria-label={lbl('自动换行', 'Word wrap')} title={lbl('自动换行', 'Word wrap')}
            onClick={() => setWrap((prev) => !prev)}
          >
            <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{lbl('自动换行', 'Word wrap')}</span>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void handleCopy()}>
            {copied
              ? <Check className="h-3.5 w-3.5 text-status-success-fg" aria-hidden="true" />
              : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{copied ? tr('已复制') : tr('复制内容')}</span>
          </Button>
          {extraActions}
        </div>
      </div>
      <div ref={hostRef} style={{ minHeight }} className="w-full overflow-auto" />
    </section>
  )
}

export default CodeViewer
