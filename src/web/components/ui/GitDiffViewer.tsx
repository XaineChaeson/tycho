import { markdown } from '@codemirror/lang-markdown'
import { MergeView, unifiedMergeView } from '@codemirror/merge'
import { EditorState } from '@codemirror/state'
import { EditorView, lineNumbers } from '@codemirror/view'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocale } from '../../lib/i18n-react.ts'
import { tychoCodeMirrorTheme } from './cm-theme.ts'
import { SegmentedControl } from './controls.tsx'
import { Button, Lozenge, cn } from './primitives.tsx'

export type DiffFile = {
  path: string
  original: string
  modified: string
  status?: 'added' | 'modified' | 'removed'
  binary?: boolean
}

export type GitDiffViewerProps = {
  original?: string
  modified?: string
  originalLabel?: string
  modifiedLabel?: string
  files?: ReadonlyArray<DiffFile>
  activePath?: string
  onActivePathChange?: (path: string) => void
  defaultMode?: 'unified' | 'split'
  collapseUnchanged?: boolean
  maxHeight?: string
  className?: string
}

const diffMergeTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--surface-code)',
    color: 'var(--ink-primary)',
  },
  '.cm-mergeView': {
    backgroundColor: 'var(--surface-code)',
  },
  '.cm-mergeViewEditors': {
    alignItems: 'stretch',
  },
  '.cm-mergeViewEditor': {
    flex: '1 1 0',
    minWidth: '0',
  },
  '.cm-merge-a': {
    borderRight: '1px solid var(--stroke-default)',
  },
  '.cm-merge-a .cm-changedLine': {
    backgroundColor: 'var(--diff-del-bg)',
  },
  '.cm-merge-a .cm-changedText': {
    backgroundColor: 'var(--diff-del-line)',
    backgroundImage: 'none',
  },
  '.cm-merge-a .cm-changedLineGutter': {
    backgroundColor: 'var(--diff-del-gutter)',
    color: 'var(--diff-del-fg)',
  },
  '.cm-merge-b .cm-changedLine, .cm-insertedLine, .cm-changedLine': {
    backgroundColor: 'var(--diff-add-bg)',
  },
  '.cm-merge-b .cm-changedText, .cm-changedText': {
    backgroundColor: 'var(--diff-add-line)',
    backgroundImage: 'none',
  },
  '.cm-merge-b .cm-changedLineGutter, .cm-changedLineGutter': {
    backgroundColor: 'var(--diff-add-gutter)',
    color: 'var(--diff-add-fg)',
  },
  '.cm-deletedChunk': {
    backgroundColor: 'var(--diff-del-bg)',
    borderTop: '1px solid var(--stroke-subtle)',
    borderBottom: '1px solid var(--stroke-subtle)',
  },
  '.cm-deletedLine': {
    backgroundColor: 'var(--diff-del-bg)',
  },
  '.cm-deletedText': {
    backgroundColor: 'var(--diff-del-line)',
    backgroundImage: 'none',
  },
  '.cm-deletedLineGutter': {
    backgroundColor: 'var(--diff-del-gutter)',
    color: 'var(--diff-del-fg)',
  },
  '.cm-collapsedLines': {
    backgroundColor: 'var(--diff-hunk-bg)',
    backgroundImage: 'none',
    color: 'var(--diff-hunk-fg)',
    borderTop: '1px solid var(--diff-hunk-line)',
    borderBottom: '1px solid var(--diff-hunk-line)',
    padding: '4px 12px',
    fontFamily: 'var(--font-sans)',
    fontSize: 'var(--text-xs)',
    cursor: 'pointer',
  },
})

const STATUS_BADGE = {
  added: { symbol: '+', cls: 'text-status-success-fg' },
  modified: { symbol: '~', cls: 'text-status-info-fg' },
  removed: { symbol: '-', cls: 'text-status-danger-fg' },
} as const

/**
 * Strictly lazy-only `@codemirror/merge` Git diff viewer (Unified + Split, CSP-safe, zero raw hex).
 * Import via `React.lazy(() => import('../ui/GitDiffViewer.tsx'))`; NEVER re-export from `ui/index.ts`.
 */
export function GitDiffViewer({
  original = '',
  modified = '',
  originalLabel,
  modifiedLabel,
  files,
  activePath,
  onActivePathChange,
  defaultMode = 'unified',
  collapseUnchanged = true,
  maxHeight = '520px',
  className,
}: GitDiffViewerProps) {
  const { tr } = useLocale()
  const [mode, setMode] = useState<'unified' | 'split'>(defaultMode)
  const [collapsed, setCollapsed] = useState(collapseUnchanged)
  const [internalPath, setInternalPath] = useState(() => files?.[0]?.path ?? '')
  const containerRef = useRef<HTMLDivElement | null>(null)

  const selectedPath = activePath ?? internalPath
  const activeFile = useMemo(() => {
    if (!files?.length) return null
    return files.find((f) => f.path === selectedPath) ?? files[0]!
  }, [files, selectedPath])

  useEffect(() => {
    if (files?.length && !activePath && !files.some((f) => f.path === internalPath)) {
      setInternalPath(files[0]!.path)
    }
  }, [files, activePath, internalPath])

  const normalizeEol = (s: string) => s.replace(/\r\n?/g, '\n')
  const docA = normalizeEol(activeFile ? activeFile.original : original)
  const docB = normalizeEol(activeFile ? activeFile.modified : modified)
  const isBinary = Boolean(activeFile?.binary)
  const isIdentical = !isBinary && docA === docB

  useEffect(() => {
    const host = containerRef.current
    if (!host || isBinary || isIdentical) return
    host.textContent = ''

    const baseExtensions = [
      lineNumbers(),
      EditorView.lineWrapping,
      EditorState.readOnly.of(true),
      EditorView.editable.of(false),
      markdown(),
      tychoCodeMirrorTheme,
      diffMergeTheme,
    ]
    const collapseOpt = collapsed ? { margin: 3, minSize: 4 } : undefined
    const diffConfig = { scanLimit: 8000, timeout: 500 }

    if (mode === 'split') {
      const mergeView = new MergeView({
        parent: host,
        a: { doc: docA, extensions: baseExtensions },
        b: { doc: docB, extensions: baseExtensions },
        highlightChanges: true,
        gutter: true,
        diffConfig,
        collapseUnchanged: collapseOpt,
      })
      return () => { mergeView.destroy() }
    }

    const unified = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: docB,
        extensions: [
          ...baseExtensions,
          unifiedMergeView({
            original: docA,
            highlightChanges: true,
            gutter: true,
            mergeControls: false,
            diffConfig,
            collapseUnchanged: collapseOpt,
          }),
        ],
      }),
    })
    return () => { unified.destroy() }
  }, [docA, docB, mode, collapsed, isBinary, isIdentical])

  const pickFile = (path: string) => {
    if (onActivePathChange) onActivePathChange(path)
    else setInternalPath(path)
  }

  return (
    <section aria-label={tr('差异对比')} className={cn('overflow-hidden rounded-card border border-border bg-code', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-rail px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {files && files.length > 0 ? (
            files.map((file) => {
              const active = activeFile?.path === file.path
              const badge = file.status ? STATUS_BADGE[file.status] : null
              return (
                <button
                  key={file.path}
                  type="button"
                  aria-pressed={active}
                  onClick={() => pickFile(file.path)}
                  className={cn(
                    'inline-flex min-h-[var(--control-sm)] [@media(pointer:coarse)]:min-h-[var(--control-touch)] max-w-full items-center gap-1.5 rounded-control border px-2 py-0.5 font-code text-caption cursor-pointer transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-ui',
                    active
                      ? 'border-accent-stroke bg-selected text-accent font-medium'
                      : 'border-border-subtle bg-card text-content-secondary hover:bg-hover hover:text-content',
                  )}
                >
                  {badge && <span aria-hidden="true" className={cn('font-semibold', badge.cls)}>{badge.symbol}</span>}
                  <span className="truncate">{file.path}</span>
                </button>
              )
            })
          ) : (
            <span className="text-caption font-medium text-content-secondary">
              {originalLabel || tr('旧版本')} → {modifiedLabel || tr('新版本')}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setCollapsed((c) => !c)}>
            {collapsed ? tr('展开未变更行') : tr('折叠未变更行')}
          </Button>
          <SegmentedControl
            size="sm"
            ariaLabel={tr('差异对比')}
            value={mode}
            onValueChange={setMode}
            options={[
              { value: 'unified', label: tr('统一视图') },
              { value: 'split', label: tr('分栏对比') },
            ]}
          />
        </div>
      </div>
      {mode === 'split' && !isBinary && !isIdentical && (
        <div className="grid grid-cols-2 border-b border-border-subtle bg-rail/70 text-caption font-medium text-content-secondary">
          <div className="border-r border-border px-3 py-1">{originalLabel || tr('旧版本')}</div>
          <div className="px-3 py-1">{modifiedLabel || tr('新版本')}</div>
        </div>
      )}
      {isBinary ? (
        <div className="px-4 py-8 text-center text-caption text-content-secondary">
          {tr('二进制文件，无法显示文本差异。')}
        </div>
      ) : isIdentical ? (
        <div className="flex items-center justify-center gap-2 px-4 py-8 text-caption text-content-secondary">
          <Lozenge tone="neutral">{tr('无内容变化')}</Lozenge>
        </div>
      ) : (
        <div ref={containerRef} style={{ maxHeight }} className="w-full overflow-auto" />
      )}
    </section>
  )
}

export default GitDiffViewer
